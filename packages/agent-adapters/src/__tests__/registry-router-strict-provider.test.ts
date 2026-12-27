/**
 * A strict task runs on the adapter it names or on none, on every way into the
 * registry router. A refusal comes before the first event and before any call.
 */
import { describe, expect, it, vi } from 'vitest'
import { createEventBus, ForgeError } from '@dzupagent/core'
import type { DzupEvent } from '@dzupagent/core'

import { AdapterHealthMonitor } from '../registry/health-monitor.js'
import { AdapterRegistryCore } from '../registry/registry-core.js'
import { AdapterRegistryRouter } from '../registry/registry-router.js'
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

const SOURCE = 'AdapterRegistryRouter.strictProvider'
const input: AgentInput = { prompt: 'p' }

function strictTask(preferredProvider: string | undefined, extra: Partial<TaskDescriptor> = {}): TaskDescriptor {
  return {
    prompt: 'p',
    tags: [],
    ...(preferredProvider !== undefined
      ? { preferredProvider: preferredProvider as AdapterProviderId }
      : {}),
    strictProvider: true,
    ...extra,
  }
}

function makeAdapter(providerId: AdapterProviderId, started: string[], fails: boolean): AgentCLIAdapter {
  async function* run(): AsyncGenerator<AgentEvent, void, undefined> {
    started.push(providerId)
    if (fails) throw new Error(`${providerId} broke`)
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

/** Prefers the first available provider that the task does not name, like a ranking strategy. */
function preferOther(answer?: Partial<RoutingDecision>): TaskRoutingStrategy {
  return {
    name: 'prefer-other',
    route: (task, available) => ({
      provider: available.find((id) => id !== task.preferredProvider) ?? available[0] ?? 'auto',
      reason: 'ranked by the strategy',
      fallbackProviders: available,
      confidence: 0.5,
      ...answer,
    }),
  }
}

function setup(options: {
  providers?: string[]
  strategy?: TaskRoutingStrategy
  failing?: string[]
} = {}) {
  const started: string[] = []
  const emitted: DzupEvent[] = []
  const health = new AdapterHealthMonitor({ failureThreshold: 1 })
  const core = new AdapterRegistryCore(health)
  for (const id of options.providers ?? ['claude', 'codex', 'gemini']) {
    core.register(makeAdapter(id as AdapterProviderId, started, options.failing?.includes(id) ?? false))
  }
  const bus = createEventBus()
  bus.onAny((event) => { emitted.push(event) })
  core.setEventBus(bus)
  const strategy = options.strategy ?? preferOther()
  const route = vi.spyOn(strategy, 'route')
  const router = new AdapterRegistryRouter(core, health, undefined)
  router.setStrategy(strategy)
  return { router, core, health, route, started, emitted }
}

type Setup = ReturnType<typeof setup>

/** Every way a task can enter the registry router. */
const WAYS_IN: Array<[
  name: string,
  enter: (router: AdapterRegistryRouter, task: TaskDescriptor, streamed: AgentStreamEvent[]) => Promise<void>,
]> = [
  ['getForTask', async (router, task) => { router.getForTask(task) }],
  ['executeWithFallback', async (router, task, streamed) => {
    for await (const event of router.executeWithFallback(input, task)) streamed.push(event)
  }],
  ['executeWithFallbackWithRaw', async (router, task, streamed) => {
    for await (const event of router.executeWithFallbackWithRaw(input, task)) streamed.push(event)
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

interface Refusal {
  when: string
  named: string | undefined
  code: string
  message: string
  options?: Parameters<typeof setup>[0]
  arrange?: (context: Setup) => void
  /** How far the router may get: nothing asked, health list read, strategy asked. */
  reaches: 'lookup' | 'health' | 'strategy'
}

const REFUSALS: Refusal[] = [
  {
    when: 'the named adapter is not registered',
    named: 'qwen',
    code: 'REGISTRY_AGENT_NOT_FOUND',
    message: 'qwen',
    reaches: 'lookup',
  },
  {
    when: 'the marker is set with an empty name',
    named: '',
    code: 'REGISTRY_AGENT_NOT_FOUND',
    message: 'names no provider',
    reaches: 'lookup',
  },
  {
    when: 'the marker is set without a name',
    named: undefined,
    code: 'REGISTRY_AGENT_NOT_FOUND',
    message: 'names no provider',
    reaches: 'lookup',
  },
  {
    when: 'the name is auto and no such adapter exists',
    named: 'auto',
    code: 'REGISTRY_AGENT_NOT_FOUND',
    message: 'auto',
    reaches: 'lookup',
  },
  {
    when: 'the named adapter is disabled',
    named: 'codex',
    code: 'PROVIDER_UNAVAILABLE',
    message: 'codex',
    arrange: ({ core }) => { core.disable('codex') },
    reaches: 'health',
  },
  {
    when: 'the circuit breaker of the named adapter is open',
    named: 'codex',
    code: 'PROVIDER_UNAVAILABLE',
    message: 'codex',
    arrange: ({ health }) => { health.recordFailure('codex') },
    reaches: 'health',
  },
  {
    when: 'no adapter at all is healthy',
    named: 'codex',
    code: 'PROVIDER_UNAVAILABLE',
    message: 'codex',
    arrange: ({ core }) => { for (const id of core.listAdapters()) core.disable(id) },
    reaches: 'health',
  },
  {
    when: 'the strategy refuses the named adapter',
    named: 'codex',
    code: 'CAPABILITY_DENIED',
    message: 'ranked by the strategy',
    options: { strategy: preferOther({ provider: 'auto', refused: true }) },
    reaches: 'strategy',
  },
  {
    when: 'the strategy refuses and names the adapter anyway',
    named: 'codex',
    code: 'CAPABILITY_DENIED',
    message: 'ranked by the strategy',
    options: { strategy: preferOther({ provider: 'codex', refused: true }) },
    reaches: 'strategy',
  },
  {
    when: 'a faulty strategy answers a third id',
    named: 'codex',
    code: 'CAPABILITY_DENIED',
    message: 'ranked by the strategy',
    options: { strategy: preferOther({ provider: 'gemini' }) },
    reaches: 'strategy',
  },
]

describe.each(WAYS_IN)('a strict task through %s', (_name, enter) => {
  it.each(REFUSALS)('is refused when $when', async ({ named, code, message, options, arrange, reaches }) => {
    const context = setup(options)
    arrange?.(context)
    context.emitted.length = 0
    const canExecute = vi.spyOn(context.health, 'canExecute')
    const recordSuccess = vi.spyOn(context.health, 'recordSuccess')
    const recordFailure = vi.spyOn(context.health, 'recordFailure')
    const streamed: AgentStreamEvent[] = []

    const error = await captureError(() => enter(context.router, strictTask(named), streamed))

    expect(error).toBeInstanceOf(ForgeError)
    expect(error).toMatchObject({ code, recoverable: false })
    expect((error as ForgeError).context).toEqual({ source: SOURCE, providerId: named })
    expect((error as ForgeError).message).toContain(message)
    expect(context.started).toEqual([])
    expect(streamed).toEqual([])
    expect(context.emitted).toEqual([])

    expect(recordSuccess).not.toHaveBeenCalled()
    expect(recordFailure).not.toHaveBeenCalled()
    const asked = canExecute.mock.calls.map(([id]) => id)
    expect(asked).toHaveLength(new Set(asked).size)
    if (reaches === 'lookup') expect(asked).toEqual([])
    expect(context.route).toHaveBeenCalledTimes(reaches === 'strategy' ? 1 : 0)
  })

  it('asks the strategy about the named adapter only', async () => {
    const context = setup()

    await enter(context.router, strictTask('codex'), [])

    expect(context.route.mock.calls.map(([, available]) => available)).toEqual([['codex']])
  })

  it('shows every healthy adapter to the strategy when only a preference is set', async () => {
    const context = setup()

    await enter(context.router, { prompt: 'p', tags: [], preferredProvider: 'codex' }, [])

    expect(context.route.mock.calls.map(([, available]) => available)).toEqual([
      ['claude', 'codex', 'gemini'],
    ])
  })
})

describe('the adapter a strict task runs on', () => {
  const answers: Array<[string, TaskRoutingStrategy]> = [
    ['names it', preferOther()],
    ['answers auto without a refusal', preferOther({ provider: 'auto' })],
  ]

  it.each(answers)('is the named one when the strategy %s', async (_answer, strategy) => {
    const { router, started } = setup({ strategy })

    const { adapter, decision } = router.getForTask(strictTask('codex'))
    expect(adapter.providerId).toBe('codex')
    expect(decision.provider).toBe('codex')
    expect(decision.reason).toContain('ranked by the strategy')

    for await (const event of router.executeWithFallback(input, strictTask('codex'))) {
      expect(event).toMatchObject({ providerId: 'codex' })
    }
    expect(started).toEqual(['codex'])
  })

  it('is the adapter registered as auto, not the first healthy one', async () => {
    const { router, started } = setup({
      providers: ['claude', 'auto'],
      strategy: preferOther({ provider: 'auto' }),
    })

    expect(router.getForTask(strictTask('auto')).adapter.providerId).toBe('auto')
    for await (const _event of router.executeWithFallback(input, strictTask('auto'))) void _event
    expect(started).toEqual(['auto'])
  })

  it('has no successor when it fails, whatever fallbacks are approved', async () => {
    const { router, started } = setup({
      failing: ['codex'],
      strategy: preferOther({ provider: 'codex', fallbackProviders: ['claude', 'gemini'] }),
    })
    const task = strictTask('codex', { approvedFallbackProviders: ['claude', 'gemini'] })

    const error = await captureError(async () => {
      for await (const _event of router.executeWithFallback(input, task)) void _event
    })

    expect(error).toMatchObject({
      code: 'ALL_ADAPTERS_EXHAUSTED',
      context: { attemptedProviders: ['codex'] },
    })
    expect(started).toEqual(['codex'])
  })
})

describe('a task that only prefers a provider', () => {
  it('still runs on another adapter when the preferred one is missing', async () => {
    const { router, started } = setup()
    const task: TaskDescriptor = { prompt: 'p', tags: [], preferredProvider: 'qwen' }

    expect(router.getForTask(task).adapter.providerId).toBe('claude')
    for await (const _event of router.executeWithFallback(input, task)) void _event
    expect(started).toEqual(['claude'])
  })

  it('still moves on to an approved fallback after a failure', async () => {
    const { router, started } = setup({
      failing: ['codex'],
      strategy: preferOther({ provider: 'codex', fallbackProviders: ['claude'] }),
    })
    const task: TaskDescriptor = {
      prompt: 'p',
      tags: [],
      preferredProvider: 'codex',
      approvedFallbackProviders: ['claude'],
    }

    for await (const _event of router.executeWithFallback(input, task)) void _event

    expect(started).toEqual(['codex', 'claude'])
  })
})
