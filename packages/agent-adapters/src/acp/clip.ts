/**
 * The one clipping rule for every piece of agent-supplied text that goes into an event or the result: a value that is
 * not a string is no text (empty), a longer one is cut at `max` characters and ends in `...`. Every emitter of
 * event-mapping.ts and permission-broker.ts goes through these functions; the structural test in round14.test.ts lists the identifier fields that never reach them.
 */
export const MAX_TEXT_CHARS = 8 * 1024;
/** Tool names, option names, titles and other short labels. */
export const MAX_LABEL_CHARS = 200;

function clipTo(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

/** DISPLAY text (output, plan content, messages of metadata). Never an identifier. */
export function clipDisplayText(value: unknown): string {
  return clipTo(value, MAX_TEXT_CHARS);
}

/** A LABEL (name, title, kind, status word). Never an identifier. */
export function clipLabel(value: unknown, max = MAX_LABEL_CHARS): string {
  return clipTo(value, max);
}

/** Modes an agent may offer at `session/new` (probe and session alike). */
export const MAX_MODE_ENTRIES = 32;

/** The one bound of an identifier the agent chooses and a consumer hands back or correlates on (D1). */
export const MAX_ID_CHARS = 1024;

/**
 * An identifier of the agent (permission option id, tool call id): returned byte for byte, or `undefined` when it is
 * not a string, empty or over `MAX_ID_CHARS`. It is never clipped, trimmed or changed: a message with such an
 * identifier is malformed and is refused by the caller.
 */
export function validId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS ? value : undefined;
}

/** The bound of the session id the agent chooses (the same rule at `session/new`, in notifications and in permission requests). */
export const MAX_SESSION_ID_CHARS = 4096;

/** The agent's session id: a string of 1 to MAX_SESSION_ID_CHARS characters, byte for byte, else `undefined`. */
export function validSessionId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_SESSION_ID_CHARS ? value : undefined;
}

/** A string, or `undefined` for anything else. */
export function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `value` is nested at most `maxDepth` levels deep. Iterative: it never recurses, so a deeply nested agent value cannot overflow the stack. */
export function isShallow(value: unknown, maxDepth: number): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop() as [unknown, number];
    if (typeof node !== "object" || node === null) continue;
    if (depth > maxDepth) return false;
    for (const child of Object.values(node)) stack.push([child, depth + 1]);
  }
  return true;
}

/** Nesting a raw value of the agent may have where it is passed on as it came or measured by serialising. */
export const MAX_RAW_DEPTH = 64;

/** The raw input of a tool call for an event: a small value as it came, a large one as clipped JSON text. */
export function clipInput(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  if (!isShallow(value, MAX_RAW_DEPTH)) return "";
  let text: string | undefined;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return "";
  }
  if (text === undefined) return "";
  return text.length > MAX_TEXT_CHARS ? clipDisplayText(text) : value;
}
