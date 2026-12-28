import { MessageTooLargeError, PROTOCOL_VERSION, RequestError, type StopReason } from "@agentclientprotocol/sdk";
import { AcpError, type AcpErrorCode } from "./errors.js";
import { rpcCode } from "./session-turn.js";
import { errorCodeOf, reqRec, reqSid } from "./agent-read.js";
import { isStopReason } from "./event-mapping.js";

/**
 * The failures that mean the same in every phase, for the session and the probe alike: an `AcpError` is its own
 * answer, and a frame over the size cap (the SDK's `MessageTooLargeError`) is `ACP_OUTPUT_LIMIT`.
 */
export function wireFailure(error: unknown): AcpError | undefined {
  if (error instanceof AcpError) return error;
  if (error instanceof MessageTooLargeError) return new AcpError("ACP_OUTPUT_LIMIT");
  return undefined;
}

/** Why a connection ended, from the reason its signal carries; `otherwise` when it is none of the common ones. */
export function connectionEnd(reason: unknown, otherwise: () => AcpError): AcpError {
  return wireFailure(reason) ?? otherwise();
}

/**
 * A failure of `initialize`, `session/new` or a set-up request, used by the session's `open` and by the probe: the
 * wire failures above; an authentication error is `ACP_AUTH_REQUIRED`; a malformed-request answer (-32600, -32601,
 * -32602) is `ACP_INCOMPATIBLE`; any other protocol error is `ACP_UNAVAILABLE`. What is not a protocol error at all
 * gets `other` (the session: the agent's answer did not fit, `ACP_INCOMPATIBLE`; the probe: the stream ended,
 * `ACP_UNAVAILABLE`; the session reports a closed stream through its own close cause, which comes first there).
 */
export function setupFailure(error: unknown, other: AcpErrorCode): AcpError {
  const wire = wireFailure(error);
  if (wire !== undefined) return wire;
  if (rpcCode(error, RequestError.authRequired().code)) return new AcpError("ACP_AUTH_REQUIRED");
  if (error instanceof RequestError && ![-32600, -32601, -32602].includes(errorCodeOf(error.code) ?? 0)) {
    return new AcpError("ACP_UNAVAILABLE");
  }
  return new AcpError(error instanceof RequestError ? "ACP_INCOMPATIBLE" : other);
}

/** A failure of `session/prompt`. */
export function promptFailure(error: unknown): AcpError {
  const wire = wireFailure(error);
  if (wire !== undefined) return wire;
  if (rpcCode(error, RequestError.authRequired().code)) return new AcpError("ACP_AUTH_REQUIRED");
  if (rpcCode(error, RequestError.resourceNotFound().code)) return new AcpError("ACP_SESSION_LOST");
  return new AcpError("ACP_PROMPT_FAILED");
}

/** The answer to `initialize` must name protocol version 1: anything else (a missing field, another type, another number) is ACP_PROTOCOL_VERSION. */
export function assertProtocolVersion(answer: unknown): void {
  let version: unknown;
  try {
    version = reqRec(answer)["protocolVersion"];
  } catch {
    version = undefined;
  }
  if (version !== PROTOCOL_VERSION) throw new AcpError("ACP_PROTOCOL_VERSION");
}

/** The agent's own session id from a `session/new` answer: a non-empty string of at most 4096 characters, else `undefined`. */
export function nativeSessionId(created: unknown): string | undefined {
  try {
    return reqSid(reqRec(created)["sessionId"]);
  } catch {
    return undefined;
  }
}

/** The stop reason of a `session/prompt` answer. Anything but a known stop reason (also a result that is no object) is a failed prompt. */
export function readStopReason(result: unknown): StopReason {
  let stop: unknown;
  try {
    stop = reqRec(result)["stopReason"];
  } catch {
    stop = undefined;
  }
  if (!isStopReason(stop)) throw new AcpError("ACP_PROMPT_FAILED");
  return stop;
}
