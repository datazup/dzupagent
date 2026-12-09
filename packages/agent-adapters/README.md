# @dzupagent/agent-adapters

AI agent CLI/SDK adapters for DzupAgent. This package standardizes provider integrations (Claude, Codex, Gemini, Qwen, Crush), routing, fallback execution, orchestration patterns, structured output, approvals, recovery, and workflow composition.

## Installation

```bash
yarn add @dzupagent/agent-adapters
# or
npm install @dzupagent/agent-adapters
```

## Complexity-based execution policy

The package root exports `selectTaskExecutionRoute`, `replayTaskRoutingDecision`,
`bindTaskExecutionRoute` and `assertTaskExecutionBinding`. These compile a host-assessed
`TaskComplexityProfile` and qualified offer snapshots into the existing
deterministic `rule` selector. They perform no provider calls or quota writes.

| Task | Admission and preference |
|---|---|
| C0/C1 implementation | Qualified coding capability; lowest estimated cost, then latency |
| C2 implementation | Strong coding qualification; supported effort at level 3 (high) or above |
| C3 implementation, architecture or security | Strong C3 qualification; highest supported effort; an eligible independent reviewer |
| Review | Exclude the implementer's model identity; prefer a different provider family |

Offers pin the provider, model revision, execution profile, catalog digest,
qualification evidence, supported provider-native effort names, observed health,
context/output limits, estimated cost in USD micros, and timestamped quota.
Each quota observation identifies its accounting `poolRef`. C3 checks the
combined implementation/review token estimate when both consume that pool,
as well as their combined estimated cost. Conflicting observations of the
same pool are invalid; distinct provider/model names do not establish separate
quota pools. `TaskRoutingRequest.maxObservationAgeMs` bounds the age of both
health and quota observations. Future or stale observations cannot qualify an
offer. The freshness limit and observations are retained for replay.
Effort levels are portable positive integers: level 3 means high. Catalog owners
must qualify this mapping for each concrete profile; names are never guessed
from provider names. Unknown cost/capacity or missing qualification is invalid.
Insufficient context, cost budget, quota, capabilities or health excludes an
offer before the existing selector applies host constraints and transitions.
The host obtains fresh observations and reserves quota before dispatch;
selection is a snapshot, not a reservation or review verdict.

```ts
import {
  assertTaskExecutionBinding,
  bindTaskExecutionRoute,
  selectTaskExecutionRoute,
} from '@dzupagent/agent-adapters'

// request: TaskRoutingRequest with qualified immutable offer snapshots.
const decision = selectTaskExecutionRoute(request)
const binding = bindTaskExecutionRoute(decision, { target, prompt, persona })
assertTaskExecutionBinding(decision, binding)
// Persist decision and binding before dispatch. Configure the selected adapter
// using binding.offer and the exact binding.taskRouting.effort.

// C3 also pins an independent reviewer route. Bind its target and review prompt.
const reviewBinding = bindTaskExecutionRoute(
  decision,
  { target: reviewerTarget, prompt: reviewPrompt, persona: reviewerPersona },
  'reviewer',
)
```

Every returned decision and binding is a detached, recursively frozen snapshot.
The decision retains all inputs, eligibility reasons, policy and selector
receipts. Replay recomputes selection and rejects tampering. The predispatch
guard also rejects a changed effort or review policy that has been rehashed.
The existing
`AiExecutionBinding` includes optional `taskRouting` context in its canonical
digest, including the exact effort and review identities. Legacy bindings
remain readable. A different model/profile/effort requires a new decision and
binding; never relabel a fallback attempt with the original decision.

## Provider requirements

`@dzupagent/agent-adapters` unifies several provider backends under one interface.

| Provider | Adapter | Runtime dependency |
|---|---|---|
| Claude | `ClaudeAgentAdapter` | `@anthropic-ai/claude-agent-sdk` (optional dependency in package) |
| Codex | `CodexAdapter` | `@openai/codex-sdk` (optional dependency in package) |
| Gemini | `GeminiCLIAdapter` | `gemini` CLI available in `PATH` |
| Qwen | `QwenAdapter` | OpenAI-compatible endpoint and/or `qwen` CLI |
| Crush | `CrushAdapter` | `crush` CLI available in `PATH` |

