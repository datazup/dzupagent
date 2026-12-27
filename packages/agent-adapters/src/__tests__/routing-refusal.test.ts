/**
 * A refusal by a router stays a refusal: the registry starts no adapter, sends
 * no event of its own and records no success or failure, on both ways in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEventBus, ForgeError } from '@dzupagent/core'
import type { DzupEvent } from '@dzupagent/core'

import { ContextAwareRouter } from '../context/context-aware-router.js'
import { AdapterRecoveryCopilot } from '../recovery/adapter-recovery.js'
import { ProviderAdapterRegistry } from '../registry/adapter-registry.js'
import { CapabilityRouter } from '../registry/capability-router.js'
import { AdapterHealthMonitor } from '../registry/health-monitor.js'
import { AdapterRegistryCore } from '../registry/registry-core.js'
import { AdapterRegistryRouter } from '../registry/registry-router.js'
import { CompositeRouter, TagBasedRouter } from '../registry/task-router.js'
import type {
  AdapterProviderId,
  AgentCLIAdapter,
  AgentEvent,
  AgentInput,
  AgentStreamEvent,
  RoutingDecision,
  TaskDescriptor,
  TaskRoutingStrategy,
} from '../types.js'
import { stubCapabilities } from './adapter-capability-stub.js'
import { collectEvents } from './test-helpers.js'

const input: AgentInput = { prompt: 'p' }
/** `offline` maps to the hard requirement `local`; only crush has it. */
const offlineTask: TaskDescriptor = {
  prompt: 'p',
  tags: ['offline'],
  approvedFallbackProviders: ['claude', 'codex'],
}
const OFFLINE_REASON = 'No available provider has the required capabilities: local'

function makeAdapter(providerId: AdapterProviderId, started: AdapterProviderId[]): AgentCLIAdapter {
  async function* run(): AsyncGenerator<AgentEvent, void, undefined> {
    started.push(providerId)
    yield {
      type: 'adapter:completed',
      providerId,
      sessionId: 's',
      result: 'ok',
      durationMs: 1,
      timestamp: Date.now(),
    }
  }
  return {
    providerId,
    getCapabilities: () => stubCapabilities(),
    execute: () => run(),
    resumeSession: () => run(),
    interrupt() {},
    async healthCheck() {
      return { healthy: true, providerId, sdkInstalled: true, cliAvailable: true }
    },
    configure() {},
  }
}

/** A real registry; the bus is attached after registration, so it only sees what routing sends. */
function setup(strategy: TaskRoutingStrategy, providers: AdapterProviderId[] = ['claude', 'codex']) {
  const started: AdapterProviderId[] = []
  const emitted: DzupEvent[] = []
  const registry = new ProviderAdapterRegistry()
  for (const id of providers) registry.register(makeAdapter(id, started))
  const bus = createEventBus()
  bus.onAny((event) => { emitted.push(event) })
  registry.setEventBus(bus).setRouter(strategy)
  return { registry, started, emitted }
}

type Registry = Pick<
  ProviderAdapterRegistry,
  'getForTask' | 'executeWithFallback' | 'executeWithFallbackWithRaw'
>

/** Every way a task can enter the registry. */
const WAYS_IN: Array<[
  name: string,
  enter: (registry: Registry, task: TaskDescriptor, streamed: AgentStreamEvent[]) => Promise<void>,
]> = [
  ['getForTask', async (registry, task) => { registry.getForTask(task) }],
  ['executeWithFallback', async (registry, task, streamed) => {
    for await (const event of registry.executeWithFallback(input, task)) streamed.push(event)
  }],
  ['executeWithFallbackWithRaw', async (registry, task, streamed) => {
    for await (const event of registry.executeWithFallbackWithRaw(input, task)) streamed.push(event)
  }],
]

async function captureError(run: () => Promise<void>): Promise<unknown> {
  try {
    await run()
  } catch (error) {
    return error
  }
  return undefined
}

function expectRefusal(error: unknown, reason: string): void {
  expect(error).toBeInstanceOf(ForgeError)
  expect(error).toMatchObject({ code: 'CAPABILITY_DENIED', recoverable: false })
  expect((error as ForgeError).message).toContain(reason)
}

const autoStrategy = (extra: Partial<RoutingDecision> = {}): TaskRoutingStrategy => ({
  name: 'synthetic',
  route: () => ({ provider: 'auto', reason: 'synthetic reason', confidence: 0, ...extra }),
})

