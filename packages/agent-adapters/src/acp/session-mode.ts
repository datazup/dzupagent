import {
  AGENT_METHODS,
  RequestError,
  type ClientConnection,
  type NewSessionResponse,
} from "@agentclientprotocol/sdk";
import { MAX_MODE_ENTRIES } from "./clip.js";
import { optArr, optRec, records, reqArr, reqId, reqRec, reqStr, reqValue } from "./agent-read.js";
import { AcpError, type AcpErrorCode } from "./errors.js";

/** Configuration options an instance record asks for: option id to a string value or a boolean. */
export type AcpConfigOptions = Readonly<Record<string, string | boolean>>;

const INCOMPATIBLE: AcpErrorCode = "ACP_INCOMPATIBLE";

// The ids of the modes an agent offers, byte for byte. The list is required; one over MAX_MODE_ENTRIES is a limit failure;
// an entry that is no object with a valid id, or an id offered twice, is incompatible. Nothing is coerced, cut or skipped.
export function offeredModeIds(list: unknown): string[] {
  const entries = reqArr(list, INCOMPATIBLE);
  if (entries.length > MAX_MODE_ENTRIES) throw new AcpError("ACP_OUTPUT_LIMIT");
  const ids = new Set<string>();
  for (const mode of records(entries, INCOMPATIBLE)) {
    const id = reqId(mode["id"], INCOMPATIBLE);
    if (ids.has(id)) throw new AcpError(INCOMPATIBLE);
    ids.add(id);
  }
  return [...ids];
}

// What a `session/new` answer offers, every field the client reads checked: the mode ids and each option's type and values. */
export interface Offers {
  readonly modes: string[] | undefined;
  readonly options: ReadonlyMap<string, { readonly type: string; readonly values: ReadonlySet<string> }>;
}

/**
 * Values a select option offers, groups flattened. One pass over the list, groups included, with no recursion. An entry
 * with `options` is a group, any other entry is a value; every value id is valid (a string of 1 to 1024 characters); a value
 * offered more than once is one value. Nothing is filtered into a usable offer.
 */
function offeredValues(options: unknown): Set<string> {
  const values = new Set<string>();
  const pending: unknown[] = [options];
  while (pending.length > 0) {
    for (const entry of records(reqArr(pending.pop(), INCOMPATIBLE), INCOMPATIBLE)) {
      if (entry["options"] !== undefined && entry["options"] !== null) pending.push(entry["options"]);
      else {
        values.add(reqId(entry["value"], INCOMPATIBLE)); // a value offered twice (also in two groups) is one value
      }
    }
  }
  return values;
}

// The offers of a `session/new` answer, for every session (pinned or not) and for the probe. Absent or null is no offer;
// a container of the wrong type, an entry that is no object, an invalid or repeated id, a `type` that is no string and
// the values of a select option that are malformed are `ACP_INCOMPATIBLE`; too many modes is `ACP_OUTPUT_LIMIT`.
export function checkOffers(created: unknown): Offers {
  const record = reqRec(created, INCOMPATIBLE);
  const modes = optRec(record["modes"], INCOMPATIBLE);
  const options = new Map<string, { type: string; values: Set<string> }>();
  for (const option of records(optArr(record["configOptions"], INCOMPATIBLE) ?? [], INCOMPATIBLE)) {
    const id = reqId(option["id"], INCOMPATIBLE);
    if (options.has(id)) throw new AcpError(INCOMPATIBLE);
    const type = reqStr(option["type"], INCOMPATIBLE);
    options.set(id, { type, values: type === "select" ? offeredValues(option["options"]) : new Set() });
  }
  return { modes: modes === undefined ? undefined : offeredModeIds(modes["availableModes"]), options };
}

/**
 * Sets the configuration options of an instance record right after `session/new`
 * (after the session mode), in the order of their ids. The id must be among the
 * `configOptions` of the `session/new` answer and the value among the values the
 * option offers (a boolean option takes a boolean). The request is
 * `session/set_config_option` with `sessionId`, `configId` and `value` (and
 * `type: "boolean"` for a boolean option). Anything else, or a refusal, gives
 * `ACP_CONFIG_UNAVAILABLE`.
 */
