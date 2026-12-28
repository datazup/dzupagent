import type { SessionUpdate, StopReason } from "@agentclientprotocol/sdk";
import type {
  AgentCompletedEvent,
  AgentEvent,
  AgentFailedEvent,
  AgentMessageEvent,
  AgentProgressEvent,
  AgentStartedEvent,
} from "@dzupagent/adapter-types";
import { AcpError, type AcpErrorCode } from "./errors.js";
import { clipDisplayText, clipInput, clipLabel } from "./clip.js";
import { optArr, optRec, optStr, records, reqArr, reqId, reqRec, reqStr } from "./agent-read.js";

export type AcpStopReason = Exclude<StopReason, "cancelled">;

/** `adapter:completed` that also carries the stop reason the agent gave. */
export type AcpCompletedEvent = AgentCompletedEvent & {
  providerId: "acp";
  stopReason: AcpStopReason;
};

export type AcpFailedEvent = AgentFailedEvent & {
  providerId: "acp";
  code: AcpErrorCode;
};

export type AcpTerminalEvent = AcpCompletedEvent | AcpFailedEvent;

export type AcpExecutionEvent = AgentEvent;

const MAX_PLAN_ENTRIES = 50;
/** Tool calls that may be open at once in one turn; the next one ends the session with ACP_OUTPUT_LIMIT. */
export const MAX_OPEN_TOOLS = 256;
/** Closed call ids remembered per turn, so that a repeated terminal update emits nothing. The oldest is forgotten first. */
const MAX_CLOSED_TOOLS = 1024;

/** A turn is submitted, then running once the agent shows life, and ended only by a stop reason. */
export type AcpTurnState = "submitted" | "running" | "ended";

export function isStopReason(value: unknown): value is StopReason {
  return (
    value === "end_turn" ||
    value === "cancelled" ||
    value === "max_tokens" ||
    value === "max_turn_requests" ||
    value === "refusal"
  );
}

const clip = (text: unknown): string => clipDisplayText(text);

/**
 * The text of a tool call's content: `text` is its text items joined; `labels` names a diff or terminal item
 * ("diff <path>", "terminal output"). A label stands for output only when there is no text and no `rawOutput`.
 * Every item is read and checked, whatever the call's state.
 */
function contentParts(content: readonly unknown[] | undefined): { text: string; labels: string } {
  const text: string[] = [];
  const labels: string[] = [];
  for (const item of records(content ?? [])) {
    const type = reqStr(item["type"]);
    if (type === "content") {
      const inner = reqRec(item["content"]);
      if (reqStr(inner["type"]) === "text") text.push(optStr(inner["text"]) ?? "");
    } else if (type === "diff") labels.push(`diff ${clipLabel(optStr(item["path"]))}`);
    else if (type === "terminal") labels.push("terminal output");
  }
  return { text: text.join("\n"), labels: labels.join("\n") };
}

function rawText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  try {
    return JSON.stringify(raw ?? "") ?? "";
  } catch {
    return "";
  }
}

interface OpenTool {
  readonly name: string;
  readonly startedAt: number;
  /**
   * The output of the newest update that carried any (as `content` or as `rawOutput`), clipped. One value per call:
   * a later update replaces an earlier one whichever field it came in, and an explicit empty value clears it.
   */
  output?: string;
}

/** What a message about a tool call carries, every field read and checked once (state does not matter). */
interface ReadCall {
  readonly id: string;
  readonly status: string | undefined;
  readonly kind: string | undefined;
  readonly title: string | undefined;
  readonly name: string | undefined;
  /**
   * The output text the message carries, or `undefined` when it carries none (`content` and `rawOutput` both absent or
   * null). Real output wins over a label: the text items of `content`, else `rawOutput`, else the label of a diff or
   * terminal item. An empty value that was sent is a value: "".
   */
  readonly carried: string | undefined;
}

function readCall(u: Record<string, unknown>): ReadCall {
  const id = reqId(u["toolCallId"]); // an identifier is never repaired
  const status = optStr(u["status"]);
  const kind = optStr(u["kind"]);
  const title = optStr(u["title"]);
  const name = optStr(u["name"]);
  const content = optArr(u["content"]);
  const parts = contentParts(content);
  const raw = u["rawOutput"];
  const hasRaw = raw !== undefined && raw !== null;
  const carried = content === undefined && !hasRaw ? undefined : parts.text !== "" ? parts.text : hasRaw ? rawText(raw) : parts.labels;
  return { id, status, kind, title, name, carried };
}

