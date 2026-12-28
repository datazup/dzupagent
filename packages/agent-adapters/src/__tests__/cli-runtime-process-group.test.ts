import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

import { runJsonlProcess } from '../cli-runtime/run-jsonl-process.js'

/**
 * Stop of a cancelled run: the process group must be proven gone.
 *
 * Real-process cases run on Linux only. Simulated cases use a fake child with
 * an injected signal function and an injected probe, and assert that no
 * default signal reaches the operating system.
 */

/** Grace time of the real-process cases: long enough for a signalled process to end on a loaded host. */
const GRACE_MS = 500
const SIMULATED_GRACE_MS = 20
/** The second grace time is never shorter than this (`killGraceMs`). */
const SECOND_GRACE_FLOOR_MS = 1_000
/** Upper bound of a stop: both grace times plus slack for a loaded host. */
const STOP_BOUND_MS = GRACE_MS + SECOND_GRACE_FLOOR_MS + 4_000
const SIMULATED_BOUND_MS = SIMULATED_GRACE_MS + SECOND_GRACE_FLOOR_MS + 4_000
/** After this, every fixture process ends by itself: nothing stays behind when a test worker is killed. */
const FIXTURE_LIFETIME_MS = 120_000
const START_BOUND_MS = 15_000
const TEST_TIMEOUT_MS = 40_000
/** Above every operating-system process id limit: a signal to it can only answer "no such process". */
const FAKE_PID = 2_000_000_000
/**
 * An argument of every process these tests start. It is unique to this test worker, and cleanup looks
 * for it as a whole argument, so no other test run and no other command can match it.
 */
const FIXTURE_MARKER = `dza-process-group-stop-fixture-${process.pid}-${randomUUID()}`

type Settled<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'watchdog' }

/** Settles with the promise, or with `watchdog` when it does not end inside the bound. */
async function settleWithin<T>(promise: Promise<T>, boundMs: number): Promise<Settled<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const watchdog = new Promise<Settled<T>>((resolve) => {
    // sleep-ok: watchdog bound; it elapses only when the run under test hangs
    timer = setTimeout(() => resolve({ kind: 'watchdog' }), boundMs)
  })
  try {
    return await Promise.race([
      promise.then(
        (value): Settled<T> => ({ kind: 'value', value }),
        (error: unknown): Settled<T> => ({ kind: 'error', error }),
      ),
      watchdog,
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function pause(ms: number): Promise<void> {
  // sleep-ok: waits for a real grace timer of the runner under test
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

async function collect(iterable: AsyncIterable<Record<string, unknown>>): Promise<Record<string, unknown>[]> {
  const values: Record<string, unknown>[] = []
  for await (const value of iterable) values.push(value)
  return values
}

// ---------------------------------------------------------------------------
// Fake child
// ---------------------------------------------------------------------------

type FakeChild = ChildProcess & {
  stdout: PassThrough
  stderr: PassThrough
  stdin: PassThrough
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  pid: number
}

function createFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.exitCode = null
  child.signalCode = null
  child.pid = FAKE_PID
  child.kill = vi.fn()
  return child
}

/** Lets a run that still waits for the fake child end, so that a red test leaves no pending run. */
function releaseFakeChild(child: FakeChild): void {
  if (!child.stdout.destroyed) child.stdout.end()
  if (!child.stderr.destroyed) child.stderr.end()
  child.exitCode ??= 0
  child.emit('close', child.exitCode, child.signalCode)
}

type ProbeAnswer = 'gone' | 'not_proven_gone'

/** The dependencies as an object that a caller, or the authorization itself, changes during a run. */
type ChangingDependencies = { -readonly [K in keyof NonNullable<Parameters<typeof runJsonlProcess>[1]>]: NonNullable<Parameters<typeof runJsonlProcess>[1]>[K] }

// ---------------------------------------------------------------------------
// Real processes: a child that exits on SIGTERM and a grandchild that ignores it
// ---------------------------------------------------------------------------

const GRANDCHILD_SCRIPT = `process.on('SIGTERM',()=>{});setTimeout(()=>process.exit(0),${FIXTURE_LIFETIME_MS});process.send('ready')`
/**
 * argv[1] is the file that receives the process ids. SIGUSR2 makes the child write more than the
 * output bound, so the test decides when. The grandchild inherits the child's output pipes and stays
 * in its process group.
 */
const CHILD_SCRIPT = [
  "const {spawn}=require('node:child_process')",
  "const fs=require('node:fs')",
  `const gc=spawn(process.execPath,['-e',${JSON.stringify(GRANDCHILD_SCRIPT)},${JSON.stringify(FIXTURE_MARKER)}],{stdio:['ignore','inherit','inherit','ipc']})`,
  "process.on('SIGTERM',()=>process.exit(0))",
  "gc.on('message',()=>{",
  "fs.writeFileSync(process.argv[1],JSON.stringify({child:process.pid,grandchild:gc.pid}))",
  "process.stdout.write(JSON.stringify({type:'ready'})+'\\n')",
  '})',
  "process.on('SIGUSR2',()=>process.stdout.write('x'.repeat(200000)+'\\n'))",
  `setTimeout(()=>process.exit(0),${FIXTURE_LIFETIME_MS})`,
].join(';')

interface FixturePids {
  readonly child: number
  readonly grandchild: number
}

/**
 * `gone` only when the process table has no such process; otherwise its state letter (`Z` is an
 * unreaped process) and thread count. A row that cannot be read for another reason is `unknown`.
 */
function processState(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return `${fields[0] ?? 'unknown'}/${fields[17] ?? '?'}`
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ESRCH' ? 'gone' : 'unknown'
  }
}

/** Gone, or an unreaped process with no other thread left, as the probe under test counts it. */
function noLongerRuns(pid: number): boolean {
  const state = processState(pid)
  return state === 'gone' || state === 'Z/1' || state === 'X/1'
}

function isFixtureProcess(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(FIXTURE_MARKER)
  } catch {
    return false
  }
}

/** Ends every process these tests started and that still runs, whether or not a test recorded it. */
function killFixtureProcesses(): void {
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid === process.pid || !isFixtureProcess(pid)) continue
    try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
  }
}

