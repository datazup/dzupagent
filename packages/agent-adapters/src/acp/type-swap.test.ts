import { appendFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyConfigOptions, applySessionMode, checkOffers, pinnedDeparture } from "./session-mode.js";
import { RequestError } from "@agentclientprotocol/sdk";
import { assertProtocolVersion, nativeSessionId, promptFailure, setupFailure } from "./error-mapping.js";
import { summarizeInitialize } from "./probe.js";
import { AcpPermissionBroker, AcpUpdateMapper } from "./event-mapping.js";
import { clipDisplayText, clipInput, isRecord } from "./clip.js";
import { isRequestFor } from "./session-wire.js";
import { readNotification } from "./update-check.js";
import { readStopReason } from "./error-mapping.js";
import { CORPUS, type Variant } from "./type-swap-corpus.js";
import { FrameChecker } from "./launcher.js";
import { TABLE, type Rule, type Type } from "./type-swap-table.js";

/**
 * The type swap: for every JSON path of every valid message of the corpus, the value is replaced in turn by values of
 * the wrong type (and by null and absent), and the real reader runs. The expected result of a path is in ONE table
 * (type-swap-corpus.ts): refused (with its code), or unread (the result equals the unswapped one exactly), or opaque
 * (passed on as it came). A path in no row fails.
 */

type Outcome = { error: string } | { ok: unknown };
const NOW = 1_700_000_000_000;
const PIN_MODE = "plan";
const PIN_CONFIG = { sel: "b", grp: "y", flag: true } as const;

const codeOf = (error: unknown): string => (error as { code?: string }).code ?? `RAW:${String(error)}`;

async function runNew(message: unknown): Promise<unknown> {
  const requests: unknown[] = [];
  const agent = { request: (method: string, params: unknown) => (requests.push([method, params]), Promise.resolve({})) } as never;
  const id = nativeSessionId(message);
  if (id === undefined) throw Object.assign(new Error("id"), { code: "ACP_INCOMPATIBLE" });
  checkOffers(message); // a malformed offer is refused here; what is merely not offered is a result of its own below
  for (const apply of [() => applySessionMode(agent, id, message as never, PIN_MODE), () => applyConfigOptions(agent, id, message as never, { ...PIN_CONFIG })]) {
    try {
      await apply();
    } catch (error) {
      if (!["ACP_MODE_UNAVAILABLE", "ACP_CONFIG_UNAVAILABLE"].includes(codeOf(error))) throw error;
      requests.push(["not offered", codeOf(error)]);
    }
  }
  return requests;
}

function runUpdate(params: unknown): unknown {
  // The order of AcpSession.#update: the envelope, the pinned departure, then the mapper.
  const { sessionId, update } = readNotification(params);
  const departure = sessionId !== "s1" ? undefined : pinnedDeparture(update, PIN_MODE, { ...PIN_CONFIG });
  if (departure) return { departure };
  if (sessionId !== "s1") return { other: true };
  const mapper = new AcpUpdateMapper({ sessionId: "local" });
  return { events: mapper.map(update as never, NOW) };
}

async function runPermission(message: unknown): Promise<unknown> {
  if (!isRequestFor(message, "s1")) throw Object.assign(new Error("cancelled"), { code: "cancelled" });
  const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "local", timeoutMs: 60_000 });
  const events: unknown[] = [];
  const decided = broker.decide(message, undefined, (event) => {
    events.push({ ...event, timestamp: 0, expiresAt: 0 });
    if (event.type === "adapter:interaction_required") broker.respond(event.interactionId, "no");
  });
  const { outcome } = await decided;
  if (events.length === 0) throw Object.assign(new Error("cancelled"), { code: "cancelled" });
  return { events, outcome };
}

function runError(message: unknown): unknown {
  const answer = message as { code: number; message: string; data?: unknown };
  const error = new RequestError(answer.code, answer.message, answer.data);
  return { setup: setupFailure(error, "ACP_INCOMPATIBLE").code, prompt: promptFailure(error).code };
}