## CLI-based execution (no API keys needed)

The Claude and Codex adapters wrap their respective **CLI tools**, not the
raw HTTP API. They reuse the authentication that the user has already
configured on the machine via `claude login` / `codex login`.

- `ClaudeAgentAdapter` uses `@anthropic-ai/claude-agent-sdk`, which
  communicates with the locally authenticated `claude` CLI.
- `CodexAdapter` uses `@openai/codex-sdk`, which communicates with the
  locally authenticated `codex` CLI.

This means you do **not** need `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in
your environment — the CLIs handle authentication themselves. If you do
pass `apiKey` via `AdapterConfig` it is forwarded to the SDK and
overrides whatever the CLI was using; otherwise the adapters rely on
the CLI's stored credentials.

`healthCheck()` reports both `sdkInstalled` (the SDK package is
importable) and `cliAvailable` (the underlying CLI binary responds to
`--version`) so callers can degrade gracefully when either side is
missing.

## Local ACP v1 sessions

The `@dzupagent/agent-adapters/acp` subpath is for a trusted local host, not the
built-in provider catalog. `probeAcpReadiness(spec)` opens and tears down a v1
session without prompting or authenticating. `AcpSession.open(spec, localSessionId)`
opens a separate live session. Call `session.prompt({ prompt, signal }, onEvent)`
for each turn; it emits adapter events and returns the terminal event. A live
session refuses overlapping turns. Call `session.close()` or abort its lifetime
signal on revocation or shutdown. After `ACP_SESSION_LOST`, start a new Agents
session rather than retrying or replaying the prompt. Keep native ACP state and
the launch spec local; the caller owns installation revisions and authorization.

The restricted launcher currently requires x64 or arm64 Linux with `/usr/bin/bwrap`
support for user/PID/network namespaces, FD mounts and seccomp, and a merged `/usr`
runtime. Use dedicated, disjoint host directories outside the Worker user's home
and state: an executable and its packaged dependencies under `agentRoot`, a
`workspaceRoot`, and an `agentHome` containing only that agent's local sign-in
state. Supply Worker key/state locations in `protectedPaths`. The agent, workspace
and agent home appear as `/agent`, `/workspace` and `/agent-home`; use those paths
in arguments. Keep these roots free of other clients' data, shared IPC endpoints,
and mounts or hard links to sensitive files. The Worker environment is not inherited.

Network access is disabled by default. If needed, an administrator must provision
a dedicated namespace under `/run/netns` with the intended egress policy and grant
the launcher permission to join it via `/usr/bin/nsenter`. Supply a resolver file
for that namespace if needed. There is no shared-network or unsandboxed fallback.
The client provides no filesystem, terminal, or MCP access, and denies permission
requests. The subprocess fixture suite requires working Bubblewrap and `/usr/bin/node`.

## Factory functions

In addition to the adapter classes, this package exports thin factory
functions for callers that prefer a functional setup style or that
resolve adapters dynamically by name:

```ts
import { createClaudeAdapter, createCodexAdapter } from '@dzupagent/agent-adapters'