const linuxOnly = process.platform === 'linux'

describe.skipIf(!linuxOnly)('stop of a cancelled run, real processes (Linux only: the cases read the process table)', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'process-group-stop-'))
  const runs: AsyncGenerator<Record<string, unknown>>[] = []
  let sequence = 0

  /** Starts a run that cleanup ends, also when the test fails before its first assertion. */
  function startRun(...parameters: Parameters<typeof runJsonlProcess>): AsyncGenerator<Record<string, unknown>> {
    const run = runJsonlProcess(...parameters)
    runs.push(run)
    return run
  }

  afterEach(() => {
    // Stop what a test started, also when the test failed: first the processes, found by their
    // command line, then the runs (a run that still waits ends once its processes are gone).
    vi.restoreAllMocks()
    killFixtureProcesses()
    for (const run of runs.splice(0)) void run.return(undefined).catch(() => undefined)
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  function nextPidFile(): string {
    sequence += 1
    return join(scratch, `pids-${sequence}.json`)
  }

  function readPids(pidFile: string): FixturePids {
    return JSON.parse(readFileSync(pidFile, 'utf8')) as FixturePids
  }

  /** Ends a run that the pin leaves hanging: without its grandchild the output pipe closes. */
  async function endHungRun(pids: FixturePids, pending: Promise<unknown>): Promise<void> {
    if (isFixtureProcess(pids.grandchild)) {
      try { process.kill(pids.grandchild, 'SIGKILL') } catch { /* already gone */ }
    }
    await settleWithin(pending, STOP_BOUND_MS)
  }

  it('cancel: the run ends within the bound with AGENT_ABORTED and the grandchild no longer runs', async () => {
    const pidFile = nextPidFile()
    const controller = new AbortController()
    const run = startRun({
      command: process.execPath,
      args: ['-e', CHILD_SCRIPT, pidFile, FIXTURE_MARKER],
      signal: controller.signal,
      terminationGraceMs: GRACE_MS,
    })
    const first = await settleWithin(run.next(), START_BOUND_MS)
    expect(first).toMatchObject({ kind: 'value', value: { done: false, value: { type: 'ready' } } })
    const pids = readPids(pidFile)

    controller.abort()
    const pending = run.next()
    const rest = await settleWithin(pending, STOP_BOUND_MS)
    if (rest.kind === 'watchdog') await endHungRun(pids, pending)

    expect(rest.kind, 'the run must end within the bound').toBe('error')
    expect(rest).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
    expect(noLongerRuns(pids.grandchild)).toBe(true)
  }, TEST_TIMEOUT_MS)

  it('time limit: the run ends within the bound with ADAPTER_TIMEOUT and the grandchild no longer runs', async () => {
    const pidFile = nextPidFile()
    // Long enough for two Node processes to start on a loaded host before the limit ends the run.
    const timeoutMs = 6_000
    const run = startRun({
      command: process.execPath,
      args: ['-e', CHILD_SCRIPT, pidFile, FIXTURE_MARKER],
      timeoutMs,
      terminationGraceMs: GRACE_MS,
    })
    const first = await settleWithin(run.next(), START_BOUND_MS)
    expect(first).toMatchObject({ kind: 'value', value: { done: false, value: { type: 'ready' } } })
    const pids = readPids(pidFile)

    const pending = run.next()
    const rest = await settleWithin(pending, timeoutMs + STOP_BOUND_MS)
    if (rest.kind === 'watchdog') await endHungRun(pids, pending)

    expect(rest.kind, 'the run must end within the bound').toBe('error')
    expect(rest).toMatchObject({ kind: 'error', error: { code: 'ADAPTER_TIMEOUT' } })
    expect(noLongerRuns(pids.grandchild)).toBe(true)
  }, TEST_TIMEOUT_MS)

  it('output overflow: the run ends within the bound with the overflow error and the grandchild no longer runs', async () => {
    const pidFile = nextPidFile()
    const run = startRun({
      command: process.execPath,
      args: ['-e', CHILD_SCRIPT, pidFile, FIXTURE_MARKER],
      terminationGraceMs: GRACE_MS,
      limits: { stdoutBytes: 4_096 },
    })
    const first = await settleWithin(run.next(), START_BOUND_MS)
    expect(first).toMatchObject({ kind: 'value', value: { done: false, value: { type: 'ready' } } })
    const pids = readPids(pidFile)

    // Only after the first record was taken: the child now writes more than the bound.
    process.kill(pids.child, 'SIGUSR2')
    const pending = run.next()
    const rest = await settleWithin(pending, STOP_BOUND_MS)
    if (rest.kind === 'watchdog') await endHungRun(pids, pending)

    expect(rest.kind, 'the run must end within the bound').toBe('error')
    expect(rest).toMatchObject({
      kind: 'error',
      error: { code: 'ADAPTER_EXECUTION_FAILED', context: { classification: 'output_overflow' } },
    })
    expect(noLongerRuns(pids.grandchild)).toBe(true)
  }, TEST_TIMEOUT_MS)

  it('native spawn with only a probe injected: the injected probe replaces the default probe and the default signal reaches the real group', async () => {
    const controller = new AbortController()
    let realPid: number | undefined
    let startedPid: number | undefined
    const probe = vi.fn((child: ChildProcess): ProbeAnswer => {
      realPid = child.pid
      return noLongerRuns(child.pid ?? FAKE_PID) ? 'gone' : 'not_proven_gone'
    })
    // Records every signal and lets it through to the operating system.
    const processKill = vi.spyOn(process, 'kill')
    const run = startRun({
      command: process.execPath,
      args: ['-e', "process.stdout.write(JSON.stringify({type:'ready',pid:process.pid})+'\\n');setTimeout(()=>process.exit(0),120000)", FIXTURE_MARKER],
      signal: controller.signal,
      terminationGraceMs: GRACE_MS,
    }, { probeProcessGroup: probe })
    const first = await settleWithin(run.next(), START_BOUND_MS)
    expect(first).toMatchObject({ kind: 'value', value: { done: false, value: { type: 'ready' } } })
    if (first.kind === 'value' && !first.value.done) startedPid = Number(first.value.value['pid'])

    controller.abort()
    const rest = await settleWithin(run.next(), STOP_BOUND_MS)
    const signals = processKill.mock.calls.map(([pid, signal]) => [pid, signal])
    processKill.mockRestore()

    expect(rest).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
    expect(probe).toHaveBeenCalled()
    expect(realPid).toBe(startedPid)
    // The default signal went to the group of the real child, and the default probe (signal 0) never ran.
    expect(signals).toContainEqual([-(startedPid ?? 0), 'SIGTERM'])
    expect(signals.filter(([, signal]) => signal === 0)).toEqual([])
    expect(noLongerRuns(realPid ?? FAKE_PID)).toBe(true)
  }, TEST_TIMEOUT_MS)

  it('a spawn function that appears during the authorization is not used and does not change the mode: the real child gets the verified stop', async () => {
    const controller = new AbortController()
    const lateSpawn = vi.fn()
    const dependencies: ChangingDependencies = {
      beforeSpawn: () => { dependencies.spawn = lateSpawn },
    }
    const processKill = vi.spyOn(process, 'kill')
    const run = startRun({
      command: process.execPath,
      args: ['-e', "process.stdout.write(JSON.stringify({type:'ready',pid:process.pid})+'\\n');setTimeout(()=>process.exit(0),120000)", FIXTURE_MARKER],
      signal: controller.signal,
      terminationGraceMs: GRACE_MS,
    }, dependencies)
    const first = await settleWithin(run.next(), START_BOUND_MS)
    expect(first).toMatchObject({ kind: 'value', value: { done: false, value: { type: 'ready' } } })
    const startedPid = first.kind === 'value' && !first.value.done ? Number(first.value.value['pid']) : 0

    controller.abort()
    const rest = await settleWithin(run.next(), STOP_BOUND_MS)
    const signals = processKill.mock.calls.map(([pid, signal]) => [pid, signal])
    processKill.mockRestore()

    expect(rest).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
    expect(lateSpawn).not.toHaveBeenCalled()
    // The verified stop of a native child: SIGTERM to its group, then the default probe (signal 0) of that group.
    expect(signals).toContainEqual([-startedPid, 'SIGTERM'])
    expect(signals).toContainEqual([-startedPid, 0])
    expect(noLongerRuns(startedPid)).toBe(true)
  }, TEST_TIMEOUT_MS)
})

