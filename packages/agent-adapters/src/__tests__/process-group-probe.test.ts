import { describe, expect, it, vi } from 'vitest'

import {
  createProcessGroupStop,
  decideProcessGroupStopMode,
  defaultProbeProcessGroup,
  killGraceMs,
  parseProcessStat,
  pollDelays,
  probeProcessGroupWith,
  STOP_FINISHED,
  type ProcessGroupProbeSystem,
  type ProcessTableRow,
} from '../cli-runtime/process-group.js'
import type { CliProcessGroupState } from '../cli-runtime/types.js'

const GROUP = 4_242

function system(
  signalError: string | null,
  table: readonly ProcessTableRow[] | null,
  platform: NodeJS.Platform = 'linux',
): ProcessGroupProbeSystem & { readonly tableReads: () => number } {
  let reads = 0
  return {
    platform,
    signalGroupZero: () => signalError,
    readProcessTable: () => {
      reads += 1
      return table
    },
    tableReads: () => reads,
  }
}

function row(pid: number, processGroup: number, state: string, threads = 1): ProcessTableRow {
  return { pid, processGroup, state, threads }
}

describe('default process-group probe over injected answers', () => {
  it('answers gone when the group does not exist (ESRCH), without reading the process table', () => {
    const answers = system('ESRCH', [row(GROUP, GROUP, 'S')])
    expect(probeProcessGroupWith(GROUP, answers)).toBe('gone')
    expect(answers.tableReads()).toBe(0)
  })

  it('answers not proven gone when the signal is not permitted (EPERM)', () => {
    expect(probeProcessGroupWith(GROUP, system('EPERM', []))).toBe('not_proven_gone')
  })

  it('answers not proven gone on any other signal error', () => {
    expect(probeProcessGroupWith(GROUP, system('EINVAL', []))).toBe('not_proven_gone')
  })

  it('answers not proven gone when the group has a running member', () => {
    const table = [row(GROUP, GROUP, 'Z'), row(GROUP + 1, GROUP, 'S'), row(7, 7, 'R')]
    expect(probeProcessGroupWith(GROUP, system(null, table))).toBe('not_proven_gone')
  })

  it('answers gone when every member of the group is an unreaped process, after two readings of the table', () => {
    const table = [row(GROUP, GROUP, 'Z'), row(GROUP + 1, GROUP, 'Z'), row(7, 7, 'R')]
    const answers = system(null, table)
    expect(probeProcessGroupWith(GROUP, answers)).toBe('gone')
    expect(answers.tableReads()).toBe(2)
  })

  it('answers not proven gone when the second reading lists a running member that the first one missed', () => {
    const readings = [
      [row(GROUP, GROUP, 'Z')],
      [row(GROUP, GROUP, 'Z'), row(GROUP + 1, GROUP, 'S')],
    ]
    let reads = 0
    const answers: ProcessGroupProbeSystem = {
      platform: 'linux',
      signalGroupZero: () => null,
      readProcessTable: () => readings[reads++] ?? null,
    }
    expect(probeProcessGroupWith(GROUP, answers)).toBe('not_proven_gone')
    expect(reads).toBe(2)
  })

  it('answers not proven gone without a reading of the table when the group leader still runs', () => {
    const answers = system(null, [row(GROUP, GROUP, 'Z')])
    const readProcessRow = vi.fn(() => row(GROUP, GROUP, 'S'))
    expect(probeProcessGroupWith(GROUP, { ...answers, readProcessRow })).toBe('not_proven_gone')
    expect(readProcessRow).toHaveBeenCalledWith(GROUP)
    expect(answers.tableReads()).toBe(0)
  })

  it.each([
    ['is an unreaped process', row(GROUP, GROUP, 'Z')],
    ['cannot be read', null],
    ['has left the group', row(GROUP, GROUP + 9, 'S')],
  ] as const)('reads the table when the group leader %s', (_label, leader) => {
    const answers = system(null, [row(GROUP, GROUP, 'Z'), row(GROUP + 1, GROUP, 'S')])
    expect(probeProcessGroupWith(GROUP, { ...answers, readProcessRow: () => leader })).toBe('not_proven_gone')
    expect(answers.tableReads()).toBe(1)
  })

  describe('members remembered between the probes of one stop operation', () => {
    const MEMBER = GROUP + 1
    /** The leader is an unreaped process; one member ignores SIGTERM. */
    const table = [row(GROUP, GROUP, 'Z'), row(MEMBER, GROUP, 'S'), row(7, 7, 'R')]
    const rows = (member: ProcessTableRow | null) => (pid: number) => (pid === GROUP ? row(GROUP, GROUP, 'Z') : member)

    it('answers from the row of a member that the last reading found running, without a new reading', () => {
      const answers = system(null, table)
      const memory = { running: [] as number[] }
      const readProcessRow = vi.fn(rows(row(MEMBER, GROUP, 'S')))
      expect(probeProcessGroupWith(GROUP, { ...answers, readProcessRow }, memory)).toBe('not_proven_gone')
      expect(answers.tableReads()).toBe(1)
      expect(memory.running).toEqual([MEMBER])

      for (let poll = 0; poll < 5; poll += 1) {
        expect(probeProcessGroupWith(GROUP, { ...answers, readProcessRow }, memory)).toBe('not_proven_gone')
      }
      expect(answers.tableReads()).toBe(1)
      expect(readProcessRow).toHaveBeenCalledWith(MEMBER)
    })

    it.each([
      ['is an unreaped process now', row(MEMBER, GROUP, 'Z')],
      ['cannot be read any more', null],
      ['is a process of another group now', row(MEMBER, MEMBER, 'S')],
    ] as const)('reads the table twice again when the remembered member %s', (_label, member) => {
      const memory = { running: [MEMBER] }
      const after = system(null, [row(GROUP, GROUP, 'Z'), row(MEMBER, GROUP, 'Z')])
      expect(probeProcessGroupWith(GROUP, { ...after, readProcessRow: rows(member) }, memory)).toBe('gone')
      expect(after.tableReads()).toBe(2)
      expect(memory.running).toEqual([])
    })

    it('keeps no memory between calls without one, and none of a table that cannot be read', () => {
      const answers = system(null, table)
      expect(probeProcessGroupWith(GROUP, answers)).toBe('not_proven_gone')
      expect(probeProcessGroupWith(GROUP, answers)).toBe('not_proven_gone')
      expect(answers.tableReads()).toBe(2)

      const memory = { running: [MEMBER] }
      expect(probeProcessGroupWith(GROUP, system(null, null), memory)).toBe('not_proven_gone')
      expect(memory.running).toEqual([MEMBER])
    })
  })

  it('answers not proven gone for an unreaped first thread while other threads run', () => {
    expect(probeProcessGroupWith(GROUP, system(null, [row(GROUP, GROUP, 'Z', 3)]))).toBe('not_proven_gone')
  })

  it('answers not proven gone when the process table cannot be read', () => {
    expect(probeProcessGroupWith(GROUP, system(null, null))).toBe('not_proven_gone')
  })

  it('answers not proven gone when the group exists and no member is visible', () => {
    expect(probeProcessGroupWith(GROUP, system(null, [row(7, 7, 'R')]))).toBe('not_proven_gone')
  })

  it('answers not proven gone on a platform without a process table to read', () => {
    const answers = system(null, [row(GROUP, GROUP, 'Z')], 'darwin')
    expect(probeProcessGroupWith(GROUP, answers)).toBe('not_proven_gone')
    expect(answers.tableReads()).toBe(0)
  })

  it('never probes an invalid process id', () => {
    const processKill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      expect(defaultProbeProcessGroup(undefined, 'linux')).toBe('not_proven_gone')
      expect(defaultProbeProcessGroup(0, 'linux')).toBe('not_proven_gone')
      expect(defaultProbeProcessGroup(1, 'linux')).toBe('not_proven_gone')
      expect(defaultProbeProcessGroup(-5, 'linux')).toBe('not_proven_gone')
      expect(processKill).not.toHaveBeenCalled()
    } finally {
      processKill.mockRestore()
    }
  })

  it('asks the operating system with signal 0 to the group and maps "no such process" to gone', () => {
    const processKill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
    })
    try {
      expect(defaultProbeProcessGroup(GROUP, 'linux')).toBe('gone')
      expect(processKill.mock.calls).toEqual([[-GROUP, 0]])
    } finally {
      processKill.mockRestore()
    }
  })
})

