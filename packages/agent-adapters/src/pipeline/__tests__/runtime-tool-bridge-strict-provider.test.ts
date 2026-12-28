/**
 * An `adapter.run` or `worker.dispatch` step that names a provider runs on that
 * provider or on none: real pipeline runtime, bridge, facade, registry and
 * routers, fake adapters.
 */
import { describe, expect, it, vi } from 'vitest'
import { createEventBus, ForgeError } from '@dzupagent/core'
import type { DzupEvent, ForgeErrorCode } from '@dzupagent/core'
import type { PipelineDefinition } from '@dzupagent/core/pipeline'
import { PipelineRuntime } from '@dzupagent/agent/pipeline'
import type { RetryPolicy } from '@dzupagent/agent/pipeline'

import { ContextAwareRouter } from '../../context/context-aware-router.js'
import { createOrchestrator } from '../../facade/orchestrator-facade.js'
import type { OrchestratorConfig, RunResult } from '../../facade/orchestrator-facade.js'
import { AdapterLearningLoop } from '../../learning/adapter-learning-loop.js'
import { CapabilityRouter } from '../../registry/capability-router.js'
import { LearningRouter } from '../../registry/learning-router.js'
import { CompositeRouter, TagBasedRouter } from '../../registry/task-router.js'
import type {
  AdapterProviderId,
  AgentCLIAdapter,
  AgentEvent,
  RoutingDecision,
  TaskRoutingStrategy,
} from '../../types.js'
import { stubCapabilities } from '../../__tests__/adapter-capability-stub.js'
import { createAdapterRuntimeToolHandlers } from '../runtime-tool-bridge.js'
import type { AdapterRuntimeToolOrchestrator } from '../runtime-tool-bridge.js'

const STRICT_SOURCE = 'AdapterRegistryRouter.strictProvider'
const POLICY_SOURCE = 'PolicyEnforcementPipeline.applyPolicyOverrides'

type Facade = ReturnType<typeof createOrchestrator>

interface StepType {
  toolName: string
  /** Arguments of one step; `tag` is a tag or, for a worker, its command surface. */
  args: (provider: string, tag?: string) => Record<string, unknown>
}

const ADAPTER_RUN: StepType = {
  toolName: 'dzup.runtime.adapter.run',
  args: (provider, tag) => ({
    provider,
    instructions: 'Do it.',
    output: 'out',
    ...(tag !== undefined ? { tags: [tag] } : {}),
  }),
}
const WORKER_DISPATCH: StepType = {
  toolName: 'dzup.runtime.worker.dispatch',
  args: (provider, tag) => ({
    provider,
    dispatchId: 'd-1',
    instructions: 'Do it.',
    outputKey: 'out',
    ...(tag !== undefined ? { commandSurface: tag } : {}),
  }),
}
const STEPS: Array<[string, StepType]> = [
  ['adapter.run', ADAPTER_RUN],
  ['worker.dispatch', WORKER_DISPATCH],
]

