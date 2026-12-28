import type { AdapterProviderId } from '../types.js'
import type { CatalogEntry, EventFidelity } from '@dzupagent/adapter-types/monitoring/installation'

export type MonitorTier = CatalogEntry['monitorTier']
export type ApprovalSupportTier = 'native' | 'provider-config' | 'host-gated'
export type ToolControlSupportTier = 'native' | 'provider-config' | 'host-gated' | 'none'

export interface ProviderToolControlSupport {
  mode: ToolControlSupportTier
  allowlist: ToolControlSupportTier
  blocklist: ToolControlSupportTier
}

export interface ProviderCapabilities {
  runtimeExecution: boolean
  productIntegrated: boolean
  httpAdapterRouting: boolean
  monitorIntrospection: MonitorTier
  supportsReplay: boolean
  /**
   * Distinguishes approval behavior by enforcement surface:
   * - native: AdapterPolicy can map approval directly into runtime config/options.
   * - provider-config: adapter-rules can project approval into provider config,
   *   but AdapterPolicy callers still need a rule-aware bridge or host gate.
   * - host-gated: approval must be enforced by the host/orchestrator.
   */
  approvalSupport: ApprovalSupportTier
  /**
   * True when the provider has a native/provider-config projection path for
   * policy effects. Generic policy compiler guardrail hints are not enough for
   * this flag; API-only providers can still receive maxTurns or host-side
   * guardrails without advertising native projection support.
   */
  supportsPolicyProjection: boolean
  supportsSkillProjection: boolean
  toolControlSupport: ProviderToolControlSupport
}

/**
 * Canonical layer-1 catalog record (WP-M1.2).
 *
 * The legacy execution-policy fields remain at the top level so existing
 * routers do not need a flag-day migration. `monitorIntrospection` is an
 * explicitly checked compatibility alias for the canonical `monitorTier`.
 */
export interface ProviderCatalogEntry extends ProviderCapabilities, CatalogEntry {
  monitorIntrospection: CatalogEntry['monitorTier']
  /** Optional SDK host requirement; does not raise the framework's Node 20 floor. */
  minimumNodeVersion?: string
  /**
   * True only when a qualification receipt exists for product execution
   * (D17). Independent of `productIntegrated`, which describes UI surfacing.
   */
  runnable: boolean
  /** Citable qualification receipt id; required when `runnable` is true. */
  qualificationReceiptId: string | null
}

function qualifiedBy(receiptId: string): Pick<ProviderCatalogEntry, 'runnable' | 'qualificationReceiptId'> {
  return { runnable: true, qualificationReceiptId: receiptId }
}

const NOT_QUALIFIED = { runnable: false, qualificationReceiptId: null } as const
const normalizedOnly: EventFidelity = {
  raw: false, normalized: true, artifact: false, governance: false, usage: 'none',
}

function postureRef(id: string): CatalogEntry['posture'] {
  return { postureId: `adapter-posture/${id}`, version: 1 }
}

/** Shipped SDK seams, deliberately excluded from product and HTTP execution. */
export function sdkHost(
  providerId: AdapterProviderId, displayName: string, repo: string,
  capabilityProfile: ProviderCatalogEntry['capabilityProfile'],
  toolControlSupport: ProviderToolControlSupport,
  usage: EventFidelity['usage'],
  minimumNodeVersion?: string,
): ProviderCatalogEntry {
  return {
    coordinates: { providerId, backend: 'sdk' }, displayName,
    capabilityProfile: {
      ...capabilityProfile,
      providerRequestCorrelation: {
        idempotencyKey: { accepted: false, enforcement: 'none' },
        restartLookup: { supported: false, lookupBy: [] },
      },
    },
    monitorTier: 'none', posture: postureRef(`${providerId}-sdk`),
    // Usage is optional provider evidence. Missing usage remains unknown, never zero.
    eventFidelity: { ...normalizedOnly, governance: true, usage },
    upstream: { repo, docsUrl: `https://github.com/${repo}#readme` },
    runtimeExecution: true, productIntegrated: false, ...NOT_QUALIFIED,
    httpAdapterRouting: false, monitorIntrospection: 'none', supportsReplay: false,
    approvalSupport: 'host-gated', supportsPolicyProjection: false, supportsSkillProjection: false,
    toolControlSupport,
    ...(minimumNodeVersion ? { minimumNodeVersion } : {}),
  }
}

