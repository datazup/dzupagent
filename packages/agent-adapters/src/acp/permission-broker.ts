import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { clipLabel } from "./clip.js";
import { optStr, records, reqArr, reqId, reqRec, reqSid, reqStr } from "./agent-read.js";
import type {
  AgentEvent,
  AgentInteractionRequiredEvent,
  AgentInteractionResolvedEvent,
} from "@dzupagent/adapter-types";

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: string;
}

/** The interaction event for a permission request, with the option list in its one optional field. */
export function permissionInteractionEvent(input: {
  interactionId: string;
  question: string;
  options: readonly AcpPermissionOption[];
  expiresAt: number;
  correlationId?: string | undefined;
  now?: number;
}): AgentInteractionRequiredEvent {
  return {
    type: "adapter:interaction_required",
    providerId: "acp",
    interactionId: input.interactionId,
    question: input.question,
    kind: "permission",
    options: input.options,
    timestamp: input.now ?? Date.now(),
    expiresAt: input.expiresAt,
    correlationId: input.correlationId,
  };
}

export function permissionResolvedEvent(input: {
  interactionId: string;
  question: string;
  answer: string;
  resolvedBy: AgentInteractionResolvedEvent["resolvedBy"];
  correlationId?: string | undefined;
}): AgentInteractionResolvedEvent {
  return {
    type: "adapter:interaction_resolved",
    providerId: "acp",
    interactionId: input.interactionId,
    question: input.question,
    answer: input.answer,
    resolvedBy: input.resolvedBy,
    timestamp: Date.now(),
    correlationId: input.correlationId,
  };
}

type PermissionOutcome = RequestPermissionResponse["outcome"];

/** How many offered options carry each id. One pass over the list; every later question is a lookup. */
function idCounts(options: RequestPermissionRequest["options"]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const option of options) counts.set(option.optionId, (counts.get(option.optionId) ?? 0) + 1);
  return counts;
}

/**
 * `reject_once` when the agent offered it under an id of its own, otherwise the `cancelled` outcome. An id that
 * an allow option carries too would let an agent that takes the first match read the refusal as an approval.
 * Linear in the length of the offer. That length is bounded only by the frame limit of the session (512 KiB by
 * default): the broker adds no limit of its own.
 */
export function refusalOutcome(
  options: RequestPermissionRequest["options"],
): PermissionOutcome {
  const counts = idCounts(options);
  const reject = options.find((option) => option.kind === "reject_once" && counts.get(option.optionId) === 1);
  return reject
    ? { outcome: "selected", optionId: reject.optionId }
    : { outcome: "cancelled" };
}

function clipTitle(title: string | undefined): string {
  return clipLabel((title ?? "tool call").trim() || "tool call");
}

/** Pending `interactive` requests per session; the next one is answered `cancelled` at once, without an event, and counted. */
export const MAX_PENDING_PERMISSIONS = 8;
/** Options one request may offer; more (or none) is answered `cancelled` by the broker; the session goes on. */
export const MAX_EVENT_OPTIONS = 16;
/** Resolution events a `reviewer` session emits; later requests are refused without an event and counted. */
export const MAX_REVIEWER_EVENTS = 64;

/** Why a request ended: the one place that maps it to the `resolvedBy` of the event. */
export type PermissionCause = "caller" | "timeout" | "cancelled" | "closed" | "ended";
function resolvedByOf(cause: PermissionCause): AgentInteractionResolvedEvent["resolvedBy"] {
  return cause === "caller" ? "caller" : cause === "timeout" ? "timeout-fallback" : "auto-deny";
}

const OPTION_KINDS: ReadonlySet<string> = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);

type RawOption = { optionId: string; name: string; kind: string };

/**
 * TYPE and IDENTIFIER layer (the wire checks it too): `toolCall` is an object with a valid id, `title` is absent or a
 * string, `options` is a list of objects with a valid `optionId`, a string `name` and a string `kind`. It throws on
 * anything else. Counts, kinds and repeated ids are not looked at here (an unknown string value is tolerated).
 */
function readRequest(request: unknown): { title: string | undefined; options: RawOption[] } {
  const envelope = reqRec(request);
  const toolCall = reqRec(envelope["toolCall"]);
  reqId(toolCall["toolCallId"]);
  const title = optStr(toolCall["title"]);
  const options = records(reqArr(envelope["options"])).map((option) => ({
    optionId: reqId(option["optionId"]),
    name: reqStr(option["name"]),
    kind: reqStr(option["kind"]),
  }));
  return { title, options };
}