const claude = createClaudeAdapter({ model: 'claude-sonnet-4-7', sandboxMode: 'workspace-write' })
const codex  = createCodexAdapter({ model: 'gpt-5.4', sandboxMode: 'workspace-write' })
```

The CJS-to-ESM `scripts/lib/agent-bridge/run.mjs` resolves adapters by
the convention `create<ProviderId>Adapter` first and falls back to the
class export `<ProviderId>AgentAdapter` / `<ProviderId>Adapter`. Adding a
factory keeps the bridge's preferred resolution path stable.

## Agent Bridge (automation / CJS scripts)

The `scripts/lib/agent-bridge/` integration bridges Node.js **CJS**
automation scripts (audit runners, agent-planning scripts, scheduled
workers) to these **ESM** adapters via a JSON-over-stdin/stdout
protocol. This avoids dragging the entire `scripts/` tree onto ESM
just to use the adapter registry.

The bridge supports three actions today:

| Action | Purpose |
|---|---|
| `registry-run` | Spawn `ProviderAdapterRegistry.executeWithFallback()` for one provider, stream events back, and return the collected event list. |
| `store-event` | Append a single event to `ScriptRunEventStore`. |
| `store-summary` | Write a run-level summary record. |

CJS callers invoke the bridge through `scripts/lib/agent-bridge/invoke.js`,
which spawns `run.mjs`, pipes the JSON request on stdin, and parses the
JSON response on stdout. This is the same path used by
`scripts/lib/claude/provider.js` so all script-based Claude/Codex calls
flow through the registry rather than hitting an API directly.

### Event streaming and NDJSON tail-f

While the bridge runs, every `AgentEvent` is appended to two log files:

- `adapterOutputLogPath` — human-readable log lines (one per event).
- `adapterStatusLogPath` — **NDJSON** records (one JSON object per line)
  suitable for `tail -f` consumption by dashboards, terminals, or
  log-shipping agents.

The registry now also emits `adapter:progress` events tagged with
`phase: 'registry:routing'` (one routing decision per call) and
`phase: 'registry:primary_attempt' | 'registry:fallback_attempt'` (one
per fallback attempt). These show up in the NDJSON stream so you can
observe routing decisions live without instrumenting every adapter
manually.

### Per-execution timeout

`ProviderAdapterRegistry` accepts `executionTimeoutMs` in its
constructor config and also honors `input.options.timeoutMs` per call.
If a single attempt does not produce a terminal `adapter:completed`
event within the timeout, the registry aborts that attempt (via
`AbortController`), tags the failure with `code: 'ADAPTER_TIMEOUT'`,
and proceeds to the next provider in the fallback chain.

```ts
const registry = new ProviderAdapterRegistry({ executionTimeoutMs: 120_000 })
registry.registerProductionAdapters([
  createClaudeAdapter(),
  createCodexAdapter(),
])

for await (const event of registry.executeWithFallback(
  { prompt: '...', options: { timeoutMs: 60_000 } }, // per-call override
  { prompt: '...', tags: ['code'] },
)) {
  console.log(event.type, event.providerId)
}
```

## Core design

- **Unified adapter contract** via `AgentCLIAdapter` and `AgentEvent` stream (`adapter:started`, `adapter:message`, `adapter:tool_call`, `adapter:tool_result`, `adapter:stream_delta`, `adapter:completed`, `adapter:failed`).
- **Provider routing + fallback** via `ProviderAdapterRegistry` and routing strategies (`TagBasedRouter`, `CostOptimizedRouter`, `RoundRobinRouter`, `CompositeRouter`, `CapabilityRouter`, `ContextAwareRouter`).
- **High-level orchestration** through `OrchestratorFacade` / `createOrchestrator` (`run`, `parallel`, `race`, `supervisor`, `mapReduce`, `bid`, `chat`).
- **Operational controls** including cost tracking/optimization, guardrails, approval gates, recovery copilot, checkpoints, and run management.

## Features in detail

### 1) Multi-provider adapter layer

- Built-in adapters: `ClaudeAgentAdapter`, `CodexAdapter`, `GeminiCLIAdapter`, `QwenAdapter`, `CrushAdapter`.
- Session lifecycle support:
  - `execute(input)`
  - `resumeSession(sessionId, input)`
  - `interrupt()`
  - `healthCheck()`
  - `listSessions()` / `forkSession()` (when provider supports it)
- All providers emit the same normalized event model, so orchestration code can stay provider-agnostic.

### 2) Registry, routing, and fallback execution

- `ProviderAdapterRegistry` registers adapters and executes with router-selected primary + fallback providers.
- Health-aware selection with circuit breaker integration from `@dzupagent/core`.
- Router options:
  - **Tag based** (`TagBasedRouter`) for heuristics by task tags.
  - **Cost optimized** (`CostOptimizedRouter`) for low-cost routing.
  - **Round robin** (`RoundRobinRouter`) for balanced distribution.
  - **Capability based** (`CapabilityRouter`) for tool/reasoning/latency needs.
  - **Context aware** (`ContextAwareRouter`) for context-window fit.

### 3) Orchestration patterns (single facade)

`OrchestratorFacade` wraps registry + event bridge + cost tracking + session registry.

- `run(prompt, options)` — simplest route-and-execute API.
- `parallel(prompt, options)` — run across multiple providers and merge.
- `race(prompt, providers?)` — first successful provider wins.
- `supervisor(goal, options)` — task decomposition and delegated execution.
- `mapReduce(input, options)` — chunk/map/reduce for large inputs.
- `bid(prompt, options)` — contract-net style provider bidding.
- `chat(prompt, options)` — multi-turn workflow with session continuity.

### 4) Runtime tool bridge for compiled flows

Compiled `dzupflow/v1` runtime leaves lower to `dzup.runtime.*` tool nodes in
`@dzupagent/agent`. Use `createAdapterRuntimeToolHandlers` to execute those
nodes through an adapter orchestrator without writing per-tool glue.

```ts
import { PipelineRuntime } from '@dzupagent/agent/pipeline'
import {
  ClaudeAgentAdapter,
  CodexAdapter,
  createOrchestrator,
} from '@dzupagent/agent-adapters'
import { createAdapterRuntimeToolHandlers } from '@dzupagent/agent-adapters/pipeline'