describe('process table line', () => {
  it('reads state, process group and thread count', () => {
    const line = '4243 (node) S 4242 4242 4000 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 11 0 12345 1000 200 18446744073709551615'
    expect(parseProcessStat(line)).toEqual({ pid: 4243, processGroup: 4242, state: 'S', threads: 11 })
  })

  it('reads a command name with spaces and parentheses', () => {
    const line = '77 (a (b) c) d) Z 1 4242 4000 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 12345 0 0 18446744073709551615'
    expect(parseProcessStat(line)).toEqual({ pid: 77, processGroup: 4242, state: 'Z', threads: 1 })
  })

  it('answers null for a line it cannot read', () => {
    expect(parseProcessStat('')).toBeNull()
    expect(parseProcessStat('12 (node) S 1')).toBeNull()
  })
})

describe('stop mode decision', () => {
  const native = { platform: 'linux' as NodeJS.Platform, spawnInjected: false, killInjected: false, probeInjected: false, pid: 100, ownGroup: true }

  it('rule 1: Windows is legacy whatever is injected', () => {
    expect(decideProcessGroupStopMode({ ...native, platform: 'win32' })).toBe('legacy')
    expect(decideProcessGroupStopMode({ ...native, platform: 'win32', spawnInjected: true, killInjected: true, probeInjected: true })).toBe('legacy')
  })

  it('rule 2: a probe and the signal function both injected is verified, simulated', () => {
    expect(decideProcessGroupStopMode({ ...native, spawnInjected: true, killInjected: true, probeInjected: true, pid: undefined })).toBe('verified-simulated')
    expect(decideProcessGroupStopMode({ ...native, killInjected: true, probeInjected: true })).toBe('verified-simulated')
  })

  it('rule 3: a native spawn in its own group with a numeric process id is verified, native', () => {
    expect(decideProcessGroupStopMode(native)).toBe('verified-native')
    expect(decideProcessGroupStopMode({ ...native, probeInjected: true })).toBe('verified-native')
    expect(decideProcessGroupStopMode({ ...native, platform: 'darwin' })).toBe('verified-native')
  })

  it('rule 4: everything else is legacy', () => {
    expect(decideProcessGroupStopMode({ ...native, spawnInjected: true })).toBe('legacy')
    expect(decideProcessGroupStopMode({ ...native, spawnInjected: true, probeInjected: true })).toBe('legacy')
    expect(decideProcessGroupStopMode({ ...native, spawnInjected: true, killInjected: true })).toBe('legacy')
    expect(decideProcessGroupStopMode({ ...native, killInjected: true })).toBe('legacy')
    expect(decideProcessGroupStopMode({ ...native, pid: undefined })).toBe('legacy')
    expect(decideProcessGroupStopMode({ ...native, ownGroup: false })).toBe('legacy')
  })
})