export async function applyConfigOptions(
  agent: ClientConnection["agent"],
  nativeId: string,
  created: NewSessionResponse,
  wanted: AcpConfigOptions,
  beforeSend: (id: string, value: string | boolean) => void = () => undefined,
  guard: () => void = () => undefined,
): Promise<void> {
  const offered = checkOffers(created).options;
  const ids = Object.keys(wanted).sort();
  // Every entry is checked against the offer before the first request is sent.
  for (const id of ids) {
    const value = wanted[id] as string | boolean;
    const option = offered.get(id);
    if (option === undefined) throw new AcpError("ACP_CONFIG_UNAVAILABLE", `option ${id}=${String(value)} not offered`);
    if (typeof value === "boolean" !== (option.type === "boolean") || (typeof value === "string" && !option.values.has(value))) {
      throw new AcpError("ACP_CONFIG_UNAVAILABLE", `option ${id}=${String(value)} value not offered`);
    }
  }
  for (const id of ids) {
    const value = wanted[id] as string | boolean;
    guard();
    beforeSend(id, value);
    try {
      await agent.request(AGENT_METHODS.session_set_config_option, {
        sessionId: nativeId,
        configId: id,
        ...(typeof value === "boolean" ? { type: "boolean" as const, value } : { value }),
      });
    } catch (error) {
      if (error instanceof RequestError) throw new AcpError("ACP_CONFIG_UNAVAILABLE", `option ${id}=${String(value)} refused by the agent`);
      throw error;
    }
  }
}

/**
 * Sets the session mode an instance record names, right after `session/new` and
 * before any prompt. The mode must be among `modes.availableModes` of the
 * `session/new` answer; the request is `session/set_mode` with `sessionId` and
 * `modeId` (ACP v1). A mode that is not offered, or that the agent refuses,
 * gives `ACP_MODE_UNAVAILABLE`.
 */
export async function applySessionMode(
  agent: ClientConnection["agent"],
  nativeId: string,
  created: NewSessionResponse,
  modeId: string,
  guard: () => void = () => undefined,
): Promise<void> {
  if (!checkOffers(created).modes?.includes(modeId)) {
    throw new AcpError("ACP_MODE_UNAVAILABLE", `mode ${modeId} not offered`);
  }
  guard();
  try {
    await agent.request(AGENT_METHODS.session_set_mode, {
      sessionId: nativeId,
      modeId,
    });
  } catch (error) {
    if (error instanceof RequestError) throw new AcpError("ACP_MODE_UNAVAILABLE", `mode ${modeId} refused by the agent`);
    throw error;
  }
}

/**
 * The error code when `update` moves the session away from what the record pins: a `current_mode_update`
 * to another mode, or a `config_option_update` that shows a pinned option at another value.
 */
export function pinnedDeparture(
  update: unknown,
  mode: string | undefined,
  config: AcpConfigOptions | undefined,
): "ACP_MODE_UNAVAILABLE" | "ACP_CONFIG_UNAVAILABLE" | undefined {
  const u = reqRec(update);
  const kind = reqStr(u["sessionUpdate"]);
  if (kind === "current_mode_update") {
    const current = reqId(u["currentModeId"]);
    return mode !== undefined && current !== mode ? "ACP_MODE_UNAVAILABLE" : undefined;
  }
  if (kind !== "config_option_update") return undefined;
  // Every entry is read before the answer, pinned or not, and every entry has a value (the SDK types make `currentValue`
  // required): an id, and a value that is a boolean or an identifier. No refusal here depends on the pins (D3).
  let departed = false;
  for (const option of records(reqArr(u["configOptions"]))) {
    const id = reqId(option["id"]);
    const value = reqValue(option["currentValue"]);
    if (config !== undefined && Object.hasOwn(config, id) && value !== config[id]) departed = true;
  }
  return departed ? "ACP_CONFIG_UNAVAILABLE" : undefined;
}