function runPrompt(message: unknown): unknown {
  return { stop: readStopReason(message) };
}

async function run(variant: Variant, message: unknown): Promise<Outcome> {
  try {
    switch (variant.kind) {
      case "init":
        assertProtocolVersion(message);
        return { ok: summarizeInitialize(message) };
      case "new":
        return { ok: await runNew(message) };
      case "update":
        return { ok: runUpdate(message) };
      case "permission":
        return { ok: await runPermission(message) };
      case "error":
        return { ok: runError(message) };
      default:
        return { ok: runPrompt(message) };
    }
  } catch (error) {
    return { error: codeOf(error) };
  }
}

// ---- paths -------------------------------------------------------------------------------------------------------

type Seg = string | number;
interface PathInfo { readonly segs: Seg[]; readonly text: string }

const show = (segs: Seg[]): string => segs.reduce<string>((text, seg) => (typeof seg === "number" ? `${text}[${seg}]` : text === "" ? seg : `${text}.${seg}`), "") || "$";

function sample(length: number): number[] {
  return length <= 3 ? Array.from({ length }, (_, i) => i) : [0, Math.floor(length / 2), length - 1];
}

function paths(value: unknown, segs: Seg[] = [], out: PathInfo[] = []): PathInfo[] {
  out.push({ segs, text: show(segs) });
  if (Array.isArray(value)) for (const i of sample(value.length)) paths(value[i], [...segs, i], out);
  else if (isRecord(value)) for (const key of Object.keys(value)) paths(value[key], [...segs, key], out);
  return out;
}

function ruleFor(variant: string, text: string): Rule | undefined {
  const key = `${variant}:${text}`;
  const exact = TABLE[key];
  if (exact !== undefined) return exact;
  const wild = key.replace(/\[\d+\]/g, "[*]");
  if (TABLE[wild] !== undefined) return TABLE[wild];
  // A key that ends in `**` covers everything below it.
  for (const [pattern, rule] of Object.entries(TABLE)) {
    if (!pattern.endsWith("**")) continue;
    const head = pattern.slice(0, -2);
    if (key === head || key.startsWith(`${head}.`) || key.startsWith(`${head}[`) || wild === head || wild.startsWith(`${head}.`) || wild.startsWith(`${head}[`)) return rule;
  }
  return undefined;
}

function withValue(root: unknown, segs: Seg[], action: { set: unknown } | { remove: true }): unknown {
  const copy = JSON.parse(JSON.stringify(root)) as unknown;
  if (segs.length === 0) return "set" in action ? action.set : undefined;
  let node = copy as Record<Seg, unknown>;
  for (const seg of segs.slice(0, -1)) node = node[seg] as Record<Seg, unknown>;
  const last = segs[segs.length - 1] as Seg;
  if ("set" in action) node[last] = action.set;
  else delete node[last];
  return copy;
}

const WRONG: Record<Type, unknown[]> = {
  string: [7, true, {}, []],
  id: [7, true, {}, [], "", "x".repeat(1025)],
  sid: [7, true, {}, [], "", "x".repeat(4097)],
  bool: ["yes", 0, {}, []],
  record: [7, "x", true, []],
  array: [7, "x", true, {}],
  number: ["x", true, {}, []],
  presence: [7, "x", true, false, []],
  scalar: [7, {}, [], "", "x".repeat(1025)],
};
const ANY = [7, "x", true, {}, []];
const json = (o: Outcome): string => JSON.stringify(o);

export const COUNTS = { refused: 0, unread: 0, opaque: 0, nullAbsent: 0 };

