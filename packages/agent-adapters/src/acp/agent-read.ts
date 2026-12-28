import { AcpError, type AcpErrorCode } from "./errors.js";
import { isRecord, validId, validSessionId } from "./clip.js";

/**
 * The one reading layer for what the agent sent. Every property of a value that came from the agent is read through
 * these functions (D2): absent or null is no value (an optional field), the right type is the value, and anything else
 * is a malformed message and throws `AcpError(code)`. Nothing is repaired, defaulted or skipped. An unknown VALUE of the
 * right type is never refused here. `code` is the refusal of the place: `ACP_FRAME_INVALID` for a notification or a
 * response that is read during a session (the default), `ACP_INCOMPATIBLE` for what is offered at `session/new` and in
 * the probe.
 */
type Code = AcpErrorCode;
const FRAME: Code = "ACP_FRAME_INVALID";
const absent = (value: unknown): value is undefined | null => value === undefined || value === null;
const refuse = (code: Code): never => {
  throw new AcpError(code);
};

export function optStr(value: unknown, code: Code = FRAME): string | undefined {
  return absent(value) ? undefined : typeof value === "string" ? value : refuse(code);
}

/** A finite whole number (not NaN, not Infinity, not a fraction). */
export function reqInt(value: unknown, code: Code = FRAME): number {
  return typeof value === "number" && Number.isInteger(value) ? value : refuse(code);
}

/** The code of an agent's error answer: a finite integer, else `undefined` (it is then not interpreted at all). */
export function errorCodeOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

export function reqStr(value: unknown, code: Code = FRAME): string {
  return absent(value) ? refuse(code) : (optStr(value, code) as string);
}

export function optBool(value: unknown, code: Code = FRAME): boolean | undefined {
  return absent(value) ? undefined : typeof value === "boolean" ? value : refuse(code);
}

/** The agent's session id: one reader for every place it appears (D1). */
export function reqSid(value: unknown, code: Code = FRAME): string {
  return validSessionId(value) ?? refuse(code);
}

/** The value of a configuration option: a boolean, or a string that is an identifier (1 to 1024 characters). Required. */
export function reqValue(value: unknown, code: Code = FRAME): string | boolean {
  return typeof value === "boolean" ? value : reqId(value, code);
}

export function optRec(value: unknown, code: Code = FRAME): Record<string, unknown> | undefined {
  return absent(value) ? undefined : isRecord(value) ? value : refuse(code);
}

export function reqRec(value: unknown, code: Code = FRAME): Record<string, unknown> {
  return absent(value) ? refuse(code) : (optRec(value, code) as Record<string, unknown>);
}

export function optArr(value: unknown, code: Code = FRAME): unknown[] | undefined {
  return absent(value) ? undefined : Array.isArray(value) ? (value as unknown[]) : refuse(code);
}

export function reqArr(value: unknown, code: Code = FRAME): unknown[] {
  return absent(value) ? refuse(code) : (optArr(value, code) as unknown[]);
}

/** Every element of a list the client walks must be an object, past any display cut. */
export function records(list: readonly unknown[], code: Code = FRAME): Record<string, unknown>[] {
  return list.map((entry) => reqRec(entry, code));
}

/** An identifier: returned byte for byte, or the message is refused (D1). */
export function reqId(value: unknown, code: Code = FRAME): string {
  return validId(value) ?? refuse(code);
}

/** A capability whose presence means support: an object says yes, absent or null says no, anything else is malformed. */
export function presence(value: unknown, code: Code = FRAME): boolean {
  return absent(value) ? false : isRecord(value) ? true : refuse(code);
}