/**
 * The broker's own acceptance, behind the SDK: the request is well typed (`readRequest`), has at least one and at
 * most MAX_EVENT_OPTIONS options, a known `kind` on each, and unique ids in the RAW list. Identifiers are kept byte
 * for byte. `undefined` means: answer `cancelled`, offer nothing, the session goes on.
 */
function parseRequest(request: unknown): { title: string | undefined; options: RequestPermissionRequest["options"] } | undefined {
  try {
    const { title, options: raw } = readRequest(request);
    if (raw.length === 0 || raw.length > MAX_EVENT_OPTIONS) return undefined;
    const seen = new Set<string>();
    for (const { optionId, kind } of raw) {
      if (seen.has(optionId) || !OPTION_KINDS.has(kind)) return undefined;
      seen.add(optionId);
    }
    return { title, options: raw as RequestPermissionRequest["options"] };
  } catch {
    return undefined;
  }
}

// The wire check: a `session/request_permission` frame wrong in type, or with an invalid identifier, ends the session.
export function isWellFormedRequest(request: unknown): boolean {
  try {
    reqSid(reqRec(request)["sessionId"]);
    readRequest(request);
    return true;
  } catch {
    return false;
  }
}

/** Generic answers other adapters of the package take too (`yes`, `approve`, `no`, `deny`), plus three refusals. */
const REFUSE_WORDS: ReadonlySet<string> = new Set(["no", "deny", "reject", "refuse", "cancel"]);
const ALLOW_WORDS: ReadonlySet<string> = new Set(["yes", "approve"]);

/**
 * The option a host answer selects, or `undefined` (a refusal). Ambiguity never approves:
 * 1. An answer byte-equal to an offered id is that option. `reject_*`: selected. `allow_once`: selected unless the
 *    answer, trimmed and lower-cased, is a refusal word. Any other approving kind (`allow_always`, ...): selected only
 *    when that word is neither a refusal word nor an approval word, so a generic approval word never gives more
 *    than `allow_once`.
 * 2. Otherwise the word tables apply to the normalised answer: a refusal word, or the id of a `reject_*` option in
 *    normalised form, refuses; an approval word selects the first `allow_once`; anything else refuses.
 */
function chooseOption(options: RequestPermissionRequest["options"], answer: unknown): RequestPermissionRequest["options"][number] | undefined {
  const word = (typeof answer === "string" ? answer : "").trim().toLowerCase();
  const exact = typeof answer === "string" ? options.find((option) => option.optionId === answer) : undefined;
  if (exact !== undefined) {
    if (exact.kind.startsWith("reject")) return exact;
    if (REFUSE_WORDS.has(word)) return undefined;
    if (exact.kind !== "allow_once" && ALLOW_WORDS.has(word)) return undefined;
    return exact;
  }
  if (REFUSE_WORDS.has(word) || options.some((option) => option.kind.startsWith("reject") && option.optionId.trim().toLowerCase() === word)) return undefined;
  return ALLOW_WORDS.has(word) ? options.find((option) => option.kind === "allow_once") : undefined;
}

interface PendingPermission {
  readonly options: RequestPermissionRequest["options"];
  readonly resolve: (outcome: PermissionOutcome, by: PermissionCause) => void;
}

/**
 * Answers the agent's permission requests by policy (DD-5). `reviewer` refuses
 * every one. `interactive` surfaces it as `adapter:interaction_required` with
 * the option list and waits for `respond`; silence, cancellation and any
 * answer that names no offered option refuse. The policy is never the boundary.
 */
export class AcpPermissionBroker {
  readonly #role: "reviewer" | "interactive";
  readonly #sessionId: string;
  readonly #timeoutMs: number;
  readonly #pending = new Map<string, PendingPermission>();
  #count = 0;
  #reviewerEvents = 0;

  constructor(settings: {
    role: "reviewer" | "interactive";
    sessionId: string;
    timeoutMs: number;
  }) {
    this.#role = settings.role;
    this.#sessionId = settings.sessionId;
    this.#timeoutMs = settings.timeoutMs;
  }

