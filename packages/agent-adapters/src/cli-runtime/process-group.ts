import { readdirSync, readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { ForgeError } from '@dzupagent/core/events'
import type { CliProcessGroupState } from './types.js'

/**
 * Stop of a cancelled CLI run with proof that its process group is gone.
 *
 * Internal to the CLI runtime: the mode decision, the bounded stop operation
 * and the default probe. Nothing here is exported from a barrel.
 */

// ---------------------------------------------------------------------------
// Mode decision
// ---------------------------------------------------------------------------

export type ProcessGroupStopMode = 'legacy' | 'verified-simulated' | 'verified-native'

export interface ProcessGroupStopModeInput {
  readonly platform: NodeJS.Platform
  readonly spawnInjected: boolean
  readonly killInjected: boolean
  readonly probeInjected: boolean
  readonly pid: number | undefined
  /** The child was started as the leader of its own process group. */
  readonly ownGroup: boolean
}

/** Decided once, when the child is started. The first rule that applies wins. */
export function decideProcessGroupStopMode(input: ProcessGroupStopModeInput): ProcessGroupStopMode {
  if (input.platform === 'win32') return 'legacy'
  // Only the injected functions are called: no default signal or probe reaches the operating system.
  if (input.probeInjected && input.killInjected) return 'verified-simulated'
  if (!input.spawnInjected && !input.killInjected && typeof input.pid === 'number' && input.ownGroup) {
    return 'verified-native'
  }
  // An injected spawn without both injections, or only an injected signal function: a fake child
  // carries an invented process id, so no default probe may run against it.
  return 'legacy'
}

// ---------------------------------------------------------------------------
// Default probe
// ---------------------------------------------------------------------------

export interface ProcessTableRow {
  readonly pid: number
  readonly processGroup: number
  /** State letter of the process table; `Z` is an exited process that was not reaped yet. */
  readonly state: string
  readonly threads: number
}

/** The operating-system answers the default probe needs, injectable for tests. */
export interface ProcessGroupProbeSystem {
  readonly platform: NodeJS.Platform
  /** Signal 0 to the group: `null` when the group exists, otherwise the error code. */
  signalGroupZero(processGroup: number): string | null
  /** Every readable row of the process table, or `null` when the table cannot be read. */
  readProcessTable(): readonly ProcessTableRow[] | null
  /** The row of one process, or `null` when it cannot be read. Optional: it only saves table reads. */
  readProcessRow?(pid: number): ProcessTableRow | null
}

/** An exited process that was not reaped yet. With more than one thread, other threads of it still run. */
function isZombie(row: ProcessTableRow): boolean {
  return (row.state === 'Z' || row.state === 'X') && row.threads <= 1
}

/**
 * `gone` when the group does not exist, or when every member is an unreaped
 * (zombie) process, which can neither run nor write. Everything else, also
 * every error and every platform without a readable process table, is
 * `not_proven_gone`.
 *
 * The table is read twice before "only zombies" counts: a reading lists the
 * processes first and reads them one by one, so a member that started while
 * it ran is missing from it and is listed by the next one.
 *
 * A reading of the whole table blocks the caller, so `memory` keeps the
 * members that the last reading found running: while one of them still runs,
 * the next probe of the same stop operation answers from that one row. It
 * only ever shortens the way to `not_proven_gone`.
 */
export function probeProcessGroupWith(
  processGroup: number,
  system: ProcessGroupProbeSystem,
  memory: { running: number[] } = { running: [] },
): CliProcessGroupState {
  const error = system.signalGroupZero(processGroup)
  if (error === 'ESRCH') return 'gone'
  if (error !== null) return 'not_proven_gone'
  if (system.platform !== 'linux') return 'not_proven_gone'
  // A member that still runs settles it without a reading of the whole table: the group leader, or a
  // member that the last reading found running. A row of another group is a reused process id.
  const runs = (pid: number): boolean => {
    const member = system.readProcessRow?.(pid)
    return member != null && member.processGroup === processGroup && !isZombie(member)
  }
  if (runs(processGroup) || memory.running.some(runs)) return 'not_proven_gone'
  const onlyZombies = (): boolean => {
    const table = system.readProcessTable()
    if (table === null) return false
    const members = table.filter((row) => row.processGroup === processGroup)
    memory.running = members.filter((row) => !isZombie(row)).map((row) => row.pid)
    // The group exists but no member is visible: nothing is proven.
    return members.length > 0 && members.every(isZombie)
  }
  return onlyZombies() && onlyZombies() ? 'gone' : 'not_proven_gone'
}

/** Parses one `/proc/<pid>/stat` line. The command name may contain spaces and parentheses. */
export function parseProcessStat(text: string): ProcessTableRow | null {
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  if (open < 0 || close < open) return null
  const pid = Number(text.slice(0, open).trim())
  // After the command name: state, parent, process group, ..., and the thread count as the 18th field.
  const fields = text.slice(close + 1).trim().split(/\s+/)
  const state = fields[0]
  const processGroup = Number(fields[2])
  const threads = Number(fields[17])
  if (!state || !Number.isInteger(pid) || !Number.isInteger(processGroup) || !Number.isInteger(threads)) return null
  return { pid, processGroup, state, threads }
}

function readLinuxProcessRow(pid: number): ProcessTableRow | null {
  try {
    return parseProcessStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))
  } catch {
    return null
  }
}