function makeAdapter(id: string, calls: string[], fails: boolean): AgentCLIAdapter {
  const providerId = id as AdapterProviderId
  async function* run(): AsyncGenerator<AgentEvent, void, undefined> {
    calls.push(id)
    if (fails) throw new Error(`${id} broke`)
    yield {
      type: 'adapter:completed',
      providerId,
      sessionId: `sess-${id}`,
      result: `${id} result`,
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

function setupFacade(options: {
  providers: string[]
  failing?: string[]
  config?: Partial<OrchestratorConfig>
}) {
  const calls: string[] = []
  const events: DzupEvent[] = []
  const eventBus = createEventBus()
  eventBus.onAny((event) => { events.push(event) })
  const orchestrator = createOrchestrator({
    adapters: options.providers.map((id) =>
      makeAdapter(id, calls, options.failing?.includes(id) ?? false)),
    eventBus,
    circuitBreakerConfig: { failureThreshold: 3 },
    ...options.config,
  })
  return { orchestrator, calls, events }
}

async function runStep(
  orchestrator: AdapterRuntimeToolOrchestrator,
  toolName: string,
  args: Record<string, unknown>,
  retry?: { retries: number; policy: RetryPolicy },
) {
  const definition: PipelineDefinition = {
    id: 'strict-provider',
    name: 'Strict provider',
    version: '1.0.0',
    schemaVersion: '1.0.0',
    entryNodeId: 'step',
    nodes: [{
      type: 'tool',
      id: 'step',
      toolName,
      arguments: args,
      ...(retry !== undefined ? { retries: retry.retries } : {}),
    }],
    edges: [],
  }
  const events: string[] = []
  const result = await new PipelineRuntime({
    definition,
    nodeExecutor: async (nodeId) => ({
      nodeId,
      output: undefined,
      durationMs: 0,
      error: 'unexpected fallback executor',
    }),
    runtimeToolHandlers: createAdapterRuntimeToolHandlers({ orchestrator }),
    ...(retry !== undefined ? { retryPolicy: retry.policy } : {}),
    onEvent: (event) => { events.push(event.type) },
  }).execute()
  return { state: result.state, node: result.nodeResults.get('step'), events }
}

function answering(answer: Partial<RoutingDecision>): TaskRoutingStrategy {
  return {
    name: 'synthetic',
    route: () => ({ provider: 'auto', reason: 'synthetic reason', confidence: 0, ...answer }),
  }
}

/** codex has only successes, claude only failures. */
function learningRouter(): LearningRouter {
  const loop = new AdapterLearningLoop()
  for (let i = 0; i < 10; i++) {
    for (const providerId of ['claude', 'codex'] as const) {
      loop.record({
        providerId,
        taskType: 'general',
        tags: [],
        success: providerId === 'codex',
        durationMs: 1000,
        inputTokens: 1,
        outputTokens: 1,
        costCents: 1,
        timestamp: Date.now(),
      })
    }
  }
  return new LearningRouter(loop)
}

interface RefusalCase {
  when: string
  named: string
  providers: string[]
  tag?: string
  config?: () => Partial<OrchestratorConfig>
  arrange?: (orchestrator: Facade) => void
  code: ForgeErrorCode
  message: string
}

const REFUSALS: RefusalCase[] = [
  {
    when: 'the named adapter is absent',
    named: 'claude',
    providers: ['codex'],
    code: 'REGISTRY_AGENT_NOT_FOUND',
    message: 'claude',
  },
  {
    when: 'the name is auto and no such adapter exists',
    named: 'auto',
    providers: ['codex'],
    code: 'REGISTRY_AGENT_NOT_FOUND',
    message: 'auto',
  },
  {
    when: 'the named adapter is disabled',
    named: 'claude',
    providers: ['claude', 'codex'],
    arrange: ({ registry }) => { registry.disable('claude') },
    code: 'PROVIDER_UNAVAILABLE',
    message: 'claude',
  },
  {
    when: 'the circuit breaker of the named adapter is open',
    named: 'claude',
    providers: ['claude', 'codex'],
    arrange: ({ registry }) => {
      for (let i = 0; i < 3; i++) registry.recordFailure('claude', new Error('earlier'))
    },
    code: 'PROVIDER_UNAVAILABLE',
    message: 'claude',
  },
  {
    when: 'no adapter at all is healthy',
    named: 'claude',
    providers: ['claude', 'codex'],
    arrange: ({ registry }) => { for (const id of registry.listAdapters()) registry.disable(id) },
    code: 'PROVIDER_UNAVAILABLE',
    message: 'claude',
  },
  {
    when: 'the context-aware strategy does not know its window',
    named: 'pi',
    providers: ['pi', 'claude'],
    config: () => ({ router: new ContextAwareRouter() }),
    code: 'CAPABILITY_DENIED',
    message: 'context-aware routing',
  },
  {
    when: 'it lacks a required capability that another healthy adapter has',
    named: 'claude',
    providers: ['claude', 'crush'],
    tag: 'offline',
    config: () => ({ router: new CapabilityRouter() }),
    code: 'CAPABILITY_DENIED',
    message: 'required capabilities: local',
  },
  {
    when: 'a composite holds a member that refuses it',
    named: 'claude',
    providers: ['claude', 'crush'],
    tag: 'offline',
    config: () => ({
      router: new CompositeRouter([
        { strategy: new TagBasedRouter(), weight: 1 },
        { strategy: new CapabilityRouter(), weight: 0.1 },
      ]),
    }),
    code: 'CAPABILITY_DENIED',
    message: 'required capabilities: local',
  },
  {
    when: 'a faulty strategy answers a third id',
    named: 'claude',
    providers: ['claude', 'codex'],
    config: () => ({ router: answering({ provider: 'codex' }) }),
    code: 'CAPABILITY_DENIED',
    message: 'synthetic reason',
  },
  {
    when: 'a policy is active and the adapter is absent',
    named: 'claude',
    providers: ['codex'],
    config: () => ({ defaultPolicy: { sandboxMode: 'read-only' } }),
    code: 'ADAPTER_EXECUTION_FAILED',
    message: "Cannot apply policy: provider 'claude' is not registered",
  },
]

function setupRefusal({ providers, config, arrange }: RefusalCase) {
  const context = setupFacade({ providers, ...(config !== undefined ? { config: config() } : {}) })
  arrange?.(context.orchestrator)
  context.events.length = 0
  return context
}

describe.each(STEPS)('a step of %s that names a provider', (_step, { toolName, args }) => {
  it.each(REFUSALS)('is refused before any adapter starts when $when', async (refusal) => {
    const { orchestrator, calls, events } = setupRefusal(refusal)

    const { state, node } = await runStep(orchestrator, toolName, args(refusal.named, refusal.tag))

    expect(state).toBe('failed')
    expect(node?.error).toContain(refusal.message)
    expect(node?.errorMetadata).toEqual({
      code: refusal.code,
      retryable: false,
      providerId: refusal.named,
    })
    expect(calls).toEqual([])
    expect(events.map((event) => event.type)).not.toContain('agent:started')
  })

  const policies: Array<[string, (code: string) => RetryPolicy]> = [
    ['retries every error', () => ({ initialBackoffMs: 1 })],
    ['names the code of the refusal', (code) => ({ initialBackoffMs: 1, retryableErrorCodes: [code] })],
  ]
  describe.each(policies)('on a node with retries whose policy %s', (_policy, policyFor) => {
    it.each(REFUSALS)('is tried once when $when', async (refusal) => {
      const { orchestrator, calls } = setupRefusal(refusal)
      const run = vi.spyOn(orchestrator, 'run')

      const { state, node, events } = await runStep(
        orchestrator,
        toolName,
        args(refusal.named, refusal.tag),
        { retries: 2, policy: policyFor(refusal.code) },
      )

      expect(state).toBe('failed')
      expect(node?.errorMetadata).toMatchObject({ code: refusal.code, retryable: false })
      expect(run).toHaveBeenCalledTimes(1)
      expect(events).not.toContain('pipeline:node_retry')
      expect(calls).toEqual([])
    })
  })

  const capability = () => new CapabilityRouter()
  const runs: Array<{
    when: string
    named: string
    other: string
    tag?: string
    router: () => TaskRoutingStrategy
    /** What the strategy says when it is asked directly about both adapters. */
    askedAboutBoth: { preferred: boolean; answer: string }
  }> = [
    {
      when: 'the learning strategy ranks the other one first',
      named: 'claude',
      other: 'codex',
      router: learningRouter,
      askedAboutBoth: { preferred: true, answer: 'codex' },
    },
    {
      when: 'the tags point to the other one',
      named: 'claude',
      other: 'codex',
      tag: 'implement',
      router: () => new TagBasedRouter(),
      askedAboutBoth: { preferred: false, answer: 'codex' },
    },
    {
      when: 'it has the capability that a tag requires',
      named: 'crush',
      other: 'claude',
      tag: 'offline',
      router: capability,
      askedAboutBoth: { preferred: true, answer: 'crush' },
    },
    {
      when: 'the strategy answers auto without a refusal',
      named: 'claude',
      other: 'codex',
      router: () => answering({}),
      askedAboutBoth: { preferred: true, answer: 'auto' },
    },
    {
      when: 'a composite answers auto because its refusing member has no weight',
      named: 'claude',
      other: 'codex',
      tag: 'offline',
      router: () => new CompositeRouter([
        { strategy: capability(), weight: 0 },
        { strategy: new TagBasedRouter(), weight: 0 },
      ]),
      askedAboutBoth: { preferred: true, answer: 'auto' },
    },
    {
      when: 'its known context window is too small',
      named: 'claude',
      other: 'codex',
      router: () => new ContextAwareRouter({ contextWindows: { claude: 1000 } }),
      askedAboutBoth: { preferred: true, answer: 'codex' },
    },
  ]

  it.each(runs)('runs on it beside another healthy one when $when', async ({ named, other, tag, router, askedAboutBoth }) => {
    const both = [other, named] as AdapterProviderId[]
    expect(router().route({
      prompt: 'Do it.',
      tags: tag !== undefined ? [tag] : [],
      ...(askedAboutBoth.preferred ? { preferredProvider: named as AdapterProviderId } : {}),
    }, both).provider).toBe(askedAboutBoth.answer)
    const { orchestrator, calls } = setupFacade({ providers: both, config: { router: router() } })

    const { state, node } = await runStep(orchestrator, toolName, args(named, tag))

    expect(state).toBe('completed')
    expect(node?.output).toMatchObject({ result: `${named} result`, providerId: named })
    expect(calls).toEqual([named])
  })

  it('shows only the named adapter to the strategy, with the tag of the step', async () => {
    const router = answering({})
    const route = vi.spyOn(router, 'route')
    const { orchestrator } = setupFacade({ providers: ['codex', 'claude'], config: { router } })

    await runStep(orchestrator, toolName, args('claude', 'implement'))

    expect(route.mock.calls).toEqual([[
      expect.objectContaining({
        preferredProvider: 'claude',
        strictProvider: true,
        tags: ['implement'],
      }),
      ['claude'],
    ]])
  })

  it('does not go to another healthy adapter when the run fails', async () => {
    const { orchestrator, calls } = setupFacade({ providers: ['claude', 'codex'], failing: ['claude'] })

    const { state, node } = await runStep(orchestrator, toolName, args('claude'))

    expect(state).toBe('failed')
    expect(node?.errorMetadata).toEqual({ code: 'RUNTIME_PORT_FAILED', toolName })
    expect(calls).toEqual(['claude'])
  })

  it('tries a real failure of the named adapter again when the policy says so', async () => {
    const { orchestrator, calls } = setupFacade({ providers: ['claude', 'codex'], failing: ['claude'] })

    const { state, events } = await runStep(orchestrator, toolName, args('claude'), {
      retries: 1,
      policy: { initialBackoffMs: 1 },
    })

    expect(state).toBe('failed')
    expect(events).toContain('pipeline:node_retry')
    expect(calls).toEqual(['claude', 'claude'])
  })

  const lookalikes: Array<[string, Error]> = [
    ...([
      'REGISTRY_AGENT_NOT_FOUND',
      'PROVIDER_UNAVAILABLE',
      'CAPABILITY_DENIED',
      'ADAPTER_EXECUTION_FAILED',
    ] as const).map((code): [string, Error] => [
      `${code} from another source`,
      new ForgeError({ code, message: 'other', context: { source: 'Elsewhere', providerId: 'claude' } }),
    ]),
    [
      'the strict source with another provider',
      new ForgeError({
        code: 'PROVIDER_UNAVAILABLE',
        message: 'other',
        context: { source: STRICT_SOURCE, providerId: 'codex' },
      }),
    ],
    [
      'the policy source with another provider',
      new ForgeError({
        code: 'ADAPTER_EXECUTION_FAILED',
        message: 'other',
        context: { source: POLICY_SOURCE, providerId: 'codex' },
      }),
    ],
    [
      'the policy source with another code',
      new ForgeError({
        code: 'CAPABILITY_DENIED',
        message: 'other',
        context: { source: POLICY_SOURCE, providerId: 'claude' },
      }),
    ],
    ['CAPABILITY_DENIED without a context', new ForgeError({ code: 'CAPABILITY_DENIED', message: 'other' })],
    ['a plain error', new Error('other')],
    [
      'an error of another class with the fields of a refusal',
      Object.assign(new Error('other'), {
        code: 'PROVIDER_UNAVAILABLE',
        context: { source: STRICT_SOURCE, providerId: 'claude' },
      }),
    ],
  ]
  it.each(lookalikes)('does not take %s for a refusal', async (_case, error) => {
    const run = vi.fn(async (): Promise<RunResult> => { throw error })

    const { state, node } = await runStep(standIn({ run }), toolName, args('claude'))

    expect(run).toHaveBeenCalledTimes(1)
    expect(state).toBe('failed')
    expect(node?.error).toBe('other')
    expect(node?.errorMetadata).toEqual({ code: 'RUNTIME_PORT_FAILED', toolName })
  })
})

it('refuses an adapter.run step whose own policy meets an absent adapter', async () => {
  const { orchestrator, calls } = setupFacade({ providers: ['codex'] })

  const { node } = await runStep(orchestrator, ADAPTER_RUN.toolName, {
    ...ADAPTER_RUN.args('claude'),
    policy: { sandboxMode: 'read-only' },
  })

  expect(node?.errorMetadata).toEqual({
    code: 'ADAPTER_EXECUTION_FAILED',
    retryable: false,
    providerId: 'claude',
  })
  expect(calls).toEqual([])
})

describe('what stays as it was', () => {
  it('routes an adapter.run step with tags only among all healthy adapters', async () => {
    const router = new TagBasedRouter()
    const route = vi.spyOn(router, 'route')
    const { orchestrator, calls } = setupFacade({ providers: ['claude', 'codex'], config: { router } })

    const { state } = await runStep(orchestrator, ADAPTER_RUN.toolName, {
      instructions: 'Do it.',
      output: 'out',
      tags: ['implement'],
    })

    expect(state).toBe('completed')
    expect(calls).toEqual(['codex'])
    const [task, available] = route.mock.calls[0]!
    expect(task).not.toHaveProperty('strictProvider')
    expect(available).toEqual(['claude', 'codex'])
  })

  it('leaves a refusal of an adapter.run step without a provider a failed port', async () => {
    const { orchestrator } = setupFacade({
      providers: ['claude', 'codex'],
      config: { router: new CapabilityRouter() },
    })

    const { node } = await runStep(orchestrator, ADAPTER_RUN.toolName, {
      instructions: 'Do it.',
      output: 'out',
      tags: ['offline'],
    })

    expect(node?.errorMetadata).toEqual({
      code: 'RUNTIME_PORT_FAILED',
      toolName: ADAPTER_RUN.toolName,
    })
  })

  it('keeps the provider of a prompt step a preference', async () => {
    const { orchestrator, calls } = setupFacade({ providers: ['codex'] })

    const { state, node } = await runStep(orchestrator, 'dzup.runtime.prompt', {
      userPrompt: 'Ask.',
      provider: 'claude',
      outputKey: 'out',
    })

    expect(state).toBe('completed')
    expect(node?.output).toMatchObject({ providerId: 'codex' })
    expect(calls).toEqual(['codex'])
  })

  it.each([
    ['adapter.race', 'dzup.runtime.adapter.race', {}],
    ['adapter.parallel', 'dzup.runtime.adapter.parallel', { merge: 'first-wins' }],
  ])('lets %s go on without a missing member', async (_step, toolName, extra) => {
    const { orchestrator, calls } = setupFacade({ providers: ['codex'] })

    const { state } = await runStep(orchestrator, toolName, {
      providers: ['claude', 'codex'],
      instructions: 'Do it.',
      output: 'out',
      ...extra,
    })

    expect(state).toBe('completed')
    expect(calls).toEqual(['codex'])
  })

  it('moves a facade run that only prefers a missing provider', async () => {
    const { orchestrator, calls } = setupFacade({ providers: ['codex'] })

    const result = await orchestrator.run('Do it.', { preferredProvider: 'claude' })

    expect(result.providerId).toBe('codex')
    expect(calls).toEqual(['codex'])
  })
})

function standIn(parts: Pick<AdapterRuntimeToolOrchestrator, 'run'>): AdapterRuntimeToolOrchestrator {
  const unused = async (): Promise<never> => { throw new Error('unexpected facade call') }
  return { race: unused, parallel: unused, supervisor: unused, ...parts }
}
