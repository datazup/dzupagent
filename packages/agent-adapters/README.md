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

## Experimental ACP client

`@dzupagent/agent-adapters/acp` is an Agent Client Protocol (version 1, JSON-RPC
over stdio) client. It is experimental: the `acp` provider id is in the provider
catalog as unqualified and not runnable, and it is in none of the run-time
allow-lists, so nothing selects it by accident.

**Trust boundary.** The program that calls this library is trusted: its option
objects, launcher, callbacks and abort signals are expected to behave like plain
values and standard objects. The agent process, every message it sends and every
file an instance record names are untrusted and are checked. A host object that
changes between two reads or throws from a standard method is outside what the
client defends against.

- `new AcpAdapter({ launcher })` is an `AgentCLIAdapter`. The launcher is
  required: the adapter has no default way to start an agent, and brings no
  sandbox. The host decides where the process runs. `createPlainAcpLauncher()`
  starts the executable with the record's fixed arguments, no shell and an
  environment of exactly the record's `env` entries (`env.set` and the named
  `env.passThrough` values), and `HOME` set to the record's `agentHome`. The host
  cannot add or override an entry: the launcher has no `env` option.
  Nothing of the parent environment reaches the agent, not even
  `PATH`, `LANG`, `LC_ALL` or `TMPDIR` or `NODE_OPTIONS`: a record that needs a
  `PATH` sets it in `env.set`, so it is part of the digest. Node itself copies
  `NODE_V8_COVERAGE` from its own environment into a child; the launcher keeps
  it out with an own key, so a coverage run of the host does not reach the
  agent. Node adds `NODE_OPTIONS` (the host's permission flags) to every child when
  the host Node itself runs with the permission model (`--permission`;
  `process.permission` is defined), whatever the environment object says, and
  the record does not grant that entry. So the plain launcher refuses to start
  an agent under the permission model: it throws a refusal (`launcher_refused`,
  one line naming the reason) before any spawn; `run` ends with exit 13, the
  adapter with `ACP_INSTANCE_INVALID` and `probe` with exit 13. The contained
  launcher of a later wave is the route for such hosts. Standard error is
  discarded unless the host passes a `StderrTail` (`createPlainAcpLauncher({
  stderrTail })`), which keeps the last 8 KiB in memory. The launcher contains
  nothing: contain the whole program yourself.
- Each execution names its agent in `input.options.acpInstance`:
  `{ record, expectedDigest, role }`. `record` is a
  `datazup/acp-agent-instance/v1` record, `expectedDigest` the
  `sha256:` digest of its canonical form that a lane plan or assignment bound,
  and `role` is `reviewer` or `interactive`. Before any process starts the
  adapter checks the caller's input (a prompt that is a non-blank string within
  the cap, an absolute working directory, a known role) and then parses the
  record strictly (unknown keys, relative paths, shell
  metacharacters in the executable path and out-of-range timeouts are
  refused), compares the digest, checks that the role does not exceed
  `roleCeiling` and hashes the executable against `binarySha256`. Any mismatch
  gives one `adapter:failed` event with `ACP_INSTANCE_INVALID`, the reason
  (`record_invalid`, `digest_mismatch`, `binary_mismatch`, `binary_unreadable`,
  `bound_file_mismatch`, `bound_file_unreadable`, `role_exceeds_ceiling`,
  `role_unsupported`) in its text, and no process. A prompt that is empty, not
  a string or over the cap gives `ACP_PROMPT_INVALID`, and no process starts.
  The executable is read just before the start; make its directory writable by
  its owner only. `input.workingDirectory` must be absolute.
- Record fields: `schema`, `id`, `agent`, `version`, `executablePath`, `argv`,
  `binarySha256` (lowercase hex), `setupTimeoutMs` (1 to 300 000; real agents
  need 2 s to 63 s), `billing` (`subscription`, `metered` with a `meterRoute`,
  or `local`), optional `egressProfile`, `agentHome`, `roleCeiling`
  (`interactive` < `reviewer` < `implementer`), `qualification` (evidence
  references), optional `sessionMode`, optional `configOptions`, optional `env`,
  optional `boundFiles` and optional `limits`. `configOptions` is a map (at most
  16) from option id to a string or boolean value, part of the digest: right
  after `session/new` and the mode, in id order, each id must be among the
  `configOptions` the agent offered and the value among the option's values,
  then the client sends `session/set_config_option`; anything else, or a
  refusal, ends the run before any prompt with `ACP_CONFIG_UNAVAILABLE` (OpenCode
  offers model and mode this way and no `modes` field). `sessionMode` is a
  mode id the agent must offer in its `session/new` answer; the client sets it
  with `session/set_mode` before any prompt and ends with `ACP_MODE_UNAVAILABLE`
  when it is not offered or refused. `env.set` holds literal settings,
  `env.passThrough` names copied from the launching environment when present;
  a name that looks like a credential carrier (SECRET, TOKEN, PASSWORD, COOKIE,
  CREDENTIAL, KEY as a word or a suffix, or a name segment split at `_` that
  is AUTH, AUTHORIZATION, BEARER, PASSPHRASE, PAT, DSN or KEYFILE; `PATH` is
  not `PAT`), `HOME` and `LD_*` are refused in both. Values are not scanned.
  Secrets never go into a record. If the agent reports a mode other than
  `sessionMode` during a turn (`current_mode_update`), the turn fails with
  `ACP_MODE_UNAVAILABLE` and the session closes. Compute the digest with
  `acpInstanceDigest(record)`. Records live under the principal's runtime root,
  never in a repository.