const orchestrator = createOrchestrator({
  adapters: [new ClaudeAgentAdapter(), new CodexAdapter()],
})

const runtime = new PipelineRuntime({
  definition: compiledPlanningDag,
  nodeExecutor: fallbackExecutor,
  runtimeToolHandlers: createAdapterRuntimeToolHandlers({ orchestrator }),
  runtimeToolReadiness: 'fail_fast',
})

await runtime.execute()
```

The bridge maps `prompt`, `worker.dispatch`, `adapter.run`, `adapter.race`,
`adapter.parallel`, and `adapter.supervisor` to the facade's `run`, `race`,
`parallel`, and `supervisor` APIs. The optional `validate` port remains
host-provided so apps can decide whether validation references execute command
suites, JSON schema checks, policy checks, or app-specific validators.
Use `runtimeToolReadiness: 'fail_fast'` to reject missing handlers before
execute/resume/redelivery starts. Adapter bridge results preserve provider
session refs on successful, failed, and cancelled runtime nodes so resumable
hosts can persist provider session provenance outside the node output payload.

### 5) Context-aware routing and injection

- `ContextAwareRouter` estimates token usage and routes to providers with sufficient effective context window.
- Built-in context window defaults for all supported providers; configurable safety margin and token estimator.
- `ContextInjectionMiddleware` manages prioritized context chunks, applies token-budget filtering, and injects context into prompt or system prompt.

### 6) Safety and governance features

- `AdapterGuardrails` / `AdapterStuckDetector` — runtime budget and stall detection.
- `AdapterApprovalGate` — human-in-the-loop approval (`auto`, `required`, `conditional`), timeout handling, and webhook/event notifications.
- `AdapterRecoveryCopilot` / `ExecutionTraceCapture` — analyze failures and suggest or apply recovery strategies.

### 7) Structured outputs and protocol adaptation

- `StructuredOutputAdapter` retries and validates model output against schemas.
- Built-in schemas:
  - `JsonOutputSchema<T>`
  - `RegexOutputSchema`
- Optional format-instruction injection and fallback provider rotation on parse failures.

### 8) Stateful and persistent execution

- `SessionRegistry` for workflow-scoped conversation/session tracking.
- `WorkflowCheckpointer`, `InMemoryCheckpointStore`, `FileCheckpointStore` for resumable workflows.
- `RunManager` for run lifecycle tracking, stats, pruning, and event emission.

### 9) Additional platform utilities

- `AdapterTracer` for trace spans/events.
- `StreamingHandler` for stream formatting and progress output.
- `ABTestRunner` + scorers (`LengthScorer`, `ExactMatchScorer`, `ContainsKeywordsScorer`) for provider evaluation.
- `MCPToolSharingBridge` for tool-sharing workflows.
- `AdapterHttpHandler` for exposing adapter orchestration via HTTP endpoints.
- `AdapterLearningLoop` / `ExecutionAnalyzer` for adaptive provider performance feedback.

## Usage examples

### Example 1: Quick start with the orchestrator facade

```ts
import { createEventBus } from '@dzupagent/core'
import {
  createOrchestrator,
  ClaudeAgentAdapter,
  CodexAdapter,
} from '@dzupagent/agent-adapters'

