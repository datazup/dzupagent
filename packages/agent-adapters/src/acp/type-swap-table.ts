/** The ONE table of the type swap (type-swap.test.ts): what happens to each path of each corpus message when its value has the wrong type. */

export type Type =
  | "string"
  | "id"
  | "sid"
  | "bool"
  | "record"
  | "array"
  | "number"
  | "presence"
  | "scalar";
/** req: absent and null are refused. opt: absent and null are tolerated. unread: nothing changes. opaque: passed on as it came. */
export type Mode = "req" | "opt" | "unread" | "opaque";
export interface Rule {
  readonly type: Type;
  readonly mode: Mode;
  /** The refusal: an error code, or `cancelled` for a permission request. */
  readonly code?: string;
  /** Why a path is unread or opaque. */
  readonly why?: string;
}

const FI = "ACP_FRAME_INVALID";
const IN = "ACP_INCOMPATIBLE";
const r = (type: Type, mode: Mode, code: string): Rule => ({
  type,
  mode,
  code,
});
const un = (why: string): Rule => ({ type: "string", mode: "unread", why });
const op = (why: string): Rule => ({ type: "string", mode: "opaque", why });
const req = (type: Type, code: string): Rule => r(type, "req", code);
const opt = (type: Type, code: string): Rule => r(type, "opt", code);

const NOT_READ = "the client never reads it";
const KEPT = "copied to the output as it came";
const OUT = "reaches an event as an opaque value (clipped as JSON)";

/**
 * One row for every path. `[*]` is any array index; an index written out wins over `[*]`; a key that ends in `**` also
 * covers every path below it. The `$` path is the whole message.
 */
