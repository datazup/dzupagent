import type { AdapterProviderId } from "./provider.js";

export type {
  ExecutionRouteCandidate,
  ExecutionRouteCandidateHealth,
  ExecutionRouteCostClass,
  ExecutionRouteDecision,
  ExecutionRoutePolicy,
  ExecutionRoutePrivacyClass,
  ExecutionRouteRejection,
  ExecutionRouteRejectionCode,
  ExecutionRouteRequirements,
  ExecutionRouteTransitionDecision,
  ExecutionRouteTransitionKind,
  ProviderExecutionBackend,
} from "@dzupagent/runtime-contracts";

/** Task descriptor used by the router to decide which adapter to use */
export interface TaskDescriptor {
  prompt: string;
  tags: string[];
  budgetConstraint?: "low" | "medium" | "high" | "unlimited" | undefined;
  preferredProvider?: AdapterProviderId | undefined;
  /** Run on `preferredProvider` or not at all: no other provider may take the task. */
  strictProvider?: true;
  /**
   * Explicit authorization for the legacy provider-only fallback path.
   * Candidate routing should be preferred when cost/privacy/identity matter.
   */
  approvedFallbackProviders?: AdapterProviderId[] | undefined;
  requiresExecution?: boolean | undefined;
  requiresReasoning?: boolean | undefined;
  workingDirectory?: string | undefined;
  /**
   * Skill IDs this task expects to invoke. Routers that consult per-skill
   * health metrics will use this to bias provider selection toward providers
   * with strong historical performance for these skills.
   */
  skillIds?: string[] | undefined;
  /**
   * System prompt that will be sent alongside the task prompt.
   * When present, routers must include its token count in the context
   * budget used for provider/model selection — omitting it causes
   * under-estimation and can result in context overflow at runtime.
   */
  systemPrompt?: string | undefined;
  /**
   * Pre-computed input token count (prompt + systemPrompt + any injections).
   * When provided, routers use this directly instead of re-estimating from
   * prompt text — useful when the caller has already run a precise tokenizer.
   */
  estimatedInputTokens?: number | undefined;
  /**
   * R3-ISO: owning tenant, for routing-decision audit attribution only.
   * Mirrors the resolveTenantId convention from packages/server's run
   * pipeline (tenantId → metadata.tenantId → 'default'). Does not gate
   * provider selection — providers are shared infrastructure, not
   * tenant-scoped resources.
   */
  tenantId?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

/** Decision made by the task router */
export interface RoutingDecision {
  provider: AdapterProviderId | "auto";
  reason: string;
  fallbackProviders?: AdapterProviderId[] | undefined;
  confidence: number;
  /**
   * Present when no available provider may take the task; `reason` says why.
   * The caller must not start a provider. Without it, `provider: "auto"` means
   * the router has no preference and the caller may choose.
   */
  refused?: true;
}

/** Pluggable strategy for routing tasks to adapters */
export interface TaskRoutingStrategy {
  readonly name: string;
  route(
    task: TaskDescriptor,
    availableProviders: AdapterProviderId[]
  ): RoutingDecision;
}
