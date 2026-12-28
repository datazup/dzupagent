import {
  createRuntimeToolHandlers,
  type RuntimeAdapterParallelRequest,
  type RuntimeAdapterRaceRequest,
  type RuntimeAdapterRunRequest,
  type RuntimeAdapterSupervisorRequest,
  type RuntimePromptRequest,
  type RuntimeToolExecutionPorts,
  type RuntimeToolHandlers,
  type RuntimeToolPort,
  type RuntimeToolPortResult,
  type RuntimeValidateRequest,
  type RuntimeWorkerDispatchRequest,
  type ProviderSessionRef,
} from '@dzupagent/agent/pipeline'
import { ForgeError } from '@dzupagent/core/events'

import type {
  FacadeSupervisorOptions,
  ParallelOptions,
} from '../facade/orchestration-patterns.js'
import type {
  RunOptions,
  RunResult,
} from '../facade/orchestrator-facade-types.js'
import type {
  ParallelExecutionResult,
  ProviderResult,
} from '../orchestration/parallel-executor.js'
import type { SupervisorResult } from '../orchestration/supervisor.js'
import type { AdapterProviderId } from '../types.js'

export interface AdapterRuntimeToolOrchestrator {
  run(prompt: string, options?: RunOptions): Promise<RunResult>
  race(
    prompt: string,
    options?: AdapterRuntimeRaceOptions,
    signal?: AbortSignal,
  ): Promise<ProviderResult>
  parallel(prompt: string, options?: ParallelOptions): Promise<ParallelExecutionResult>
  supervisor(goal: string, options?: FacadeSupervisorOptions): Promise<SupervisorResult>
}

export interface AdapterRuntimeRaceOptions extends RuntimeAdapterCommonOptions {
  providers?: AdapterProviderId[]
  signal?: AbortSignal
}

interface RuntimeAdapterCommonOptions {
  model?: string
  tools?: boolean
  systemPrompt?: string
  reasoning?: string
  promptPrep?: string
  outputSchema?: Record<string, unknown>
  policy?: Record<string, unknown>
  personaId?: string
}

export interface AdapterRuntimeToolBridgeOptions {
  orchestrator: AdapterRuntimeToolOrchestrator
  validate?: RuntimeToolPort<RuntimeValidateRequest>
}

export function createAdapterRuntimeToolHandlers(
  options: AdapterRuntimeToolBridgeOptions,
): RuntimeToolHandlers {
  return createRuntimeToolHandlers(createAdapterRuntimeToolPorts(options))
}

export function createAdapterRuntimeToolPorts(
  options: AdapterRuntimeToolBridgeOptions,
): RuntimeToolExecutionPorts {
  return {
    validate: options.validate,
    prompt: (request) => runPromptRuntimeTool(options.orchestrator, request),
    workerDispatch: (request) =>
      runWorkerDispatchRuntimeTool(options.orchestrator, request),
    adapterRun: (request) =>
      runAdapterRunRuntimeTool(options.orchestrator, request),
    adapterRace: (request) =>
      runAdapterRaceRuntimeTool(options.orchestrator, request),
    adapterParallel: (request) =>
      runAdapterParallelRuntimeTool(options.orchestrator, request),
    adapterSupervisor: (request) =>
      runAdapterSupervisorRuntimeTool(options.orchestrator, request),
  }
}

async function runPromptRuntimeTool(
  orchestrator: AdapterRuntimeToolOrchestrator,
  request: RuntimePromptRequest,
): Promise<RuntimeToolPortResult> {
  const result = await orchestrator.run(request.userPrompt, {
    preferredProvider: optionalProviderId(request.provider),
    systemPrompt: request.systemPrompt,
    model: request.model,
    tools: request.tools,
  })

  return portResultFromRunResult(result, (run) => ({
    text: run.result,
    providerId: run.providerId,
    durationMs: run.durationMs,
    usage: run.usage,
  }), 'prompt')
}

async function runWorkerDispatchRuntimeTool(
  orchestrator: AdapterRuntimeToolOrchestrator,
  request: RuntimeWorkerDispatchRequest,
): Promise<RuntimeToolPortResult> {
  let result: RunResult
  try {
    result = await orchestrator.run(
      promptWithInput(request.instructions, request.input),
      {
        preferredProvider: providerId(request.provider),
        strictProvider: true,
        systemPrompt: request.systemPrompt,
        tags: request.commandSurface !== undefined ? [request.commandSurface] : [],
        model: request.model,
      },
    )
  } catch (error) {
    return refusalPortResult(error, request.provider)
  }

  return portResultFromRunResult(result, (run) => ({
    dispatchId: request.dispatchId,
    result: run.result,
    providerId: run.providerId,
    durationMs: run.durationMs,
    usage: run.usage,
  }), 'worker.dispatch')
}

