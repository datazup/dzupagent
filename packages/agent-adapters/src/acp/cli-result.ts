import { createHash } from "node:crypto";

/** Exit codes of `dzup-acp`. They tell how a run ended without reading the result file. */
export const EXIT = {
  ended: 0,
  usage: 2,
  cancelled: 10,
  timedOut: 11,
  failed: 12,
  refusedBeforeStart: 13,
  nodeTooOld: 14,
  /** The turn ended with a valid stop reason other than `end_turn` (`refusal`, `max_tokens`, `max_turn_requests`). */
  endedNotEndTurn: 15,
  /** The result, the answer or the probe output file could not be written. */
  writeFailed: 16,
  /** The agent was started but the run ended before any prompt was sent: no model call was made. */
  endedBeforePrompt: 17,
} as const;

export const LANE_RESULT_SCHEMA = "datazup/lane-result/v1";
/** Same pattern as the Scripts lane-result validator; the result must not carry a secret-looking pair or a URL. */
const SECRET_OR_URL =
  /(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S{8,}|https?:\/\//iu;
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/u;
/** The packet grammar and the instant rule of the Scripts lane-result validator (`lane-result-record.mjs`). */
const PACKET_ID = /^(?=.{3,120}$)[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d{8}(?:-R\d+)?$/u;
const INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/u;

export function isInstant(value: string): boolean {
  const m = INSTANT.exec(value);
  if (!m) return false;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = m
    .slice(1)
    .map((part) => Number(part ?? 0)) as [number, number, number, number, number, number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return (
    days !== undefined &&
    day >= 1 &&
    day <= days &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetHour <= 23 &&
    offsetMinute <= 59 &&
    Number.isFinite(Date.parse(value))
  );
}

export const isPacketId = (value: string): boolean => PACKET_ID.test(value);

export const sha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

/** Text that may go into a lane result: a secret-looking pair, a URL or a line break is replaced by its digest. */
export function safeText(value: string, max: number): string {
  const trimmed = value.trim();
  if (
    trimmed === "" ||
    SECRET_OR_URL.test(trimmed) ||
    LINE_BREAKING.test(trimmed) ||
    trimmed.length > max
  ) {
    return `sha256:${sha256(value)} (text withheld: empty, too long, line break, URL or secret pattern)`.slice(
      0,
      max,
    );
  }
  return trimmed;
}

export type Ending =
  | {
      readonly kind: "ended";
      readonly stopReason: string;
      readonly text: string;
    }
  | {
      readonly kind: "cancelled" | "timed_out" | "failed" | "refused";
      readonly code: string;
      readonly reason?: string;
      /** Refused only: the issues the refusal names (for example the launcher's reason), already one line of text. */
      readonly detail?: string;
      /** Failed only: true when no prompt had been sent (no `adapter:started` event). */
      readonly beforePrompt?: boolean;
      /** Failed only: the mode or option the agent was asked for and did not take (`... not offered` or `... refused by the agent`). */
      readonly setting?: string;
    };

/** A normal done: `end_turn` and at least some answer text. An `end_turn` with no text is how some agents report a failed turn. */
function normalEnd(ending: Extract<Ending, { kind: "ended" }>): boolean {
  return ending.stopReason === "end_turn" && ending.text.trim() !== "";
}

/** The exit code of an ending. Exit 0 is only an `end_turn`. */
export function exitOf(ending: Ending): number {
  switch (ending.kind) {
    case "ended":
      return normalEnd(ending) ? EXIT.ended : EXIT.endedNotEndTurn;
    case "cancelled":
      return EXIT.cancelled;
    case "timed_out":
      return EXIT.timedOut;
    case "failed":
      return ending.beforePrompt === true ? EXIT.endedBeforePrompt : EXIT.failed;
    case "refused":
      return EXIT.refusedBeforeStart;
  }
}

export const REFUSED_CODES = new Set([
  "ACP_INSTANCE_INVALID",
  "ACP_CWD_REQUIRED",
  "ACP_INPUT_UNSUPPORTED",
  "ACP_LAUNCHER_REQUIRED",
  "ACP_SESSION_LIMIT",
  "ACP_PROMPT_INVALID",
  "ACP_OPTION_INVALID",
]);

export interface RunContext {
  readonly packet: string;
  readonly at: string;
  readonly instanceDigest: string;
  readonly containedBy: string;
  readonly answerRef?: string | undefined;
  /** Config options the instance set before the prompt (`id=value`, comma separated), when a prompt was sent. */
  readonly configOptions?: string | undefined;
  readonly refusedPermissions: number;
  /** Size in bytes of the kept agent stderr tail (0 when empty); always in the evidence. */
  readonly stderrBytes: number;
}

/** The ending of an `adapter:failed` event. */
export function endingFromFailure(
  code: string,
  error: string,
  deadlineHit: boolean,
  promptSent: boolean,
): Ending {
  if (REFUSED_CODES.has(code)) {
    const reason = /refused before start: ([a-z_]+)/u.exec(error)?.[1];
    const detail = /refused before start: [a-z_]+ \((.+)\)\.$/u.exec(error)?.[1];
    return { kind: "refused", code, ...(reason === undefined ? {} : { reason }), ...(detail === undefined ? {} : { detail }) };
  }
  if (code === "EXECUTION_CANCELLED") {
    return deadlineHit ? { kind: "timed_out", code: "DEADLINE" } : { kind: "cancelled", code };
  }
  if (code === "ACP_PROMPT_TIMEOUT" || code === "ACP_SETUP_TIMEOUT") return { kind: "timed_out", code };
  const setting =
    code === "ACP_CONFIG_UNAVAILABLE" || code === "ACP_MODE_UNAVAILABLE"
      ? /Refused: (.+)\.$/u.exec(error)?.[1]
      : undefined;
  return { kind: "failed", code, beforePrompt: !promptSent, ...(setting === undefined ? {} : { setting }) };
}

/** The `datazup/lane-result/v1` record of one run. Only the keys of that schema; nothing else is allowed in it. */
export function buildLaneResult(
  ending: Ending,
  context: RunContext,
): Record<string, unknown> {
  const done = ending.kind === "ended" && normalEnd(ending);
  const stopReason = ending.kind === "ended" ? ending.stopReason : "none";
  const turnEnd =
    ending.kind === "ended"
      ? done
        ? "ended"
        : ending.stopReason === "end_turn"
          ? "ended:empty_answer"
          : "ended"
      : ending.kind === "refused"
        ? `refused:${ending.reason ?? ending.code}`
        : ending.kind === "failed"
          ? `failed:${ending.code}`
          : ending.kind;
  const evidence = [
    { kind: "instance_digest", ref: context.instanceDigest || "none" },
    { kind: "contained_by", ref: safeText(context.containedBy, 400) },
    { kind: "stop_reason", ref: stopReason },
    { kind: "turn_end", ref: turnEnd },
    ...(context.configOptions === undefined || context.configOptions === ""
      ? []
      : [{ kind: "config_options", ref: safeText(context.configOptions, 400) }]),
    ...(ending.kind === "failed" && ending.setting !== undefined
      ? [{ kind: "refused_setting", ref: safeText(ending.setting, 400) }]
      : []),
    { kind: "agent_stderr_bytes", ref: String(context.stderrBytes) },
    ...(context.answerRef === undefined
      ? []
      : [{ kind: "answer_file", ref: safeText(context.answerRef, 400) }]),
  ];
  const outcome = `Turn ${turnEnd}; stop reason ${stopReason}; ${context.refusedPermissions} permission request(s) refused; instance ${context.instanceDigest || "none"}.`;
  const base = {
    schema: LANE_RESULT_SCHEMA,
    packet: context.packet,
    landed: null,
    requiredAuthority: [],
    evidence,
    recommendedNext: null,
    at: context.at,
    outcome,
  };
  if (done) return { ...base, status: "done", blockedBy: [] };
  const blocker = `The ACP turn did not end with end_turn: ${turnEnd}, stop reason ${stopReason}.`;
  return {
    ...base,
    status: "blocked",
    blockedBy: [{ kind: "other", text: blocker, owner: "caller" }],
    blocker,
  };
}

export function defaultPacket(now: Date): string {
  return `ACP-RUN-${now.toISOString().slice(0, 10).replaceAll("-", "")}`;
}


/** The config options of a record as `id=value` pairs in id order; they are settings, not secrets. */
export function configSummary(options: Readonly<Record<string, string | boolean>> | undefined): string {
  return Object.entries(options ?? {})
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([id, value]) => `${id}=${String(value)}`)
    .join(",");
}