// ---------------------------------------------------------------------------
// Simulated child: a probe and the signal function are both injected
// ---------------------------------------------------------------------------

describe('stop of a cancelled run, simulated child with an injected probe and signal function', () => {
  let processKill: MockInstance<typeof process.kill>

  beforeEach(() => {
    // A default signal or probe would call process.kill: record it and keep it from the operating system.
    processKill = vi.spyOn(process, 'kill').mockImplementation(() => true)
  })
  afterEach(() => {
    processKill.mockRestore()
  })

  it.each(['abort', 'timeout', 'overflow'] as const)(
    'sends SIGKILL although the child has an exit code and reports a surviving group (%s)',
    async (reason) => {
      const child = createFakeChild()
      const signals: NodeJS.Signals[] = []
      const probe = vi.fn((): ProbeAnswer => 'not_proven_gone')
      const spawn = vi.fn(() => child)
      const controller = new AbortController()
      const run = collect(runJsonlProcess({
        command: 'fake-cli',
        args: [],
        signal: controller.signal,
        terminationGraceMs: SIMULATED_GRACE_MS,
        ...(reason === 'timeout' ? { timeoutMs: 30 } : {}),
        limits: { stdoutBytes: 1_024 },
      }, {
        spawn,
        platform: 'linux',
        killProcessTree: (_child, signal) => {
          signals.push(signal)
          if (signal === 'SIGTERM') child.exitCode = 0
        },
        probeProcessGroup: probe,
      }))
      await vi.waitFor(() => { expect(spawn).toHaveBeenCalledOnce() })
      if (reason === 'abort') controller.abort()
      if (reason === 'overflow') child.stdout.write('x'.repeat(5_000))

      const settled = await settleWithin(run, SIMULATED_BOUND_MS)
      if (settled.kind === 'watchdog') { releaseFakeChild(child); await settleWithin(run, SIMULATED_BOUND_MS) }

      expect(settled.kind, 'the run must end within the bound').toBe('error')
      expect(settled).toMatchObject({
        kind: 'error',
        error: {
          code: 'ADAPTER_EXECUTION_FAILED',
          recoverable: false,
          context: { classification: 'process_group_survived', terminationReason: reason },
        },
      })
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(probe).toHaveBeenCalled()
      expect(processKill).not.toHaveBeenCalled()
    },
    TEST_TIMEOUT_MS,
  )

  it('sends no SIGKILL and no second probe after the first "gone", and keeps the abort error', async () => {
    const child = createFakeChild()
    const signals: NodeJS.Signals[] = []
    const probe = vi.fn((): ProbeAnswer => 'gone')
    const spawn = vi.fn(() => child)
    const controller = new AbortController()
    const run = collect(runJsonlProcess({
      command: 'fake-cli',
      args: [],
      signal: controller.signal,
      terminationGraceMs: SIMULATED_GRACE_MS,
    }, {
      spawn,
      platform: 'linux',
      // The child neither exits nor closes its output on a signal.
      killProcessTree: (_child, signal) => { signals.push(signal) },
      probeProcessGroup: probe,
    }))
    await vi.waitFor(() => { expect(spawn).toHaveBeenCalledOnce() })
    controller.abort()

    const settled = await settleWithin(run, SIMULATED_BOUND_MS)
    if (settled.kind === 'watchdog') { releaseFakeChild(child); await settleWithin(run, SIMULATED_BOUND_MS) }
    // Past both grace times: a late timer would show here.
    await pause(SIMULATED_GRACE_MS * 4)

    expect(settled.kind, 'the run must end within the bound').toBe('error')
    expect(settled).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
    expect(signals).toEqual(['SIGTERM'])
    expect(probe).toHaveBeenCalledTimes(1)
    expect(processKill).not.toHaveBeenCalled()
  }, TEST_TIMEOUT_MS)

  it('an early return after a cancel neither repeats nor interrupts the stop that the cancel started, and waits for its end', async () => {
    const child = createFakeChild()
    const signals: NodeJS.Signals[] = []
    const probe = vi.fn((): ProbeAnswer => 'not_proven_gone')
    const spawn = vi.fn(() => child)
    const controller = new AbortController()
    const run = runJsonlProcess({
      command: 'fake-cli',
      args: [],
      signal: controller.signal,
      terminationGraceMs: SIMULATED_GRACE_MS,
    }, {
      spawn,
      platform: 'linux',
      killProcessTree: (_child, signal) => { signals.push(signal) },
      probeProcessGroup: probe,
    })
    const first = run.next()
    await vi.waitFor(() => { expect(spawn).toHaveBeenCalledOnce() })
    child.stdout.write('{"event":"first"}\n')
    await expect(first).resolves.toMatchObject({ done: false, value: { event: 'first' } })

    controller.abort() // the consumer holds the record: the stop starts while the generator is suspended
    expect(signals).toEqual(['SIGTERM'])
    const probesAtReturn = probe.mock.calls.length
    const ended = await settleWithin(run.return(undefined), SIMULATED_BOUND_MS)
    if (ended.kind === 'watchdog') releaseFakeChild(child)

    // The return ended only with the stop, at its bounded end, and without an error: nothing is cleaned
    // up while the group may still run. The pin sent SIGTERM twice here and never SIGKILL.
    expect(ended).toEqual({ kind: 'value', value: { done: true, value: undefined } })
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(probe.mock.calls.length).toBeGreaterThan(probesAtReturn)
    expect(child.stderr.destroyed).toBe(true)
    const probesAtEnd = probe.mock.calls.length
    await pause(SIMULATED_GRACE_MS * 4)
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(probe.mock.calls.length).toBe(probesAtEnd)
    expect(processKill).not.toHaveBeenCalled()
  }, TEST_TIMEOUT_MS)

  it.each([
    ['in the chunk that the consumer is reading', '{"event":"first"}\n{"event":"second"}\n', ''],
    ['in a chunk that arrives after the cancel', '{"event":"first"}\n', '{"event":"late"}\n'],
  ] as const)(
    'yields no record after the stop started: a record %s is dropped and the run ends with the stop',
    async (_label, before, after) => {
      const child = createFakeChild()
      const signals: NodeJS.Signals[] = []
      // Not proven gone until the test says so: the run cannot end before the late output was read.
      let answer: ProbeAnswer = 'not_proven_gone'
      const probe = vi.fn((): ProbeAnswer => answer)
      const spawn = vi.fn(() => child)
      const controller = new AbortController()
      const run = runJsonlProcess({
        command: 'fake-cli',
        args: [],
        signal: controller.signal,
        terminationGraceMs: 10_000, // far longer than the test: only the probe's answer ends the stop
      }, {
        spawn,
        platform: 'linux',
        killProcessTree: (_child, signal) => { signals.push(signal) },
        probeProcessGroup: probe,
      })
      const first = run.next()
      await vi.waitFor(() => { expect(spawn).toHaveBeenCalledOnce() })
      child.stdout.write(before)
      await expect(first).resolves.toMatchObject({ done: false, value: { event: 'first' } })

      // A stream consumer that looks at the cancel signal on every record would leave on the next one.
      let next: Promise<IteratorResult<Record<string, unknown>>>
      if (after) {
        // The consumer already waits for the next record when the cancel comes; then the CLI prints one more.
        next = run.next()
        await pause(10)
        controller.abort()
        child.stdout.write(after)
      } else {
        // The consumer holds the first record when the cancel comes; the second one is already read.
        controller.abort()
        next = run.next()
      }
      const early = await settleWithin(next, 150)
      answer = 'gone'
      const settled = early.kind === 'watchdog' ? await settleWithin(next, SIMULATED_BOUND_MS) : early
      if (settled.kind === 'watchdog') releaseFakeChild(child)

      expect(early.kind, 'nothing may leave the generator while the group is not proven gone').toBe('watchdog')
      expect(settled).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
      expect(signals).toEqual(['SIGTERM'])
      expect(processKill).not.toHaveBeenCalled()
    },
    TEST_TIMEOUT_MS,
  )

  it.each([
    ['not_proven_gone', { code: 'ADAPTER_EXECUTION_FAILED', context: { classification: 'process_group_survived' } }, ['SIGTERM', 'SIGKILL']],
    ['gone', { code: 'AGENT_ABORTED' }, ['SIGTERM']],
  ] as const)(
    'a stream error after the stop started neither ends the run before the stop nor replaces its error (probe answers %s)',
    async (answer, expectedError, expectedSignals) => {
      const child = createFakeChild()
      const signals: NodeJS.Signals[] = []
      const spawn = vi.fn(() => child)
      const controller = new AbortController()
      const run = collect(runJsonlProcess({
        command: 'fake-cli',
        args: [],
        signal: controller.signal,
        terminationGraceMs: SIMULATED_GRACE_MS,
      }, {
        spawn,
        platform: 'linux',
        killProcessTree: (_child, signal) => {
          signals.push(signal)
          // The output pipe fails while the CLI shuts down.
          if (signal === 'SIGTERM') child.stdout.destroy(new Error('output pipe failed'))
        },
        probeProcessGroup: (): ProbeAnswer => answer,
      }))
      await vi.waitFor(() => { expect(spawn).toHaveBeenCalledOnce() })
      controller.abort()

      const settled = await settleWithin(run, SIMULATED_BOUND_MS)
      if (settled.kind === 'watchdog') { releaseFakeChild(child); await settleWithin(run, SIMULATED_BOUND_MS) }

      expect(settled).toMatchObject({ kind: 'error', error: expectedError })
      expect(signals).toEqual(expectedSignals)
      expect(child.stderr.destroyed, 'the error output is closed on this path too').toBe(true)
      expect(processKill).not.toHaveBeenCalled()
    },
    TEST_TIMEOUT_MS,
  )

  it('does not read output that follows the start of the stop: a line that is no record keeps the cancel error', async () => {
    const child = createFakeChild()
    const signals: NodeJS.Signals[] = []
    let answer: ProbeAnswer = 'not_proven_gone'
    const spawn = vi.fn(() => child)
    const controller = new AbortController()
    const run = collect(runJsonlProcess({
      command: 'fake-cli',
      args: [],
      signal: controller.signal,
      terminationGraceMs: 10_000, // far longer than the test: only the probe's answer ends the stop
      malformedLinePolicy: 'error',
    }, {
      spawn,
      platform: 'linux',
      killProcessTree: (_child, signal) => {
        signals.push(signal)
        // A CLI that prints a line that is no record while it shuts down.
        if (signal === 'SIGTERM') child.stdout.write('shutting down\n')
      },
      probeProcessGroup: (): ProbeAnswer => answer,
    }))
    await vi.waitFor(() => { expect(spawn).toHaveBeenCalledOnce() })
    controller.abort()
    const early = await settleWithin(run, 150) // the line was read by now; at the pin it ended the run
    answer = 'gone'
    const settled = early.kind === 'watchdog' ? await settleWithin(run, SIMULATED_BOUND_MS) : early
    if (settled.kind === 'watchdog') releaseFakeChild(child)

    expect(early.kind, 'the run must not end before the stop').toBe('watchdog')
    expect(settled).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
    expect(signals).toEqual(['SIGTERM'])
    expect(processKill).not.toHaveBeenCalled()
  }, TEST_TIMEOUT_MS)

  it('yields no record whose input responder cancelled the run, and writes no answer during the stop', async () => {
    const child = createFakeChild()
    const signals: NodeJS.Signals[] = []
    let answer: ProbeAnswer = 'not_proven_gone'
    const spawn = vi.fn(() => child)
    const controller = new AbortController()
    const written: string[] = []
    child.stdin.on('data', (chunk: Buffer) => { written.push(chunk.toString('utf8')) })
    const run = runJsonlProcess({
      command: 'fake-cli',
      args: [],
      signal: controller.signal,
      terminationGraceMs: 10_000, // far longer than the test: only the probe's answer ends the stop
      // A listener of the approval request cancels the run before the responder returns its promise.
      stdinResponder: (record) => {
        if (record['event'] === 'ask') controller.abort()
        return Promise.resolve('yes')
      },
    }, {
      spawn,
      platform: 'linux',
      killProcessTree: (_child, signal) => { signals.push(signal) },
      probeProcessGroup: (): ProbeAnswer => answer,
    })
    const next = run.next()
    await vi.waitFor(() => { expect(spawn).toHaveBeenCalledOnce() })
    child.stdout.write('{"event":"ask"}\n')
    const early = await settleWithin(next, 150)
    answer = 'gone'
    const settled = early.kind === 'watchdog' ? await settleWithin(next, SIMULATED_BOUND_MS) : early
    if (settled.kind === 'watchdog') releaseFakeChild(child)

    expect(early.kind, 'nothing may leave the generator while the group is not proven gone').toBe('watchdog')
    expect(settled).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
    expect(signals).toEqual(['SIGTERM'])
    expect(written).toEqual([])
    expect(processKill).not.toHaveBeenCalled()
  }, TEST_TIMEOUT_MS)

  it('ends within the bound when an input responder never settles', async () => {
    const child = createFakeChild()
    const spawn = vi.fn(() => child)
    const controller = new AbortController()
    let releaseResponder: (answer: string | null) => void = () => undefined
    const run = runJsonlProcess({
      command: 'fake-cli',
      args: [],
      signal: controller.signal,
      terminationGraceMs: SIMULATED_GRACE_MS,
      stdinResponder: () => new Promise<string | null>((resolve) => { releaseResponder = resolve }),
    }, {
      spawn,
      platform: 'linux',
      killProcessTree: () => undefined,
      probeProcessGroup: (): ProbeAnswer => 'gone',
    })
    const first = run.next()
    await vi.waitFor(() => { expect(spawn).toHaveBeenCalledOnce() })
    child.stdout.write('{"type":"question"}\n')
    await expect(first).resolves.toMatchObject({ done: false, value: { type: 'question' } })

    const pending = run.next() // the runner now waits for the responder
    controller.abort()
    const settled = await settleWithin(pending, SIMULATED_BOUND_MS)
    if (settled.kind === 'watchdog') {
      releaseResponder(null)
      releaseFakeChild(child)
      await settleWithin(pending, SIMULATED_BOUND_MS)
    }

    expect(settled.kind, 'the run must end within the bound').toBe('error')
    expect(settled).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
    expect(processKill).not.toHaveBeenCalled()
  }, TEST_TIMEOUT_MS)
})