async function runAdapterRunRuntimeTool(
  orchestrator: AdapterRuntimeToolOrchestrator,
  request: RuntimeAdapterRunRequest,
): Promise<RuntimeToolPortResult> {
  let result: RunResult
  try {
    result = await orchestrator.run(
      promptWithInput(request.instructions, request.input),
      {
        preferredProvider: optionalProviderId(request.provider),
        ...(request.provider !== undefined && { strictProvider: true as const }),
        systemPrompt: request.systemPrompt,
        tags: request.tags ?? [],
        policy: request.policy as RunOptions['policy'],
        personaId: request.persona,
        ...runtimeRunOptions(request),
      },
    )
  } catch (error) {
    return refusalPortResult(error, request.provider)
  }

  return portResultFromRunResult(result, adapterRunOutput, 'adapter.run')
}

/**
 * The provider that a step names was refused before any adapter started: a final
 * port error with the refusal's own code. Every other error is thrown again. A
 * code alone does not make a refusal; its source and provider have to match.
 */
function refusalPortResult(
  error: unknown,
  provider: string | undefined,
): RuntimeToolPortResult {
  if (
    provider === undefined ||
    !ForgeError.is(error) ||
    error.context?.providerId !== provider ||
    !isProviderRefusalSource(error.code, error.context.source)
  ) {
    throw error
  }
  return {
    error: {
      message: error.message,
      code: error.code,
      retryable: false,
      metadata: { providerId: provider },
    },
  }
}

/** The registry router's strict refusal, or the policy pipeline's for an adapter that is not registered. */
function isProviderRefusalSource(code: string, source: unknown): boolean {
  return (
    source === 'AdapterRegistryRouter.strictProvider' ||
    (code === 'ADAPTER_EXECUTION_FAILED' &&
      source === 'PolicyEnforcementPipeline.applyPolicyOverrides')
  )
}

async function runAdapterRaceRuntimeTool(
  orchestrator: AdapterRuntimeToolOrchestrator,
  request: RuntimeAdapterRaceRequest,
): Promise<RuntimeToolPortResult> {
  const result = await orchestrator.race(
    promptWithInput(request.instructions, request.input),
    {
      providers: request.providers.map(providerId),
      ...runtimeCommonOptions(request),
    },
  )

  if (!result.success) {
    return {
      error: {
        message: result.error ?? 'Adapter race failed',
        code: result.cancelled ? 'ADAPTER_RUNTIME_CANCELLED' : 'ADAPTER_RUNTIME_FAILED',
        retryable: result.cancelled !== true,
        metadata: { providerId: result.providerId },
      },
      output: result,
      providerSessionRefs: providerResultSessionRefs(result, 'adapter.race'),
    }
  }

  return {
    output: result,
    providerSessionRefs: providerResultSessionRefs(result, 'adapter.race'),
  }
}

async function runAdapterParallelRuntimeTool(
  orchestrator: AdapterRuntimeToolOrchestrator,
  request: RuntimeAdapterParallelRequest,
): Promise<RuntimeToolPortResult> {
  const result = await orchestrator.parallel(
    promptWithInput(request.instructions, request.input),
    {
      providers: request.providers.map(providerId),
      mergeStrategy: mergeStrategy(request.merge),
      ...runtimeCommonOptions(request),
    },
  )

  if (result.cancelled === true || !result.selectedResult.success) {
    return {
      error: {
        message: result.selectedResult.error ?? 'Adapter parallel execution failed',
        code: result.cancelled === true
          ? 'ADAPTER_RUNTIME_CANCELLED'
          : 'ADAPTER_RUNTIME_FAILED',
        retryable: result.cancelled !== true,
        metadata: {
          providerId: result.selectedResult.providerId,
          strategy: result.strategy,
        },
      },
      output: result,
      providerSessionRefs: parallelSessionRefs(result, 'adapter.parallel'),
    }
  }

  return {
    output: result,
    providerSessionRefs: parallelSessionRefs(result, 'adapter.parallel'),
  }
}

async function runAdapterSupervisorRuntimeTool(
  orchestrator: AdapterRuntimeToolOrchestrator,
  request: RuntimeAdapterSupervisorRequest,
): Promise<RuntimeToolPortResult> {
  const result = await orchestrator.supervisor(request.goal, {
    context: supervisorContext(request),
    ...runtimeCommonOptions(request),
  })

  const unsuccessful = result.subtaskResults.filter(
    (subtask) => !subtask.success || subtask.cancelled === true,
  )
  const cancelled = result.cancelled === true
    || result.subtaskResults.some((subtask) => subtask.cancelled === true)

  if (cancelled || unsuccessful.length > 0) {
    const summary = unsuccessful.map((subtask) =>
      `${subtask.subtask.description}: ${subtask.error ?? (subtask.cancelled ? 'cancelled' : 'unsuccessful')}`,
    ).join('; ')
    return {
      error: {
        message: `${cancelled ? 'Adapter supervisor execution was cancelled' : 'Adapter supervisor execution failed'}${summary ? `: ${summary}` : ''}`,
        code: cancelled ? 'ADAPTER_RUNTIME_CANCELLED' : 'ADAPTER_RUNTIME_FAILED',
        retryable: !cancelled,
        metadata: {
          unsuccessfulSubtaskCount: unsuccessful.length,
          totalSubtaskCount: result.subtaskResults.length,
        },
      },
      output: result,
      providerSessionRefs: supervisorSessionRefs(result, 'adapter.supervisor'),
    }
  }

  return {
    output: result,
    providerSessionRefs: supervisorSessionRefs(result, 'adapter.supervisor'),
  }
}