const eventBus = createEventBus()

const orchestrator = createOrchestrator({
  adapters: [
    new ClaudeAgentAdapter({ apiKey: process.env.ANTHROPIC_API_KEY }),
    new CodexAdapter({ apiKey: process.env.OPENAI_API_KEY }),
  ],
  eventBus,
  enableCostTracking: true,
})

const runResult = await orchestrator.run('Fix the flaky test in packages/server', {
  tags: ['code', 'reasoning'],
})

console.log(runResult.providerId, runResult.result)
console.log(orchestrator.getCostReport())

const firstWinner = await orchestrator.race('Summarize this changelog quickly', ['claude', 'codex'])
console.log(firstWinner.providerId, firstWinner.result)
```

### Example 2: Context-aware routing + prioritized context injection

```ts
import {
  ContextAwareRouter,
  ContextInjectionMiddleware,
  type AdapterProviderId,
  type TaskDescriptor,
} from '@dzupagent/agent-adapters'

const router = new ContextAwareRouter({
  safetyMargin: 0.2,
  defaultOutputTokens: 3000,
})

const injections = new ContextInjectionMiddleware({
  position: 'prepend',
  maxContextTokens: 20_000,
})

injections.addInjections([
  { label: 'RepoContext', content: 'Monorepo uses Yarn workspaces and tsup.', priority: 10, required: true },
  { label: 'RecentErrors', content: 'Type errors in package server...', priority: 8 },
])

const input = { prompt: 'Plan a safe refactor of the router module.' }
const task: TaskDescriptor = { prompt: input.prompt, tags: ['reasoning'] }

const decision = router.route(task, ['claude', 'codex', 'gemini'])
const chosenProvider: AdapterProviderId = decision.provider === 'auto' ? 'claude' : decision.provider

const enriched = injections.enrichInput(input, chosenProvider, router)
console.log(chosenProvider, enriched.prompt)
```

### Example 3: Human approval gate before execution

```ts
import { createEventBus } from '@dzupagent/core'
import {
  AdapterApprovalGate,
  ClaudeAgentAdapter,
  type ApprovalContext,
} from '@dzupagent/agent-adapters'

const eventBus = createEventBus()

const gate = new AdapterApprovalGate({
  mode: 'required',
  timeoutMs: 60_000,
  eventBus,
})

const adapter = new ClaudeAgentAdapter({ apiKey: process.env.ANTHROPIC_API_KEY })

const context: ApprovalContext = {
  runId: 'run-42',
  description: 'Apply production DB migration',
  providerId: 'claude',
  estimatedCostCents: 125,
  tags: ['production', 'migration'],
}

// Simulate external approval (e.g., from an HTTP endpoint/webhook handler)
setTimeout(() => {
  const pending = gate.listPending()[0]
  if (pending) gate.grant(pending.requestId, 'release-manager')
}, 1000)

for await (const event of gate.guard(context, adapter.execute({ prompt: 'Execute migration steps safely' }))) {
  console.log(event.type)
}
```

### Example 4: Validate structured JSON output

```ts
import {
  ProviderAdapterRegistry,
  ClaudeAgentAdapter,
  StructuredOutputAdapter,
  JsonOutputSchema,
} from '@dzupagent/agent-adapters'

interface ReleasePlan {
  steps: string[]
  risk: 'low' | 'medium' | 'high'
}

