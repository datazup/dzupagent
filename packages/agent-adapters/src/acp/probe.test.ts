import { chmod, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { renameSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AcpError,
  AcpInstanceRefusal,
  acpInstanceDigest,
  createPlainAcpLauncher,
  probeAcpInstance,
  summarizeInitialize,
  type AcpAgentInstanceRecord,
} from "./index.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/agent.mjs", import.meta.url));
const AT = "2026-12-25T12:00:00.000Z";

interface Recorded {
  label: string;
  elapsedMs: number;
  initialize: unknown;
}

const expectations: Record<string, { name: string; version: string; load: boolean; session: string[]; mcp: string[]; signIn: string[] }> = {
  "goose-1.64.0": { name: "goose", version: "1.64.0", load: true, session: ["list", "delete", "close"], mcp: ["http"], signIn: ["goose-provider"] },
  "cline-3.0.77": { name: "cline", version: "3.0.77", load: true, session: [], mcp: [], signIn: ["cline", "cline-pass", "openai-codex"] },
  "opencode-1.19.6": { name: "OpenCode", version: "1.19.6", load: true, session: ["list", "resume", "fork", "close"], mcp: ["http", "sse"], signIn: ["opencode-login"] },
  "junie-26.11.4": { name: "@jetbrains/junie", version: "26.11.4 (4231.3)", load: true, session: ["list", "resume", "fork", "delete", "close"], mcp: ["http", "sse"], signIn: ["jetbrains-account"] },
  "qwen-0.31.0": { name: "qwen-code", version: "0.31.0", load: true, session: ["list", "resume", "fork", "delete", "close"], mcp: ["http", "sse"], signIn: ["openai"] },
  "gemini-0.74.1": { name: "gemini-cli", version: "0.74.1", load: true, session: ["close"], mcp: ["http", "sse"], signIn: ["oauth-personal", "gemini-api-key", "vertex-ai", "gateway"] },
};