function readLinuxProcessTable(): readonly ProcessTableRow[] | null {
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return null
  }
  const rows: ProcessTableRow[] = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    let text: string
    try {
      text = readFileSync(`/proc/${entry}/stat`, 'utf8')
    } catch (error) {
      // A process that ended between the listing and the read is no longer a member of anything.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ESRCH') continue
      return null
    }
    const row = parseProcessStat(text)
    if (row === null) return null
    rows.push(row)
  }
  return rows
}

/**
 * The default probe of verified native mode. `pid` is the process group id of the child; `memory`
 * belongs to one stop operation (see `probeProcessGroupWith`).
 */
export function defaultProbeProcessGroup(
  pid: number | undefined,
  platform: NodeJS.Platform,
  memory?: { running: number[] },
): CliProcessGroupState {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1) return 'not_proven_gone'
  return probeProcessGroupWith(pid, {
    platform,
    signalGroupZero(processGroup) {
      try {
        process.kill(-processGroup, 0)
        return null
      } catch (error) {
        return (error as NodeJS.ErrnoException).code ?? 'UNKNOWN'
      }
    },
    readProcessTable: readLinuxProcessTable,
    readProcessRow: readLinuxProcessRow,
  }, memory)
}

// ---------------------------------------------------------------------------
// Bounded stop operation
// ---------------------------------------------------------------------------

const FIRST_POLL_MS = 5
const MAX_POLL_MS = 250
/**
 * How far a probe may pass the deadline of its grace time when its timer fired late. Half a poll
 * interval for each of the two grace times: together the poll interval that the bound allows.
 */
const LATE_PROBE_SLACK_MS = MAX_POLL_MS / 2
/** SIGKILL cannot be handled, so the second grace time needs no more than this. */
const MAX_KILL_GRACE_MS = 2_000
/** The operating system still needs time to end a killed process, more of it on a busy host. */
const MIN_KILL_GRACE_MS = 1_000

/** The second grace time: the first one, held between the two bounds above. */
export function killGraceMs(graceMs: number): number {
  const grace = Number.isFinite(graceMs) && graceMs >= 1 ? graceMs : 1
  return Math.min(Math.max(grace, MIN_KILL_GRACE_MS), MAX_KILL_GRACE_MS)
}

export type ProcessGroupStopOutcome = 'gone' | 'survived'