/**
 * Provider productization policy
 * ------------------------------
 * The following providers are CORE-ONLY and NOT PRODUCTIZED in the Codev
 * product surface at this time:
 *   - goose        (productIntegrated: false)
 *   - gemini-sdk   (productIntegrated: false)
 *
 * Crush entered the product surface through the Codev P2 exact-runtime,
 * recorded-auth, compound-catalog, and read-only policy admission.
 * Its productIntegrated flag describes UI surfacing, not qualified execution;
 * runnable remains false until a qualification receipt is recorded.
 *
 * They remain fully supported at the framework/adapter level (runtime
 * execution, policy + skill projection) but are intentionally excluded
 * from `getProductProviders()` so the product UI, onboarding, billing,
 * and registration flows do not surface them. The `productIntegrated`
 * flag on each entry in PROVIDER_CATALOG below is the single source of
 * truth for this decision.
 *
 * HTTP adapter routing is a separate framework policy. Providers with
 * `httpAdapterRouting: true` are accepted by AdapterHttpHandler request
 * schemas. `openai` is intentionally product-integrated and HTTP-routable
 * because the package exports a first-party OpenAIAdapter.
 *
 * This decision can be revisited to promote any of them to an
 * experimental / opt-in product tier by flipping `productIntegrated` to
 * true (and updating the relevant catalog/UI tests).
 *
 * Runnability (UD-MVP-12, D17) is separate: only providers with a citable
 * qualification receipt are `runnable`. Receipts are recorded in
 * workspace-docs/repos/workspace-root/docs/ai-assistant-platform/
 * 2026-07-16-configurable-attached-ai-assistant-gap-analysis-and-implementation-plan.md
 * (codex: AAI-B002b1d, §7.19; claude: AAI-B002b2/E001c2b3, §7.27). Every
 * other provider, including the product-integrated qwen and crush, stays
 * non-runnable until its own receipt id is added here. Each receipt id cited
 * here must also be listed, with its record location, in
 * `capability-receipts.json`, which seeds MODEL_CAPABILITY_CATALOG.
 */
