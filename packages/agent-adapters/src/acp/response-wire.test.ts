import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AcpSession, createPlainAcpLauncher, probeAcpInstance, type AcpAgentInstanceRecord } from "./index.js";

/**
 * Round 18b (B2): a mistyped field in each RESPONSE kind, through a running fixture agent and the real SDK. Every
 * function of the reading layer records the value it was given, so a test says two things: the running client refused
 * the message, and the reader was handed the RAW mistyped value (the SDK had not stripped or repaired it).
 */
const seen = vi.hoisted(() => [] as unknown[]);
vi.mock("./agent-read.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./agent-read.js")>();
  return Object.fromEntries(
    Object.entries(real).map(([name, fn]) => [name, (...args: unknown[]) => (seen.push(args[0]), (fn as (...a: unknown[]) => unknown)(...args))]),
  );
});

// One agent for every case: argv[2] is JSON `{ init, new, prompt }`, the parts to merge into (or, for the prompt, to replace) each answer.
const AGENT = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const cfg = JSON.parse(process.argv[process.argv.length - 1]);
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, ...(cfg.init || {}) } });
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'n1', ...(cfg.new || {}) } });
  else if (m.method === 'session/prompt') send({ id: m.id, result: cfg.prompt || { stopReason: 'end_turn' } });
});
`;

describe("round 18b: the running client refuses a mistyped field of a response, and the reader sees the raw value", () => {
  let dir: string;
  let exe: string;
  let sha: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-resp-"));
    exe = join(dir, "agent.cjs");
    await writeFile(exe, `#!${process.execPath}\n${AGENT}`);
    await chmod(exe, 0o755);
    sha = createHash("sha256").update(await readFile(exe)).digest("hex");
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const record = (cfg: unknown): AcpAgentInstanceRecord => ({
    schema: "datazup/acp-agent-instance/v1",
    id: "resp",
    agent: "fixture",
    version: "1",
    executablePath: exe,
    argv: [JSON.stringify(cfg)],
    binarySha256: sha,
    setupTimeoutMs: 20_000,
    billing: "local",
    agentHome: dir,
    roleCeiling: "reviewer",
    qualification: [],
  });
  const probe = (cfg: unknown, withSession = false) => probeAcpInstance({ selection: { record: record(cfg) }, launcher: createPlainAcpLauncher(), cwd: dir, at: "2026-12-27T00:00:00.000Z", withSession });
  const open = (cfg: unknown) => AcpSession.open({ launcher: createPlainAcpLauncher(), executablePath: process.execPath, argv: ["-e", AGENT, JSON.stringify(cfg)], cwd: dir, sessionId: "s" }, {});

  const initCases: [string, unknown, unknown][] = [
    ["authMethods is an object", { authMethods: { marker: 4201 } }, { marker: 4201 }],
    ["sessionCapabilities.resume is 0", { agentCapabilities: { sessionCapabilities: { resume: 4202 } } }, 4202],
    ["agentInfo.name is a number", { agentInfo: { name: 4203 } }, 4203],
    ["loadSession is a string", { agentCapabilities: { loadSession: "yes-4204" } }, "yes-4204"],
    ["mcpCapabilities is a list", { agentCapabilities: { mcpCapabilities: [4205] } }, [4205]],
  ];
  it.each(initCases)("initialize, probe: %s", async (_name, init, raw) => {
    seen.length = 0;
    await expect(probe({ init })).rejects.toMatchObject({ code: "ACP_INCOMPATIBLE" });
    expect(seen).toContainEqual(raw);
  });

  const newCases: [string, unknown, unknown][] = [
    ["modes.availableModes is a number", { modes: { availableModes: 4211 } }, 4211],
    ["configOptions is an object", { configOptions: { marker: 4212 } }, { marker: 4212 }],
    ["a select value is a number", { configOptions: [{ id: "o", type: "select", options: [{ value: "a" }, { value: 4213 }] }] }, 4213],
  ];
  it.each(newCases)("session/new, session: %s", async (_name, created, raw) => {
    seen.length = 0;
    await expect(open({ new: created })).rejects.toMatchObject({ code: "ACP_INCOMPATIBLE" });
    expect(seen).toContainEqual(raw);
  });
  it.each(newCases)("session/new, probe: %s", async (_name, created) => {
    const result = await probe({ new: created }, true);
    expect(result.session).toEqual({ ok: false, code: "ACP_INCOMPATIBLE" });
  });

  const promptCases: [string, unknown][] = [
    ["a stop reason that is a number", { stopReason: 4221 }],
    ["a stop reason that is an unknown string", { stopReason: "teleport" }],
    ["no stop reason", {}],
  ];
  it.each(promptCases)("session/prompt: %s fails the prompt with ACP_PROMPT_FAILED", async (_name, answer) => {
    const session = await open({ prompt: answer });
    seen.length = 0;
    await expect(session.prompt({ prompt: "go" }, () => {})).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_PROMPT_FAILED" });
    await session.close();
    expect(seen.some((value) => typeof value === "object" && value !== null && JSON.stringify(value) === JSON.stringify(answer))).toBe(true);
  });
  it("initialize, session: only the protocol version is read; every probe-only field may be mistyped without effect, a mistyped version is ACP_PROTOCOL_VERSION", async () => {
    const session = await open({ init: { agentInfo: { name: 4231 }, authMethods: { marker: 1 }, agentCapabilities: { loadSession: "yes", sessionCapabilities: { resume: 0 } } } });
    await session.close();
    await expect(open({ init: { protocolVersion: "1" } })).rejects.toMatchObject({ code: "ACP_PROTOCOL_VERSION" });
  });
  it("session/prompt: `usage` and extra fields are never read: a mistyped usage does not change the turn", async () => {
    const session = await open({ prompt: { stopReason: "end_turn", usage: 4222, _meta: 4223 } });
    await expect(session.prompt({ prompt: "go" }, () => {})).resolves.toMatchObject({ type: "adapter:completed" });
    await session.close();
  });
});