- What the hash binds. `binarySha256` binds the one file at `executablePath`.
  For an executable that is not one native binary (`/usr/bin/node` with a
  script, a shebang script) list the interpreter and the script in
  `boundFiles`, `[{ path, sha256 }]` with absolute paths (at most 32, no
  duplicate); every file is hashed before the start, any difference or loss
  refuses the run, and the list is part of the digest. Still unbound: a module
  tree or data the script loads, and the gap between the check and the start.
  Bound files are checked when the instance is verified and are not checked
  again right before the start; only the executable path is.
  The files are read as regular files only (a FIFO, a device or a directory is
  refused as unreadable), the executable is hashed last, and right before the
  start the executable path must still resolve to the file that was hashed. That
  narrows the gap; it does not close it: a file replaced in place under the same
  resolved path after the hash is not seen. That last look is asynchronous (no
  synchronous file system call stands between the command line and the start, so
  a deadline or a signal still runs while a file system stalls) and is followed
  by one more look at the cancel state and then, in the same synchronous step, by
  the start.
  The controls for those are the read-only release folder of the installer
  and the contained lane the agent runs in.
- `limits` in a record (`maxPromptBytes`, `maxFrameBytes`,
  `maxSessionWireBytes` (bytes of the agent's stdout; its stderr is not counted, only its last 8 KiB are kept), `maxTurnTextBytes`, `maxSessionFrames`, each a positive
  whole number below a fixed ceiling) are part of the digest and win over the
  host's values; a limit the record does not name keeps the host's value or
  the documented default (512 KiB a frame, 16 MiB and 16 384 frames a session,
  1 MiB a prompt and a turn's text). The same limits bind `probe` (which has no
  host). The clip sizes of event output (8192 characters a tool output, 200 characters a
  title, 50 plan entries, 64 KiB (65536 bytes of UTF-8 JSON, counted as the probe record is written: indented with two spaces) and 64 levels of raw capabilities in a probe record; the raw input of a tool call
  that is nested deeper than 64 levels is passed on as an empty string) have no
  field in the record and are fixed. The caller's deadline and the other timers
  are not in the record.
- A turn is submitted, running or ended. Only a prompt response that carries a
  stop reason ends it. `end_turn`, `max_tokens`, `max_turn_requests` and
  `refusal` give `adapter:completed` with that `stopReason`; `cancelled`, a
  timeout, an output limit, a lost process, a sign-in requirement and a protocol
  version other than 1 give `adapter:failed` with an `ACP_*` or
  `EXECUTION_CANCELLED` code.
- Follow-up turns go to the same live session through
  `resumeSession(sessionId, input)`. There is no session load or resume, no MCP
  server is passed, and a prompt is never sent again after the process is lost.
  `resumeSession` is a further turn on a live session of the same adapter
  process, and `isResume: true` on `adapter:started` means only that: the client
  never sends `session/load` or `session/resume` (the probe record only reports
  what an agent offers).
  Call `closeSession` or `dispose` to end sessions; idle sessions expire.
- The client offers no file and no terminal capability. Permission requests are
  refused for role `reviewer` (the `reject_once` option when offered, otherwise
  `cancelled`). For role `interactive` they arrive as
  `adapter:interaction_required` with `kind: 'permission'` and the choices in
  `options`; answer with `respondInteraction(interactionId, optionId)`, or refuse with
  `refuseInteraction(interactionId)`, which no agent-offered option id can turn
  into an approval.
- Answers to `respondInteraction` (ambiguity never approves). An answer that is
  byte-equal to an offered option id is that option: a `reject_*` option is
  selected whatever its id looks like (even `Yes`); an `allow_once` option is
  selected unless the answer, trimmed and lower-cased, is one of `no`, `deny`,
  `reject`, `refuse`, `cancel` (then it is a refusal); any other approving kind
  (`allow_always`) is selected by its exact id only when the answer is neither
  a refusal word nor an approval word (`yes`, `approve`), so a generic approval
  word never gives more than `allow_once`. Any other answer is
  trimmed and lower-cased and then read as a word: the five refusal words
  refuse, `yes` and `approve` select the first `allow_once` option, and an
  answer that matches a `reject_*` option id in that trimmed, lower-cased form
  is a refusal too; everything else refuses. A refusal selects a `reject_once`
  option only when its id is unique in the offer, else the outcome is
  `cancelled`.
- What the agent gets and what the event says. A permission answer that arrives
  after a cancel, a timeout or the close of the session is not sent: the agent
  gets `cancelled`, and the `adapter:interaction_resolved` event (emitted
  before the terminal event) reports that same outcome (answer `cancelled`). A
  request that is still pending when the turn ends normally gets `cancelled` on
  the wire and NO resolution event. A selected answer is written before any
  `session/cancel` of the same turn: a cancel that comes while the answer is on
  its way to the SDK is sent one macrotask later. The resolution event is
  emitted one macrotask after the answer was handed to the SDK (`setImmediate`),
  so a `cancel()` or `close()` from that event follows the answer on the wire,
  and it comes before the terminal event of its turn; once the client has
  processed the agent's stop reason the turn's outcome is final, and `cancel()`
  or the host's abort signal no longer changes it. A cancel that was waiting
  for that macrotask is dropped if the turn ended or a later turn began. For role `reviewer` the event's
  `answer` is the option id that was written, or `cancelled`.
- A permission request is checked in two halves. WIRE (before the SDK sees the frame; the session ends with
  `ACP_FRAME_INVALID`, no interaction event, no pending state, no outcome written, for both roles, whatever the SDK would
  strip or drop): the request is wrong in TYPE or carries an invalid IDENTIFIER, that is `params` or `toolCall` is no
  object, `sessionId` is no session id (a string of 1 to 4096 characters), `toolCallId` is not a valid id, a `title` that is present is no string, `options` is no
  list, an option is no object, an `optionId` is not a valid id (1 to 1024 characters) or `name` or `kind` is no string.
  BROKER (behind the SDK; the request is answered `cancelled`, with no interaction event and no pending state, and the
  session continues): an option `kind` string that is not `allow_once`, `allow_always`, `reject_once` or `reject_always`,
  no option at all, more than 16 options, or a repeated option id. An unknown `kind` string is therefore never a dead
  session: the SDK's own schema knows the four kinds and answers such a request itself with the JSON-RPC error `-32602`
  before our handler runs (observed at the fixture agent), so no approval is possible; the other three cases reach the
  broker, which answers `cancelled` (observed). An absent or null `title` and unknown extra fields are accepted. Nothing is repaired or
  selected. Identifiers the agent chooses (option ids, tool call ids) are passed through byte for byte or the message is
  refused; only display text is clipped. Requests that are over the
  cap, or ended by the turn's normal end are answered `cancelled` without an
  event, so `dzup-acp` (which counts resolution events) does not count them in
  "N permission request(s) refused".
  A request over the pending cap for role `interactive` is answered `cancelled`
  without an event; for role `reviewer`, over the 64-event cap, it is still
  refused as before (the reject option, or `cancelled` when there is none),
  without an event.
- Caps on what an agent can make the client hold or emit (all fixed, none in the
  record): 8 permission requests pending at once for role `interactive` (the
  ninth is answered `cancelled` at once, with no event), 16 options listed in an
  `adapter:interaction_required` event with option names clipped to 200 characters,
  64 resolution events a session for role `reviewer` (later requests are still
  refused, without an event), 256 tool calls open at once (the next one ends
  the turn with `ACP_OUTPUT_LIMIT`), 1024 remembered closed tool call ids. Tool
  output, plan content and raw input in an event are clipped to 8192 characters (a character is a JavaScript string unit, as in every limit stated in characters; limits stated in bytes, KiB or MiB count bytes of UTF-8; a clipped text is its first 8192, or 200, characters followed by the three characters `...`);
  tool names, titles, kinds and option names are clipped to 200 (or fewer)
  characters. Assistant text (stream deltas, the assembled message and the
  result) is not clipped: it is bounded by `limits.maxTurnTextBytes` (1 MiB by
  default; over it the turn ends with `ACP_OUTPUT_LIMIT`). A tool call goes
  unseen, then open, then closed, and a closed call never reopens: any later
  update or announcement for its id emits nothing. An update for an id that was
  never announced opens the call (so a status-only end keeps its output); a
  terminal update for an id that is not open emits nothing. Known limit: when
  more than 1024 calls were closed, the oldest id is forgotten and an update for
  it counts as unseen again. A tool call id that is not a string, empty or
  over 1024 characters ends the session with `ACP_FRAME_INVALID`. The
  `adapter:interaction_resolved` event reports the outcome that was sent and
  names its cause in `resolvedBy` (`caller`, `timeout-fallback`, or `auto-deny`
  for a refusal, a cancel, the end of the turn or the close of the session).
  `dzup-acp` counts one refused permission for each resolution event.
- A message field the client reads that has the wrong type ends the session
  with `ACP_FRAME_INVALID`: a `sessionUpdate`, `content.type`, content item
  `type` or `plan.type` that is no string; a `status`, `title`, `name`, `kind`,
  `path`, `text` or plan `content`, `priority` or `status` that is no string
  (the status of EVERY plan entry is read, because it is counted, also past the
  50 entries that are shown; `content` and `priority` only of the shown ones);
  a `content`, `entries` or `configOptions` that is no list, message content
  or a list entry that is no object; a `currentModeId`, a config option `id`
  or a `currentValue` that is neither a boolean nor an identifier string (1 to 1024 characters, like every value id). Absent and null are tolerated
  for a field the protocol makes optional; a missing `sessionUpdate`, `content`
  (of a message chunk), `entries` (of a plan), `currentModeId`, `configOptions`
  (of a config update) or `currentValue` (of EVERY entry of a config update, pinned or not: the SDK types make it required, so the wire check and the handler never depend on the session's pins) is malformed. A `session/update` is checked as a whole
  at the wire, before the SDK sees it (the SDK drops a notification that fails
  its own schema and only logs it to the console): its `params` must be an object with a session id (1 to 4096 characters, the same reader at `session/new`, in notifications and in permission requests) and an object `update`, and every field above must be well formed,
  else the session ends. A notification whose `sessionId` is a valid session id of
  another session is ignored; an empty or over-long one ends the session. A departure from a pinned mode or option
  (`ACP_MODE_UNAVAILABLE`, `ACP_CONFIG_UNAVAILABLE`) is a decision about a well-formed frame and stays in the handler. `session/request_permission` with `params` that
  is not an object ends the session in the same way, and so does a permission request that
  is wrong in type or identifier (see above); the broker's value checks stay behind the wire. A last line of the agent's output
  without a newline is checked as a frame like any other line when the output ends; a bad one ends the session with
  `ACP_FRAME_INVALID` before the SDK can use it. Every line is decoded as UTF-8 without repair (the tail too): a line with a malformed byte, or one that starts with a byte order mark, ends the session with `ACP_FRAME_INVALID`. A line over the frame limit is not examined by the wire check whatever the chunk boundaries (its length is the bytes already buffered plus the segment before the newline; the SDK's frame limit ends the session with `ACP_OUTPUT_LIMIT`), terminated or as the tail. The length is counted in bytes of the line without its newline: a line of exactly `maxFrameBytes` bytes is examined here, a line of one byte more is the SDK's, whatever its characters (observed with the real SDK and one-byte and three-byte text, in one chunk, in several chunks and as the tail). An unknown VALUE of the right type (a new status, kind, content
  block type or update kind) is tolerated, so newer agents keep working. Neither
  throws out of the client. At every `session/new`, pinned or not, the offered
  `modes` (an object whose `availableModes` is a list) and `configOptions` (a list)
  must be of those types when present, each entry an object, and the mode ids,
  config option ids valid and unique, the `value` ids of select options (also those inside
  groups) valid (a string of 1 to 1024 characters; a value offered more than once, also in two groups, is one value), mode ids valid and unique, and an option
  has a string `type`, else
  `ACP_INCOMPATIBLE`; nothing is skipped or filtered into a usable offer. The `code` of an agent's JSON-RPC error answer is interpreted only when it is a finite whole number; any other value maps to the generic code of that path (`ACP_UNAVAILABLE` for set-up, `ACP_PROMPT_FAILED` for a prompt), never to a specific one. More than 32 modes is `ACP_OUTPUT_LIMIT`. `probe` applies the same rules
  as a session to the `initialize` answer (protocol version 1 only; the version is a finite whole number), to the
  `session/new` answer (a session id is a non-empty string of at most 4096
  characters; anything else is recorded as `session.ok: false` with
  `ACP_INCOMPATIBLE`, and the probe still exits 0) and to the set-up timeout
  (a whole number of milliseconds up to the ceiling, else `ACP_OPTION_INVALID`);
  it ends within about a second of the agent process exiting. Sign-in method ids
  and mode ids are kept as sent (more than 16 sign-in methods is
  `ACP_OUTPUT_LIMIT`; an entry with no valid string id, or an id twice, is
  `ACP_INCOMPATIBLE`; a sign-in name falls back to the id when it is absent or empty, and is then clipped to 200 characters, the id itself never). In
  the `initialize` answer `agentCapabilities`, `sessionCapabilities`,
  `mcpCapabilities` and `agentInfo` are objects, `authMethods` a list, `loadSession`
  and the `mcpCapabilities` flags are booleans (`false` is a valid no there), a session capability is an object
  (present: supported) or null, so `false` for a session capability is refused like any other wrong type, and `name`, `title` and `version` are strings; anything else is
  `ACP_INCOMPATIBLE` and the probe returns no summary built from it. A file hashed for
  verification may be at most 4 GiB (else `binary_unreadable`), and hashing
  stops when the caller's signal aborts or the probe times out. A record
  refusal lists at most 16 issues and echoes at most 64 characters of an
  unknown key.
- A response frame (no `method`) whose `id` is not a number or null is refused
  as `ACP_FRAME_INVALID`: this client only sends numeric request ids, and the
  SDK would print a string id to the console as it came.
- Permission policy is never the boundary: contain the process.
- `execute()` refuses with `ACP_INPUT_UNSUPPORTED` (naming the field) when the
  caller passes a meaningful `systemPrompt`, `maxTurns`, `maxBudgetUsd`,
  `resumeSessionId`, `outputSchema`, `policyContext` or
  `executionControlRequirement`; empty values pass. Compose the prompt text
  yourself and use `resumeSession` for follow-ups.
- `execute()` closes its session after the terminal event. To follow up with
  `resumeSession`, pass `options.acpKeepSession: true` (or the adapter option
  `closeAfterTurn: false`) and call `closeSession` or `dispose` yourself. An
  adapter holds at most `maxSessions` live sessions (default 4) and refuses
  more with `ACP_SESSION_LIMIT`. The idle timer does not keep the host alive.
- The input cap per prompt is 1 MiB by default (`limits.maxPromptBytes`); a
  `maxPromptBytes` in the record wins over the host's, up or down, and the size
  is checked once the record is verified and before any process starts.
  Limit overrides must be positive whole numbers.

### `dzup-acp`: probe and run

`dzup-acp` is the program form of this client. It ships as ONE self-contained
ESM file (`dist-bin/dzup-acp.mjs`, built by `tsup`; the ACP SDK and every
`@dzupagent/*` import are inlined, only `node:` builtins stay external) and runs
as `node dzup-acp.mjs ...` from any directory with no `node_modules`, on Node 18
or newer. Below 18 the program's own check exits 14 with one line, but only a Node
that can parse the file reaches it: the built file contains logical assignment
(`??=`), which needs Node 15, so Node 15, 16 and 17 exit 14 and Node 14 and older
fail with a syntax error from Node itself (exit 1, no program line) before any check.
(Only Node 18 and newer were run; the lower versions are read from the syntax of
the built file.) Build only the file with
`DZUP_ACP_BIN_ONLY=1 tsup --config tsup.config.ts` (output folder
`DZUP_ACP_BIN_OUT`, default `dist-bin`). The program starts agents with the
plain launcher and brings no containment: run it inside a contained lane and
say so in `--contained-by`.

- `dzup-acp probe --instance <file> [--expect-digest <sha256>] [--session] --out <file>` verifies the
  instance (record, executable digest), starts it, sends `initialize` only
  (step Q2) and, with `--session`, `session/new` (step Q3). It never sends a
  prompt. The record written holds the protocol version, agent name and
  version, capability summary (`load`, `session` methods, `mcp` transports), the
  raw capabilities (at most 64 levels deep and 64 KiB (65536 bytes) of UTF-8 JSON, else `{}`; the bytes are those the value takes in the written record, which is indented with two spaces, not those of the compact form; the depth is measured without recursion before the value is serialised), sign-in method ids and names, `startupMs`, the instance
  digest and a timestamp; with `--session`, a malformed offer (a mode entry that is
  not an object with a valid string `id`, a container of the wrong type, a repeated mode or option id) is recorded as
  `session.ok: false` with `ACP_INCOMPATIBLE` and no mode list; more than 32 modes is recorded as `ACP_OUTPUT_LIMIT`. `probe`
  only creates `--out` (and, in its start check, two files of its own that it
  removes at once): it never removes,
  replaces, renames over, truncates or opens an existing entry at that path, of
  any kind (file, symlink, dangling symlink, FIFO, socket, device, directory).
  The path is checked first (`lstat`, before the instance is verified or
  anything starts): only "does not exist" lets the probe go on; an existing
  entry of any kind, or a path that cannot be checked, ends the probe with exit
  16 and one line on stderr that names the path and says nothing was removed or
  started (the caller passes a fresh path, or removes the file itself). The same
  start check then does what the publication will do (see the result file below)
  for `--out`: it creates a temp file with the temp name of that publication,
  hard-links it to a second name of the same length and removes both, so a
  directory that is not writable, a name that is too long for the temp file, or
  a file system without hard links is found before the instance is verified:
  exit 16 and one line that says which. The
  record is published exclusively, so an entry that
  appears at `--out` while the probe runs is not replaced either: exit 16. Without `--expect-digest`, `probe` trusts the record it
  is given (it compares the record with itself): compare first with `dzup-acp
  digest`, or pass `--expect-digest`. With it, a different digest is refused
  like in `run` (exit 13, the agent is never started, no output file); a value
  that is not 64 hex characters (with or without the `sha256:` prefix) is a
  usage error (exit 2), in `probe` and in `run` alike, checked with the other
  usage checks before any file is touched; a well-formed digest that differs is
  exit 13.
- `dzup-acp run --instance <file> --expect-digest <sha256> --role
  reviewer|interactive --prompt-file <file> --cwd <dir> --result-file <file>
  --deadline-seconds <1..900> --contained-by <text>` drives ONE prompt to its
  end. It passes the prompt, the directory, the role and the instance, nothing
  else. Permission requests of an `interactive` run are refused at once.
  Optional `--packet <id>` names the packet of the result (default
  `ACP-RUN-<yyyymmdd>`).
- The result is a Scripts `datazup/lane-result/v1` record: `done` only when the
  turn ended with `end_turn`, otherwise `blocked` with the reason. Its evidence
  lists `instance_digest`, `contained_by` (the caller's text; a text with a URL,
  a secret-looking pair or a line break is replaced by its digest), `stop_reason`,
  `turn_end`, `config_options` (the `id=value` pairs the instance set, when a prompt was sent) and `answer_file` (the agent's answer, written next to the result
  as `<result-file>.answer.txt`, with its sha256).
- `dzup-acp digest --instance <file>` parses the record strictly and prints its
  canonical digest as one line of lowercase hex (the value for
  `--expect-digest`). It reads the file under the signal and under the same 30 s
  bound as `probe`. Its exit codes: 0 the digest was printed; 2 `--instance`
  missing or another usage error; 10 a signal ended it; 11 the read did not
  finish within 30 s (line `ACP_SETUP_TIMEOUT`); 13 the instance file is
  unreadable or the record is invalid (reasons on stderr).
- Exit codes of `run`:

  | Code | Meaning |
  |---|---|
  | 0 | the turn ended with `end_turn` |
  | 2 | usage error (missing, repeated or unknown flag, a value that starts with `--`, bad `--packet`, `--at` or `--expect-digest`) |
  | 10 | cancelled (SIGTERM, SIGINT or SIGHUP sends an ACP cancel; a cancel the agent ignores kills it after the grace time); also when the agent itself ends the turn with stop reason `cancelled`, without any signal |
  | 11 | timed out (deadline, prompt or set-up timeout) |
  | 12 | failed during or after a prompt |
  | 13 | refused before start (input, digest, executable, bound file, role; no process was started) |
  | 14 | Node too old |
  | 15 | the turn ended with another valid stop reason (`refusal`, `max_tokens`, `max_turn_requests`), or with `end_turn` and no answer text (none at all, or only white space; turn end `ended:empty_answer`, as some agents report a failed turn); the result is `blocked` and says which |
  | 16 | at least one output file of this run could not be written: an output path already holds an entry (at the start, or one that appeared during the run), or the start check or a write failed or ran past its time budget (one line on stderr per failure; an existing entry is left exactly as it was). When it was the answer file or the agent stderr file, the result file is still written and records the failure: for the answer file as status `blocked` with `turn_end` `failed:ANSWER_FILE_WRITE`, for the stderr file with the run's real ending and no mark of the missing file (`agent_stderr_bytes` shows the size of the tail that was not written). When it was the result file, there is no result of this run. Read the exit code first |
  | 17 | the run ended before any prompt was sent, so no model call was made: a spawn or start failure, a failed `session/new`, a mode or config option the agent does not offer or refuses (`ACP_MODE_UNAVAILABLE`, `ACP_CONFIG_UNAVAILABLE`), or a mode or option the agent moved away from during set-up |

  `probe` uses 0, 2, 10, 11, 12, 13 and 16: its own failures are 12, never 13.
  `digest` uses 0, 2, 10, 11 and 13 (above).
- The result evidence always carries `agent_stderr_bytes` (size of the kept
  stderr tail, 0 when empty). An exit-17 ending caused by a refused mode or
  option also carries `refused_setting`: the mode id or the option id and
  requested value, and whether it was "not offered" or "refused by the agent".
  `config_options` is written only when a prompt was sent.
- When a `run` does not end with exit 0 and the tail is not empty, the last 8 KiB of the agent's stderr
  are written to `<result-file>.agent-stderr.txt` (mode 0600); they are never
  in the result record or an event. The answer file
  `<result-file>.answer.txt` is a sibling the caller does not name. `run` only
  creates its three output files (the result, the answer file and the stderr
  file; and, in its start check, two files of its own that it removes at once): it never removes, replaces, renames over, truncates or opens an
  existing entry at one of those paths, of any kind. Before the instance is
  verified or anything starts, each path is checked with `lstat`; only "does not
  exist" is free. An existing entry of any kind (an earlier result included, a
  file that is also the instance, the prompt, the executable or a bound file, a
  symlink, a FIFO, a socket, a directory), or a path that cannot be checked,
  ends the run with exit 16 and one line on stderr that names the path and says
  nothing was removed or started; the caller passes a fresh `--result-file` or
  removes the old files itself. The file at that path is exactly as it was.
  Exit 16 means that at least one output file of this run could not be written;
  what that leaves is in the table above (the result file is still written when
  only the answer file or the stderr file failed; with the result file failed,
  there is no result of this run). Publication is exclusive: each file is
  written to a temp file with a random name in the same directory (mode 0600),
  hard-linked to its path and the temp file removed. `link` refuses any
  existing entry, so an entry that appears at a path while the run is going is
  never replaced: exit 16, the entry stays, one line on stderr (the entry
  "exists and was left as it is": it may have appeared during the run, or an
  early end met a file that was there before; no file of this run was written
  there). There is no fallback, but the start check does what the publication
  will do, for the longest output name of the command (the stderr file's name
  `<result-file>.agent-stderr.txt`): it creates a temp file with exactly the
  temp name and length the publication will use, hard-links it to a second name
  of the same length and removes both. A directory that is not writable, a name
  too long for the temp file and a file system without hard links therefore end
  with exit 16 and one line that says which, before the instance is verified
  or anything starts (under the signal and the deadline like the rest of the
  start check). The only `unlink` calls of the program remove files this
  process created under a random name: the temp file of a publication and the
  two files of the start check. When the result file cannot be published, an
  answer file or stderr file that this run already created stays (the program
  removes nothing): remove them before a rerun with the same `--result-file`.
  A signal or the deadline that comes before the start check and the instance
  read have finished still ends `run` with exit 10 or 11 and a cancelled or
  timed-out result: no check is needed for that (publication is exclusive), the
  result is published within 2 s, the sidecars are not touched, and an entry at
  the result path, or an expired 2 s budget, is exit 16 with one line. Whenever
  the result path was free, exit 10 or 11 has a result file, unless the result
  cannot be published (exit 16). Every awaited file
  write of `run` and `probe` (answer, stderr file, result, probe record) has a
  time budget of its own (10 s; the result write is not cut by the signal, since a
  cancelled result must still be written, but it is cut by the budget); on expiry the command
  ends with exit 16 and one line. Two limits remain: a write that was given up
  on after its budget (or at the moment the exit code was chosen) may still
  complete later, `link` included, because a file system call that never returns
  cannot be cancelled; and a kill (SIGKILL, or a signal before the handlers
  exist) leaves no result and may leave files of the program's own next to the
  output: a temp file `.<name>.<16 hex characters>.tmp` (of a publication or the
  start check's first file) and the start check's second file
  `.<name>.<16 hex characters>.lnk`, where `<name>` is the name of the output
  (for `run` the longest one, `<result-file name>.agent-stderr.txt`). `dzup-acp run` reads the
  prompt file up to the record's own `maxPromptBytes` (ceiling 16 MiB, 1 MiB
  without one). Every refusal of `run` prints one line on stderr, `refused:<reason>`
  (and the launcher's or the record's issues in parentheses), unless the result
  cannot be published (exit 16: then the line is the write failure), and the same
  reason is in the result's `turn_end` evidence (`refused:digest_mismatch`,
  `refused:launcher_refused`, `refused:input_unreadable`, ...).
- Signal handlers are registered first and stay until the result is written; a
  SIGTERM, SIGINT or SIGHUP (terminal closed) at any time of a `run` still
  yields a result file, unless the result cannot be published (exit 16), and
  `probe` kills its child on a signal.
- The deadline is the caller's `--deadline-seconds`; it is not part of the
  instance digest. It starts before the first file access (instance file, output
  path check, prompt file), and a signal or the deadline ends a slow read or a
  stalled file system call. The deadline bounds the turn, not the whole
  program: after it the cancel grace (1.5 s) and the dispose bound (5 s) may
  pass, and then the answer file, the stderr file and the result are written
  with a budget of 10 s each (at most three writes, 2 s for the result of an
  early end), so `run` can take up to `--deadline-seconds` plus 1.5 s, 5 s and
  3 x 10 s before it exits. `probe` and `digest` bound the same steps by the
  signal and by one fixed 30 s budget; for `probe` the record's own set-up
  timeout then covers the check and the start. An input file that is not
  a regular file (a FIFO, a device) is refused at once as unreadable input (exit
  13), so no read can block and the program exits when its work is done. The
  first cause wins: a signal followed by the deadline is still exit
  10, a deadline followed by a signal is still exit 11.
- Every line `dzup-acp` prints has terminal escape sequences and control or
  line-breaking characters removed, so an agent name, a version or a record key
  cannot forge a line or drive the terminal.

#### What the reviewer role does and does not do

It refuses every permission request the agent makes (and counts them in the
result). It cannot stop an agent that does not ask: measured, Goose in mode
`auto` and OpenCode in its default mode created a file without asking, while
Goose in mode `approve` asked and was refused. The controls are the agent's own
ask-first mode (`sessionMode`, or the agent's own configuration through
`env.set`) and the read-only or disposable working directory of the lane.

Known limits of this client:

- A mode or option update the agent sends on its own between `session/new` and the matching set reply is read as a departure (the watch is armed before the request), so the run ends with exit 17; not seen with a real agent.
- After the agent exits, its stderr is destroyed after a 250 ms drain (the timer is cleared when the child closes first, and not created for a child that is already closed); output written after that is lost. The kept tail is a diagnostic, not a log, and is kept and written as bytes (never decoded as text by this client).
- An update that our readers accept but the SDK's own schema rejects because of a field this client never reads is dropped by the SDK (it logs to the console) and the turn goes on. Such a case was not observed (mistyped `_meta`, `locations` and `rawInput` of a tool call reach the mapper); it is not closed by this client.
- `maxDeclarationBytes` of this package in `scripts/dts-budgets.json` was raised to the measured size, with no slack, by this stack without a separate admission note; the landing commit cites the admission.
- `refused_setting` and the other evidence refs go through a 400-character text check; a very long option id and value is replaced by its sha256 text.
- `docs/generated/MEMORY_CONFORMANCE_BASELINE.v1.*` is regenerated by this stack on the commit of main that it lands on, with this change applied; its `baseCommit` names that commit of main.
- Only the direct child process is killed. Grandchildren (an agent's tool
  shells) are reaped by the contained lane the host runs the agent in, not by
  this client.
- The byte and frame limits are per session, not per turn. `maxSessionFrames` counts lines of the agent's output:
  every newline counts one (an empty line too), and a last line without a newline counts when the output ends, so
  the line after the limit ends the session with `ACP_OUTPUT_LIMIT` whether or not the agent terminates it.
- One output is kept per tool call: the newest update that carries `content` or
  `rawOutput` replaces what an earlier one set (an explicit empty value clears),
  and the terminal update's own output wins. Within one message real output wins
  over a label: the text items of `content`, else `rawOutput`, and only when
  there is neither the label of a diff item (`diff <path>`) or a terminal item
  (`terminal output`). A second `tool_call` message with an id that is already
  open is handled like an update for that id: no second `adapter:tool_call`
  event is emitted, the first name and start time stay, a newer output
  replaces the retained one, and a terminal status gives the result. The tool
  name of the first message stays the name of the call in every later event.
- The turn timer keeps running while a person decides on a permission request.
- `configure()` accepts the `AdapterConfig` fields `model`, `sandboxMode`,
  `timeoutMs`, `env`, `envFilter` and `providerOptions` and ignores them
  without notice; only `workingDirectory` and `interactionPolicy` are used.
  `interrupt()` cancels every session of the adapter, not one.
- `getProviderCapabilities('acp')` returns an entry (it was undefined) and a
  prototype key such as `'constructor'` now returns undefined. The provider is
  still not runnable.
- `env.passThrough` binds the NAME in the digest, not the value: a passed-through
  value comes from the caller's environment at run time and is the caller's
  responsibility (a `PATH` or `NODE_OPTIONS` named there comes back by the
  record's own consent).
- The declaration budget in `scripts/dts-budgets.json` is re-pinned to the
  measured value by this stack.
- Config options are all checked against the `session/new` offer before the
  first `session/set_config_option` is sent; the reply of that request (which
  carries the new option list) is not read, so a value that only becomes
  valid after another option changed is refused. An option or mode update
  that moves a pinned value away ends the run; the watch starts when the
  request is sent and a short wait (50 ms) after set-up catches the update
  that follows the last reply.
- Hashing the executable and the bound files ends on the abort signal and, in
  `probe`, on the set-up timeout; a very large regular file is read in the
  background until it ends. The adapter has no timeout of its own for it beyond
  the signal.
- The credential-name check is a heuristic: names such as `PASS`, `OAUTH`,
  `GITHUBPAT` or `SIGNATURE` pass. Values are never scanned.
- A turn whose answer is non-text content only counts as an empty answer.
- Result, answer and stderr files are written with mode 0600; a reader with
  another uid cannot read them.
- One provider id `acp` means one registry entry and one circuit breaker for
  all instances; this is to be solved before routing or Worker use.
- `resumeSession` accepts any session id of the same adapter and has no
  owner check beyond that.
- Usage numbers that an agent reports are not passed on in this wave: the
  `usage` key is absent from the events and the lane result, never zero.
- The SDK answers every `{}` frame the agent sends; a flood is bounded by the
  frame limit and the cancel timer, not stopped at the first frame.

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
A `worker.dispatch` or `adapter.run` step that names a provider is strict: the
bridge sets `strictProvider: true` on the run, and the step runs on exactly that
adapter or fails before any adapter starts, with `retryable: false` and the code
of the refusal.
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