describe("type swap: a field of the wrong type is refused wherever the client reads it", () => {
  for (const variant of CORPUS) {
    it(`${variant.name}: the message itself is valid`, async () => {
      const baseline = await run(variant, variant.message);
      expect(baseline, JSON.stringify(baseline)).toHaveProperty("ok");
    });

    it(`${variant.name}: every path is classified, and every swap ends as its row says`, async () => {
      const baseline = json(await run(variant, variant.message));
      const problems: string[] = [];
      const unclassified: string[] = [];
      for (const path of paths(variant.message)) {
        const rule = ruleFor(variant.name, path.text);
        if (rule === undefined) {
          unclassified.push(path.text);
          continue;
        }
        const last = path.segs[path.segs.length - 1];
        const inArray = typeof last === "number";
        const swaps: unknown[] = rule.mode === "unread" || rule.mode === "opaque" ? ANY : WRONG[rule.type];
        for (const wrong of inArray ? [...swaps, null] : swaps) {
          const outcome = await run(variant, withValue(variant.message, path.segs, { set: wrong }));
          const text = `${variant.name}:${path.text} <- ${JSON.stringify(wrong)}`;
          if (rule.mode === "unread") {
            COUNTS.unread++;
            if (json(outcome) !== baseline) problems.push(`${text}: read although the table says unread (${rule.why}): ${json(outcome).slice(0, 120)}`);
          } else if (rule.mode === "opaque") {
            COUNTS.opaque++;
            if ("error" in outcome) problems.push(`${text}: refused although opaque: ${json(outcome)}`);
          } else {
            COUNTS.refused++;
            if (!("error" in outcome) || outcome.error !== rule.code) problems.push(`${text}: expected ${rule.code}, got ${json(outcome).slice(0, 120)}`);
          }
        }
        // Null and absent (an object member only; the root and list elements are covered above).
        if (path.segs.length > 0 && !inArray) {
          for (const action of [{ set: null }, { remove: true as const }]) {
            const outcome = await run(variant, withValue(variant.message, path.segs, action));
            const text = `${variant.name}:${path.text} <- ${"set" in action ? "null" : "absent"}`;
            COUNTS.nullAbsent++;
            if (rule.mode === "req") {
              if (!("error" in outcome) || outcome.error !== rule.code) problems.push(`${text}: required, expected ${rule.code}, got ${json(outcome).slice(0, 120)}`);
            } else if (rule.mode === "unread") {
              if (json(outcome) !== baseline) problems.push(`${text}: read although unread: ${json(outcome).slice(0, 120)}`);
            } else if ("error" in outcome) problems.push(`${text}: tolerated field refused: ${json(outcome)}`);
          }
        }
      }
      if (process.env["TYPE_SWAP_LOG"] !== undefined) {
        appendFileSync(process.env["TYPE_SWAP_LOG"], [...unclassified.map((p) => `UNCLASSIFIED ${variant.name}:${p}`), ...problems.map((p) => `PROBLEM ${p}`)].join("\n") + "\n");
      }
      expect(unclassified, "paths in no row of the table").toEqual([]);
      expect(problems).toEqual([]);
    });
  }
});

describe("the wire check and the handler refuse the same frames (R64)", () => {
  // The same corpus, the same swaps: every swapped frame is judged by FrameChecker (before the SDK) and by the handler's own
  // readers (readNotification, pinnedDeparture with the session's pins, the mapper; for a permission request isRequestFor and
  // the broker). A frame that one refuses and the other accepts fails the test. Departures are decisions about a well-formed
  // frame: they count as accepted on both sides.
  const wireAccepts = (variant: Variant, params: unknown): boolean => {
    const frame = variant.kind === "update"
      ? { jsonrpc: "2.0", method: "session/update", params }
      : { jsonrpc: "2.0", id: "p1", method: "session/request_permission", params };
    return FrameChecker.isObject(Buffer.from(JSON.stringify(frame)));
  };
  for (const variant of CORPUS.filter((v) => v.kind === "update" || v.kind === "permission")) {
    it(`${variant.name}: wire and handler agree on every swap`, async () => {
      const disagreements: string[] = [];
      let compared = 0;
      for (const path of paths(variant.message)) {
        const rule = ruleFor(variant.name, path.text);
        if (rule === undefined) continue;
        const last = path.segs[path.segs.length - 1];
        const swaps: unknown[] = [...(rule.mode === "unread" || rule.mode === "opaque" ? ANY : WRONG[rule.type]), ...(typeof last === "number" || path.segs.length === 0 ? [null] : [null, undefined])];
        for (const wrong of swaps) {
          const message = wrong === undefined ? withValue(variant.message, path.segs, { remove: true }) : withValue(variant.message, path.segs, { set: wrong });
          const handler = await run(variant, message);
          // A permission request that the broker answers `cancelled` for a VALUE rule is not in this corpus (the swaps are of type).
          const handlerAccepts = "ok" in handler;
          compared++;
          if (wireAccepts(variant, message) !== handlerAccepts) disagreements.push(`${path.text} <- ${JSON.stringify(wrong)}: wire ${String(!handlerAccepts)}`);
        }
      }
      expect(compared).toBeGreaterThan(10);
      expect(disagreements).toEqual([]);
    });
  }
});

