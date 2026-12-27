/**
 * AdapterRegistryRouter — routing strategy ownership and fallback execution.
 *
 * Responsible for:
 *  - Selecting the best adapter for a given task via the active strategy.
 *  - Building the fallback chain.
 *  - Driving the per-attempt execution loop and emitting the lifecycle
 *    events expected by downstream observers.
 *
 * Reads CRUD state from {@link AdapterRegistryCore} and circuit-breaker /
 * bookkeeping state from {@link AdapterHealthMonitor}.
 *
 * Two orthogonal concerns are delegated to focused leaf modules so this file
 * stays a routing/selection coordinator:
 *  - `./circuit-breaker-state.js` — post-attempt success/failure bookkeeping
 *    against the health monitor's circuit breaker and lifecycle event emission.
 *  - `./policy-attempt-projection.js` — resolving/compiling the active policy
 *    into the per-attempt adapter input and its conformance/legacy-option events.
 */

import { ForgeError } from "@dzupagent/core/advanced";
import type { DzupEventBus, ForgeErrorCode } from "@dzupagent/core/advanced";

import type {
  AdapterExecutionControlAdmission,
  AdapterProviderId,
  AgentCLIAdapter,
  AgentEvent,
  AgentInput,
  AgentStreamEvent,
  RoutingDecision,
  TaskDescriptor,
  TaskRoutingStrategy,
} from "../types.js";
import { admitAdapterExecutionControls } from "../execution-control-admission.js";
import { PolicyConformanceChecker } from "../policy/policy-conformance.js";
import {
  POLICY_ACTIVE_OPTION_KEY,
  POLICY_CONFORMANCE_MODE_OPTION_KEY,
} from "../pipeline/policy-context-transport.js";
import {
  buildAttemptProgressEvent,
  buildFallbackOrder,
  buildRoutingProgressEvent,
  resolveTimeoutMs,
  runOneAttempt,
  setupAttemptTimeout,
  synthesizeFailureEvents,
} from "./adapter-registry-helpers.js";
import {
  handleAttemptException,
  handleAttemptFailure,
  handleAttemptSuccess,
  type RouterBusEvent,
} from "./circuit-breaker-state.js";
import {
  buildAttemptInput,
  emitWarnOnlyConformanceViolations,
} from "./policy-attempt-projection.js";
import type { AdapterHealthMonitor } from "./health-monitor.js";
import type { AdapterRegistryCore } from "./registry-core.js";
import { resolveTaskTenantId, TagBasedRouter } from "./task-router.js";

/**
 * Yielded failure codes that report a cancellation rather than a provider
 * fault; never recorded against the provider's circuit breaker.
 */
const CALLER_ABORT_FAILURE_CODES: ReadonlySet<string> = new Set([
  "AGENT_ABORTED",
  "ADAPTER_ABORTED",
]);

function isProviderRawStreamEvent(
  event: AgentStreamEvent
): event is Extract<AgentStreamEvent, { type: "adapter:provider_raw" }> {
  return event.type === "adapter:provider_raw";
}

/** A refusal ends the request here: no provider is chosen, started or recorded. */
function throwIfRefused(decision: RoutingDecision): void {
  if (!decision.refused) return;
  throw new ForgeError({
    code: "CAPABILITY_DENIED",
    message: decision.reason,
    recoverable: false,
  });
}

/**
 * Source of every refusal of a strict task. The runtime tool bridge knows such
 * a refusal by this text (`../pipeline/runtime-tool-bridge.ts`).
 */
const STRICT_PROVIDER_SOURCE = "AdapterRegistryRouter.strictProvider";

function strictRefusal(
  code: ForgeErrorCode,
  providerId: AdapterProviderId | undefined,
  message: string
): ForgeError {
  return new ForgeError({
    code,
    message,
    recoverable: false,
    context: { source: STRICT_PROVIDER_SOURCE, providerId },
  });
}

/**
 * Decide a strict task: it runs on the provider it names or on none. The
 * strategy is asked about that provider alone, so it can refuse it but cannot
 * prefer another one; `auto` without a refusal leaves the choice to the task.
 */
function routeStrict(
  core: AdapterRegistryCore,
  strategy: TaskRoutingStrategy,
  task: TaskDescriptor
): RoutingDecision & { provider: AdapterProviderId } {
  const named = task.preferredProvider;
  if (!named || !core.get(named)) {
    throw strictRefusal(
      "REGISTRY_AGENT_NOT_FOUND",
      named,
      named
        ? `Provider "${named}" is not registered and the task may not run on another one`
        : "The task must run on the provider it names, but it names no provider"
    );
  }
  if (!core.getHealthyProviderIds().includes(named)) {
    throw strictRefusal(
      "PROVIDER_UNAVAILABLE",
      named,
      `Provider "${named}" is disabled or its circuit breaker is open, and the task may not run on another one`
    );
  }
  const { provider, reason, confidence, refused } = strategy.route(task, [
    named,
  ]);
  if (refused) throw strictRefusal("CAPABILITY_DENIED", named, reason);
  if (provider !== named && provider !== "auto") {
    throw strictRefusal(
      "CAPABILITY_DENIED",
      named,
      `Router selected provider "${provider}" for a task that may run only on "${named}": ${reason}`
    );
  }
  return { provider: named, reason, confidence };
}

