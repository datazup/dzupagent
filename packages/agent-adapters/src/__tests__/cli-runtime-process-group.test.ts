import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

const GRACE_MS = 150
const SIMULATED_GRACE_MS = 20
/** Upper bound of a stop: two grace times plus slack for a loaded host. */
const STOP_BOUND_MS = 2 * GRACE_MS + 4_000
const SIMULATED_BOUND_MS = 2 * SIMULATED_GRACE_MS + 2_000
const START_BOUND_MS = 15_000
const TEST_TIMEOUT_MS = 40_000
/** Above every operating-system process id limit: a signal to it can only answer "no such process". */
const FAKE_PID = 2_000_000_000
const FIXTURE_MARKER = 'dza-process-group-stop-fixture'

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

// ---------------------------------------------------------------------------
// Real processes: a child that exits on SIGTERM and a grandchild that ignores it
// ---------------------------------------------------------------------------

const GRANDCHILD_SCRIPT = "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);process.send('ready')"
/**
 * argv[1] is the file that receives the process ids, argv[2] the mode.
 * The grandchild inherits the child's output pipes and stays in its process group.
 */
const CHILD_SCRIPT = [
  "const {spawn}=require('node:child_process')",
  "const fs=require('node:fs')",
  `const gc=spawn(process.execPath,['-e',${JSON.stringify(GRANDCHILD_SCRIPT)},${JSON.stringify(FIXTURE_MARKER)}],{stdio:['ignore','inherit','inherit','ipc']})`,
  "process.on('SIGTERM',()=>process.exit(0))",
  "gc.on('message',()=>{",
  "fs.writeFileSync(process.argv[1],JSON.stringify({child:process.pid,grandchild:gc.pid}))",
  "process.stdout.write(JSON.stringify({type:'ready'})+'\\n')",
  "if(process.argv[2]==='flood')setTimeout(()=>process.stdout.write('x'.repeat(200000)+'\\n'),50)",
  '})',
  'setInterval(()=>{},1000)',
].join(';')

interface FixturePids {
  readonly child: number
  readonly grandchild: number
}

/** `gone`, or the state letter of the process table (`Z` is an unreaped process). */
function processState(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] ?? 'unknown'
  } catch {
    return 'gone'
  }
}

function noLongerRuns(pid: number): boolean {
  const state = processState(pid)
  return state === 'gone' || state === 'Z' || state === 'X'
}

function isFixtureProcess(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(FIXTURE_MARKER)
  } catch {
    return false
  }
}

const linuxOnly = process.platform === 'linux'

describe.skipIf(!linuxOnly)('stop of a cancelled run, real processes (Linux only: the cases read the process table)', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'process-group-stop-'))
  const started: FixturePids[] = []
  let sequence = 0

  afterEach(() => {
    // Stop what a test started, also when the test failed.
    for (const pids of started.splice(0)) {
      if (isFixtureProcess(pids.grandchild)) {
        try { process.kill(pids.grandchild, 'SIGKILL') } catch { /* already gone */ }
      }
    }
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  function nextPidFile(): string {
    sequence += 1
    return join(scratch, `pids-${sequence}.json`)
  }

  function recordPids(pidFile: string): FixturePids {
    const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as FixturePids
    started.push(pids)
    return pids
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
    const run = runJsonlProcess({
      command: process.execPath,
      args: ['-e', CHILD_SCRIPT, pidFile, 'idle'],
      signal: controller.signal,
      terminationGraceMs: GRACE_MS,
    })
    const first = await settleWithin(run.next(), START_BOUND_MS)
    expect(first).toMatchObject({ kind: 'value', value: { done: false, value: { type: 'ready' } } })
    const pids = recordPids(pidFile)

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
    const timeoutMs = 3_000
    const run = runJsonlProcess({
      command: process.execPath,
      args: ['-e', CHILD_SCRIPT, pidFile, 'idle'],
      timeoutMs,
      terminationGraceMs: GRACE_MS,
    })
    const first = await settleWithin(run.next(), START_BOUND_MS)
    expect(first).toMatchObject({ kind: 'value', value: { done: false, value: { type: 'ready' } } })
    const pids = recordPids(pidFile)

    const pending = run.next()
    const rest = await settleWithin(pending, timeoutMs + STOP_BOUND_MS)
    if (rest.kind === 'watchdog') await endHungRun(pids, pending)

    expect(rest.kind, 'the run must end within the bound').toBe('error')
    expect(rest).toMatchObject({ kind: 'error', error: { code: 'ADAPTER_TIMEOUT' } })
    expect(noLongerRuns(pids.grandchild)).toBe(true)
  }, TEST_TIMEOUT_MS)

  it('output overflow: the run ends within the bound with the overflow error and the grandchild no longer runs', async () => {
    const pidFile = nextPidFile()
    const run = runJsonlProcess({
      command: process.execPath,
      args: ['-e', CHILD_SCRIPT, pidFile, 'flood'],
      terminationGraceMs: GRACE_MS,
      limits: { stdoutBytes: 4_096 },
    })
    const first = await settleWithin(run.next(), START_BOUND_MS)
    expect(first).toMatchObject({ kind: 'value', value: { done: false, value: { type: 'ready' } } })
    const pids = recordPids(pidFile)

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
      try {
        process.kill(child.pid ?? FAKE_PID, 0)
        return 'not_proven_gone'
      } catch {
        return 'gone'
      }
    })
    const run = runJsonlProcess({
      command: process.execPath,
      args: ['-e', "process.stdout.write(JSON.stringify({type:'ready',pid:process.pid})+'\\n');setInterval(()=>{},1000)", FIXTURE_MARKER],
      signal: controller.signal,
      terminationGraceMs: GRACE_MS,
    }, { probeProcessGroup: probe })
    const first = await settleWithin(run.next(), START_BOUND_MS)
    expect(first).toMatchObject({ kind: 'value', value: { done: false, value: { type: 'ready' } } })
    if (first.kind === 'value' && !first.value.done) startedPid = Number(first.value.value['pid'])
    // Stopped in cleanup also when the test fails: afterEach ends every recorded fixture process.
    if (startedPid) started.push({ child: startedPid, grandchild: startedPid })

    controller.abort()
    const rest = await settleWithin(run.next(), STOP_BOUND_MS)

    expect(rest).toMatchObject({ kind: 'error', error: { code: 'AGENT_ABORTED' } })
    expect(probe).toHaveBeenCalled()
    expect(realPid).toBe(startedPid)
    // The child has no SIGTERM handler: only the default group signal can have ended it.
    expect(processState(realPid ?? FAKE_PID)).toBe('gone')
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

  it('an early return after a cancel neither repeats nor interrupts the stop that the cancel started', async () => {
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
    await run.return(undefined)
    expect(signals).toEqual(['SIGTERM'])
    await pause(SIMULATED_GRACE_MS * 4)

    // The stop went on to its bounded end. The pin sent SIGTERM twice here and never SIGKILL.
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(probe).toHaveBeenCalled()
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
