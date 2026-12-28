import { reqRec, reqSid } from "./agent-read.js";
import { AcpUpdateMapper } from "./event-mapping.js";
import { pinnedDeparture } from "./session-mode.js";

/**
 * The envelope of a `session/update` notification: `params` is an object with a session id (1 to 4096 characters) and an object
 * `update`, else the message is malformed (`ACP_FRAME_INVALID`). Whether the notification is for this session is the
 * caller's question and comes after.
 */
export function readNotification(params: unknown): { sessionId: string; update: Record<string, unknown> } {
  const envelope = reqRec(params);
  return { sessionId: reqSid(envelope["sessionId"]), update: reqRec(envelope["update"]) };
}

/**
 * True when a `session/update` notification is well formed: the envelope, and every field the client reads of the update
 * (the readers of the mapper and of the pinned-departure check run on a throwaway mapper, so there is one reading and no
 * second table). Used at the wire, BEFORE the SDK: the SDK checks a notification against its own schema and drops
 * one that fails it (it only logs to the console), so a malformed update would otherwise vanish and the turn would still complete.
 */
export function isWellFormedUpdate(params: unknown): boolean {
  try {
    const { update } = readNotification(params);
    pinnedDeparture(update, undefined, undefined);
    new AcpUpdateMapper({ sessionId: "wire" }).map(update as never);
    return true;
  } catch {
    return false;
  }
}