/** The error of a run whose process group is not proven gone after the stop operation. */
export function groupSurvivedError(command: string, reason: 'abort' | 'timeout' | 'overflow'): ForgeError {
  return new ForgeError({
    code: 'ADAPTER_EXECUTION_FAILED',
    message: `Process '${command}' was stopped (${reason}) but its process group is not proven gone`,
    recoverable: false,
    context: { command, classification: 'process_group_survived', terminationReason: reason },
  })
}

/** What a wait resolves to when the stop operation finished before it. */
export const STOP_FINISHED: unique symbol = Symbol('process-group-stop-finished')

export interface ProcessGroupStopOptions {
  readonly graceMs: number
  /** Sends the signal to the process group. */
  readonly signal: (signal: NodeJS.Signals) => void
  readonly probe: () => CliProcessGroupState
  readonly setTimer: typeof setTimeout
  /** A monotonic clock in milliseconds. Default: `performance.now`. */
  readonly now?: () => number
}

/** A source of output that can be closed from outside, as a readable stream can. */
type DestroyableSource<T> = AsyncIterable<T> & { destroy(): unknown }

export interface ProcessGroupStop {
  readonly started: boolean
  /** Starts the one stop operation. Later calls do nothing. */
  start(): void
  /** Settles when the stop operation has finished. Never rejects; stays pending while it was not started. */
  readonly finished: Promise<ProcessGroupStopOutcome>
  /** The value of `pending`, or `STOP_FINISHED` when the stop operation finishes first. */
  race<T>(pending: T | PromiseLike<T>): Promise<T | typeof STOP_FINISHED>
  /** Iterates `source` and abandons it, closing it, once the stop operation has finished. */
  abandonable<T>(source: DestroyableSource<T>): AsyncIterable<T>
}

/**
 * One bounded stop of a process group: SIGTERM, probes during the grace time,
 * SIGKILL at its end if the group is not proven gone, probes during a second
 * grace time. `gone` is final: after it no signal and no probe follows, which
 * bounds the case where the id is given to a new process later.
 *
 * Each grace time is a deadline on a monotonic clock, so the time that the
 * probes themselves take, and a timer that fires late, count toward it. The
 * delays between probes start short, so that a group that ends at once is
 * seen at once, and double up to the poll interval. The operation remembers
 * its longest probe and starts a probe only when that time still fits before
 * the deadline; the last probe of a grace time is placed so that it ends on
 * the deadline. The same is checked again when the timer of a probe fires:
 * a timer that fired so late that the probe would pass the deadline by more
 * than half a poll interval runs no probe, and the grace time runs to its
 * end. There is at least one probe per grace time (its first probe always
 * runs), and SIGKILL is never sent before the end of the first one.
 *
 * So the whole operation takes the two grace times plus at most the poll
 * interval, as long as no probe takes longer than every probe before it (a
 * probe is synchronous and is not interrupted; the first probe has no
 * earlier one) and the timers that carry no probe fire on time.
 *
 * Remaining risk: a group id is protected only while a member of the group
 * lives. If the whole group ended and a new group leader got the same id,
 * inside the grace times or before a stop that starts after the direct child
 * was reaped, the signals reach that group. The operating system gives no way
 * to tell the two apart by id.
 *
 * The timers are not unreferenced: a caller awaits `finished`, and nothing
 * else may keep the event loop alive once the child's pipes are closed.
 */