const registry = new ProviderAdapterRegistry()
registry.register(new ClaudeAgentAdapter({ apiKey: process.env.ANTHROPIC_API_KEY }))

const planSchema = new JsonOutputSchema<ReleasePlan>(
  'release-plan',
  (data) => {
    const candidate = data as Partial<ReleasePlan>
    if (!Array.isArray(candidate.steps)) {
      throw new Error('steps must be an array')
    }
    if (candidate.risk !== 'low' && candidate.risk !== 'medium' && candidate.risk !== 'high') {
      throw new Error('risk must be low|medium|high')
    }
    return { steps: candidate.steps.map(String), risk: candidate.risk }
  },
  'a JSON object: {"steps": string[], "risk": "low"|"medium"|"high"}',
)

const structured = new StructuredOutputAdapter(registry, { maxRetries: 2 })

const result = await structured.execute(
  { prompt: 'Return a deployment release plan as JSON' },
  planSchema,
)

if (result.result.success) {
  console.log(result.result.value.steps)
}
```

### Example 5: Build and run an adapter workflow DSL

```ts
import {
  ProviderAdapterRegistry,
  ClaudeAgentAdapter,
  CodexAdapter,
  defineWorkflow,
} from '@dzupagent/agent-adapters'

const registry = new ProviderAdapterRegistry()
registry.register(new ClaudeAgentAdapter({ apiKey: process.env.ANTHROPIC_API_KEY }))
registry.register(new CodexAdapter({ apiKey: process.env.OPENAI_API_KEY }))

const workflow = defineWorkflow({ id: 'pr-review' })
  .step({ id: 'summary', prompt: 'Summarize this diff:\n{{state.diff}}', tags: ['reasoning'] })
  .parallel([
    { id: 'security', prompt: 'Security review:\n{{prev}}', tags: ['security'] },
    { id: 'performance', prompt: 'Performance review:\n{{prev}}', tags: ['performance'] },
  ])
  .transform('compose', (state) => ({
    ...state,
    report: `Security:\n${String(state['security'])}\n\nPerformance:\n${String(state['performance'])}`,
  }))
  .step({ id: 'final', prompt: 'Write final review:\n{{state.report}}', preferredProvider: 'claude' })
  .build()

const workflowResult = await workflow.run(registry, {
  initialState: { diff: '...' },
  onEvent: (event) => console.log(event.type),
})

console.log(workflowResult.success, workflowResult.finalState)
```

## Main exports (by area)

- **Adapters:** `ClaudeAgentAdapter`, `CodexAdapter`, `GeminiCLIAdapter`, `QwenAdapter`, `CrushAdapter`
- **Registry/routing:** `ProviderAdapterRegistry`, `TagBasedRouter`, `CostOptimizedRouter`, `RoundRobinRouter`, `CompositeRouter`, `CapabilityRouter`, `ContextAwareRouter`
- **Orchestration:** `OrchestratorFacade`, `createOrchestrator`, `SupervisorOrchestrator`, `ParallelExecutor`, `MapReduceOrchestrator`, `ContractNetOrchestrator`
- **Workflow/session/persistence:** `defineWorkflow`, `AdapterWorkflowBuilder`, `SessionRegistry`, `WorkflowCheckpointer`, `RunManager`, `FileCheckpointStore`
- **Pipeline/runtime bridge:** `AdapterPipeline`, `PolicyEnforcementPipeline`, `createAdapterRuntimeToolHandlers`, `createAdapterRuntimeToolPorts`
- **Controls/safety:** `AdapterGuardrails`, `AdapterApprovalGate`, `AdapterRecoveryCopilot`, `CostTrackingMiddleware`, `CostOptimizationEngine`
- **Output/streaming/observability:** `StructuredOutputAdapter`, `JsonOutputSchema`, `RegexOutputSchema`, `StreamingHandler`, `AdapterTracer`
- **Integration surfaces:** `AdapterHttpHandler`, `createAdapterPlugin`, `AgentIntegrationBridge`, `MCPToolSharingBridge`

## License

MIT