export const PROVIDER_CATALOG = {
  claude: {
    coordinates: { providerId: 'claude', backend: 'cli' },
    displayName: 'Claude Code',
    capabilityProfile: {
      supportsResume: true,
      supportsFork: false,
      supportsToolCalls: true,
      emitsToolCalls: true,
      executesToolLoop: true,
      supportsStreaming: true,
      supportsCostUsage: true,
      nativeToolControls: { mode: true, allowlist: false, blocklist: true },
      providerRequestCorrelation: {
        idempotencyKey: { accepted: false, enforcement: 'none' },
        restartLookup: { supported: false, lookupBy: [] },
      },
    },
    monitorTier: 'deep',
    posture: postureRef('claude-cli'),
    lifecycleRecipeRef: 'lifecycle/claude-cli',
    eventFidelity: { ...normalizedOnly, governance: true, usage: 'parsed' },
    upstream: {
      repo: 'anthropics/claude-code',
      docsUrl: 'https://docs.anthropic.com/en/docs/claude-code/overview',
      releaseFeed: 'https://github.com/anthropics/claude-code/releases.atom',
    },
    runtimeExecution: true,
    productIntegrated: true,
    ...qualifiedBy('AAI-B002b2/E001c2b3'),
    httpAdapterRouting: true,
    monitorIntrospection: 'deep',
    supportsReplay: true,
    approvalSupport: 'native',
    supportsPolicyProjection: true,
    supportsSkillProjection: true,
    toolControlSupport: { mode: 'none', allowlist: 'native', blocklist: 'native' },
  },
  codex: {
    coordinates: { providerId: 'codex', backend: 'cli' },
    displayName: 'Codex CLI',
    capabilityProfile: {
      supportsResume: true,
      supportsFork: false,
      supportsToolCalls: true,
      emitsToolCalls: true,
      executesToolLoop: true,
      supportsStreaming: true,
      supportsCostUsage: true,
      nativeToolControls: { mode: true, allowlist: false, blocklist: true },
      providerRequestCorrelation: {
        idempotencyKey: { accepted: false, enforcement: 'none' },
        restartLookup: { supported: false, lookupBy: [] },
      },
    },
    monitorTier: 'deep',
    posture: postureRef('codex-cli'),
    lifecycleRecipeRef: 'lifecycle/codex-cli',
    eventFidelity: {
      ...normalizedOnly,
      raw: true,
      governance: true,
      usage: 'parsed',
    },
    upstream: {
      repo: 'openai/codex',
      docsUrl: 'https://developers.openai.com/codex/cli/',
      releaseFeed: 'https://github.com/openai/codex/releases.atom',
    },
    runtimeExecution: true,
    productIntegrated: true,
    ...qualifiedBy('AAI-B002b1d'),
    httpAdapterRouting: true,
    monitorIntrospection: 'deep',
    supportsReplay: true,
    approvalSupport: 'native',
    supportsPolicyProjection: true,
    supportsSkillProjection: true,
    toolControlSupport: { mode: 'host-gated', allowlist: 'host-gated', blocklist: 'host-gated' },
  },
  gemini: {
    coordinates: { providerId: 'gemini', backend: 'cli' },
    displayName: 'Gemini CLI',
    capabilityProfile: {
      supportsResume: true,
      supportsFork: false,
      supportsToolCalls: true,
      emitsToolCalls: true,
      executesToolLoop: true,
      supportsStreaming: true,
      supportsCostUsage: true,
      nativeToolControls: { mode: true, allowlist: false, blocklist: false },
    },
    monitorTier: 'partial',
    posture: postureRef('gemini-cli'),
    lifecycleRecipeRef: 'lifecycle/gemini-cli',
    eventFidelity: { ...normalizedOnly, usage: 'parsed' },
    upstream: {
      repo: 'google-gemini/gemini-cli',
      docsUrl: 'https://geminicli.com/docs/',
      releaseFeed: 'https://github.com/google-gemini/gemini-cli/releases.atom',
    },
    runtimeExecution: true,
    productIntegrated: true,
    ...NOT_QUALIFIED,
    httpAdapterRouting: true,
    monitorIntrospection: 'partial',
    supportsReplay: false,
    approvalSupport: 'provider-config',
    supportsPolicyProjection: true,
    supportsSkillProjection: true,
    toolControlSupport: { mode: 'none', allowlist: 'none', blocklist: 'none' },
  },
  qwen: {
    coordinates: { providerId: 'qwen', backend: 'cli' },
    displayName: 'Qwen Code',
    capabilityProfile: {
      supportsResume: true,
      supportsFork: false,
      supportsToolCalls: true,
      emitsToolCalls: true,
      executesToolLoop: true,
      supportsStreaming: true,
      supportsCostUsage: true,
      nativeToolControls: { mode: true, allowlist: false, blocklist: true },
    },
    monitorTier: 'partial',
    posture: postureRef('qwen-cli'),
    lifecycleRecipeRef: 'lifecycle/qwen-cli',
    eventFidelity: { ...normalizedOnly, usage: 'parsed' },
    upstream: {
      repo: 'QwenLM/qwen-code',
      docsUrl: 'https://qwenlm.github.io/qwen-code-docs/',
      releaseFeed: 'https://github.com/QwenLM/qwen-code/releases.atom',
    },
    runtimeExecution: true,
    productIntegrated: true,
    ...NOT_QUALIFIED,
    httpAdapterRouting: true,
    monitorIntrospection: 'partial',
    supportsReplay: false,
    approvalSupport: 'provider-config',
    supportsPolicyProjection: true,
    supportsSkillProjection: true,
    toolControlSupport: { mode: 'none', allowlist: 'none', blocklist: 'none' },
  },
  goose: {
    coordinates: { providerId: 'goose', backend: 'cli' },
    displayName: 'Goose',
    capabilityProfile: {
      supportsResume: false,
      supportsFork: false,
      supportsToolCalls: true,
      emitsToolCalls: true,
      executesToolLoop: true,
      supportsStreaming: false,
      supportsCostUsage: false,
      nativeToolControls: { mode: false, allowlist: false, blocklist: false },
    },
    monitorTier: 'artifact-backed',
    posture: postureRef('goose-cli'),
    lifecycleRecipeRef: 'lifecycle/goose-cli',
    eventFidelity: normalizedOnly,
    upstream: {
      repo: 'block/goose',
      docsUrl: 'https://block.github.io/goose/',
      releaseFeed: 'https://github.com/block/goose/releases.atom',
    },
    runtimeExecution: true,
    productIntegrated: false,
    ...NOT_QUALIFIED,
    httpAdapterRouting: true,
    monitorIntrospection: 'artifact-backed',
    supportsReplay: false,
    approvalSupport: 'provider-config',
    supportsPolicyProjection: true,
    supportsSkillProjection: true,
    toolControlSupport: { mode: 'none', allowlist: 'none', blocklist: 'none' },
  },
  crush: {
    coordinates: { providerId: 'crush', backend: 'cli' },
    displayName: 'Crush',
    capabilityProfile: {
      supportsResume: false,
      supportsFork: false,
      supportsToolCalls: true,
      // Plain text transport does not observe Crush's native tool execution.
      emitsToolCalls: false,
      executesToolLoop: true,
      supportsStreaming: false,
      supportsCostUsage: false,
      nativeToolControls: { mode: true, allowlist: true, blocklist: true },
    },
    monitorTier: 'artifact-backed',
    posture: postureRef('crush-cli'),
    lifecycleRecipeRef: 'lifecycle/crush-cli',
    // Native database token fields are latest context snapshots, not run totals.
    eventFidelity: { ...normalizedOnly, usage: 'none' },
    upstream: {
      repo: 'charmbracelet/crush',
      docsUrl: 'https://github.com/charmbracelet/crush#readme',
      releaseFeed: 'https://github.com/charmbracelet/crush/releases.atom',
    },
    runtimeExecution: true,
    productIntegrated: true,
    ...NOT_QUALIFIED,
    httpAdapterRouting: true,
    monitorIntrospection: 'artifact-backed',
    supportsReplay: false,
    approvalSupport: 'provider-config',
    supportsPolicyProjection: true,
    supportsSkillProjection: true,
    toolControlSupport: { mode: 'native', allowlist: 'native', blocklist: 'native' },
  },
  'gemini-sdk': {
    coordinates: { providerId: 'gemini-sdk', backend: 'sdk' },
    displayName: 'Gemini SDK',
    capabilityProfile: {
      supportsResume: false,
      supportsFork: false,
      supportsToolCalls: true,
      emitsToolCalls: true,
      executesToolLoop: false,
      supportsStreaming: true,
      supportsCostUsage: true,
    },
    monitorTier: 'none',
    posture: postureRef('gemini-sdk'),
    eventFidelity: { ...normalizedOnly, usage: 'native' },
    upstream: {
      repo: 'googleapis/js-genai',
      docsUrl: 'https://ai.google.dev/gemini-api/docs',
      releaseFeed: 'https://github.com/googleapis/js-genai/releases.atom',
    },
    runtimeExecution: true,
    productIntegrated: false,
    ...NOT_QUALIFIED,
    httpAdapterRouting: false,
    monitorIntrospection: 'none',
    supportsReplay: false,
    approvalSupport: 'provider-config',
    supportsPolicyProjection: true,
    supportsSkillProjection: true,
    toolControlSupport: { mode: 'none', allowlist: 'none', blocklist: 'none' },
  },
  openrouter: {
    coordinates: { providerId: 'openrouter', backend: 'http' },
    displayName: 'OpenRouter',
    capabilityProfile: {
      supportsResume: false,
      supportsFork: false,
      supportsToolCalls: true,
      emitsToolCalls: true,
      executesToolLoop: false,
      supportsStreaming: true,
      supportsCostUsage: true,
    },
    monitorTier: 'none',
    posture: postureRef('openrouter-http'),
    eventFidelity: { ...normalizedOnly, usage: 'native' },
    upstream: {
      repo: 'OpenRouterTeam/openrouter-examples',
      docsUrl: 'https://openrouter.ai/docs/quickstart',
    },
    runtimeExecution: true,
    productIntegrated: true,
    ...NOT_QUALIFIED,
    httpAdapterRouting: true,
    monitorIntrospection: 'none',
    supportsReplay: false,
    approvalSupport: 'host-gated',
    supportsPolicyProjection: false,
    supportsSkillProjection: true,
    toolControlSupport: { mode: 'none', allowlist: 'none', blocklist: 'none' },
  },
  openai: {
    coordinates: { providerId: 'openai', backend: 'http' },
    displayName: 'OpenAI',
    capabilityProfile: {
      supportsResume: false,
      supportsFork: false,
      supportsToolCalls: true,
      emitsToolCalls: true,
      executesToolLoop: false,
      supportsStreaming: true,
      supportsCostUsage: true,
      nativeToolControls: { mode: true, allowlist: true, blocklist: true },
    },
    monitorTier: 'none',
    posture: postureRef('openai-http'),
    eventFidelity: { ...normalizedOnly, usage: 'native' },
    upstream: {
      repo: 'openai/openai-node',
      docsUrl: 'https://developers.openai.com/api/docs/',
      releaseFeed: 'https://github.com/openai/openai-node/releases.atom',
    },
    runtimeExecution: true,
    productIntegrated: true,
    ...NOT_QUALIFIED,
    httpAdapterRouting: true,
    monitorIntrospection: 'none',
    supportsReplay: false,
    approvalSupport: 'host-gated',
    supportsPolicyProjection: true,
    supportsSkillProjection: true,
    toolControlSupport: { mode: 'native', allowlist: 'native', blocklist: 'native' },
  },
  ollama: {
    coordinates: { providerId: 'ollama', backend: 'http' },
    displayName: 'Ollama',
    capabilityProfile: {
      supportsResume: false,
      supportsFork: false,
      supportsToolCalls: true,
      emitsToolCalls: true,
      executesToolLoop: false,
      supportsStreaming: true,
      supportsCostUsage: false,
      nativeToolControls: { mode: true, allowlist: true, blocklist: true },
    },
    monitorTier: 'partial',
    posture: postureRef('ollama-http'),
    eventFidelity: { ...normalizedOnly, usage: 'native' },
    upstream: {
      repo: 'ollama/ollama',
      docsUrl: 'https://github.com/ollama/ollama/blob/main/docs/api.md',
      releaseFeed: 'https://github.com/ollama/ollama/releases.atom',
    },
    runtimeExecution: true,
    productIntegrated: false,
    ...NOT_QUALIFIED,
    httpAdapterRouting: false,
    monitorIntrospection: 'partial',
    supportsReplay: false,
    approvalSupport: 'host-gated',
    supportsPolicyProjection: true,
    supportsSkillProjection: true,
    toolControlSupport: { mode: 'native', allowlist: 'native', blocklist: 'native' },
  },
  // Pi resume uses explicit host-owned session roots. Fork and host sandbox/budget
  // controls remain unsupported; tool filters do not imply zero-dispatch proof.
  pi: sdkHost('pi', 'Pi SDK (@earendil-works/pi-coding-agent)', 'earendil-works/pi', {
    supportsResume: true, supportsFork: false, supportsToolCalls: true,
    emitsToolCalls: true, executesToolLoop: true, supportsStreaming: true, supportsCostUsage: true,
    supportsZeroToolDispatch: false,
    nativeToolControls: { mode: false, allowlist: true, blocklist: true },
  }, { mode: 'none', allowlist: 'native', blocklist: 'native' }, 'native', '22.19.0'),
  // OpenCode attaches only to an explicit loopback host; no owned-server mode.
  // A final assistant message is not a measured whole-turn usage transcript.
  opencode: sdkHost('opencode', 'OpenCode SDK (@opencode-ai/sdk)', 'anomalyco/opencode', {
    supportsResume: true, supportsFork: false, supportsToolCalls: true,
    emitsToolCalls: true, executesToolLoop: true, supportsStreaming: true, supportsCostUsage: false,
    nativeToolControls: { allowlist: true, blocklist: true },
  }, { mode: 'none', allowlist: 'native', blocklist: 'native' }, 'none'),
  // Cline is a standalone subprocess SDK host. No resume, hub or fork mode.
  cline: sdkHost('cline', 'Cline SDK (@cline/sdk)', 'cline/cline', {
    supportsResume: false, supportsFork: false, supportsToolCalls: true,
    emitsToolCalls: true, executesToolLoop: true, supportsStreaming: true, supportsCostUsage: false,
    nativeToolControls: { mode: true, allowlist: false, blocklist: false },
  }, { mode: 'native', allowlist: 'none', blocklist: 'none' }, 'native', '22.0.0'),
} satisfies Record<Exclude<AdapterProviderId, 'acp'>, ProviderCatalogEntry>