export function createProcessGroupStop(options: ProcessGroupStopOptions): ProcessGroupStop {
  let started = false
  let outcome: ProcessGroupStopOutcome | undefined
  const waiters = new Set<() => void>()
  let resolveFinished: (value: ProcessGroupStopOutcome) => void = () => undefined
  const finished = new Promise<ProcessGroupStopOutcome>((resolve) => { resolveFinished = resolve })

  const finish = (value: ProcessGroupStopOutcome): void => {
    if (outcome !== undefined) return
    outcome = value
    resolveFinished(value)
    for (const wake of [...waiters]) wake()
    waiters.clear()
  }
  const now = options.now ?? ((): number => performance.now())
  /** The longest probe of this operation so far. */
  let probeCost = 0
  const provenGone = (): boolean => {
    const startedAt = now()
    try {
      return options.probe() === 'gone'
    } catch {
      return false
    } finally {
      probeCost = Math.max(probeCost, now() - startedAt)
    }
  }
  const send = (signal: NodeJS.Signals): void => {
    try {
      options.signal(signal)
    } catch {
      // The probe decides, not the result of the signal.
    }
  }
  /** Probes after each delay; `exhausted` runs when the last probe did not prove the group gone. */
  /** Probes until the deadline of one grace time; `exhausted` runs at the deadline when the group is not proven gone. */
  const pollUntil = (graceMs: number, exhausted: () => void): void => {
    const deadline = now() + (Number.isFinite(graceMs) && graceMs >= 1 ? graceMs : 1)
    let step = FIRST_POLL_MS
    let probed = false
    /** No further probe fits: the grace time still runs to its end. */
    const waitOut = (): void => {
      const rest = deadline - now()
      if (rest > 0) options.setTimer(exhausted, Math.ceil(rest))
      else exhausted()
    }
    const next = (): void => {
      // The wait that is left when the next probe, as long as the longest one so far, is to end by the deadline.
      const room = deadline - probeCost - now()
      if (probed && room < 0) {
        waitOut()
        return
      }
      // When no probe would fit after this one, it is the last: it waits so that it ends on the deadline.
      const delay = room - step - probeCost < 0 ? room : step
      step = Math.min(step * 2, MAX_POLL_MS)
      options.setTimer(() => {
        // The timer may have fired late: the probe must still fit, up to the slack.
        if (probed && now() + probeCost > deadline + LATE_PROBE_SLACK_MS) {
          waitOut()
          return
        }
        probed = true
        if (provenGone()) finish('gone')
        else if (now() >= deadline) exhausted()
        else next()
      }, Math.max(1, Math.ceil(delay)))
    }
    next()
  }

  const race = <T>(pending: T | PromiseLike<T>): Promise<T | typeof STOP_FINISHED> => {
    if (outcome !== undefined) return Promise.resolve(STOP_FINISHED)
    return new Promise<T | typeof STOP_FINISHED>((resolve, reject) => {
      const wake = (): void => resolve(STOP_FINISHED)
      waiters.add(wake)
      Promise.resolve(pending).then(
        (value) => { waiters.delete(wake); resolve(value) },
        (error: unknown) => { waiters.delete(wake); reject(error) },
      )
    })
  }

  return {
    get started() {
      return started
    },
    finished,
    start() {
      if (started) return
      started = true
      send('SIGTERM')
      pollUntil(options.graceMs, () => {
        // Whether or not the direct child has an exit code.
        send('SIGKILL')
        pollUntil(killGraceMs(options.graceMs), () => finish('survived'))
      })
    },
    race,
    abandonable<T>(source: DestroyableSource<T>): AsyncIterable<T> {
      return {
        [Symbol.asyncIterator](): AsyncIterator<T> {
          const inner = source[Symbol.asyncIterator]()
          let ended = false
          const end = (): IteratorResult<T> => {
            if (!ended) {
              ended = true
              source.destroy()
            }
            return { done: true, value: undefined }
          }
          return {
            async next(): Promise<IteratorResult<T>> {
              if (ended) return { done: true, value: undefined }
              const pending = inner.next()
              const result = await race(pending)
              if (result === STOP_FINISHED) {
                // The abandoned read ends with the close of the source; its result is not needed.
                pending.then(undefined, () => undefined)
                return end()
              }
              if (result.done) ended = true
              return result
            },
            async return(): Promise<IteratorResult<T>> {
              return end()
            },
          }
        },
      }
    },
  }
}