export const TABLE: Readonly<Record<string, Rule>> = {
  // initialize (the probe reads every one of these; a session reads only the protocol version)
  "init:$": req("record", "ACP_PROTOCOL_VERSION"),
  "init:protocolVersion": req("number", "ACP_PROTOCOL_VERSION"),
  "init:agentInfo": opt("record", IN),
  "init:agentInfo.name": opt("string", IN),
  "init:agentInfo.title": opt("string", IN),
  "init:agentInfo.version": opt("string", IN),
  "init:agentInfo._meta**": un(NOT_READ),
  "init:agentCapabilities": opt("record", IN),
  "init:agentCapabilities.loadSession": opt("bool", IN),
  "init:agentCapabilities.promptCapabilities**": op(KEPT),
  "init:agentCapabilities.mcpCapabilities": opt("record", IN),
  "init:agentCapabilities.mcpCapabilities.http": opt("bool", IN),
  "init:agentCapabilities.mcpCapabilities.sse": opt("bool", IN),
  "init:agentCapabilities.sessionCapabilities": opt("record", IN),
  "init:agentCapabilities.sessionCapabilities.list": opt("presence", IN),
  "init:agentCapabilities.sessionCapabilities.resume": opt("presence", IN),
  "init:agentCapabilities.sessionCapabilities.fork": opt("presence", IN),
  "init:agentCapabilities.sessionCapabilities.delete": opt("presence", IN),
  "init:agentCapabilities.sessionCapabilities.close": opt("presence", IN),
  "init:agentCapabilities._meta**": op(KEPT),
  "init:authMethods": opt("array", IN),
  "init:authMethods[*]": req("record", IN),
  "init:authMethods[*].id": req("id", IN),
  "init:authMethods[*].name": opt("string", IN),
  "init:authMethods[*].description": un(NOT_READ),
  "init:authMethods[*]._meta**": un(NOT_READ),
  "init:_meta**": un(NOT_READ),

  // session/new
  "new:$": req("record", IN),
  "new:sessionId": req("sid", IN),
  "new:modes": opt("record", IN),
  "new:modes.currentModeId": un(NOT_READ),
  "new:modes.availableModes": req("array", IN),
  "new:modes.availableModes[*]": req("record", IN),
  "new:modes.availableModes[*].id": req("id", IN),
  "new:modes.availableModes[*].name": un(NOT_READ),
  "new:modes.availableModes[*].description": un(NOT_READ),
  "new:configOptions": opt("array", IN),
  "new:configOptions[*]": req("record", IN),
  "new:configOptions[*].id": req("id", IN),
  "new:configOptions[*].type": req("string", IN),
  "new:configOptions[*].name": un(NOT_READ),
  "new:configOptions[*].description": un(NOT_READ),
  "new:configOptions[*].category": un(NOT_READ),
  "new:configOptions[*].currentValue": un(NOT_READ),
  "new:configOptions[*].options": req("array", IN),
  "new:configOptions[*].options[*]": req("record", IN),
  "new:configOptions[*].options[*].value": req("id", IN),
  "new:configOptions[*].options[*].name": un(NOT_READ),
  "new:configOptions[*].options[*].description": un(NOT_READ),
  "new:configOptions[*].options[*].group": un(NOT_READ),
  "new:configOptions[*].options[*].options": req("array", IN),
  "new:configOptions[*].options[*].options[*]": req("record", IN),
  "new:configOptions[*].options[*].options[*].value": req("id", IN),
  "new:configOptions[*].options[*].options[*].name": un(NOT_READ),
  "new:_meta**": un(NOT_READ),

  // session/update: the envelope, then each kind
  ...Object.fromEntries(
    [
      "chunk",
      "chunk_image",
      "thought",
      "tool_call",
      "tool_call_done",
      "tool_update",
      "plan",
      "plan_items",
      "plan_text",
      "mode_update",
      "config_update",
      "commands",
      "usage",
    ].flatMap((v) => [
      [`${v}:$`, req("record", FI)],
      [`${v}:sessionId`, req("sid", FI)],
      [`${v}:update`, req("record", FI)],
      [`${v}:update.sessionUpdate`, req("string", FI)],
    ]),
  ),
  "chunk:update.content": req("record", FI),
  "chunk:update.content.type": req("string", FI),
  "chunk:update.content.text": opt("string", FI),
  "chunk:update.content.annotations**": un(NOT_READ),
  "chunk:update.content._meta**": un(NOT_READ),
  "chunk:update._meta**": un(NOT_READ),
  "chunk_image:update.content": req("record", FI),
  "chunk_image:update.content.type": req("string", FI),
  "chunk_image:update.content.data": un("a block that is not text is not read"),
  "chunk_image:update.content.mimeType": un(
    "a block that is not text is not read",
  ),
  "chunk_image:update.content.uri": un("a block that is not text is not read"),
  "thought:update.content**": un("thoughts are dropped, not read"),
  ...Object.fromEntries(
    ["tool_call", "tool_call_done", "tool_update"].flatMap((v) => [
      [`${v}:update.toolCallId`, req("id", FI)],
      [`${v}:update.title`, opt("string", FI)],
      [`${v}:update.kind`, opt("string", FI)],
      [`${v}:update.status`, opt("string", FI)],
      [`${v}:update.name`, opt("string", FI)],
      [`${v}:update.content`, opt("array", FI)],
      [`${v}:update.content[*]`, req("record", FI)],
      [`${v}:update.content[*].type`, req("string", FI)],
      [`${v}:update.content[*].content`, req("record", FI)],
      [`${v}:update.content[*].content.type`, req("string", FI)],
      [`${v}:update.content[*].content.text`, opt("string", FI)],
      [`${v}:update.content[*].content.annotations**`, un(NOT_READ)],
      [`${v}:update.content[*].path`, opt("string", FI)],
      [`${v}:update.content[*].oldText`, un(NOT_READ)],
      [`${v}:update.content[*].newText`, un(NOT_READ)],
      [`${v}:update.content[*].terminalId`, un(NOT_READ)],
      [`${v}:update.locations**`, un(NOT_READ)],
      [`${v}:update.rawInput**`, op(OUT)],
      [`${v}:update.rawOutput**`, op(OUT)],
    ]),
  ),
  "plan:update.entries": req("array", FI),
  "plan:update.entries[*]": req("record", FI),
  "plan:update.entries[*].status": opt("string", FI),
  "plan:update.entries[*].content": opt("string", FI),
  "plan:update.entries[*].priority": opt("string", FI),
  // Past the display cut of 50 entries only the status is read (it is counted).
  "plan:update.entries[50].content": un(
    "past the display cut; only the status is counted",
  ),
  "plan:update.entries[50].priority": un(
    "past the display cut; only the status is counted",
  ),
  "plan_items:update.plan": opt("record", FI),
  "plan_items:update.plan.planId": un(NOT_READ),
  "plan_text:update.plan.planId": un(NOT_READ),
  "plan_items:update.plan.type": opt("string", FI),
  "plan_items:update.plan.entries": req("array", FI),
  "plan_items:update.plan.entries[*]": req("record", FI),
  "plan_items:update.plan.entries[*].status": opt("string", FI),
  "plan_items:update.plan.entries[*].content": opt("string", FI),
  "plan_items:update.plan.entries[*].priority": opt("string", FI),
  "plan_text:update.plan": opt("record", FI),
  "plan_text:update.plan.type": opt("string", FI),
  "plan_text:update.plan.content": opt("string", FI),
  "mode_update:update.currentModeId": req("id", FI),
  "config_update:update.configOptions": req("array", FI),
  "config_update:update.configOptions[*]": req("record", FI),
  "config_update:update.configOptions[*].id": req("id", FI),
  "config_update:update.configOptions[0].currentValue": req("scalar", FI),
  "config_update:update.configOptions[1].currentValue": req("scalar", FI),
  "config_update:update.configOptions[2].currentValue": req("scalar", FI), // not pinned either: every entry has a value
  "config_update:update.configOptions[*].name": un(NOT_READ),
  "config_update:update.configOptions[*].type": un(NOT_READ),
  "config_update:update.configOptions[*].options**": un(NOT_READ),
  "commands:update.availableCommands**": un("dropped, not read"),
  "usage:update.used": un("dropped, not read"),
  "usage:update.size": un("dropped, not read"),
  "usage:update.cost**": un("dropped, not read"),

  // session/request_permission
  "permission:$": req("record", "cancelled"),
  "permission:sessionId": req("sid", "cancelled"),
  "permission:toolCall": req("record", "cancelled"),
  "permission:toolCall.toolCallId": req("id", "cancelled"),
  "permission:toolCall.title": opt("string", "cancelled"),
  "permission:toolCall.kind": un(NOT_READ),
  "permission:toolCall.status": un(NOT_READ),
  "permission:toolCall.content**": un(NOT_READ),
  "permission:toolCall.locations**": un(NOT_READ),
  "permission:toolCall.rawInput**": un(NOT_READ),
  "permission:toolCall.rawOutput**": un(NOT_READ),
  "permission:toolCall._meta**": un(NOT_READ),
  "permission:options": req("array", "cancelled"),
  "permission:options[*]": req("record", "cancelled"),
  "permission:options[*].optionId": req("id", "cancelled"),
  "permission:options[*].name": req("string", "cancelled"),
  "permission:options[*].kind": req("string", "cancelled"),
  "permission:options[*]._meta**": un(NOT_READ),
  "permission:_meta**": un(NOT_READ),

  // the answer to session/prompt
  "prompt:$": req("record", "ACP_PROMPT_FAILED"),
  "prompt:stopReason": req("string", "ACP_PROMPT_FAILED"),
  "prompt:usage**": un("an observation, never read"),
  "prompt:_meta**": un(NOT_READ),

  // an error answer to a request (JSON-RPC error object): only a finite integer code is interpreted, see the specific test
  "error:$": op("a value that is no object has no code, so it is not interpreted"),
  "error:code": op("a code that is no finite integer is not interpreted: the failure gets the generic code of its path"),
  "error:message": un(NOT_READ),
  "error:data**": un(NOT_READ),
};