describe("type swap: what stays tolerated, and the reading layer itself", () => {
  const variant = (name: string): Variant => CORPUS.find((v) => v.name === name) as Variant;
  const tolerated = async (name: string, change: (message: Record<string, unknown>) => void): Promise<void> => {
    const message = JSON.parse(JSON.stringify(variant(name).message)) as Record<string, unknown>;
    change(message);
    const outcome = await run(variant(name), message);
    expect(outcome, JSON.stringify(outcome)).toHaveProperty("ok");
  };
  const update = (message: Record<string, unknown>): Record<string, unknown> => message["update"] as Record<string, unknown>;

  it("an unknown VALUE of the right type is tolerated: update kinds, block types, statuses, kinds, capability keys, extra fields", async () => {
    await tolerated("thought", (m) => { update(m)["sessionUpdate"] = "a_future_update"; update(m)["extra"] = { a: 1 }; });
    await tolerated("chunk", (m) => { (update(m)["content"] as Record<string, unknown>)["type"] = "audio"; });
    await tolerated("tool_call", (m) => { update(m)["status"] = "blocked"; update(m)["kind"] = "teleport"; });
    await tolerated("plan", (m) => { ((update(m)["entries"] as Record<string, unknown>[])[50] as Record<string, unknown>)["status"] = "blocked"; });
    await tolerated("plan_items", (m) => { (update(m)["plan"] as Record<string, unknown>)["type"] = "future"; });
    await tolerated("init", (m) => { (m["agentCapabilities"] as Record<string, unknown>)["somethingNew"] = 3; ((m["agentCapabilities"] as Record<string, unknown>)["sessionCapabilities"] as Record<string, unknown>)["teleport"] = {}; });
    await tolerated("new", (m) => { (m["configOptions"] as Record<string, unknown>[])[0]!["type"] = "future_type"; });
  });

  it("a notification of ANOTHER session with a valid envelope is ignored; its envelope is still checked", () => {
    expect(runUpdate({ sessionId: "other", update: { sessionUpdate: "plan", entries: [] } })).toEqual({ other: true });
    expect(() => runUpdate({ sessionId: 7, update: { sessionUpdate: "plan" } })).toThrow(expect.objectContaining({ code: "ACP_FRAME_INVALID" }));
    expect(() => runUpdate({ sessionId: "other", update: [] })).toThrow(expect.objectContaining({ code: "ACP_FRAME_INVALID" }));
    expect(() => runUpdate({ sessionId: "s1", update: 5 })).toThrow(expect.objectContaining({ code: "ACP_FRAME_INVALID" }));
  });

  it("a pinned departure reads every field of the update, pinned or not", () => {
    expect(() => pinnedDeparture({ sessionUpdate: "current_mode_update", currentModeId: 7 }, undefined, undefined)).toThrow(expect.objectContaining({ code: "ACP_FRAME_INVALID" }));
    expect(() => pinnedDeparture({ sessionUpdate: "current_mode_update", currentModeId: 7 }, "plan", undefined)).toThrow(expect.objectContaining({ code: "ACP_FRAME_INVALID" }));
    expect(pinnedDeparture({ sessionUpdate: "current_mode_update", currentModeId: "code" }, "plan", undefined)).toBe("ACP_MODE_UNAVAILABLE");
    // Every entry is read before the answer: a departure in entry 0 does not hide a mistyped id in entry 1.
    const entries = [{ id: "sel", currentValue: "x" }, { id: 7 }];
    expect(() => pinnedDeparture({ sessionUpdate: "config_option_update", configOptions: entries }, undefined, { sel: "b" })).toThrow(expect.objectContaining({ code: "ACP_FRAME_INVALID" }));
  });

  it("an error code that is no finite integer is not interpreted: the generic code of the path, never a specific one", () => {
    const codes = ["-32000", "-32002", "-32602", -32000.5, Number.NaN, Number.POSITIVE_INFINITY, null, {}, [-32000], true];
    for (const code of codes) {
      const error = new RequestError(code as never, "x");
      expect(setupFailure(error, "ACP_INCOMPATIBLE").code, String(code)).toBe("ACP_UNAVAILABLE");
      expect(promptFailure(error).code, String(code)).toBe("ACP_PROMPT_FAILED");
    }
    // The integers still map as before.
    expect(setupFailure(new RequestError(-32000, "x"), "ACP_INCOMPATIBLE").code).toBe("ACP_AUTH_REQUIRED");
    expect(setupFailure(new RequestError(-32602, "x"), "ACP_INCOMPATIBLE").code).toBe("ACP_INCOMPATIBLE");
    expect(promptFailure(new RequestError(-32002, "x")).code).toBe("ACP_SESSION_LOST");
  });

  it("the broker itself answers `cancelled`, with no event, for an unknown kind string, no option, too many options and a repeated id", async () => {
    const opt = (o: object) => ({ optionId: "a", name: "A", kind: "allow_once", ...o });
    const requests = [
      [opt({ kind: "allow_forever" })],
      [],
      Array.from({ length: 17 }, (_unused, i) => opt({ optionId: `o${i}` })),
      [opt({}), opt({ kind: "reject_once" })],
    ];
    for (const options of requests) {
      const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "local", timeoutMs: 60_000 });
      const events: unknown[] = [];
      const { outcome } = await broker.decide({ sessionId: "s1", toolCall: { toolCallId: "t" }, options }, undefined, (event) => events.push(event));
      expect(outcome).toEqual({ outcome: "cancelled" });
      expect(events).toEqual([]);
    }
  });

  it("agent data nested too deep is never walked by recursion: raw capabilities are published as {} and the probe still succeeds (R67)", () => {
    const nest = (depth: number): unknown => {
      let value: unknown = [];
      for (let i = 1; i < depth; i++) value = [value];
      return value;
    };
    for (const depth of [100_000, 30_000, 5_000, 65, 64 + 1]) {
      const summary = summarizeInitialize({ protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { deep: nest(depth) } } });
      expect(summary.agentCapabilities, `depth ${depth}`).toEqual({});
      expect(summary.capabilities.load).toBe(true);
    }
    // Within the bound the object is published as it came.
    const kept = summarizeInitialize({ protocolVersion: 1, agentCapabilities: { _meta: { deep: nest(40) } } });
    expect(Object.keys(kept.agentCapabilities)).toEqual(["_meta"]);
    // The published value can be written, however it was built.
    expect(() => JSON.stringify(kept, null, 2)).not.toThrow();
    // A raw tool input that deep is not passed on either.
    expect(clipInput(nest(100_000))).toBe("");
    expect(clipInput(nest(3_000))).toBe(""); // small as JSON, still too deep to pass on
    expect(clipInput(nest(10))).toEqual(nest(10));
  });

  // The bytes a value takes in the written probe record: `JSON.stringify(record, null, 2)` with the value one level inside.
  const writtenBytes = (value: unknown): number =>
    Buffer.byteLength(JSON.stringify({ agentCapabilities: value }, null, 2), "utf8") - Buffer.byteLength('{\n  "agentCapabilities": \n}', "utf8");

  it("the raw capabilities limit is 64 KiB in BYTES: multi-byte text is measured as UTF-8 (R69), in the written form (round 21)", () => {
    const limit = 64 * 1024;
    const caps = (text: string): Record<string, unknown> => ({ _meta: { text } });
    const bytesOf = (text: string): number => writtenBytes(caps(text));
    const published = (text: string): Record<string, unknown> => summarizeInitialize({ protocolVersion: 1, agentCapabilities: caps(text) }).agentCapabilities;
    // Exactly at the limit in bytes (euro signs are 3 bytes, filled up with one-byte letters), one byte over, and one byte under.
    const euros = "\u20ac".repeat(20_000);
    const fill = limit - bytesOf(euros);
    expect(fill).toBeGreaterThan(0);
    expect(bytesOf(euros + "a".repeat(fill))).toBe(limit);
    expect(published(euros + "a".repeat(fill))).toEqual(caps(euros + "a".repeat(fill)));
    expect(published(euros + "a".repeat(fill - 1))).toEqual(caps(euros + "a".repeat(fill - 1)));
    expect(published(euros + "a".repeat(fill + 1))).toEqual({});
    // 30000 characters (far under 64 Ki characters) but 90000 bytes: not published.
    const wide = "\u20ac".repeat(30_000);
    expect(JSON.stringify(caps(wide)).length).toBeLessThan(limit);
    expect(bytesOf(wide)).toBeGreaterThan(limit);
    expect(published(wide)).toEqual({});
    // Four-byte characters (one pair of code units) too.
    expect(published("\u{1F600}".repeat(17_000))).toEqual({});
  });

  it("the raw capabilities limit binds the WRITTEN form: a nested list that is small compact and large indented is not published (round 21)", () => {
    const limit = 64 * 1024;
    const published = (caps: Record<string, unknown>): Record<string, unknown> => summarizeInitialize({ protocolVersion: 1, agentCapabilities: caps }).agentCapabilities;
    const nested = (levels: number, count: number): unknown => {
      let value: unknown = Array.from({ length: count }, () => 1);
      for (let i = 0; i < levels; i++) value = [value];
      return value;
    };
    // 60 lists around 32000 ones: about 64 KB compact (under the limit), about 4 MB as the record is written.
    const deep = { _meta: { list: nested(59, 32_000) } };
    expect(Buffer.byteLength(JSON.stringify(deep), "utf8")).toBeLessThan(limit);
    expect(writtenBytes(deep)).toBeGreaterThan(60 * limit);
    expect(published(deep)).toEqual({});
    // A flat list at the boundary of the written form: n ones take 2 * n compact bytes less one, and 6 * n and a fixed part written.
    const flat = (count: number): Record<string, unknown> => ({ list: Array.from({ length: count }, () => 1) });
    let count = 1;
    while (writtenBytes(flat(count + 1)) <= limit) count++;
    expect(writtenBytes(flat(count))).toBeLessThanOrEqual(limit);
    expect(writtenBytes(flat(count + 1))).toBeGreaterThan(limit);
    expect(Buffer.byteLength(JSON.stringify(flat(count + 1)), "utf8")).toBeLessThan(limit / 2);
    expect(published(flat(count))).toEqual(flat(count));
    expect(published(flat(count + 1))).toEqual({});
    // What is published fits the limit as it is written, whatever its shape.
    for (const caps of [flat(count), deep, { a: { b: { c: [[], {}, [[1, "x"]]] } } }, {}]) {
      expect(writtenBytes(published(caps))).toBeLessThanOrEqual(limit);
    }
  });

  it("display text is clipped in characters, as the README says: 8192 characters of three-byte text are kept whole", () => {
    expect(clipDisplayText("\u20ac".repeat(8192))).toHaveLength(8192);
    expect(clipDisplayText("\u20ac".repeat(8193))).toBe(`${"\u20ac".repeat(8192)}...`);
  });

  it("a protocol version is a finite integer: 1.5, Infinity, NaN and a string are refused by the probe summary", () => {
    for (const protocolVersion of [1.5, Number.POSITIVE_INFINITY, Number.NaN, "1", null]) {
      expect(() => summarizeInitialize({ protocolVersion }), String(protocolVersion)).toThrow(expect.objectContaining({ code: "ACP_INCOMPATIBLE" }));
    }
    expect(summarizeInitialize({ protocolVersion: 1 }).protocolVersion).toBe(1);
  });

  it("a value id of a select option is an identifier: empty, too long and wrong-typed ones are refused, groups included; a value offered more than once is one value", () => {
    const offer = (options: unknown): unknown => ({ sessionId: "s", configOptions: [{ id: "o", type: "select", options }] });
    expect([...(checkOffers(offer([{ value: "a" }, { value: "a" }])).options.get("o")?.values ?? [])]).toEqual(["a"]);
    expect([...(checkOffers(offer([{ value: "a" }, { group: "g", options: [{ value: "a" }, { value: "b" }] }, { group: "h", options: [{ value: "b" }] }])).options.get("o")?.values ?? [])].sort()).toEqual(["a", "b"]);
    expect(() => checkOffers(offer([{ value: "a" }, { group: "g", options: [{ value: "a" }, { value: 5 }] }]))).toThrow(expect.objectContaining({ code: "ACP_INCOMPATIBLE" }));
    expect(() => checkOffers(offer([{ value: "a" }, { value: 5 }]))).toThrow(expect.objectContaining({ code: "ACP_INCOMPATIBLE" }));
    expect(() => checkOffers(offer([{ value: "" }]))).toThrow(expect.objectContaining({ code: "ACP_INCOMPATIBLE" }));
    expect(() => checkOffers(offer([{ value: "x".repeat(1025) }]))).toThrow(expect.objectContaining({ code: "ACP_INCOMPATIBLE" }));
    expect(checkOffers(offer([{ value: "x".repeat(1024) }])).options.get("o")?.values.size).toBe(1);
  });

  it("a sign-in method without a name shows its id cut to the display bound, and the id itself is not cut", () => {
    const id = "m".repeat(300);
    const summary = summarizeInitialize({ protocolVersion: 1, authMethods: [{ id }, { id: "b", name: "" }] });
    expect(summary.signIn[0]).toEqual({ id, name: `${"m".repeat(200)}...` });
    expect(summary.signIn[1]).toEqual({ id: "b", name: "b" });
  });

  it("a session capability is an object or null, so `false` is refused like any wrong type; loadSession and the mcp flags are booleans, where `false` is a valid no", () => {
    for (const caps of [{ loadSession: "yes" }, { sessionCapabilities: { resume: 0 } }, { sessionCapabilities: { resume: false } }, { mcpCapabilities: [] }, { mcpCapabilities: { http: 1 } }]) {
      expect(() => summarizeInitialize({ protocolVersion: 1, agentCapabilities: caps }), JSON.stringify(caps)).toThrow(expect.objectContaining({ code: "ACP_INCOMPATIBLE" }));
    }
    expect(summarizeInitialize({ protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: null }, mcpCapabilities: { http: false } } }).capabilities).toEqual({ load: false, session: [], mcp: [] });
  });

  it("the reading layer is the only place that reads an agent's field by type", async () => {
    const { readFileSync } = await import("node:fs");
    const read = (file: string): string => readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    // Files that read agent data: no container or type test of their own. The `typeof` lines that remain read the HOST's
    // values (an answer to respondInteraction, a configuration value of the record) or an opaque value (rawOutput).
    const allowedTypeof: Record<string, number> = { "event-mapping.ts": 1, "permission-broker.ts": 2, "session-mode.ts": 3 };
    for (const file of ["event-mapping.ts", "session-mode.ts", "permission-broker.ts", "probe.ts", "error-mapping.ts", "session-wire.ts"]) {
      const text = read(file);
      expect(text, file).not.toMatch(/isRecord\(|Array\.isArray\(|as Record<|as \{ /);
      expect((text.match(/typeof [\w.[\]"]+ (===|!==)/g) ?? []).length, `${file}: typeof tests`).toBe(allowedTypeof[file] ?? 0);
    }
  });
});