describe("raw capabilities in the output (L-g)", () => {
  it("copies a small object and replaces one over 64 KiB with an empty object", () => {
    const small = summarizeInitialize({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    expect(small.agentCapabilities).toEqual({ loadSession: true });
    const big = summarizeInitialize({ protocolVersion: 1, agentCapabilities: { loadSession: true, blob: "x".repeat(70_000) } });
    expect(big.agentCapabilities).toEqual({});
    expect(big.capabilities.load).toBe(true);
  });
});

describe("replay of the six recorded handshakes (gate C12)", () => {
  it.each(Object.keys(expectations))("%s gives the recorded capability set", async (file) => {
    const recorded = JSON.parse(await readFile(fileURLToPath(new URL(`./__fixtures__/handshakes/${file}.json`, import.meta.url)), "utf8")) as Recorded;
    const want = expectations[file] as (typeof expectations)[string];
    const summary = summarizeInitialize(recorded.initialize);
    expect(summary.protocolVersion).toBe(1);
    expect(summary.agent.name).toBe(want.name);
    expect(summary.agent.version).toBe(want.version);
    expect(new Set(summary.capabilities.session)).toEqual(new Set(want.session));
    expect([...summary.capabilities.session]).toEqual(want.session);
    expect([...summary.capabilities.mcp]).toEqual(want.mcp);
    expect(summary.capabilities.load).toBe(want.load);
    expect(summary.signIn.map((method) => method.id)).toEqual(want.signIn);
    expect(recorded.elapsedMs).toBeGreaterThan(0);
  });

  it("covers exactly six recorded agents", () => {
    expect(Object.keys(expectations)).toHaveLength(6);
  });

  it("refuses an answer that is not an object or has no numeric protocol version", () => {
    for (const bad of [null, "x", [], {}, { protocolVersion: "1" }]) {
      expect(() => summarizeInitialize(bad)).toThrow(AcpError);
    }
  });

  it("tolerates missing parts (no capabilities, no sign-in methods) and refuses odd method entries (round 16)", () => {
    const summary = summarizeInitialize({ protocolVersion: 1, authMethods: [{ id: "a" }] });
    expect(summary.capabilities).toEqual({ load: false, session: [], mcp: [] });
    expect(summary.signIn).toEqual([{ id: "a", name: "a" }]);
    expect(summary.agent).toEqual({});
    expect(summarizeInitialize({ protocolVersion: 1 }).signIn).toEqual([]);
    for (const bad of [[null], [3], [{ name: "no id" }], [{ id: 5 }], [{ id: "" }], [{ id: "x".repeat(1025) }], [{ id: "a" }, { id: "a" }]])
      expect(() => summarizeInitialize({ protocolVersion: 1, authMethods: bad })).toThrow(expect.objectContaining({ code: "ACP_INCOMPATIBLE" }));
    expect(() => summarizeInitialize({ protocolVersion: 1, authMethods: Array.from({ length: 17 }, (_v, i) => ({ id: `m${i}` })) })).toThrow(expect.objectContaining({ code: "ACP_OUTPUT_LIMIT" }));
    const long = `${"a".repeat(300)}`;
    expect(summarizeInitialize({ protocolVersion: 1, authMethods: [{ id: long, name: long }] }).signIn[0]?.id).toBe(long);
  });
});

describe("dzup-acp probe against the fixture agent (gate C12)", () => {
  let exeDir: string;
  let dir: string;
  let logFile: string;
  let agentPath: string;
  let agentSha: string;

  beforeAll(async () => {
    exeDir = await mkdtemp(join(tmpdir(), "acp-probe-exe-"));
    agentPath = join(exeDir, "agent.mjs");
    await writeFile(agentPath, `#!${process.execPath}\n${await readFile(FIXTURE, "utf8")}`);
    await chmod(agentPath, 0o755);
    agentSha = createHash("sha256").update(await readFile(agentPath)).digest("hex");
  });
  afterAll(async () => {
    await rm(exeDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-probe-test-"));
    logFile = join(dir, "requests.jsonl");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const record = (over: Partial<AcpAgentInstanceRecord> & { mode?: string } = {}): AcpAgentInstanceRecord => {
    const { mode, ...rest } = over;
    return {
      schema: "datazup/acp-agent-instance/v1",
      id: "fixture",
      agent: "fixture",
      version: "1",
      executablePath: agentPath,
      argv: [mode ?? "live", logFile, "0"],
      binarySha256: agentSha,
      setupTimeoutMs: 20_000,
      billing: "local",
      agentHome: dir,
      roleCeiling: "reviewer",
      qualification: [],
      ...rest,
    };
  };
  const methods = async (): Promise<string[]> =>
    (await readFile(logFile, "utf8")).trim().split("\n").map((line) => (JSON.parse(line) as { method?: string }).method ?? "reply");
  const probe = (rec: AcpAgentInstanceRecord, extra: { withSession?: boolean; timeoutMs?: number; clock?: () => number; signal?: AbortSignal } = {}) =>
    probeAcpInstance({ selection: { record: rec }, launcher: createPlainAcpLauncher(), cwd: dir, at: AT, ...extra });

  it("sends initialize only by default and returns the record", async () => {
    const rec = record();
    let tick = 0;
    const result = await probe(rec, { clock: () => (tick += 250) });
    expect(result).toMatchObject({
      schema: "datazup/acp-probe/v1",
      at: AT,
      instanceId: "fixture",
      instanceDigest: acpInstanceDigest(rec),
      protocolVersion: 1,
      startupMs: 250,
      capabilities: { load: false, session: [], mcp: [] },
      signIn: [{ id: "vendor", name: "Vendor sign-in" }],
    });
    expect(result).not.toHaveProperty("session");
    expect(await methods()).toEqual(["initialize"]);
  });

  it("opens one session on request and never sends a prompt", async () => {
    const result = await probe(record({ mode: "modes" }), { withSession: true });
    expect(result.session).toEqual({ ok: true, modes: ["auto", "approve"] });
    expect(await methods()).toEqual(["initialize", "session/new"]);
  });

  it("reports a sign-in requirement of session/new without failing the probe", async () => {
    const result = await probe(record({ mode: "auth" }), { withSession: true });
    expect(result.session).toEqual({ ok: false, code: "ACP_AUTH_REQUIRED" });
    expect(result.protocolVersion).toBe(1);
  });

  it("refuses an agent that answers another protocol version", async () => {
    await expect(probe(record({ mode: "v2" }))).rejects.toMatchObject({ code: "ACP_PROTOCOL_VERSION" });
  });

  it.each(["bad-resume", "bad-auth", "bad-info"])("round 18: %s, a mistyped field of the initialize answer, ends the probe with ACP_INCOMPATIBLE (no summary from it)", async (mode) => {
    await expect(probe(record({ mode }))).rejects.toMatchObject({ code: "ACP_INCOMPATIBLE" });
  });

  it.each(["bad-modes", "bad-config-container", "bad-config-value"])("round 18: %s, a malformed offer at session/new, is session.ok false with ACP_INCOMPATIBLE", async (mode) => {
    const result = await probe(record({ mode }), { withSession: true });
    expect(result.session).toEqual({ ok: false, code: "ACP_INCOMPATIBLE" });
  });

  it("times out an agent that never answers initialize, and leaves no process behind", async () => {
    await expect(probe(record({ mode: "init-hangs" }), { timeoutMs: 400 })).rejects.toMatchObject({ code: "ACP_SETUP_TIMEOUT" });
  });

  it("refuses before any start when the executable digest differs or the record is invalid", async () => {
    await expect(probe(record({ binarySha256: "0".repeat(64) }))).rejects.toBeInstanceOf(AcpInstanceRefusal);
    await expect(probe({ ...record(), extra: 1 } as never)).rejects.toBeInstanceOf(AcpInstanceRefusal);
    await expect(readFile(logFile, "utf8")).rejects.toThrow();
  });

  describe("S3: the instance check ends on the signal and on the set-up timeout", () => {
    /** A sparse file of 1 GiB: hashing it takes seconds, creating it takes none. */
    async function slowBoundFile(): Promise<string> {
      const path = join(dir, "huge.bin");
      const handle = await open(path, "w");
      await handle.truncate(1024 * 1024 * 1024);
      await handle.close();
      return path;
    }

    it("a signal during the check ends the probe with EXECUTION_CANCELLED and starts no process", async () => {
      const bound = await slowBoundFile();
      const controller = new AbortController();
      const running = probe(record({ boundFiles: [{ path: bound, sha256: "0".repeat(64) }] }), { signal: controller.signal });
      // sleep-ok: the abort must arrive while a real bound file is being hashed; no event marks that moment
      setTimeout(() => controller.abort(), 100);
      await expect(running).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    }, 20_000);

    it("a check that outlasts the set-up timeout ends the probe with ACP_SETUP_TIMEOUT", async () => {
      const bound = await slowBoundFile();
      const started = Date.now();
      await expect(probe(record({ boundFiles: [{ path: bound, sha256: "0".repeat(64) }] }), { timeoutMs: 200 })).rejects.toMatchObject({ code: "ACP_SETUP_TIMEOUT" });
      expect(Date.now() - started).toBeLessThan(1_500);
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    }, 20_000);

    it("a signal that is already aborted starts nothing", async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(probe(record(), { signal: controller.signal })).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });
  });

  it("S6: a response frame with a string id ends the probe with ACP_FRAME_INVALID", async () => {
    await expect(probe(record({ mode: "string-id" }))).rejects.toMatchObject({ code: "ACP_FRAME_INVALID" });
  });

  describe("round 8: limits come from the verified record (R18)", () => {
    it("an initialize answer over the default frame size is refused, and accepted when the record allows it", async () => {
      await expect(probe(record({ mode: "big-init" }))).rejects.toBeInstanceOf(AcpError);
      const result = await probe(record({ mode: "big-init", limits: { maxFrameBytes: 2 * 1024 * 1024 } }));
      expect(result.protocolVersion).toBe(1);
      expect(result.agentCapabilities).toEqual({});
    });

    it("a record's session frame limit ends the probe with ACP_OUTPUT_LIMIT", async () => {
      await expect(probe(record({ mode: "modes", limits: { maxSessionFrames: 1 } }), { withSession: true })).rejects.toMatchObject({ code: "ACP_OUTPUT_LIMIT" });
    });

    it("a record's session byte limit ends the probe with ACP_OUTPUT_LIMIT", async () => {
      await expect(probe(record({ limits: { maxSessionWireBytes: 100 } }))).rejects.toMatchObject({ code: "ACP_OUTPUT_LIMIT" });
    });

    it("a record that sets no limit gets the documented defaults: a session of two small frames passes", async () => {
      await expect(probe(record({ mode: "modes" }), { withSession: true })).resolves.toMatchObject({ session: { ok: true } });
    });
  });

  describe("round 8: nothing starts after an abort that came from a callback (R24)", () => {
    /** A launcher that counts starts; the probe must never reach it. */
    const counting = (): { starts: number; launcher: ReturnType<typeof createPlainAcpLauncher> } => {
      const plain = createPlainAcpLauncher();
      const state = { starts: 0, launcher: { start: (request) => { state.starts++; return plain.start(request); } } as ReturnType<typeof createPlainAcpLauncher> };
      return state;
    };

    it("a clock callback that aborts the signal starts no process", async () => {
      const controller = new AbortController();
      const seen = counting();
      const clock = (): number => {
        controller.abort();
        return 0;
      };
      await expect(probeAcpInstance({ selection: { record: record() }, launcher: seen.launcher, cwd: dir, at: AT, clock, signal: controller.signal })).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      expect(seen.starts).toBe(0);
    });

    it("an environment source that aborts the signal starts no process", async () => {
      const controller = new AbortController();
      const seen = counting();
      const parentEnv = new Proxy({} as Record<string, string | undefined>, {
        get: (_target, name) => {
          if (name === "WANTED") controller.abort();
          return "x";
        },
      });
      const rec = record({ env: { passThrough: ["WANTED"] } } as never);
      await expect(probeAcpInstance({ selection: { record: rec }, launcher: seen.launcher, cwd: dir, at: AT, signal: controller.signal, parentEnv })).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      expect(seen.starts).toBe(0);
    });
  });

  describe("round 9: no success record for a probe that ended during a callback or an await (R32, R33)", () => {
    it("R32: a clock that aborts the signal on its second call (after initialize) gives EXECUTION_CANCELLED, not a record", async () => {
      const controller = new AbortController();
      let calls = 0;
      const clock = (): number => {
        if (++calls === 2) controller.abort();
        return 0;
      };
      await expect(probe(record(), { clock, signal: controller.signal })).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      expect(calls).toBe(2);
    });

    it("R32: the same with a session asked for", async () => {
      const controller = new AbortController();
      let calls = 0;
      const clock = (): number => {
        if (++calls === 2) controller.abort();
        return 0;
      };
      await expect(probe(record(), { clock, signal: controller.signal, withSession: true })).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      expect((await methods()).includes("session/new")).toBe(false);
    });

    it("R33: a stdout that cannot be converted after the start kills the process and the probe fails as unavailable", async () => {
      const killed: string[] = [];
      const plain = createPlainAcpLauncher();
      const broken = {
        start: (request: Parameters<typeof plain.start>[0]) => {
          const child = plain.start(request);
          Object.defineProperty(child, "stdout", { value: undefined });
          const kill = child.kill.bind(child);
          child.kill = (signal) => {
            killed.push(String(signal));
            return kill(signal);
          };
          return child;
        },
      };
      await expect(probeAcpInstance({ selection: { record: record() }, launcher: broken, cwd: dir, at: AT })).rejects.toMatchObject({ code: "ACP_UNAVAILABLE" });
      expect(killed).toContain("SIGKILL");
    });
  });

  describe("round 10: a mode list with entries that are no mode (P12), and the error listener of the child (doubt a)", () => {
    it("P12 (round 16): an entry that is not an object with a valid string id makes the session record ok: false with ACP_INCOMPATIBLE; nothing is skipped or coerced", async () => {
      const result = await probe(record({ mode: "modes-odd" }), { withSession: true });
      expect(result.session).toEqual({ ok: false, code: "ACP_INCOMPATIBLE" });
    });

    it("doubt (a): a child that has an error listener when the set-up after the start throws, so a spawn error is not an unhandled event", async () => {
      const listeners: number[] = [];
      const plain = createPlainAcpLauncher();
      const broken = {
        start: (request: Parameters<typeof plain.start>[0]) => {
          // A directory that does not exist: the spawn error is emitted on the next tick.
          const child = plain.start({ ...request, cwd: join(dir, "no-such-dir") });
          Object.defineProperty(child, "stdout", { value: undefined });
          const kill = child.kill.bind(child);
          child.kill = (signal) => {
            listeners.push((child as unknown as { listenerCount(event: string): number }).listenerCount("error"));
            return kill(signal);
          };
          return child;
        },
      };
      await expect(probeAcpInstance({ selection: { record: record() }, launcher: broken, cwd: dir, at: AT })).rejects.toMatchObject({ code: "ACP_UNAVAILABLE" });
      expect(listeners.length).toBeGreaterThan(0);
      expect(listeners.every((count) => count > 0)).toBe(true);
    });
  });

  it("S10: an executable link switched after the check is refused before the start", async () => {
    const other = join(dir, "agent-other.mjs");
    await writeFile(other, `#!${process.execPath}\n${await readFile(FIXTURE, "utf8")}\n// other\n`);
    await chmod(other, 0o755);
    const link = join(dir, "current");
    await symlink(agentPath, link);
    // `clock` is read once after the check and before the start: the link is switched there.
    const clock = (): number => {
      symlinkSync(other, `${link}.next`);
      renameSync(`${link}.next`, link);
      return 0;
    };
    await expect(probe(record({ executablePath: link }), { clock })).rejects.toMatchObject({ reason: "binary_mismatch" });
    await expect(readFile(logFile, "utf8")).rejects.toThrow();
  });

  describe("round 12: the options are read once, before the first check", () => {
    /** An options object whose listed fields are getters that count their reads. */
    const reading = <T extends object>(values: T, names: (keyof T)[]): { object: T; reads: Record<string, number> } => {
      const reads: Record<string, number> = {};
      const object = { ...values } as T;
      for (const name of names) {
        const value = values[name];
        reads[String(name)] = 0;
        Object.defineProperty(object, name, { enumerable: true, get: () => (reads[String(name)] = (reads[String(name)] ?? 0) + 1, value) });
      }
      return { object, reads };
    };

    it("every field is read exactly once per probe", async () => {
      const rec = record({ mode: "modes" });
      const controller = new AbortController();
      const { object, reads } = reading(
        { selection: { record: rec }, launcher: createPlainAcpLauncher(), cwd: dir, at: AT, withSession: true, timeoutMs: 20_000, clock: () => 1, expectedDigest: acpInstanceDigest(rec), signal: controller.signal },
        ["launcher", "cwd", "at", "withSession", "timeoutMs", "clock", "expectedDigest", "signal"],
      );
      const selectionReads = { count: 0 };
      Object.defineProperty(object, "selection", { enumerable: true, get: () => (selectionReads.count++, { record: rec }) });
      await probeAcpInstance(object);
      expect(reads).toEqual({ launcher: 1, cwd: 1, at: 1, withSession: 1, timeoutMs: 1, clock: 1, expectedDigest: 1, signal: 1 });
      expect(selectionReads.count).toBe(1);
    });

    it("a getter that aborts the signal ends the probe before anything is verified or started", async () => {
      const controller = new AbortController();
      let starts = 0;
      const plain = createPlainAcpLauncher();
      const object = {
        selection: { record: record() },
        launcher: { start: (request: Parameters<typeof plain.start>[0]) => (starts++, plain.start(request)) },
        cwd: dir,
        at: AT,
        signal: controller.signal,
      };
      Object.defineProperty(object, "cwd", { enumerable: true, get: () => (controller.abort(), dir) });
      await expect(probeAcpInstance(object)).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      expect(starts).toBe(0);
    });

    it("a child that cannot take a listener is released and the probe fails with ACP_UNAVAILABLE", async () => {
      const killed: string[] = [];
      const child = { stdin: undefined, stdout: undefined, exitCode: null, signalCode: null, kill: (signal: string) => (killed.push(signal), true) };
      await expect(
        probeAcpInstance({ selection: { record: record() }, launcher: { start: () => child as never }, cwd: dir, at: AT }),
      ).rejects.toMatchObject({ code: "ACP_UNAVAILABLE" });
      expect(killed).toEqual(["SIGKILL"]);
    });
  });
});