export class AdapterRegistryRouter {
  private strategy: TaskRoutingStrategy = new TagBasedRouter();
  private readonly policyConformanceChecker = new PolicyConformanceChecker();

  constructor(
    private readonly core: AdapterRegistryCore,
    private readonly health: AdapterHealthMonitor,
    private readonly defaultExecutionTimeoutMs: number | undefined
  ) {}

  /** Replace the active routing strategy. */
  setStrategy(strategy: TaskRoutingStrategy): void {
    this.strategy = strategy;
  }

  /** Get the best available adapter for a task using the active routing strategy. */
  getForTask(task: TaskDescriptor): {
    adapter: AgentCLIAdapter;
    decision: RoutingDecision;
  } {
    const strict = task.strictProvider
      ? routeStrict(this.core, this.strategy, task)
      : undefined;
    const healthyIds = strict
      ? [strict.provider]
      : this.core.getHealthyProviderIds();
    if (healthyIds.length === 0) {
      throw new ForgeError({
        code: "ALL_ADAPTERS_EXHAUSTED",
        message: "No healthy adapters available for routing",
        recoverable: false,
        suggestion:
          "Wait for circuit breakers to reset or register additional adapters",
      });
    }

    const decision = strict ?? this.strategy.route(task, healthyIds);
    throwIfRefused(decision);
    const targetId =
      decision.provider === "auto" ? healthyIds[0] : decision.provider;
    const adapter =
      targetId !== undefined
        ? this.core.get(targetId as AdapterProviderId)
        : undefined;

    if (!adapter) {
      throw new ForgeError({
        code: "ALL_ADAPTERS_EXHAUSTED",
        message: `Router selected provider "${String(
          targetId
        )}" but adapter was not found`,
        recoverable: false,
      });
    }

    return {
      adapter,
      decision: {
        ...decision,
        reason: `[tenant:${resolveTaskTenantId(task)}] ${decision.reason}`,
      },
    };
  }

  async *executeWithFallback(
    input: AgentInput,
    task: TaskDescriptor
  ): AsyncGenerator<AgentEvent, void, undefined> {
    for await (const event of this.executeWithFallbackWithRaw(input, task)) {
      if (!isProviderRawStreamEvent(event)) yield event;
    }
  }

  async *executeWithFallbackWithRaw(
    input: AgentInput,
    task: TaskDescriptor
  ): AsyncGenerator<AgentStreamEvent, void, undefined> {
    const strict = task.strictProvider
      ? routeStrict(this.core, this.strategy, task)
      : undefined;
    const healthyIds = strict
      ? [strict.provider]
      : this.core.getHealthyProviderIds();
    if (healthyIds.length === 0) {
      throw new ForgeError({
        code: "ALL_ADAPTERS_EXHAUSTED",
        message: "No healthy adapters available",
        recoverable: false,
      });
    }

    const decision = strict ?? this.strategy.route(task, healthyIds);
    throwIfRefused(decision);
    const ordered = strict
      ? [strict.provider]
      : buildFallbackOrder(
          decision,
          healthyIds,
          task.approvedFallbackProviders
        );
    const effectiveTimeoutMs = resolveTimeoutMs(
      input,
      this.defaultExecutionTimeoutMs
    );

    yield buildRoutingProgressEvent({
      providerId:
        ordered[0] ??
        (decision.provider !== "auto" ? decision.provider : healthyIds[0]),
      decision,
      ordered,
      input,
      message: `[tenant:${resolveTaskTenantId(
        task
      )}] Registry routing → primary=${
        decision.provider !== "auto" ? decision.provider : ordered[0] ?? "auto"
      } fallbacks=${ordered.slice(1).join(",") || "none"}`,
    });

    let lastError: Error | undefined;
    const emittedLegacyOptionWarnings = new Set<
      | typeof POLICY_ACTIVE_OPTION_KEY
      | typeof POLICY_CONFORMANCE_MODE_OPTION_KEY
    >();

    for (let attemptIdx = 0; attemptIdx < ordered.length; attemptIdx++) {
      const providerId = ordered[attemptIdx];
      if (providerId === undefined) continue;
      const adapter = this.core.get(providerId);
      if (!adapter || !this.health.canExecute(providerId)) continue;

      const attemptError = yield* this.runAttempt(
        adapter,
        providerId,
        attemptIdx,
        ordered,
        input,
        effectiveTimeoutMs,
        emittedLegacyOptionWarnings
      );
      if (attemptError === undefined) return; // success returns early
      lastError = attemptError;
    }

    throw synthesizeFailureEvents(ordered, lastError, task);
  }