// ---------------------------------------------------------------------------
// What stays as it is
// ---------------------------------------------------------------------------

describe('stop of a run, behaviour that stays as it is', () => {
  it('does not probe a run that ends by itself with exit code 0', async () => {
    const probe = vi.fn((): ProbeAnswer => 'not_proven_gone')
    const records = await collect(runJsonlProcess({
      command: process.execPath,
      args: ['-e', "process.stdout.write(JSON.stringify({type:'ok'})+'\\n')"],
      timeoutMs: 20_000,
    }, { probeProcessGroup: probe }))
    expect(records).toEqual([{ type: 'ok' }])
    expect(probe).not.toHaveBeenCalled()
  }, TEST_TIMEOUT_MS)

  it('does not probe a run that ends by itself with another exit code', async () => {
    const probe = vi.fn((): ProbeAnswer => 'not_proven_gone')
    await expect(collect(runJsonlProcess({
      command: process.execPath,
      args: ['-e', 'process.exit(3)'],
      timeoutMs: 20_000,
    }, { probeProcessGroup: probe }))).rejects.toMatchObject({
      code: 'ADAPTER_EXECUTION_FAILED',
      context: expect.objectContaining({ exitCode: 3 }),
    })
    expect(probe).not.toHaveBeenCalled()
  }, TEST_TIMEOUT_MS)

  it('sends no signal and no probe for a cancel, a time limit or an overflow after a text-mode run ended by itself', async () => {
    // The time limit ends only after the simulated run has ended by itself.
    const LATE_LIMIT_MS = 1_000
    const child = createFakeChild()
    const signals: NodeJS.Signals[] = []
    const probe = vi.fn((): ProbeAnswer => 'not_proven_gone')
    const spawn = vi.fn(() => child)
    const processKill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const controller = new AbortController()
      const run = runJsonlProcess({
        command: 'fake-cli',
        args: [],
        signal: controller.signal,
        stdoutMode: 'text',
        timeoutMs: LATE_LIMIT_MS,
        terminationGraceMs: SIMULATED_GRACE_MS,
        limits: { stderrBytes: 16 },
      }, {
        spawn,
        platform: 'linux',
        killProcessTree: (_child, signal) => { signals.push(signal) },
        probeProcessGroup: probe,
      })
      const first = run.next()
      await vi.waitFor(() => { expect(spawn).toHaveBeenCalledOnce() })
      child.stdout.end('answer\n')
      child.exitCode = 0
      child.emit('close', 0, null)
      await expect(first).resolves.toMatchObject({ done: false, value: { type: 'text_result', content: 'answer' } })

      // The consumer holds the result; the run itself has ended.
      controller.abort()
      child.stderr.write('x'.repeat(64))
      await pause(LATE_LIMIT_MS + SIMULATED_GRACE_MS * 4)

      expect(signals).toEqual([])
      expect(probe).not.toHaveBeenCalled()
      expect(processKill).not.toHaveBeenCalled()
      await expect(run.next()).resolves.toEqual({ done: true, value: undefined })
    } finally {
      processKill.mockRestore()
    }
  }, TEST_TIMEOUT_MS)

  it('does not probe a cancel that comes before a child exists', async () => {
    const probe = vi.fn((): ProbeAnswer => 'not_proven_gone')
    const spawn = vi.fn()
    const controller = new AbortController()
    controller.abort()
    await expect(collect(runJsonlProcess({
      command: 'fake-cli',
      args: [],
      signal: controller.signal,
    }, { spawn, killProcessTree: () => undefined, probeProcessGroup: probe }))).rejects.toMatchObject({
      code: 'AGENT_ABORTED',
    })
    expect(spawn).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
  })

  describe('legacy mode', () => {
    let processKill: MockInstance<typeof process.kill>

    beforeEach(() => {
      processKill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    })
    afterEach(() => {
      processKill.mockRestore()
    })

    /** Cancels a run of a fake child that ignores every signal, waits past the grace time, then lets it close. */
    async function cancelIgnoringChild(
      dependencies: Parameters<typeof runJsonlProcess>[1],
      child: FakeChild,
    ): Promise<Settled<Record<string, unknown>[]>> {
      const spawn = vi.fn(() => child)
      const controller = new AbortController()
      const run = collect(runJsonlProcess({
        command: 'fake-cli',
        args: [],
        signal: controller.signal,
        terminationGraceMs: SIMULATED_GRACE_MS,
      }, { ...dependencies, spawn }))
      await vi.waitFor(() => { expect(spawn).toHaveBeenCalledOnce() })
      controller.abort()
      await pause(SIMULATED_GRACE_MS * 4)
      releaseFakeChild(child)
      return settleWithin(run, SIMULATED_BOUND_MS)
    }

    it('injected spawn and nothing else: SIGTERM, then the SIGKILL of the one timer, through the default signal', async () => {
      const child = createFakeChild()
      const settled = await cancelIgnoringChild({ platform: 'linux' }, child)
      expect(settled).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
      expect(processKill.mock.calls).toEqual([[-FAKE_PID, 'SIGTERM'], [-FAKE_PID, 'SIGKILL']])
    })

    it('an injected spawn that is removed during the authorization is still the one used and still decides the mode', async () => {
      const child = createFakeChild()
      const spawn = vi.fn(() => child)
      const dependencies: ChangingDependencies = {
        platform: 'linux',
        spawn,
        beforeSpawn: () => { dependencies.spawn = undefined },
      }
      const controller = new AbortController()
      const run = collect(runJsonlProcess({
        command: 'fake-cli',
        args: [],
        signal: controller.signal,
        terminationGraceMs: SIMULATED_GRACE_MS,
      }, dependencies))
      await vi.waitFor(() => { expect(spawn).toHaveBeenCalledOnce() })
      controller.abort()
      await pause(SIMULATED_GRACE_MS * 4)
      releaseFakeChild(child)
      const settled = await settleWithin(run, SIMULATED_BOUND_MS)
      expect(settled).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
      // Legacy mode, as for every injected spawn without a probe: the default probe (signal 0) never ran on the fake id.
      expect(processKill.mock.calls).toEqual([[-FAKE_PID, 'SIGTERM'], [-FAKE_PID, 'SIGKILL']])
    })

    it('injected spawn and only a probe: the probe is never called and the signals are those of the pin', async () => {
      const child = createFakeChild()
      const probe = vi.fn((): ProbeAnswer => 'gone')
      const settled = await cancelIgnoringChild({ platform: 'linux', probeProcessGroup: probe }, child)
      expect(settled).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
      expect(probe).not.toHaveBeenCalled()
      expect(processKill.mock.calls).toEqual([[-FAKE_PID, 'SIGTERM'], [-FAKE_PID, 'SIGKILL']])
    })

    it('injected spawn and only the signal function: SIGTERM, then the SIGKILL of the one timer', async () => {
      const child = createFakeChild()
      const signals: NodeJS.Signals[] = []
      const settled = await cancelIgnoringChild({
        platform: 'linux',
        killProcessTree: (_child, signal) => { signals.push(signal) },
      }, child)
      expect(settled).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(processKill).not.toHaveBeenCalled()
    })

    it('platform Windows with probe and signal function injected: the probe is never called and the signals are those of the pin', async () => {
      const child = createFakeChild()
      const signals: NodeJS.Signals[] = []
      const probe = vi.fn((): ProbeAnswer => 'gone')
      const settled = await cancelIgnoringChild({
        platform: 'win32',
        killProcessTree: (_child, signal) => { signals.push(signal) },
        probeProcessGroup: probe,
      }, child)
      expect(settled).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
      expect(probe).not.toHaveBeenCalled()
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(processKill).not.toHaveBeenCalled()
    })

    it('a child that sets an exit code on SIGTERM gets no SIGKILL', async () => {
      const child = createFakeChild()
      const signals: NodeJS.Signals[] = []
      const settled = await cancelIgnoringChild({
        platform: 'linux',
        killProcessTree: (_child, signal) => {
          signals.push(signal)
          child.exitCode = 0
        },
      }, child)
      expect(settled).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
      expect(signals).toEqual(['SIGTERM'])
    })
  })

  describe('the consumer ends the generator early', () => {
    it('a late overflow of the error output after an early return starts no stop operation', async () => {
      const child = createFakeChild()
      const signals: NodeJS.Signals[] = []
      const probe = vi.fn((): ProbeAnswer => 'gone')
      const processKill = vi.spyOn(process, 'kill').mockImplementation(() => true)
      try {
        const run = runJsonlProcess({
          command: 'fake-cli',
          args: [],
          terminationGraceMs: SIMULATED_GRACE_MS,
          limits: { stderrBytes: 16 },
        }, {
          spawn: () => child,
          platform: 'linux',
          killProcessTree: (_child, signal) => { signals.push(signal) },
          probeProcessGroup: probe,
        })
        const first = run.next()
        child.stdout.write('{"event":"first"}\n')
        await expect(first).resolves.toMatchObject({ done: false, value: { event: 'first' } })
        await run.return(undefined)
        expect(signals).toEqual(['SIGTERM'])

        child.stderr.write('x'.repeat(64))
        await vi.waitFor(() => { expect(signals).toEqual(['SIGTERM', 'SIGTERM']) })
        await pause(SIMULATED_GRACE_MS * 4)

        // The steps of the pin: SIGTERM again for the overflow, and the SIGKILL of the one timer.
        expect(signals).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL'])
        expect(probe).not.toHaveBeenCalled()
        expect(processKill).not.toHaveBeenCalled()
      } finally {
        processKill.mockRestore()
      }
    })

    it.each([
      ['with only the signal function injected', false],
      ['with probe and signal function injected', true],
    ] as const)('%s: SIGTERM and the one timer, and no probe', async (_label, withProbe) => {
      const child = createFakeChild()
      const signals: NodeJS.Signals[] = []
      const probe = vi.fn((): ProbeAnswer => 'gone')
      const processKill = vi.spyOn(process, 'kill').mockImplementation(() => true)
      try {
        const run = runJsonlProcess({
          command: 'fake-cli',
          args: [],
          terminationGraceMs: SIMULATED_GRACE_MS,
        }, {
          spawn: () => child,
          platform: 'linux',
          killProcessTree: (_child, signal) => { signals.push(signal) },
          ...(withProbe ? { probeProcessGroup: probe } : {}),
        })
        const first = run.next()
        child.stdout.write('{"event":"first"}\n')
        await expect(first).resolves.toMatchObject({ done: false, value: { event: 'first' } })

        await run.return(undefined)
        expect(signals).toEqual(['SIGTERM'])
        await pause(SIMULATED_GRACE_MS * 4)

        expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
        expect(probe).not.toHaveBeenCalled()
        expect(processKill).not.toHaveBeenCalled()
      } finally {
        processKill.mockRestore()
      }
    })
  })
})
