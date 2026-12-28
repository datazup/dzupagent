import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AcpSession, createPlainAcpLauncher, type AcpExecutionEvent } from "./index.js";

/**
 * Round 20b (F1): around the frame limit, with the real SDK. The agent writes ONE `session/update` line of an exact size in
 * BYTES (without its newline), padded with one-byte or three-byte characters in `title`, which the client reads as display
 * text. The line is malformed (a numeric `toolCallId`) unless `valid` is set. A malformed line must never produce an event or a
 * completed turn: the turn fails with ACP_FRAME_INVALID (we examined the line: at most the limit in bytes) or with
 * ACP_OUTPUT_LIMIT (the SDK's limit: one byte more), and the test pins which.
 */
const LIMIT = 16_384;

const AGENT = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const cfg = JSON.parse(process.argv[process.argv.length - 1]);
const frame = (title) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'n1', update: { sessionUpdate: 'tool_call', toolCallId: cfg.valid ? 't1' : 7, title } } });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'n1' } });
  else if (m.method === 'session/prompt') {
    const room = cfg.size - Buffer.byteLength(JSON.stringify(frame('')));
    const title = cfg.ch === 'e' ? '\\u20ac'.repeat(Math.floor(room / 3)) + 'a'.repeat(room % 3) : 'a'.repeat(room);
    const text = JSON.stringify(frame(title));
    const bytes = Buffer.from(cfg.tail ? text : text + '\\n');
    const parts = [];
    const step = Math.ceil(bytes.length / (cfg.chunks || 1));
    for (let i = 0; i < bytes.length; i += step) parts.push(bytes.subarray(i, i + step));
    let i = 0;
    const next = () => {
      if (i < parts.length) { process.stdout.write(parts[i++], () => setTimeout(next, 30)); return; }
      if (cfg.tail) process.exit(0);
      send({ id: m.id, result: { stopReason: 'end_turn' } });
    };
    next();
  }
});
`;

interface Case { name: string; size: number; ch: "a" | "e"; chunks?: number; tail?: boolean; valid?: boolean }

const L = LIMIT;
const cases: Case[] = [
  ...(["a", "e"] as const).flatMap((ch) => [L - 1, L, L + 1, L + 2].map((size) => ({ name: `${ch === "a" ? "one-byte" : "three-byte"} characters, ${size - L >= 0 ? `limit+${size - L}` : "limit-1"} bytes`, size, ch }))),
  { name: "three-byte characters, twice the limit in bytes (fewer characters than the limit)", size: 2 * L, ch: "e" },
  { name: "one-byte characters, limit+1 bytes in 3 chunks", size: L + 1, ch: "a", chunks: 3 },
  { name: "three-byte characters, limit+1 bytes in 5 chunks", size: L + 1, ch: "e", chunks: 5 },
  { name: "one-byte characters, limit bytes in 3 chunks", size: L, ch: "a", chunks: 3 },
  { name: "tail without newline, one-byte characters, limit bytes", size: L, ch: "a", tail: true },
  { name: "tail without newline, one-byte characters, limit+1 bytes", size: L + 1, ch: "a", tail: true },
  { name: "tail without newline, three-byte characters, limit+1 bytes", size: L + 1, ch: "e", tail: true },
  { name: "tail without newline, three-byte characters, twice the limit", size: 2 * L, ch: "e", tail: true },
  { name: "tail without newline, limit+1 bytes in 3 chunks", size: L + 1, ch: "a", tail: true, chunks: 3 },
];

describe("round 20b (F1): a malformed line of any size around the frame limit never reaches a handler unexamined", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-flimit-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const open = (cfg: object): Promise<AcpSession> =>
    AcpSession.open({ launcher: createPlainAcpLauncher(), executablePath: process.execPath, argv: ["-e", AGENT, JSON.stringify(cfg)], cwd: dir, sessionId: "s" }, { limits: { maxFrameBytes: LIMIT } });

  it.each(cases)("$name", async (item) => {
    const session = await open(item);
    const events: AcpExecutionEvent[] = [];
    const result = await session.prompt({ prompt: "go" }, (event) => events.push(event));
    if (process.env["ACP_F1_TABLE"]) console.log(`F1 | ${item.name} | ${item.size} | ${result.type} ${"code" in result ? String(result.code) : ""}`);
    expect(events.some((event) => event.type === "adapter:tool_call")).toBe(false);
    expect(result.type).toBe("adapter:failed");
    // The boundary the README states (observed with the pinned SDK): a line of at most the limit in bytes is examined by
    // the client, one byte more is refused by the SDK's frame limit.
    expect((result as { code?: string }).code).toBe(item.size <= LIMIT ? "ACP_FRAME_INVALID" : "ACP_OUTPUT_LIMIT");
    await session.close();
  });

  it.each([
    { name: "control: a well formed line of limit-1 bytes is mapped", size: L - 1, ch: "a" as const, valid: true },
    { name: "control: a well formed line of exactly limit bytes is mapped", size: L, ch: "a" as const, valid: true },
    { name: "control: a well formed line of limit bytes of three-byte text is mapped", size: L, ch: "e" as const, valid: true },
    { name: "control: a well formed line of limit bytes in 3 chunks is mapped", size: L, ch: "a" as const, valid: true, chunks: 3 },
  ])("$name", async (item) => {
    const session = await open(item);
    const events: AcpExecutionEvent[] = [];
    const result = await session.prompt({ prompt: "go" }, (event) => events.push(event));
    if (process.env["ACP_F1_TABLE"]) console.log(`F1 | ${item.name} | ${item.size} | ${result.type}`);
    expect(result.type).toBe("adapter:completed");
    expect(events.filter((event) => event.type === "adapter:tool_call")).toHaveLength(1);
    await session.close();
  });
});