function portResultFromRunResult(
  result: RunResult,
  output: (result: RunResult) => Record<string, unknown>,
  label: string,
): RuntimeToolPortResult {
  if (result.cancelled === true || result.error !== undefined) {
    return {
      error: {
        message: result.error ?? 'Adapter run was cancelled',
        code: result.cancelled === true
          ? 'ADAPTER_RUNTIME_CANCELLED'
          : 'ADAPTER_RUNTIME_FAILED',
        retryable: result.cancelled !== true,
        metadata: { providerId: result.providerId },
      },
      output: output(result),
      providerSessionRefs: runSessionRefs(result, label),
    }
  }

  return {
    output: compact(output(result)),
    providerSessionRefs: runSessionRefs(result, label),
  }
}

function adapterRunOutput(result: RunResult): Record<string, unknown> {
  return {
    result: result.result,
    providerId: result.providerId,
    durationMs: result.durationMs,
    usage: result.usage,
  }
}

function runtimeRunOptions(request: RuntimeAdapterRunRequest): RunOptions {
  return compact({
    ...runtimeCommonOptions(request),
  }) as RunOptions
}

function runtimeCommonOptions(
  request:
    | RuntimeAdapterRunRequest
    | RuntimeAdapterRaceRequest
    | RuntimeAdapterParallelRequest
    | RuntimeAdapterSupervisorRequest,
): RuntimeAdapterCommonOptions {
  return compact({
    model: request.model,
    tools: request.tools,
    systemPrompt: request.systemPrompt,
    reasoning: request.reasoning,
    promptPrep: request.promptPrep,
    outputSchema: recordOutputSchema(request.outputSchema),
    policy: request.policy as RunOptions['policy'],
    personaId: request.persona,
  }) as RuntimeAdapterCommonOptions
}

function promptWithInput(
  prompt: string,
  input: Record<string, unknown> | undefined,
): string {
  if (input === undefined || Object.keys(input).length === 0) return prompt
  return `${prompt}\n\nInput:\n${JSON.stringify(input, null, 2)}`
}

function supervisorContext(request: RuntimeAdapterSupervisorRequest): string | undefined {
  const context: Record<string, unknown> = {}
  if (request.specialists !== undefined) context.specialists = request.specialists
  if (request.input !== undefined) context.input = request.input
  if (request.persona !== undefined) context.persona = request.persona
  if (request.reasoning !== undefined) context.reasoning = request.reasoning
  if (request.outputSchema !== undefined) context.outputSchema = request.outputSchema
  return Object.keys(context).length > 0 ? JSON.stringify(context, null, 2) : undefined
}

function optionalProviderId(provider: string | undefined): AdapterProviderId | undefined {
  return provider === undefined ? undefined : providerId(provider)
}

function providerId(provider: string): AdapterProviderId {
  return provider as AdapterProviderId
}

function mergeStrategy(merge: string | undefined): NonNullable<ParallelOptions['mergeStrategy']> {
  if (merge === 'first-wins' || merge === 'all' || merge === 'best-of-n') {
    return merge
  }
  return 'all'
}

function recordOutputSchema(
  schema: string | Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return isRecord(schema) ? schema : undefined
}

function runSessionRefs(
  result: RunResult,
  label: string,
): ProviderSessionRef[] | undefined {
  return providerSessionRefs(result.providerId, result.sessionId, label)
}

function providerResultSessionRefs(
  result: ProviderResult,
  label: string,
): ProviderSessionRef[] | undefined {
  return providerSessionRefs(result.providerId, result.sessionId, label)
}

function parallelSessionRefs(
  result: ParallelExecutionResult,
  label: string,
): ProviderSessionRef[] | undefined {
  return uniqueProviderSessionRefs(
    [result.selectedResult, ...result.allResults],
    label,
  )
}

function supervisorSessionRefs(
  result: SupervisorResult,
  label: string,
): ProviderSessionRef[] | undefined {
  const refs = result.subtaskResults.flatMap((subtask) =>
    subtask.providerId === null
      ? []
      : providerSessionRefs(subtask.providerId, subtask.sessionId, label) ?? [],
  )
  return refs.length > 0 ? refs : undefined
}

function uniqueProviderSessionRefs(
  results: ProviderResult[],
  label: string,
): ProviderSessionRef[] | undefined {
  const refs: ProviderSessionRef[] = []
  const seen = new Set<string>()
  for (const result of results) {
    const nextRefs = providerResultSessionRefs(result, label) ?? []
    for (const ref of nextRefs) {
      const key = `${ref.provider}:${ref.sessionId}:${ref.label ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      refs.push(ref)
    }
  }
  return refs.length > 0 ? refs : undefined
}

function providerSessionRefs(
  provider: string | undefined,
  sessionId: string | undefined,
  label: string,
): ProviderSessionRef[] | undefined {
  if (provider === undefined || sessionId === undefined) return undefined
  return [{ provider, sessionId, label }]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>
}