describe('probe schedule', () => {
  it('produces the delays one by one, so a very long grace time is not laid out in advance', () => {
    const delays = pollDelays(Number.MAX_SAFE_INTEGER)
    expect([delays.next().value, delays.next().value, delays.next().value]).toEqual([5, 10, 20])
  })

  it.each([1, 20, 150, 5_000, 60_000])('the delays of a grace time of %d ms add up to it and start short', (graceMs) => {
    const delays = [...pollDelays(graceMs)]
    expect(delays.reduce((sum, delay) => sum + delay, 0)).toBe(graceMs)
    expect(delays[0]).toBeLessThanOrEqual(5)
    expect(Math.max(...delays)).toBeLessThanOrEqual(250)
  })

  it.each([0, -3, Number.NaN, Number.POSITIVE_INFINITY])('a grace time of %d still gives one probe', (graceMs) => {
    expect([...pollDelays(graceMs)]).toEqual([1])
  })

  it('the second grace time is the first one, held between one and two seconds', () => {
    // A killed process still needs time to end: a short first grace time does not shorten the second.
    expect(killGraceMs(20)).toBe(1_000)
    expect(killGraceMs(150)).toBe(1_000)
    expect(killGraceMs(1_500)).toBe(1_500)
    expect(killGraceMs(5_000)).toBe(2_000)
    expect(killGraceMs(Number.NaN)).toBe(1_000)
  })
})