export interface AcpMapperContext {
  /** The local session id; the agent's own session id never leaves the session. */
  readonly sessionId: string;
  readonly correlationId?: string | undefined;
}

/**
 * Maps ACP session updates of one turn onto the events DzupAgent already has.
 * Thoughts, usage figures and other bookkeeping updates are dropped on purpose:
 * a usage figure is an observation and never feeds a cap.
 */
export class AcpUpdateMapper {
  readonly #context: AcpMapperContext;
  readonly #tools = new Map<string, OpenTool>();
  readonly #closed = new Map<string, true>();
  readonly #chunks: string[] = [];
  #bytes = 0;

  constructor(context: AcpMapperContext) {
    // Each field of the host's object is read once, here; every event reads the copy.
    this.#context = { sessionId: context.sessionId, correlationId: context.correlationId };
  }

  /** Bytes of assistant text seen so far in this turn. */
  get textBytes(): number {
    return this.#bytes;
  }

  get text(): string {
    return this.#chunks.join("");
  }

  started(isResume: boolean, timestamp = Date.now()): AgentStartedEvent {
    return {
      type: "adapter:started",
      providerId: "acp",
      sessionId: this.#context.sessionId,
      timestamp,
      isResume,
      correlationId: this.#context.correlationId,
    };
  }