  /**
   * Execute a single attempt and return the resulting `lastError` (or
   * `undefined` on success — caller treats that as a successful return).
   *
   * Thin orchestrator: emits the start progress event, runs the adapter via
   * {@link runOneAttempt}, then dispatches the outcome to a focused handler.
   */
  private async *runAttempt(
    adapter: AgentCLIAdapter,
    providerId: AdapterProviderId,
    attemptIdx: number,
    ordered: AdapterProviderId[],
    input: AgentInput,
    effectiveTimeoutMs: number | undefined,
    emittedLegacyOptionWarnings: Set<
      | typeof POLICY_ACTIVE_OPTION_KEY
      | typeof POLICY_CONFORMANCE_MODE_OPTION_KEY
    >
  ): AsyncGenerator<AgentStreamEvent, Error | undefined, undefined> {
    const startMs = Date.now();
    const attemptRunId = `${providerId}-${startMs}`;

    yield this.buildStartProgress(
      providerId,
      attemptIdx,
      ordered.length,
      input
    );

    const {
      controller: attemptAbort,
      timeoutHandle,
      getDidTimeout,
    } = setupAttemptTimeout(effectiveTimeoutMs, input.signal);

    try {
      const projected = buildAttemptInput(
        this.policyConformanceChecker,
        this.emit,
        input,
        providerId,
        attemptAbort.signal,
        attemptIdx,
        ordered.length,
        emittedLegacyOptionWarnings
      );
      emitWarnOnlyConformanceViolations(
        this.emit,
        providerId,
        projected.conformanceMode,
        projected.conformanceViolations,
        attemptIdx,
        input.correlationId
      );
      for (const warningEvent of projected.warningEvents) {
        yield warningEvent;
      }
      for (const warningEvent of projected.legacyOptionWarningEvents) {
        yield warningEvent;
      }
      const admission = admitAdapterExecutionControls(
        adapter,
        projected.attemptInput
      );
      if (admission !== undefined && admission.status !== "admitted") {
        yield this.buildExecutionControlDeniedEvent(
          providerId,
          input,
          admission
        );
        return new ForgeError({
          code: "CAPABILITY_DENIED",
          message: `Adapter ${providerId} did not admit the required execution controls`,
          recoverable: false,
          context: { admission },
        });
      }
      this.emit({
        type: "agent:started",
        agentId: providerId,
        runId: attemptRunId,
      });
      const outcome = yield* runOneAttempt(
        adapter,
        projected.attemptInput,
        providerId,
        effectiveTimeoutMs,
        getDidTimeout
      );

      if (outcome.kind === "success") {
        handleAttemptSuccess(
          this.health,
          this.emit,
          providerId,
          attemptRunId,
          startMs,
          outcome.usage
        );
        return undefined;
      }
      // DZUPAGENT-ERR-H-81 — a caller cancellation is not a provider fault.
      // Adapters with `emitFailedOnAbort` report it by YIELDING an
      // AGENT_ABORTED/ADAPTER_ABORTED failure instead of throwing; treat that
      // (or any failure observed while the caller signal is aborted) like a
      // thrown AGENT_ABORTED: no circuit-breaker failure, no provider:failed,
      // no fallback to the next provider. A registry timeout stays a failure.
      if (
        !getDidTimeout() &&
        (input.signal?.aborted === true ||
          CALLER_ABORT_FAILURE_CODES.has(outcome.code))
      ) {
        throw new ForgeError({
          code: "AGENT_ABORTED",
          message: `Adapter ${providerId} run was cancelled by the caller`,
          recoverable: false,
          context: { providerId, adapterCode: outcome.code },
        });
      }
      return handleAttemptFailure(
        this.health,
        this.emit,
        providerId,
        attemptRunId,
        outcome.message,
        outcome.code
      );
    } catch (err) {
      return yield* handleAttemptException(
        this.health,
        this.emit,
        err,
        providerId,
        attemptRunId,
        effectiveTimeoutMs,
        getDidTimeout()
      );
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  /** Build the per-attempt `adapter:progress` event with the appropriate fallback message. */
  private buildStartProgress(
    providerId: AdapterProviderId,
    attemptIdx: number,
    totalAttempts: number,
    input: AgentInput
  ): Extract<AgentStreamEvent, { type: "adapter:progress" }> {
    return buildAttemptProgressEvent({
      providerId,
      attemptIdx,
      totalAttempts,
      input,
      message:
        attemptIdx === 0
          ? `Executing primary provider ${providerId}`
          : `Falling back to ${providerId} (attempt ${
              attemptIdx + 1
            }/${totalAttempts})`,
    });
  }

  /** Report a bounded predispatch denial without starting failure bookkeeping. */
  private buildExecutionControlDeniedEvent(
    providerId: AdapterProviderId,
    input: AgentInput,
    admission: AdapterExecutionControlAdmission
  ): Extract<AgentStreamEvent, { type: "adapter:progress" }> {
    return {
      type: "adapter:progress",
      providerId,
      timestamp: Date.now(),
      phase: "registry:execution_control_denied",
      message: `Adapter ${providerId} denied required execution controls`,
      details: { admission },
      ...(input.correlationId
        ? { correlationId: input.correlationId }
        : {}),
    };
  }

  private emit = (event: RouterBusEvent): void => {
    const bus: DzupEventBus | undefined = this.core.getEventBus();
    bus?.emit(event);
  };
}