describe('bounded stop operation', () => {
  /** A timer that records the delays and runs the callbacks in order when asked. */
  function manualTimers(): { setTimer: typeof setTimeout; delays: number[]; runAll: () => void } {
    const queue: Array<() => void> = []
    const delays: number[] = []
    const setTimer = ((callback: () => void, delay?: number) => {
      delays.push(delay ?? 0)
      queue.push(callback)
      return 0 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    return {
      setTimer,
      delays,
      runAll: () => {
        while (queue.length > 0) queue.shift()?.()
      },
    }
  }

  function operation(answers: CliProcessGroupState[], graceMs = 20) {
    const timers = manualTimers()
    const signals: NodeJS.Signals[] = []
    const probe = vi.fn((): CliProcessGroupState => answers.shift() ?? 'not_proven_gone')
    const stop = createProcessGroupStop({
      graceMs,
      setTimer: timers.setTimer,
      signal: (signal) => { signals.push(signal) },
      probe,
    })
    return { stop, timers, signals, probe }
  }

  it('stays pending and silent until it is started', async () => {
    const { stop, signals, probe, timers } = operation([])
    expect(stop.started).toBe(false)
    await expect(stop.race(Promise.resolve('value'))).resolves.toBe('value')
    expect(signals).toEqual([])
    expect(probe).not.toHaveBeenCalled()
    expect(timers.delays).toEqual([])
  })

  it('ends with gone at the first proof and sends nothing afterwards', async () => {
    const { stop, timers, signals, probe } = operation(['not_proven_gone', 'gone'])
    stop.start()
    stop.start()
    timers.runAll()
    await expect(stop.finished).resolves.toBe('gone')
    expect(signals).toEqual(['SIGTERM'])
    expect(probe).toHaveBeenCalledTimes(2)
    expect(stop.started).toBe(true)
  })

  it('sends SIGKILL at the end of the grace time and ends with gone in the second grace time', async () => {
    const { stop, timers, signals, probe } = operation(['not_proven_gone', 'not_proven_gone', 'not_proven_gone', 'gone'])
    stop.start()
    timers.runAll()
    await expect(stop.finished).resolves.toBe('gone')
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(probe).toHaveBeenCalledTimes(4)
  })

  it('ends with survived after both grace times, bounded by their sum', async () => {
    const { stop, timers, signals, probe } = operation([])
    stop.start()
    timers.runAll()
    await expect(stop.finished).resolves.toBe('survived')
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    // 20 ms of first grace time and the floor of the second one.
    expect(timers.delays.reduce((sum, delay) => sum + delay, 0)).toBe(20 + killGraceMs(20))
    expect(probe).toHaveBeenCalledTimes(timers.delays.length)
  })

  it('sends SIGTERM before the first probe', async () => {
    const order: string[] = []
    const timers = manualTimers()
    const stop = createProcessGroupStop({
      graceMs: 20,
      setTimer: timers.setTimer,
      signal: (signal) => { order.push(signal) },
      probe: () => {
        order.push('probe')
        return 'gone'
      },
    })
    stop.start()
    timers.runAll()
    await expect(stop.finished).resolves.toBe('gone')
    expect(order).toEqual(['SIGTERM', 'probe'])
  })

  it('treats a probe that throws as not proven gone and a signal that throws as sent', async () => {
    const timers = manualTimers()
    const stop = createProcessGroupStop({
      graceMs: 5,
      setTimer: timers.setTimer,
      signal: () => { throw new Error('no such process') },
      probe: () => { throw new Error('probe failed') },
    })
    stop.start()
    timers.runAll()
    await expect(stop.finished).resolves.toBe('survived')
  })

  it('a wait resolves with STOP_FINISHED once the operation has finished, and with its value before', async () => {
    const { stop, timers } = operation(['gone'])
    const never = new Promise<string>(() => undefined)
    const waiting = stop.race(never)
    stop.start()
    timers.runAll()
    await expect(waiting).resolves.toBe(STOP_FINISHED)
    await expect(stop.race(never)).resolves.toBe(STOP_FINISHED)
  })

  it('a wait rejects with the error of its promise', async () => {
    const { stop } = operation([])
    await expect(stop.race(Promise.reject(new Error('stream error')))).rejects.toThrow('stream error')
  })

  it('abandons a source that never ends, closing it, once the operation has finished', async () => {
    const { stop, timers } = operation(['gone'])
    const destroy = vi.fn()
    const source = {
      destroy,
      [Symbol.asyncIterator](): AsyncIterator<string> {
        let first = true
        return {
          next: () => {
            if (first) {
              first = false
              return Promise.resolve({ done: false, value: 'chunk' })
            }
            return new Promise<IteratorResult<string>>(() => undefined)
          },
        }
      },
    }
    const seen: string[] = []
    const reading = (async () => {
      for await (const chunk of stop.abandonable(source)) seen.push(chunk)
    })()
    await vi.waitFor(() => { expect(seen).toEqual(['chunk']) })
    stop.start()
    timers.runAll()
    await reading
    expect(destroy).toHaveBeenCalledOnce()
  })

  it('closes the source when the reader leaves early, and not when the source ends by itself', async () => {
    const { stop } = operation([])
    const make = (values: string[]) => {
      const destroy = vi.fn()
      return {
        destroy,
        async *[Symbol.asyncIterator]() {
          yield* values
        },
      }
    }
    const complete = make(['a', 'b'])
    const all: string[] = []
    for await (const chunk of stop.abandonable(complete)) all.push(chunk)
    expect(all).toEqual(['a', 'b'])
    expect(complete.destroy).not.toHaveBeenCalled()

    const left = make(['a', 'b'])
    for await (const chunk of stop.abandonable(left)) {
      expect(chunk).toBe('a')
      break
    }
    expect(left.destroy).toHaveBeenCalledOnce()
  })
})