  /**
   * Every field of an agent message is checked here before it is used: a field of the wrong type is no value. A
   * message that is wrong in a way this cannot absorb throws; the session ends with ACP_FRAME_INVALID.
   */
  map(update: SessionUpdate, now = Date.now()): AgentEvent[] {
    const correlationId = this.#context.correlationId;
    const u = reqRec(update);
    switch (reqStr(u["sessionUpdate"])) {
      case "agent_message_chunk": {
        const content = reqRec(u["content"]);
        const text = reqStr(content["type"]) === "text" ? optStr(content["text"]) : undefined; // another block type is tolerated
        if (text === undefined || text === "") return [];
        this.#chunks.push(text);
        this.#bytes += Buffer.byteLength(text);
        return [{ type: "adapter:stream_delta", providerId: "acp", content: text, timestamp: now, correlationId }];
      }
      case "tool_call": {
        const call = readCall(u); // read before the closed check: a mistyped field is malformed whatever the call's state
        const { id, status, kind, title, carried } = call;
        if (this.#closed.has(id)) return []; // a closed call never reopens
        // A call that is already open is handled exactly like an update for that id: no second `adapter:tool_call`
        // (the first announcement stands), the retained first name and start time are kept, a newer output replaces
        // the retained one, and whatever an update with these fields emits is emitted (a result for a terminal status).
        if (this.#tools.has(id)) return this.#continueCall(call, now);
        const open: OpenTool = { name: clipLabel(call.name ?? title ?? id), startedAt: now };
        // Output sent with the message is kept too: a later status-only update must not lose it.
        if (carried !== undefined) open.output = clip(carried);
        this.#open(id, open);
        const events: AgentEvent[] = [
          {
            type: "adapter:tool_call",
            providerId: "acp",
            toolName: open.name,
            toolCallId: id,
            input: u["rawInput"] === undefined || u["rawInput"] === null
              ? { title: clipLabel(title), kind: kind !== undefined ? clipLabel(kind, 64) : "other" }
              : clipInput(u["rawInput"]),
            timestamp: now,
            correlationId,
          },
        ];
        if (status === "completed" || status === "failed") events.push(...this.#result(id, status, carried, now));
        return events;
      }
      case "tool_call_update":
        return this.#continueCall(readCall(u), now);
      case "plan":
        return [this.#plan(u["entries"], now)];
      case "plan_update": {
        const plan = optRec(u["plan"]);
        if (plan === undefined) return [];
        if (optStr(plan["type"]) === "items") return [this.#plan(plan["entries"], now)];
        return [this.#progress("plan", now, { message: clip(optStr(plan["content"])) })];
      }
      default:
        return []; // an unknown kind of update (a string) is tolerated
    }
  }

  /** The assistant message and the completed event of a turn that ended with `reason`. */
  complete(
    reason: AcpStopReason,
    startedAt: number,
    now = Date.now(),
  ): AgentEvent[] {
    const correlationId = this.#context.correlationId;
    const events: AgentEvent[] = [];
    const text = this.text;
    if (text !== "") {
      const message: AgentMessageEvent = {
        type: "adapter:message",
        providerId: "acp",
        content: text,
        role: "assistant",
        timestamp: now,
        correlationId,
      };
      events.push(message);
    }
    const completed: AcpCompletedEvent = {
      type: "adapter:completed",
      providerId: "acp",
      sessionId: this.#context.sessionId,
      result: text,
      stopReason: reason,
      durationMs: now - startedAt,
      timestamp: now,
      correlationId,
    };
    events.push(completed);
    return events;
  }

  failed(code: AcpErrorCode, now = Date.now()): AcpFailedEvent {
    return {
      type: "adapter:failed",
      providerId: "acp",
      sessionId: this.#context.sessionId,
      code,
      error: new AcpError(code).message,
      timestamp: now,
      correlationId: this.#context.correlationId,
    };
  }

  /** Opens a call; the number of open calls is capped (the next one is a limit failure of the session). */
  #open(id: string, open: OpenTool): void {
    if (this.#tools.size >= MAX_OPEN_TOOLS) throw new AcpError("ACP_OUTPUT_LIMIT");
    this.#tools.set(id, open);
  }

  /**
   * A message for a call the agent already announced, or an update for any call: a terminal status gives the result
   * (named by the retained name) when the call is open, and nothing otherwise (a repeated terminal update, or one for
   * an id that was never announced, is dropped: no duplicate and no orphan result); otherwise the output is retained
   * (the newest wins; a call not seen before is opened, so a status-only end keeps it) and one progress event is emitted.
   */
  #continueCall(call: ReadCall, now: number): AgentEvent[] {
    const { id: toolCallId, status, title, name, carried } = call;
    if (this.#closed.has(toolCallId)) return []; // unseen -> open -> closed, one way: nothing reopens a closed call
    if (status === "completed" || status === "failed") return this.#result(toolCallId, status, carried, now);
    let open = this.#tools.get(toolCallId);
    if (!open) {
      open = { name: clipLabel(title ?? name ?? toolCallId), startedAt: now };
      this.#open(toolCallId, open);
    }
    if (carried !== undefined) open.output = clip(carried);
    return [
      this.#progress("tool_call", now, {
        message: title === undefined ? undefined : clipLabel(title),
        details: { toolCallId, status: clipLabel(status ?? "unknown", 64) },
      }),
    ];
  }

  /** The result of an open call, or no event at all for a call that is not open. */
  #result(
    toolCallId: string,
    status: "completed" | "failed",
    carried: string | undefined,
    now: number,
  ): AgentEvent[] {
    const open = this.#tools.get(toolCallId);
    if (!open) return [];
    this.#tools.delete(toolCallId);
    this.#closed.set(toolCallId, true);
    if (this.#closed.size > MAX_CLOSED_TOOLS) this.#closed.delete(this.#closed.keys().next().value as string);
    // The terminal update's own output wins, else the newest output of an earlier update, else the empty text.
    const output = carried ?? open.output ?? "";
    return [{
      type: "adapter:tool_result",
      providerId: "acp",
      toolName: open.name,
      toolCallId,
      output: clip(output),
      durationMs: Math.max(0, now - open.startedAt),
      isError: status === "failed",
      timestamp: now,
      correlationId: this.#context.correlationId,
    }];
  }

  #plan(raw: unknown, now: number): AgentEvent {
    // Every entry is checked, and the status of every entry is read (it is counted), before the display cut.
    const entries = records(reqArr(raw));
    const statuses = entries.map((entry) => optStr(entry["status"]));
    const done = statuses.filter((status) => status === "completed").length;
    return this.#progress("plan", now, {
      message: `${done}/${entries.length} plan entries completed`,
      current: done,
      total: entries.length,
      details: {
        entries: entries.slice(0, MAX_PLAN_ENTRIES).map((entry, index) => ({
          content: clip(optStr(entry["content"])),
          priority: clipLabel(optStr(entry["priority"]), 32),
          status: clipLabel(statuses[index], 32),
        })),
      },
    });
  }

  #progress(
    phase: string,
    now: number,
    fields: Pick<
      AgentProgressEvent,
      "message" | "current" | "total" | "details"
    >,
  ): AgentProgressEvent {
    return {
      type: "adapter:progress",
      providerId: "acp",
      phase,
      timestamp: now,
      correlationId: this.#context.correlationId,
      ...fields,
    };
  }
}

export {
  AcpPermissionBroker,
  permissionInteractionEvent,
  permissionResolvedEvent,
  refusalOutcome,
  type AcpPermissionOption,
} from "./permission-broker.js";
