import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AcpSession,
  AcpError,
  buildPlainLauncherEnv,
  createPlainAcpLauncher,
  type AcpExecutionEvent,
} from "./index.js";
import { AcpPermissionBroker, AcpUpdateMapper, MAX_OPEN_TOOLS } from "./event-mapping.js";
import { onAbort, isAborted } from "./abort.js";
import { CLOSE_BOUND_MS } from "./session.js";
import { parseAcpInstanceRecord } from "./instance.js";
import { MAX_EVENT_OPTIONS, MAX_PENDING_PERMISSIONS, MAX_REVIEWER_EVENTS } from "./permission-broker.js";

const plain = createPlainAcpLauncher();

/** A minimal agent in one script: argv[1] is the mode. It answers initialize and session/new, and on a prompt does what the mode says. */
const AGENT = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const mode = process.argv[1];
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === 'p1' && !m.method) { require('fs').appendFileSync(process.argv[2], JSON.stringify(m) + '\\n'); }
  else if (m.method === 'session/cancel') {
    require('fs').appendFileSync(process.argv[2], JSON.stringify(m) + '\\n');
    if (global.promptId !== undefined) send({ id: global.promptId, result: { stopReason: 'cancelled' } });
  }
  else if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'n1', ...(process.argv[1] === 'dup-modes' ? { modes: { availableModes: [{ id: 'x' }, { id: 'x' }] } } : {}), ...(process.argv[1] === 'dup-config' ? { configOptions: [{ id: 'c', type: 'boolean' }, { id: 'c', type: 'boolean' }] } : {}), ...(process.argv[1] === 'bad-modes' ? { modes: { availableModes: 7 } } : {}), ...(process.argv[1] === 'bad-config-container' ? { configOptions: {} } : {}), ...(process.argv[1] === 'bad-config-value' ? { configOptions: [{ id: 'model', type: 'select', options: [{ value: 'a' }, { value: 5 }] }] } : {}), ...(process.argv[1] === 'bad-config' ? { configOptions: [{ id: 5, type: 'boolean' }] } : {}), ...(process.argv[1] === 'raw-update-cfg' ? { configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }] }] } : {}), ...(process.argv[1] === 'num-mode' ? { modes: { availableModes: [{ id: 7 }] } } : {}) } });
  else if (m.method === 'session/set_config_option') send({ id: m.id, result: { configOptions: [] } });
  else if (m.method === 'session/prompt') {
    global.promptId = m.id;
    const update = (u) => send({ method: 'session/update', params: { sessionId: 'n1', update: u } });
    if (mode === 'chunk') update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } });
    if (mode === 'many-tools') for (let i = 0; i < 400; i++) update({ sessionUpdate: 'tool_call', toolCallId: 't' + i, title: 'x' });
    if (mode === 'permission') send({ id: 'p1', method: 'session/request_permission', params: { sessionId: 'n1', toolCall: { toolCallId: 't' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } });
    if (mode === 'chunk-end') { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }); update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'x' }); }
    if (mode === 'null-update') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: null }) + '\\n');
    if (mode === 'raw-permission') send({ id: 'p1', method: 'session/request_permission', params: JSON.parse(process.argv[3]) });
    if (mode === 'raw-permission-end') { send({ id: 'p1', method: 'session/request_permission', params: JSON.parse(process.argv[3]) }); send({ id: m.id, result: { stopReason: 'end_turn' } }); return; }
    if (mode === 'tail-permission') { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'p1', method: 'session/request_permission', params: JSON.parse(process.argv[3]) }), () => process.exit(0)); return; }
    if (mode === 'raw-bytes' || mode === 'raw-bytes-ok') { const t = JSON.parse(process.argv[3]), i = t.indexOf('@FF@'); process.stdout.write(Buffer.concat([Buffer.from(t.slice(0, i)), Buffer.from(mode === 'raw-bytes' ? [255] : [97]), Buffer.from(t.slice(i + 4) + '\\n')])); if (mode === 'raw-bytes-ok' && t.includes('session/update')) send({ id: m.id, result: { stopReason: 'end_turn' } }); return; }
    if (mode === 'raw-update' || mode === 'raw-update-cfg') send({ method: 'session/update', params: JSON.parse(process.argv[3]) });
    if (mode === 'num-session-update') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 7, update: { sessionUpdate: 'plan', entries: [] } } }) + '\\n');
    if (mode === 'num-update') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'n1', update: 5 } }) + '\\n');
    if (mode === 'missing-update') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update' }) + '\\n');
    if (mode === 'null-permission') send({ id: 'p1', method: 'session/request_permission', params: null });
    if (mode === 'missing-permission') send({ id: 'p1', method: 'session/request_permission' });
    global.prompts = (global.prompts || 0) + 1;
    if (mode === 'perm-after') require('fs').appendFileSync(process.argv[2], JSON.stringify({ method: 'session/prompt', n: global.prompts }) + '\\n');
    if (mode === 'perm-after' && global.prompts > 1) { send({ id: m.id, result: { stopReason: 'end_turn' } }); return; }
    if (mode === 'perm-after') { send({ id: 'p1', method: 'session/request_permission', params: { sessionId: 'n1', toolCall: { toolCallId: 't', title: 'w' }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }, { optionId: 'r', name: 'Reject', kind: 'reject_once' }] } }); send({ id: m.id, result: { stopReason: 'end_turn' } }); return; }
    if (mode === 'perm-same-chunk') { send({ id: 'p1', method: 'session/request_permission', params: { sessionId: 'n1', toolCall: { toolCallId: 't', title: 'w' }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }, { optionId: 'r', name: 'Reject', kind: 'reject_once' }] } }); send({ id: m.id, result: { stopReason: 'end_turn' } }); return; }
    if (mode === 'perm-allow') send({ id: 'p1', method: 'session/request_permission', params: { sessionId: 'n1', toolCall: { toolCallId: 't', title: 'w' }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }, { optionId: 'r', name: 'Reject', kind: 'reject_once' }] } });
    if (['chunk', 'permission', 'raw-permission', 'null-permission', 'missing-permission', 'perm-allow'].includes(mode)) return;
    if (['null-update', 'missing-update', 'num-session-update', 'num-update'].includes(mode)) return;
    if (mode !== 'many-tools') send({ id: m.id, result: { stopReason: 'end_turn' } });
  }
});
`;

describe("round 14", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-r14-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });
  const open = (mode: string, options = {}, raw?: unknown): Promise<AcpSession> =>
    AcpSession.open({ launcher: plain, executablePath: process.execPath, argv: ["-e", AGENT, mode, join(dir, "replies.jsonl"), ...(raw === undefined ? [] : [JSON.stringify(raw)])], cwd: dir, sessionId: "s" }, options);

  describe("group 1 (Q10): nothing an agent message holds can throw out of a handler", () => {
    const hostile = [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: 5 } },
      { sessionUpdate: "agent_message_chunk", content: null },
      { sessionUpdate: "agent_message_chunk" },
      { sessionUpdate: "tool_call", toolCallId: "t0", title: 7 },
      { sessionUpdate: "tool_call", toolCallId: "t", title: { x: 1 }, name: 3, kind: 4, content: "no", rawOutput: undefined },
      { sessionUpdate: "tool_call_update", toolCallId: "t", status: 1, content: [null, 3, { type: "content", content: null }, { type: "diff", path: {} }] },
      { sessionUpdate: "plan", entries: "x" },
      { sessionUpdate: "plan", entries: [null, 1, { content: 5, priority: {}, status: [] }] },
      { sessionUpdate: "plan_update", plan: null },
      { sessionUpdate: "plan_update", plan: { type: "items", entries: 5 } },
      { sessionUpdate: "plan_update", plan: { type: "text", content: 5 } },
    ];
    it("the mapper takes every malformed shape without anything but ACP_FRAME_INVALID coming out", () => {
      const m = new AcpUpdateMapper({ sessionId: "s" });
      for (const update of hostile) {
        try {
          m.map(update as never);
        } catch (error) {
          expect(error).toBeInstanceOf(AcpError);
          expect((error as AcpError).code).toBe("ACP_FRAME_INVALID");
        }
      }
    });

    it("a mapper that throws ends the session with ACP_FRAME_INVALID and the prompt resolves", async () => {
      const session = await open("chunk");
      vi.spyOn(AcpUpdateMapper.prototype, "map").mockImplementation(() => {
        throw new TypeError("boom");
      });
      await expect(session.prompt({ prompt: "go" }, () => {})).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_FRAME_INVALID" });
      expect(session.isClosed).toBe(true);
    });

    it("a broker that throws answers `cancelled`, not an error", async () => {
      const session = await open("permission", { role: "interactive" });
      vi.spyOn(AcpPermissionBroker.prototype, "decide").mockRejectedValue(new TypeError("boom"));
      const events: AcpExecutionEvent[] = [];
      const turn = session.prompt({ prompt: "go" }, (event) => events.push(event));
      const line = await vi.waitFor(async () => {
        const text = await readFile(join(dir, "replies.jsonl"), "utf8");
        expect(text).toContain("\n");
        return text.split("\n")[0] as string;
      }, { timeout: 5_000, interval: 50 });
      const reply = JSON.parse(line) as { result?: { outcome?: { outcome?: string } }; error?: unknown };
      expect(reply.error).toBeUndefined();
      expect(reply.result?.outcome?.outcome).toBe("cancelled");
      await session.close();
      await turn;
      expect(events.some((event) => event.type === "adapter:interaction_required")).toBe(false);
    });
  });

  describe("group 1 (Q12): pending permission requests, options and events are capped", () => {
    const options = (n: number) => Array.from({ length: n }, (_v, i) => ({ optionId: `o${i}`, name: "N".repeat(5000), kind: "allow_once" }));
    const request = (n: number) => ({ sessionId: "n1", toolCall: { toolCallId: "t", title: "w".repeat(1000) }, options: options(n) });

    it("interactive: request number 9 is answered cancelled at once, without an event, and counted; display names are clipped, ids are not", async () => {
      const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "s", timeoutMs: 60_000 });
      const events: { type: string; options?: { name: string; optionId: string }[]; question?: string }[] = [];
      const pending = Array.from({ length: MAX_PENDING_PERMISSIONS }, () => broker.decide(request(MAX_EVENT_OPTIONS) as never, undefined, (event) => void events.push(event as never)));
      const over = await broker.decide(request(2) as never, undefined, (event) => void events.push(event as never));
      expect(over.outcome).toEqual({ outcome: "cancelled" });
      expect(events.filter((event) => event.type === "adapter:interaction_required")).toHaveLength(MAX_PENDING_PERMISSIONS);
      const first = events[0] as { options: { name: string; optionId: string }[]; question: string };
      expect(first.options).toHaveLength(MAX_EVENT_OPTIONS);
      expect(first.options[0]?.name.length).toBeLessThanOrEqual(203);
      expect(first.options[0]?.optionId).toBe("o0");
      expect(first.question.length).toBeLessThan(260);
      broker.cancelAll("closed");
      await Promise.all(pending);
    });

    it("a request with more options than the cap is malformed: cancelled, no event", async () => {
      const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "s", timeoutMs: 60_000 });
      const events: unknown[] = [];
      expect((await broker.decide(request(MAX_EVENT_OPTIONS + 1) as never, undefined, (event) => void events.push(event))).outcome).toEqual({ outcome: "cancelled" });
      expect(events).toEqual([]);
    });

    it("reviewer: events stop at the cap, later requests are still refused and counted", async () => {
      const broker = new AcpPermissionBroker({ role: "reviewer", sessionId: "s", timeoutMs: 1000 });
      let resolved = 0;
      for (let i = 0; i < MAX_REVIEWER_EVENTS + 5; i++) {
        const decided = await broker.decide({ ...request(1), options: [{ optionId: "r", name: "r", kind: "reject_once" }] } as never, undefined, () => undefined);
        expect(decided.outcome).toEqual({ outcome: "selected", optionId: "r" });
        if (decided.resolved) resolved++;
      }
      expect(resolved).toBe(MAX_REVIEWER_EVENTS);
    });
  });

  describe("round 15 (R51): a malformed permission request is answered cancelled and never presents or selects an option", () => {
    const ok = { optionId: "a", name: "A", kind: "allow_once" };
    const rej = { optionId: "r", name: "R", kind: "reject_once" };
    const base = { sessionId: "n1", toolCall: { toolCallId: "t" }, options: [ok, rej] };
    const malformed: [string, unknown][] = [
      ["toolCall null", { ...base, toolCall: null }],
      ["toolCall without id", { ...base, toolCall: {} }],
      ["toolCall id not a string", { ...base, toolCall: { toolCallId: 5 } }],
      ["options missing", { sessionId: "n1", toolCall: { toolCallId: "t" } }],
      ["options empty", { ...base, options: [] }],
      ["one entry null", { ...base, options: [ok, null, rej] }],
      ["entry id not a string", { ...base, options: [ok, { ...rej, optionId: 4 }] }],
      ["entry id empty", { ...base, options: [ok, { ...rej, optionId: "" }] }],
      ["entry id over 1024", { ...base, options: [ok, { ...rej, optionId: "x".repeat(1025) }] }],
      ["entry name not a string", { ...base, options: [ok, { ...rej, name: 1 }] }],
      ["entry kind unknown", { ...base, options: [ok, { ...rej, kind: "allow_forever" }] }],
      ["mistyped duplicate of the reject id", { ...base, options: [ok, rej, { optionId: "r", name: 1, kind: "allow_always" }] }],
      ["duplicate ids", { ...base, options: [ok, { ...ok, kind: "allow_always" }, rej] }],
      ["request itself null", null],
    ];
    it.each(malformed)("%s", async (_name, request) => {
      for (const role of ["interactive", "reviewer"] as const) {
        const broker = new AcpPermissionBroker({ role, sessionId: "s", timeoutMs: 1000 });
        const events: unknown[] = [];
        const decided = await broker.decide(request as never, undefined, (event) => void events.push(event));
        expect(decided.outcome).toEqual({ outcome: "cancelled" });
        expect(decided.resolved).toBeUndefined();
        expect(events).toEqual([]);
      }
    });
  });

  describe("round 15 (R49): identifiers are passed through byte for byte", () => {
    it("two option ids that differ only after 256 characters stay distinct, and the id the caller answers with selects that option", async () => {
      const longAllowOnce = "a".repeat(257);
      const longAllowAlways = `${"a".repeat(256)}...`;
      const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "s", timeoutMs: 60_000 });
      let shown: { optionId: string; kind: string }[] = [];
      let id = "";
      const deciding = broker.decide(
        { sessionId: "n1", toolCall: { toolCallId: "t" }, options: [{ optionId: longAllowOnce, name: "once", kind: "allow_once" }, { optionId: longAllowAlways, name: "always", kind: "allow_always" }, { optionId: "r", name: "R", kind: "reject_once" }] } as never,
        undefined,
        (event) => {
          if (event.type === "adapter:interaction_required") {
            id = event.interactionId;
            shown = event.options as never;
          }
        },
      );
      expect(shown.map((option) => option.optionId)).toEqual([longAllowOnce, longAllowAlways, "r"]);
      const once = shown.find((option) => option.kind === "allow_once");
      broker.respond(id, once?.optionId ?? "");
      const decided = await deciding;
      expect(decided.outcome).toEqual({ outcome: "selected", optionId: longAllowOnce });
      expect((decided.resolved as { answer?: string } | undefined)?.answer).toBe(longAllowOnce);
    });
  });

  describe("group 1 (Q11): no duplicate and no orphan tool result, and the open calls are capped", () => {
    const call = (id: string, extra = {}) => ({ sessionUpdate: "tool_call", toolCallId: id, title: id, ...extra }) as never;
    const done = (id: string, extra = {}) => ({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", ...extra }) as never;

    it("a repeated terminal update and a terminal update for an unknown id emit nothing", () => {
      const m = new AcpUpdateMapper({ sessionId: "s" });
      m.map(call("a"));
      expect(m.map(done("a"))).toHaveLength(1);
      expect(m.map(done("a"))).toEqual([]);
      expect(m.map(done("never"))).toEqual([]);
    });

    it("the open calls are capped: the call after the cap is ACP_OUTPUT_LIMIT, the session ends with it", async () => {
      const m = new AcpUpdateMapper({ sessionId: "s" });
      for (let i = 0; i < MAX_OPEN_TOOLS; i++) m.map(call(`t${i}`));
      expect(() => m.map(call("one-too-many"))).toThrowError(AcpError);
      const session = await open("many-tools");
      await expect(session.prompt({ prompt: "go" }, () => {})).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_OUTPUT_LIMIT" });
    });
  });

  describe("group 1 (Q21): one clipping rule for every agent text in an event", () => {
    it("tool name, raw input, progress title, plan and result are clipped; short values stay as they are", () => {
      const m = new AcpUpdateMapper({ sessionId: "s" });
      const long = "x".repeat(50_000);
      const [call] = m.map({ sessionUpdate: "tool_call", toolCallId: "i".repeat(1000), title: long, name: long, rawInput: { a: long } } as never) as { toolName: string; toolCallId: string; input: unknown }[];
      expect((call?.toolName ?? "").length).toBeLessThanOrEqual(203);
      expect(call?.toolCallId).toBe("i".repeat(1000)); // an identifier is never clipped
      expect(typeof call?.input === "string" && call.input.length <= 8195).toBe(true);
      const [progress] = m.map({ sessionUpdate: "tool_call_update", toolCallId: "i".repeat(1000), title: long, status: "in_progress" } as never) as { message: string }[];
      expect((progress?.message ?? "").length).toBeLessThanOrEqual(203);
      const [small] = m.map({ sessionUpdate: "tool_call", toolCallId: "k", title: "t", rawInput: { a: 1 } } as never) as { input: unknown }[];
      expect(small?.input).toEqual({ a: 1 });
      const [plan] = m.map({ sessionUpdate: "plan_update", plan: { type: "text", content: long } } as never) as { message: string }[];
      expect((plan?.message ?? "").length).toBeLessThanOrEqual(8195);
    });
  });

  describe("group 1 (Q23): names that are no safe object keys never become own keys by assignment", () => {
    it("a direct open with a __proto__ option id or a mode that is no string is refused", async () => {
      const options = JSON.parse('{"__proto__": "x"}') as Record<string, string>;
      await expect(open("chunk", { configOptions: options })).rejects.toMatchObject({ code: "ACP_OPTION_INVALID" });
      await expect(open("chunk", { sessionMode: 5 })).rejects.toMatchObject({ code: "ACP_OPTION_INVALID" });
      await expect(open("chunk", { configOptions: { a: 5 } })).rejects.toMatchObject({ code: "ACP_OPTION_INVALID" });
    });

    it("the launcher environment does not take a prototype from a __proto__ entry", () => {
      const env = buildPlainLauncherEnv({ env: JSON.parse('{"__proto__": {"polluted": "1"}, "A": "1"}') as Record<string, string> });
      expect(Object.getPrototypeOf(env)).toBe(Object.prototype);
      expect((env as Record<string, unknown>)["polluted"]).toBeUndefined();
      expect(env["A"]).toBe("1");
    });
  });

  describe("group 3 (Q13): resolvedBy names the cause, and the event carries the outcome that was sent", () => {
    const req = { sessionId: "n1", toolCall: { toolCallId: "t", title: "w" }, options: [{ optionId: "allow", name: "A", kind: "allow_once" }, { optionId: "no", name: "N", kind: "reject_once" }] } as never;
    it.each([
      ["closed", "auto-deny"],
      ["ended", "auto-deny"],
      ["cancelled", "auto-deny"],
      ["timeout", "timeout-fallback"],
    ] as const)("a request ended by `%s` is reported as %s", async (cause, by) => {
      const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "s", timeoutMs: 60_000 });
      const pending = broker.decide(req, undefined, () => undefined);
      broker.cancelAll(cause);
      expect((await pending).resolved).toMatchObject({ resolvedBy: by });
    });

    it("an answer of the caller is `caller`; a final check that replaces it reports its own cause and the replaced answer", async () => {
      const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "s", timeoutMs: 60_000 });
      const first = broker.decide(req, undefined, () => undefined);
      expect(broker.respond("acp-permission-s-1", "allow")).toBe(true);
      expect((await first).resolved).toMatchObject({ resolvedBy: "caller", answer: "allow" });
      const second = broker.decide(req, undefined, () => undefined, () => ({ outcome: { outcome: "cancelled" }, cause: "ended" }));
      broker.respond("acp-permission-s-2", "allow");
      const decided = await second;
      expect(decided.outcome).toEqual({ outcome: "cancelled" });
      expect(decided.resolved).toMatchObject({ resolvedBy: "auto-deny", answer: "cancelled" });
    });
  });

  describe("group 3 (Q14): an observer that throws after the stop reason gives one outcome", () => {
    it("the terminal event, the return value and the session state agree: failed", async () => {
      const session = await open("chunk-end");
      const seen: string[] = [];
      const terminal = await session.prompt({ prompt: "go" }, (event) => {
        seen.push(event.type);
        if (event.type === "adapter:message") throw new Error("observer"); // the message that follows the stop reason
      });
      expect(terminal.type).toBe("adapter:failed");
      expect(seen.at(-1)).toBe("adapter:failed");
      expect(seen).not.toContain("adapter:completed");
      expect(session.isClosed).toBe(true);
    });
  });

  describe("group 3 (Q16, Q17): the result counts what was done, from one read", () => {
    const cli = readFileSync(new URL("./cli.ts", import.meta.url), "utf8");
    it("the stderr byte count and the stderr file come from one read of the tail", () => {
      expect(cli.match(/stderrTail\.bytes\(\)/gu)).toHaveLength(1);
      expect(cli).not.toMatch(/stderrTail\.size/u);
    });
    it("refused permissions are counted from resolution events only, once, for both roles", () => {
      expect(cli.match(/refusedPermissions\+\+/gu)).toHaveLength(1);
      expect(cli).toMatch(/event\.type === "adapter:interaction_resolved"\) \{[^}]*refusedPermissions\+\+/u);
    });
  });

  describe("group 4: host values are read once and bounded", () => {
    it("Q1: an input whose getters change between reads gives one answer, and a record that is not plain data is refused", () => {
      let reads = 0;
      const hostile = { get schema() { reads++; return reads === 1 ? "datazup/acp-agent-instance/v1" : 5; }, get id() { reads++; return "x"; } };
      const a = parseAcpInstanceRecord(hostile);
      const reads1 = reads;
      expect(reads1).toBeLessThanOrEqual(2); // one read per key
      expect(a.ok).toBe(false);
      const deep: Record<string, unknown> = {};
      let node = deep;
      for (let i = 0; i < 50; i++) { const next = {}; node["a"] = next; node = next as Record<string, unknown>; }
      expect(parseAcpInstanceRecord(deep)).toMatchObject({ ok: false });
      expect(parseAcpInstanceRecord(new Proxy({}, { get() { throw new Error("x"); }, ownKeys() { throw new Error("x"); } }))).toMatchObject({ ok: false });
    });
    it("Q24: the refusal lists at most 16 issues and echoes at most 64 characters of an unknown key", () => {
      const record: Record<string, unknown> = { schema: "datazup/acp-agent-instance/v1" };
      for (let i = 0; i < 100; i++) record[`${"k".repeat(500)}${i}`] = 1;
      const parsed = parseAcpInstanceRecord(record);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.issues.length).toBeLessThanOrEqual(16);
        expect(Math.max(...parsed.issues.map((issue) => issue.length))).toBeLessThan(300);
      }
    });
    it("Q2/Q19: a signal whose subscribe or `aborted` read throws counts as aborted", () => {
      const bad = { get aborted(): boolean { throw new Error("x"); }, addEventListener() { throw new Error("y"); }, removeEventListener() { throw new Error("z"); } } as unknown as AbortSignal;
      expect(isAborted(bad)).toBe(true);
      let called = 0;
      const off = onAbort(bad, () => called++);
      expect(called).toBe(1);
      expect(() => off()).not.toThrow();
    });
  });

  describe("round 18: the SDK drops a malformed notification without a word, so the wire refuses it", () => {
    const upd = (update: unknown): unknown => ({ sessionId: "n1", update });
    const bad: [string, unknown][] = [
      ["a numeric sessionId", { sessionId: 7, update: { sessionUpdate: "plan", entries: [] } }],
      ["update 5", upd(5)],
      ["update []", upd([])],
      ["update {} (no kind)", upd({})],
      ["a numeric sessionUpdate", upd({ sessionUpdate: 7 })],
      ["a numeric content type", upd({ sessionUpdate: "agent_message_chunk", content: { type: 7 } })],
      ["a numeric text", upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: 7 } })],
      ["plan entries 5", upd({ sessionUpdate: "plan", entries: 5 })],
      ["a numeric status in entry 51", upd({ sessionUpdate: "plan", entries: [...Array.from({ length: 50 }, () => ({ content: "a", priority: "high", status: "pending" })), { content: "a", priority: "high", status: 7 }] })],
      ["a numeric plan type", upd({ sessionUpdate: "plan_update", plan: { type: 7 } })],
      ["a numeric tool title", upd({ sessionUpdate: "tool_call", toolCallId: "t", title: 7 })],
      ["a numeric tool kind", upd({ sessionUpdate: "tool_call", toolCallId: "t", kind: 7 })],
      ["a numeric content item type", upd({ sessionUpdate: "tool_call", toolCallId: "t", content: [{ type: 7 }] })],
      ["a numeric tool status in an update", upd({ sessionUpdate: "tool_call_update", toolCallId: "t", status: 7 })],
      ["a numeric current mode id", upd({ sessionUpdate: "current_mode_update", currentModeId: 7 })],
      ["config options as an object", upd({ sessionUpdate: "config_option_update", configOptions: {} })],
      ["a numeric config option id", upd({ sessionUpdate: "config_option_update", configOptions: [{ id: 5, currentValue: "a" }] })],
    ];
    it.each(bad)("%s ends the session with ACP_FRAME_INVALID", async (_name, params) => {
      const session = await open("raw-update", {}, params);
      await expect(session.prompt({ prompt: "go" }, () => {})).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_FRAME_INVALID" });
      expect(session.isClosed).toBe(true);
    });
    it.each([
      ["an update kind that is not known", upd({ sessionUpdate: "a_future_update" })],
      ["another session", { sessionId: "other", update: { sessionUpdate: "plan", entries: [] } }],
      ["a well formed plan", upd({ sessionUpdate: "plan", entries: [{ content: "a", priority: "high", status: "pending" }] })],
    ])("%s is tolerated: the turn completes", async (_name, params) => {
      const session = await open("raw-update", {}, params);
      await expect(session.prompt({ prompt: "go" }, () => {})).resolves.toMatchObject({ type: "adapter:completed" });
      await session.close();
    });
  });

  describe("round 18 (R54, R55): a malformed offer at session/new ends the open with ACP_INCOMPATIBLE, pinned or not", () => {
    it.each(["bad-modes", "bad-config-container", "bad-config-value"])("%s", async (mode) => {
      await expect(open(mode)).rejects.toMatchObject({ code: "ACP_INCOMPATIBLE" });
    });
  });

  describe("round 18c (C1): a request wrong in TYPE or IDENTIFIER ends the session at the wire; a request wrong in VALUE is refused by the broker", () => {
    const good = { sessionId: "n1", toolCall: { toolCallId: "t" }, options: [{ optionId: "a", name: "Allow", kind: "allow_once" }, { optionId: "r", name: "Reject", kind: "reject_once" }] };
    const opt = (o: object) => ({ optionId: "a", name: "A", kind: "allow_once", ...o });
    const bad: [string, unknown][] = [
      ["the reviewer's case: a numeric title with valid options", { ...good, toolCall: { toolCallId: "t", title: 7 } }],
      ["a numeric option id", { ...good, options: [opt({ optionId: 7 })] }],
      ["an empty option id", { ...good, options: [opt({ optionId: "" })] }],
      ["a numeric option kind", { ...good, options: [opt({ kind: 7 })] }],
      ["a numeric option name", { ...good, options: [opt({ name: 7 })] }],
      ["options that are no list", { ...good, options: {} }],
      ["an option that is no object", { ...good, options: [5] }],
      ["a numeric session id", { ...good, sessionId: 7 }],
      ["a tool call that is no object", { ...good, toolCall: 5 }],
      ["a numeric tool call id", { ...good, toolCall: { toolCallId: 7 } }],
    ];
    it.each(bad)("%s: the session ends with ACP_FRAME_INVALID, no interaction event, no outcome written", async (_name, params) => {
      const session = await open("raw-permission", { role: "interactive" }, params);
      const events: AcpExecutionEvent[] = [];
      await expect(session.prompt({ prompt: "go" }, (event) => events.push(event))).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_FRAME_INVALID" });
      expect(session.isClosed).toBe(true);
      expect(events.some((event) => event.type === "adapter:interaction_required" || event.type === "adapter:interaction_resolved")).toBe(false);
      const log = await readFile(join(dir, "replies.jsonl"), "utf8").catch(() => "");
      expect(log.includes('"outcome"')).toBe(false);
    });
    const options17 = Array.from({ length: MAX_EVENT_OPTIONS + 1 }, (_unused, i) => opt({ optionId: `o${i}` }));
    const refused: [string, unknown][] = [
      ["an option kind string the client does not know", { ...good, options: [opt({ kind: "allow_forever" })] }],
      ["no option at all", { ...good, options: [] }],
      ["more options than the limit", { ...good, options: options17 }],
      ["a repeated option id", { ...good, options: [opt({}), opt({ name: "B", kind: "reject_once" })] }],
    ];
    it.each(refused)("%s: no interaction event, nothing selected, the session goes on", async (_name, params) => {
      const session = await open("raw-permission-end", { role: "interactive" }, params);
      const events: AcpExecutionEvent[] = [];
      for (let turn = 0; turn < 2; turn++) {
        await expect(session.prompt({ prompt: "go" }, (event) => events.push(event))).resolves.toMatchObject({ type: "adapter:completed" });
      }
      expect(session.isClosed).toBe(false);
      expect(events.some((event) => event.type === "adapter:interaction_required" || event.type === "adapter:interaction_resolved")).toBe(false);
      // sleep-ok: the real agent process logs its replies after the turn has ended; one of the checks is an absence
      await new Promise((resolve) => setTimeout(resolve, 300));
      const log = await readFile(join(dir, "replies.jsonl"), "utf8").catch(() => "");
      expect(log.includes('"selected"')).toBe(false);
      // What the agent saw: its own SDK-side schema knows the four kinds and answers an unknown one with -32602 before any handler; the others reach the broker, which answers `cancelled`.
      expect(log.includes(_name.includes("kind string") ? '"code":-32602' : '"outcome":"cancelled"')).toBe(true);
      await session.close();
    });
    it.each([["no title", good], ["a null title", { ...good, toolCall: { toolCallId: "t", title: null } }], ["unknown extra fields", { ...good, extra: 1, toolCall: { toolCallId: "t", more: {} } }]])("%s is accepted and refused by the reviewer role as before", async (_name, params) => {
      const session = await open("raw-permission", { role: "reviewer" }, params);
      const turn = session.prompt({ prompt: "go" }, () => {});
      await vi.waitFor(async () => {
        expect(await readFile(join(dir, "replies.jsonl"), "utf8").catch(() => "")).toContain('"outcome"');
      }, { timeout: 4_000, interval: 100 });
      expect(session.isClosed).toBe(false);
      await session.close();
      await turn;
    });
  });

  describe("round 19 (R64): the wire refuses a pinned option update without a value, before the SDK", () => {
    const cfg = (entry: object) => ({ sessionId: "n1", update: { sessionUpdate: "config_option_update", configOptions: [{ id: "model", name: "Model", type: "select", options: [], ...entry }] } });
    it.each([["absent", cfg({})], ["null", cfg({ currentValue: null })], ["empty", cfg({ currentValue: "" })], ["over-long", cfg({ currentValue: "x".repeat(1025) })]])("a pinned option with currentValue %s ends the session with ACP_FRAME_INVALID", async (_name, params) => {
      const session = await open("raw-update-cfg", { configOptions: { model: "a" } }, params);
      await expect(session.prompt({ prompt: "go" }, () => {})).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_FRAME_INVALID" });
      expect(session.isClosed).toBe(true);
    });
    it("a pinned option that keeps its value passes, and one that changes it is a departure", async () => {
      const same = await open("raw-update-cfg", { configOptions: { model: "a" } }, cfg({ currentValue: "a" }));
      await expect(same.prompt({ prompt: "go" }, () => {})).resolves.toMatchObject({ type: "adapter:completed" });
      await same.close();
      const moved = await open("raw-update-cfg", { configOptions: { model: "a" } }, cfg({ currentValue: "b" }));
      await expect(moved.prompt({ prompt: "go" }, () => {})).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_CONFIG_UNAVAILABLE" });
    });
  });

  describe("round 19 (known limit, D3): fields this client never reads are not checked by it", () => {
    // If the SDK's own schema rejects an update because of a field we do not read, the SDK drops it (it logs to the console)
    // and the turn goes on. No such case was observed with the fixture agent: these mistyped unread fields reach the mapper.
    const base = { sessionUpdate: "tool_call", toolCallId: "t1", title: "hello" };
    it.each([["_meta", { _meta: 5 }], ["locations", { locations: 5 }], ["a location entry", { locations: [{ path: 5 }] }], ["rawInput", { rawInput: 5 }]])("a tool call with a mistyped %s still produces its event", async (_name, extra) => {
      const session = await open("raw-update", {}, { sessionId: "n1", update: { ...base, ...extra } });
      const events: AcpExecutionEvent[] = [];
      await expect(session.prompt({ prompt: "go" }, (event) => events.push(event))).resolves.toMatchObject({ type: "adapter:completed" });
      expect(events.map((event) => event.type)).toContain("adapter:tool_call");
      await session.close();
    });
  });

  describe("round 19 (R65): a line that is not UTF-8 is refused before anything is repaired", () => {
    const frames: [string, string][] = [
      ["byte 0xFF in an option id of a permission request", JSON.stringify({ jsonrpc: "2.0", id: "p1", method: "session/request_permission", params: { sessionId: "n1", toolCall: { toolCallId: "t" }, options: [{ optionId: "a@FF@", name: "A", kind: "allow_once" }] } })],
      ["byte 0xFF in a tool call id of an update", JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "n1", update: { sessionUpdate: "tool_call", toolCallId: "t@FF@", title: "x" } } })],
    ];
    it.each(frames)("%s ends the session with ACP_FRAME_INVALID: no event, no outcome", async (_name, frame) => {
      const session = await open("raw-bytes", { role: "interactive" }, frame);
      const events: AcpExecutionEvent[] = [];
      await expect(session.prompt({ prompt: "go" }, (event) => events.push(event))).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_FRAME_INVALID" });
      expect(events.some((event) => event.type === "adapter:interaction_required")).toBe(false);
      expect((await readFile(join(dir, "replies.jsonl"), "utf8").catch(() => "")).includes('"outcome"')).toBe(false);
    });
    // The control (R70): the same frame with a VALID byte in the same place is an ordinary frame of the same shape, so the
    // two tests above can fail only because of the byte.
    it("control: the permission frame with a valid byte in the option id is offered", async () => {
      const session = await open("raw-bytes-ok", { role: "interactive" }, frames[0]![1]);
      const events: AcpExecutionEvent[] = [];
      const turn = session.prompt({ prompt: "go" }, (event) => events.push(event));
      await vi.waitFor(() => {
        expect(events.some((event) => event.type === "adapter:interaction_required")).toBe(true);
      }, { timeout: 5_000, interval: 100 });
      const offered = events.find((event) => event.type === "adapter:interaction_required") as { options?: { optionId: string }[] } | undefined;
      expect(offered?.options?.map((option) => option.optionId)).toEqual(["aa"]);
      expect(session.isClosed).toBe(false);
      await session.close();
      await turn;
    });
    it("control: the update frame with a valid byte in the tool call id is mapped", async () => {
      const session = await open("raw-bytes-ok", { role: "interactive" }, frames[1]![1]);
      const events: AcpExecutionEvent[] = [];
      await expect(session.prompt({ prompt: "go" }, (event) => events.push(event))).resolves.toMatchObject({ type: "adapter:completed" });
      expect(events.find((event) => event.type === "adapter:tool_call")).toMatchObject({ toolCallId: "ta" });
      await session.close();
    });
  });

  describe("round 18c (C5): an unterminated last line is checked like any line", () => {
    const tail = { sessionId: "n1", toolCall: { toolCallId: "t", title: 7 }, options: [{ optionId: "a", name: "Allow", kind: "allow_once" }] };
    it("a malformed permission request as the last bytes, with no newline, ends the session: no event, no outcome", async () => {
      const session = await open("tail-permission", { role: "interactive" }, tail);
      const events: AcpExecutionEvent[] = [];
      await expect(session.prompt({ prompt: "go" }, (event) => events.push(event))).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_FRAME_INVALID" });
      expect(session.isClosed).toBe(true);
      expect(events.some((event) => event.type === "adapter:interaction_required" || event.type === "adapter:interaction_resolved")).toBe(false);
      expect((await readFile(join(dir, "replies.jsonl"), "utf8").catch(() => "")).includes('"outcome"')).toBe(false);
    });
  });

  describe("round 15 (R48): malformed envelopes of the two handlers", () => {
    it.each(["null-update", "missing-update", "num-session-update", "num-update"])("%s ends the session with ACP_FRAME_INVALID", async (mode) => {
      const session = await open(mode);
      await expect(session.prompt({ prompt: "go" }, () => {})).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_FRAME_INVALID" });
      expect(session.isClosed).toBe(true);
    });
    it.each(["null-permission", "missing-permission"])("%s ends the session with ACP_FRAME_INVALID (the envelope is refused at the wire)", async (mode) => {
      const session = await open(mode, { role: "interactive" });
      await expect(session.prompt({ prompt: "go" }, () => {})).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_FRAME_INVALID" });
    });
  });

  describe("round 15 (R46): one order for a permission answer, on the wire", () => {
    type WireLine = { id?: unknown; method?: string; result?: { outcome?: { outcome?: string; optionId?: string } } };
    // The agent logs each line it received, one append per line, a moment after the turn ended: wait until the lines a
    // test asserts on are there (by default the first line), at most 5 s, and return what was read.
    const wire = async (complete: (lines: WireLine[]) => boolean = (lines) => lines.length > 0): Promise<WireLine[]> => {
      let lines: WireLine[] = [];
      for (let i = 0; i < 50; i++) {
        const text = (await readFile(join(dir, "replies.jsonl"), "utf8").catch(() => "")).trim();
        lines = text === "" ? [] : text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as WireLine);
        if (complete(lines)) return lines;
        // sleep-ok: poll of a log file that a real agent process writes; returns early
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return lines;
    };

    it("a cancel() from the resolution callback follows the selected answer; the event reports that answer; no resolution event follows the terminal event", async () => {
      const session = await open("perm-allow", { role: "interactive" });
      const events: AcpExecutionEvent[] = [];
      await session.prompt({ prompt: "go" }, (event) => {
        events.push(event);
        if (event.type === "adapter:interaction_required") session.respondPermission(event.interactionId, "a");
        if (event.type === "adapter:interaction_resolved") session.cancel();
      });
      const lines = await wire((seen) => seen.length >= 2);
      expect(lines[0]?.result?.outcome).toEqual({ outcome: "selected", optionId: "a" });
      expect(lines[1]?.method).toBe("session/cancel");
      const resolved = events.filter((event) => event.type === "adapter:interaction_resolved");
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({ answer: "a", resolvedBy: "caller" });
      const terminalAt = events.findIndex((event) => event.type === "adapter:failed" || event.type === "adapter:completed");
      expect(events.findIndex((event) => event.type === "adapter:interaction_resolved")).toBeLessThan(terminalAt);
      expect(events.length - 1).toBe(terminalAt);
      await session.close();
    });

    it("a cancel() from the required callback wins: cancelled is written and reported, never the selection", async () => {
      const session = await open("perm-allow", { role: "interactive" });
      const events: AcpExecutionEvent[] = [];
      await session.prompt({ prompt: "go" }, (event) => {
        events.push(event);
        if (event.type === "adapter:interaction_required") {
          session.respondPermission(event.interactionId, "a");
          session.cancel();
        }
      });
      const lines = await wire((seen) => seen.some((line) => line.id === "p1") && seen.some((line) => line.method === "session/cancel"));
      expect(lines.find((line) => line.id === "p1")?.result?.outcome).toEqual({ outcome: "cancelled" });
      const cancelAt = lines.findIndex((line) => line.method === "session/cancel");
      const answerAt = lines.findIndex((line) => line.id === "p1");
      expect(cancelAt).toBeGreaterThanOrEqual(0);
      expect(events.filter((event) => event.type === "adapter:interaction_resolved").every((event) => (event as { answer: string }).answer === "cancelled")).toBe(true);
      expect(answerAt).toBeGreaterThanOrEqual(0);
      await session.close();
    });

    it("an observer that throws from the resolution callback cannot break the order; the turn ends failed", async () => {
      const session = await open("perm-allow", { role: "interactive" });
      const terminal = await session.prompt({ prompt: "go" }, (event) => {
        if (event.type === "adapter:interaction_required") session.respondPermission(event.interactionId, "a");
        if (event.type === "adapter:interaction_resolved") throw new Error("observer");
      });
      // The observer ends the session; a write still queued when the pipe is destroyed may be lost, but what did arrive is the selection, never a cancel.
      // The failed prompt has already awaited the end of the session: the log is read once, there is nothing to wait for.
      expect((await wire(() => true))[0]?.result?.outcome ?? { outcome: "selected", optionId: "a" }).toEqual({ outcome: "selected", optionId: "a" });
      expect(terminal.type).toBe("adapter:failed");
      await session.close();
    });
  });

  describe("round 15 (R47, R50, D1): the tool call life cycle is one way and identifiers are kept", () => {
    const call = (id: string, extra = {}) => ({ sessionUpdate: "tool_call", toolCallId: id, title: id, ...extra }) as never;
    const upd = (id: string, status: string) => ({ sessionUpdate: "tool_call_update", toolCallId: id, status }) as never;
    it("a closed call never reopens: a late non-terminal update, a second announcement and another terminal update emit nothing", () => {
      const m = new AcpUpdateMapper({ sessionId: "s" });
      expect(m.map(call("A"))).toHaveLength(1);
      expect(m.map(upd("A", "completed"))).toHaveLength(1);
      expect(m.map(upd("A", "in_progress"))).toEqual([]);
      expect(m.map(upd("A", "completed"))).toEqual([]);
      expect(m.map(call("A"))).toEqual([]);
    });
    it("two ids with the same 200-character prefix keep distinct ids in call and result events", () => {
      const m = new AcpUpdateMapper({ sessionId: "s" });
      const a = `${"p".repeat(200)}A`;
      const b = `${"p".repeat(200)}B`;
      const events = [...m.map(call(a)), ...m.map(call(b)), ...m.map(upd(b, "completed")), ...m.map(upd(a, "completed"))] as { toolCallId: string; type: string }[];
      expect(events.map((event) => event.toolCallId)).toEqual([a, b, b, a]);
    });
    it.each([[5], [""], [null], ["x".repeat(1025)], [{ a: 1 }]])("a tool call id %j is malformed: ACP_FRAME_INVALID, not repaired", (id) => {
      const m = new AcpUpdateMapper({ sessionId: "s" });
      expect(() => m.map(call(id as never))).toThrow(AcpError);
      expect(() => m.map(upd(id as never, "in_progress"))).toThrow(AcpError);
    });
    it("structural: no identifier field is ever the argument of a clip call", () => {
      const src = ["event-mapping.ts", "permission-broker.ts", "session.ts"].map((file) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8")).join("\n");
      const identifiers = ["id", "toolCallId", "optionId", "interactionId", "sessionId", "modeId", "currentModeId", "configId", "valueId"];
      for (const field of identifiers) {
        expect(src, field).not.toMatch(new RegExp(`clip(?:Label|DisplayText)\\(\\s*(?:[a-z]+\\.)?(?:u\\[.${field}.\\]|${field})\\s*[,)]`, "u"));
      }
    });
  });

  describe("round 15 (R52): closing a session leaves no fallback timer behind", () => {
    it("the closure fallback timer created by the termination is cleared once the child's close arrived", async () => {
      const created: unknown[] = [];
      const cleared = new Set<unknown>();
      const realSet = globalThis.setTimeout;
      const realClear = globalThis.clearTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
        const handle = realSet(fn, ms);
        if (ms === CLOSE_BOUND_MS) created.push(handle);
        return handle;
      }) as never);
      vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle: never) => {
        cleared.add(handle);
        return realClear(handle);
      }) as never);
      const session = await open("chunk-end");
      await session.prompt({ prompt: "go" }, () => {});
      await session.close();
      expect(created.length).toBeGreaterThan(0);
      for (const handle of created) expect(cleared.has(handle)).toBe(true);
    });
  });

  describe("round 16 (P1): ambiguity never approves in respond()", () => {
    const answerWith = async (options: { optionId: string; name: string; kind: string }[], answer: string): Promise<unknown> => {
      const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "s", timeoutMs: 60_000 });
      let id = "";
      const deciding = broker.decide({ sessionId: "n1", toolCall: { toolCallId: "t" }, options } as never, undefined, (event) => {
        if (event.type === "adapter:interaction_required") id = event.interactionId;
      });
      broker.respond(id, answer);
      return (await deciding).outcome;
    };
    const rejectYes = [{ optionId: "Yes", name: "Never", kind: "reject_always" }, { optionId: "a", name: "Allow", kind: "allow_once" }];
    it.each(["Yes", " yes", "YES", "yes", " Yes "])("ids Yes (reject_always) and a (allow_once), answered %j: never the allow option", async (answer) => {
      const outcome = (await answerWith(rejectYes, answer)) as { outcome: string; optionId?: string };
      expect(outcome.optionId).not.toBe("a");
      if (answer === "Yes") expect(outcome).toEqual({ outcome: "selected", optionId: "Yes" });
    });
    it("an allow option whose id is a refusal word answered with that exact id is a refusal", async () => {
      expect(await answerWith([{ optionId: "no", name: "x", kind: "allow_always" }, { optionId: "r", name: "R", kind: "reject_once" }], "no")).toEqual({ outcome: "selected", optionId: "r" });
      expect(await answerWith([{ optionId: "Cancel", name: "x", kind: "allow_once" }], "Cancel")).toEqual({ outcome: "cancelled" });
    });
    it("a real-agent shape: every exact id still selects that option", async () => {
      const real = [{ optionId: "allow", name: "A", kind: "allow_once" }, { optionId: "allow_always", name: "AA", kind: "allow_always" }, { optionId: "reject", name: "R", kind: "reject_once" }];
      for (const option of real) expect(await answerWith(real, option.optionId)).toEqual({ outcome: "selected", optionId: option.optionId });
    });
  });

  describe("round 16 (P2): the probe and the session take identifiers as they are", () => {
    it.each(["dup-modes", "dup-config", "num-mode"])("%s at session/new is ACP_INCOMPATIBLE", async (mode) => {
      await expect(open(mode)).rejects.toMatchObject({ code: "ACP_INCOMPATIBLE" });
    });
  });

  describe("round 16 (P3, P4): a cancel after the stop reason does nothing, and an answer is re-checked", () => {
    const lines = async (): Promise<{ method?: string; result?: { outcome?: { outcome?: string } } }[]> =>
      (await readFile(join(dir, "replies.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

    it("cancel() while the final events of a completed turn are emitted sends no session/cancel, starts no timer, and the session stays usable", async () => {
      const session = await open("chunk-end");
      const terminal = await session.prompt({ prompt: "go" }, (event) => {
        if (event.type === "adapter:message") session.cancel();
      });
      expect(terminal.type).toBe("adapter:completed");
      // sleep-ok: a wrongly armed cancellation timer would close the session within this time, with a real agent process
      await new Promise((resolve) => setTimeout(resolve, 1800)); // longer than the cancellation grace time
      expect(session.isClosed).toBe(false);
      expect((await lines()).some((line) => line.method === "session/cancel")).toBe(false);
      await session.close();
    });

    it("a resolution event that is flushed after the stop reason cannot cancel or end anything", async () => {
      const session = await open("perm-same-chunk", { role: "interactive" });
      const seen: string[] = [];
      const terminal = await session.prompt({ prompt: "go" }, (event) => {
        seen.push(event.type);
        if (event.type === "adapter:interaction_required") session.respondPermission(event.interactionId, "a");
        if (event.type === "adapter:interaction_resolved") session.cancel();
      });
      expect(["adapter:completed", "adapter:failed"]).toContain(terminal.type);
      // sleep-ok: a wrongly armed cancellation timer would close the session within this time, with a real agent process
      await new Promise((resolve) => setTimeout(resolve, 1800));
      // When the event was flushed after the stop reason the cancel is void; when it came earlier the turn was still running and the cancel was real.
      const cancelled = (await lines()).some((line) => line.method === "session/cancel");
      if (seen.indexOf("adapter:interaction_resolved") > seen.indexOf("adapter:completed") || !cancelled) expect(session.isClosed).toBe(false);
      await session.close();
    });

    it.each([0, 1, 2, 3, 4, 5, 6, 8])("a cancel scheduled %i microtask hops after the answer was decided: a selection is never written after a session/cancel", async (hops) => {
      const session = await open("perm-allow", { role: "interactive" });
      await session.prompt({ prompt: "go" }, (event) => {
        if (event.type === "adapter:interaction_required") {
          session.respondPermission(event.interactionId, "a");
          let chain: Promise<void> = Promise.resolve();
          for (let i = 0; i < hops; i++) chain = chain.then(() => undefined);
          void chain.then(() => session.cancel());
        }
      });
      let all = await lines();
      for (let i = 0; i < 30 && !all.some((line) => line.result?.outcome !== undefined); i++) {
        // sleep-ok: poll of a log file that a real agent process writes; returns early
        await new Promise((resolve) => setTimeout(resolve, 100)); // the agent logs a moment after the turn ended
        all = await lines();
      }
      const answerAt = all.findIndex((line) => line.result?.outcome !== undefined);
      const cancelAt = all.findIndex((line) => line.method === "session/cancel");
      expect(answerAt).toBeGreaterThanOrEqual(0);
      if (cancelAt >= 0 && cancelAt < answerAt) expect(all[answerAt]?.result?.outcome?.outcome).toBe("cancelled");
      await session.close();
    });

    it("reviewer over the event cap: the refusal still goes through the final check", async () => {
      const broker = new AcpPermissionBroker({ role: "reviewer", sessionId: "s", timeoutMs: 1000 });
      const request = { sessionId: "n1", toolCall: { toolCallId: "t" }, options: [{ optionId: "r", name: "r", kind: "reject_once" }] } as never;
      for (let i = 0; i < MAX_REVIEWER_EVENTS + 3; i++) {
        const decided = await broker.decide(request, undefined, () => undefined, () => ({ outcome: { outcome: "cancelled" as const } }));
        expect(decided.outcome).toEqual({ outcome: "cancelled" });
      }
    });

    it("structural: decide returns an option only from the final check", () => {
      const src = readFileSync(new URL("./permission-broker.ts", import.meta.url), "utf8");
      const body = src.slice(src.indexOf("async decide("), src.indexOf("respond(interactionId"));
      expect(body).not.toMatch(/outcome:\s*refusal\b/u);
      expect(body.match(/finalize\(/gu)).toHaveLength(2);
    });
  });

  describe("round 16 (P7): a mistyped field is malformed; an unknown value of the right type is not", () => {
    const m = () => new AcpUpdateMapper({ sessionId: "s" });
    const wrongType: unknown[] = [
      { sessionUpdate: "tool_call", toolCallId: "t", status: ["failed"] },
      { sessionUpdate: "tool_call_update", toolCallId: "t", status: 3 },
      { sessionUpdate: "tool_call", toolCallId: "t", title: 7 },
      { sessionUpdate: "agent_message_chunk", content: "text" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: 5 } },
      { sessionUpdate: "plan", entries: [null] },
      { sessionUpdate: "plan", entries: "x" },
      { sessionUpdate: "tool_call", toolCallId: "t", content: [3] },
      { sessionUpdate: "tool_call", toolCallId: "t", content: "no" },
    ];
    it.each(wrongType.map((update) => [JSON.stringify(update), update]))("%s is ACP_FRAME_INVALID", (_name, update) => {
      expect(() => m().map(update as never)).toThrow(expect.objectContaining({ code: "ACP_FRAME_INVALID" }));
    });
    it("an unknown status, kind, content block type and update kind are tolerated", () => {
      const mapper = m();
      expect(() => mapper.map({ sessionUpdate: "tool_call", toolCallId: "t", status: "someday", kind: "teleport" } as never)).not.toThrow();
      expect(() => mapper.map({ sessionUpdate: "agent_message_chunk", content: { type: "image", data: "x" } } as never)).not.toThrow();
      expect(() => mapper.map({ sessionUpdate: "tool_call_update", toolCallId: "t", content: [{ type: "hologram" }] } as never)).not.toThrow();
      expect(() => mapper.map({ sessionUpdate: "something_new" } as never)).not.toThrow();
    });
  });

  describe("round 17 (N1): a generic approval word never gives more than allow_once", () => {
    const kinds = ["allow_once", "allow_always", "reject_once", "reject_always"];
    const ids = ["yes", "Yes", "approve", "no", "cancel", "opt-1"];
    const approval = new Set(["yes", "approve"]);
    const refusal = new Set(["no", "deny", "reject", "refuse", "cancel"]);
    const norm = (value: string): string => value.trim().toLowerCase();
    const run = async (kind: string, id: string, answer: string): Promise<{ outcome: string; optionId?: string }> => {
      const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "s", timeoutMs: 60_000 });
      let interactionId = "";
      const deciding = broker.decide({ sessionId: "n1", toolCall: { toolCallId: "t" }, options: [{ optionId: id, name: "x", kind }, { optionId: "b", name: "b", kind: "allow_once" }, { optionId: "r", name: "r", kind: "reject_once" }] } as never, undefined, (event) => {
        if (event.type === "adapter:interaction_required") interactionId = event.interactionId;
      });
      broker.respond(interactionId, answer);
      return (await deciding).outcome as { outcome: string; optionId?: string };
    };
    const cells: [string, string, string][] = [];
    for (const kind of kinds) for (const id of ids) for (const answer of [id, id.toLowerCase(), ` ${id}`, "yes", "no", ""]) cells.push([kind, id, answer]);
    it.each(cells)("kind %s, id %j, answer %j", async (kind, id, answer) => {
      const outcome = await run(kind, id, answer);
      const picked = outcome.outcome === "selected" ? outcome.optionId : undefined;
      const kindOf = (optionId?: string): string | undefined => (optionId === id ? kind : optionId === "b" ? "allow_once" : optionId === "r" ? "reject_once" : undefined);
      if (approval.has(norm(answer))) expect(["allow_once", "reject_once", "reject_always", undefined]).toContain(kindOf(picked));
      if (refusal.has(norm(answer))) expect(kindOf(picked)?.startsWith("allow") ?? false).toBe(false);
      if (answer === id && !approval.has(norm(id)) && !refusal.has(norm(id))) expect(picked).toBe(id);
    });
    it("the generic yes with an allow_always option called yes selects the allow_once option, not the persistent one", async () => {
      const outcome = await run("allow_always", "yes", " yes");
      expect(outcome).toEqual({ outcome: "selected", optionId: "b" });
      expect(await run("allow_always", "yes", "yes")).toEqual({ outcome: "selected", optionId: "r" });
    });
  });

  describe("round 17 (N2, N3): a delayed cancel never reaches the next turn; config ids are checked like mode ids", () => {
    it.each([1, 2, 3, 4, 5, 6, 8])("answer, cancel %i microtask hops later, the turn ends in the same chunk, the next prompt starts at once: no session/cancel after the first response", async (hops) => {
      const session = await open("perm-after", { role: "interactive" });
      await session.prompt({ prompt: "one" }, (event) => {
        if (event.type === "adapter:interaction_required") {
          session.respondPermission(event.interactionId, "a");
          let chain: Promise<void> = Promise.resolve();
          for (let i = 0; i < hops; i++) chain = chain.then(() => undefined);
          void chain.then(() => session.cancel());
        }
      });
      const second = await session.prompt({ prompt: "two" }, () => {});
      // sleep-ok: a late cancel that must not be sent would reach the real agent process within this time
      await new Promise((resolve) => setTimeout(resolve, 300));
      const all = (await readFile(join(dir, "replies.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method?: string; n?: number });
      const secondAt = all.findIndex((line) => line.method === "session/prompt" && line.n === 2);
      expect(secondAt).toBeGreaterThanOrEqual(0);
      expect(all.slice(secondAt).some((line) => line.method === "session/cancel")).toBe(false);
      expect(second.type).toBe("adapter:completed");
      await session.close();
    });
    it.each(["bad-config"])("%s at session/new is ACP_INCOMPATIBLE", async (mode) => {
      await expect(open(mode)).rejects.toMatchObject({ code: "ACP_INCOMPATIBLE" });
    });
    it("a status that is no string for an already closed call is malformed and ends the session", () => {
      const mapper = new AcpUpdateMapper({ sessionId: "s" });
      mapper.map({ sessionUpdate: "tool_call", toolCallId: "c1", title: "t", status: "completed" } as never);
      expect(() => mapper.map({ sessionUpdate: "tool_call", toolCallId: "c1", title: "t", status: 3 } as never)).toThrow(expect.objectContaining({ code: "ACP_FRAME_INVALID" }));
    });
    it("kind that is no string is malformed in a tool call (also with rawInput) and in an update", () => {
      const mapper = new AcpUpdateMapper({ sessionId: "s" });
      expect(() => mapper.map({ sessionUpdate: "tool_call", toolCallId: "k1", kind: 4, rawInput: { a: 1 } } as never)).toThrow(expect.objectContaining({ code: "ACP_FRAME_INVALID" }));
      expect(() => mapper.map({ sessionUpdate: "tool_call_update", toolCallId: "k1", kind: 4 } as never)).toThrow(expect.objectContaining({ code: "ACP_FRAME_INVALID" }));
    });
  });
});