describe.each(WAYS_IN)('a refused task through %s', (_name, enter) => {
  const refusals: Array<[string, TaskRoutingStrategy, TaskDescriptor, AdapterProviderId[], string]> = [
    ['nobody has a required capability', new CapabilityRouter(), offlineTask, ['claude', 'codex'], OFFLINE_REASON],
    [
      'nobody qualifies although an available agent is preferred',
      new CapabilityRouter(),
      { ...offlineTask, preferredProvider: 'claude' },
      ['claude', 'codex'],
      OFFLINE_REASON,
    ],
    [
      'the token estimate is invalid',
      new ContextAwareRouter(),
      { prompt: 'p', tags: [], estimatedInputTokens: NaN },
      ['claude', 'codex'],
      'Invalid context token estimate',
    ],
    [
      'no available agent has a known context window',
      new ContextAwareRouter(),
      { prompt: 'p', tags: [] },
      ['pi', 'cline'],
      'context-aware routing',
    ],
    [
      'one strategy of a composite refuses',
      new CompositeRouter([
        { strategy: new TagBasedRouter(), weight: 1 },
        { strategy: new CapabilityRouter(), weight: 0.1 },
      ]),
      offlineTask,
      ['claude', 'codex'],
      OFFLINE_REASON,
    ],
    [
      'a refusal names an agent and a fallback anyway',
      autoStrategy({ provider: 'claude', fallbackProviders: ['codex'], refused: true }),
      offlineTask,
      ['claude', 'codex'],
      'synthetic reason',
    ],
  ]

  it.each(refusals)('starts no adapter and sends no event when %s', async (_case, strategy, task, providers, reason) => {
    const { registry, started, emitted } = setup(strategy, providers)
    const streamed: AgentStreamEvent[] = []

    expectRefusal(await captureError(() => enter(registry, task, streamed)), reason)

    expect(started).toEqual([])
    expect(streamed).toEqual([])
    expect(emitted).toEqual([])
  })

  it('answers ALL_ADAPTERS_EXHAUSTED before it routes when no agent is healthy', async () => {
    const strategy = autoStrategy({ refused: true })
    const route = vi.spyOn(strategy, 'route')
    const { registry } = setup(strategy, ['claude'])
    registry.disable('claude')

    const error = await captureError(() => enter(registry, offlineTask, []))

    expect(error).toMatchObject({ code: 'ALL_ADAPTERS_EXHAUSTED' })
    expect(route).not.toHaveBeenCalled()
  })
})

describe('what is not a refusal', () => {
  it('auto without the field still picks the first healthy agent', async () => {
    const { registry, started } = setup(autoStrategy(), ['gemini', 'codex', 'claude'])
    registry.disable('gemini')

    expect(registry.getForTask(offlineTask).adapter.providerId).toBe('codex')
    await collectEvents(registry.executeWithFallback(input, offlineTask))
    expect(started).toEqual(['codex'])
  })

  it('a preferred agent without the capability is returned as before when another one has it', () => {
    const { registry } = setup(new CapabilityRouter(), ['claude', 'crush'])

    const { adapter } = registry.getForTask({ ...offlineTask, preferredProvider: 'claude' })

    expect(adapter.providerId).toBe('claude')
  })
})

describe('health and circuit breaker of a refused task', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  function setupBreaker() {
    const transitions: string[] = []
    const health = new AdapterHealthMonitor({
      failureThreshold: 1,
      resetTimeoutMs: 1000,
      halfOpenMaxAttempts: 1,
      onTransition: ({ kind }) => { transitions.push(kind) },
    })
    const core = new AdapterRegistryCore(health)
    core.register(makeAdapter('claude', []))
    const router = new AdapterRegistryRouter(core, health, undefined)
    router.setStrategy(new CapabilityRouter())
    return { health, router, transitions }
  }

  it.each(WAYS_IN)('%s leaves a closed breaker closed and records nothing', async (_name, enter) => {
    const { health, router, transitions } = setupBreaker()
    const recordSuccess = vi.spyOn(health, 'recordSuccess')
    const recordFailure = vi.spyOn(health, 'recordFailure')

    expectRefusal(await captureError(() => enter(router, offlineTask, [])), OFFLINE_REASON)

    expect(recordSuccess).not.toHaveBeenCalled()
    expect(recordFailure).not.toHaveBeenCalled()
    expect(transitions).toEqual([])
    expect(health.getCircuitState('claude')).toBe('closed')
  })

  it.each(WAYS_IN)('%s leaves a half-open breaker as the lookup left it', async (_name, enter) => {
    const { health, router, transitions } = setupBreaker()
    health.recordFailure('claude')
    vi.advanceTimersByTime(1500)
    transitions.length = 0
    const recordSuccess = vi.spyOn(health, 'recordSuccess')
    const recordFailure = vi.spyOn(health, 'recordFailure')

    expectRefusal(await captureError(() => enter(router, offlineTask, [])), OFFLINE_REASON)

    // The lookup of the healthy agents moved it to half-open; the refusal adds nothing.
    expect(transitions).toEqual(['circuit:half_open'])
    expect(health.getCircuitState('claude')).toBe('half-open')
    expect(recordSuccess).not.toHaveBeenCalled()
    expect(recordFailure).not.toHaveBeenCalled()
  })
})

describe('the recovery loop meets a refusal', () => {
  function setupRecovery() {
    const context = setup(new CapabilityRouter())
    const copilot = new AdapterRecoveryCopilot(context.registry, {
      maxAttempts: 2,
      backoffMs: 1,
      backoffJitter: false,
      strategySelector: () => 'retry-same-provider',
    })
    return { ...context, copilot }
  }

  it('returns the reason of the router when every attempt was refused', async () => {
    const { copilot, started } = setupRecovery()

    const result = await copilot.executeWithRecovery(input, offlineTask)
    copilot.dispose()

    expect(result).toMatchObject({ success: false, totalAttempts: 2 })
    expect(result).toHaveProperty('error', expect.stringContaining(OFFLINE_REASON))
    expect(started).toEqual([])
  })

  it('throws the reason of the router at the end of the stream', async () => {
    const { copilot, started } = setupRecovery()
    const streamed: AgentStreamEvent[] = []

    const error = await captureError(async () => {
      for await (const event of copilot.executeWithRecoveryStream(input, offlineTask)) streamed.push(event)
    })
    copilot.dispose()

    expect(error).toMatchObject({
      code: 'ALL_ADAPTERS_EXHAUSTED',
      message: expect.stringContaining(OFFLINE_REASON),
      cause: { code: 'CAPABILITY_DENIED' },
    })
    expect(streamed.map((event) => event.type)).toEqual(['adapter:failed', 'adapter:failed'])
    expect(started).toEqual([])
  })
})