  /**
   * Decides one request. It emits only `interaction_required` (through `emit`). The resolution event is NOT emitted
   * here: it is returned with the outcome, built from the outcome that is returned, and the session emits it after the
   * outcome has been handed to the SDK (so an observer reacting to it cannot overtake the answer on the wire).
   * `finalize` is the last turn-state check of what is sent to the agent; it runs once per request.
   */
  async decide(
    request: unknown,
    correlationId: string | undefined,
    emit: (event: AgentEvent) => void,
    finalize: (outcome: PermissionOutcome) => { outcome: PermissionOutcome; cause?: PermissionCause } = (outcome) => ({ outcome }),
  ): Promise<{ outcome: PermissionOutcome; resolved?: AgentInteractionResolvedEvent }> {
    const cancelled: PermissionOutcome = { outcome: "cancelled" };
    const parsed = parseRequest(request);
    if (parsed === undefined) {
      return { outcome: cancelled }; // malformed: never offered, never selected, no event
    }
    const { options } = parsed;
    const refusal = refusalOutcome(options);
    if (this.#role === "interactive" && this.#pending.size >= MAX_PENDING_PERMISSIONS) return { outcome: cancelled };
    const interactionId = `acp-permission-${this.#sessionId}-${++this.#count}`;
    const question = `Permission requested: ${clipTitle(parsed.title)}`;
    if (this.#role === "reviewer") {
      // Every outcome that is sent goes through `finalize`, over the event cap too; only the event stops at the cap.
      const { outcome: sent } = finalize(refusal);
      if (this.#reviewerEvents >= MAX_REVIEWER_EVENTS) return { outcome: sent };
      this.#reviewerEvents++;
      return {
        outcome: sent,
        resolved: permissionResolvedEvent({
          interactionId,
          question,
          answer: sent.outcome === "selected" ? sent.optionId : "cancelled", // what was written
          resolvedBy: "auto-deny",
          correlationId,
        }),
      };
    }
    const decided = new Promise<{
      outcome: PermissionOutcome;
      by: PermissionCause;
    }>((resolve) => {
      const timer = setTimeout(
        () => this.#pending.get(interactionId)?.resolve(refusal, "timeout"),
        this.#timeoutMs,
      );
      this.#pending.set(interactionId, {
        options,
        resolve: (outcome, by) => {
          clearTimeout(timer);
          this.#pending.delete(interactionId);
          resolve({ outcome, by });
        },
      });
    });
    emit(
      permissionInteractionEvent({
        interactionId,
        question,
        // Identifiers as the agent sent them; only the display name is clipped.
        options: options.map(({ optionId, name, kind }) => ({ optionId, name: clipLabel(name), kind })),
        expiresAt: Date.now() + this.#timeoutMs,
        correlationId,
      }),
    );
    const { outcome: given, by } = await decided;
    // One outcome, computed once: the response to the agent and the event use the same value.
    const final = finalize(given);
    const outcome = final.outcome;
    return {
      outcome,
      resolved: permissionResolvedEvent({
        interactionId,
        question,
        resolvedBy: resolvedByOf(outcome === given ? by : (final.cause ?? "cancelled")),
        answer: outcome.outcome === "selected" ? outcome.optionId : "cancelled",
        correlationId,
      }),
    };
  }

  /**
   * Answers a pending request. The package's generic words come first, so an agent cannot give an option an id
   * such as `no` and turn a refusal into an approval: `no`, `deny`, `reject`, `refuse` and `cancel` always refuse;
   * `yes` and `approve` select only an `allow_once` option. Any other answer must be the exact id of exactly one
   * offered option; an id that is offered twice, an unknown id and anything else refuse. Returns false when no
   * request is pending under `interactionId`.
   */
  respond(interactionId: string, answer: string): boolean {
    const pending = this.#pending.get(interactionId);
    if (!pending) return false;
    const picked = chooseOption(pending.options, answer);
    pending.resolve(
      picked
        ? { outcome: "selected", optionId: picked.optionId }
        : refusalOutcome(pending.options),
      "caller",
    );
    return true;
  }

  /**
   * Refuses a pending request without an answer string: the `reject_once` option when offered, else `cancelled`.
   * No option id the agent chose can match it. Returns false when none matches.
   */
  refuse(interactionId: string): boolean {
    const pending = this.#pending.get(interactionId);
    if (!pending) return false;
    pending.resolve(refusalOutcome(pending.options), "caller");
    return true;
  }

  /** Ends every pending request as cancelled (turn cancelled, timed out or session closed). */
  cancelAll(cause: Exclude<PermissionCause, "caller"> = "cancelled"): void {
    for (const pending of [...this.#pending.values()])
      pending.resolve({ outcome: "cancelled" }, cause);
  }
}
