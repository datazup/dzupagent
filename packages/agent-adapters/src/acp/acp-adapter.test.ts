import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@dzupagent/adapter-types";
import {
  ACP_INSTANCE_OPTION,
  ACP_KEEP_SESSION_OPTION,
  DEFAULT_MAX_SESSIONS,
  AcpAdapter,
  AcpError,
  createPlainAcpLauncher,
  acpInstanceDigest,
  type AcpAgentInstanceRecord,
  type AcpInstanceSelection,
} from "./index.js";

const FIXTURE = fileURLToPath(
  new URL("./__fixtures__/agent.mjs", import.meta.url),
);

async function collect(
  stream: AsyncGenerator<AgentEvent, void, undefined>,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("AcpAdapter", () => {
  let dir: string;
  let logFile: string;
  let adapter: AcpAdapter;

  let exeDir: string;
  let agentPath: string;
  let agentSha: string;

  // The fixture agent as a small executable of its own (shebang to this node), so its digest is cheap to take.
  beforeAll(async () => {
    exeDir = await mkdtemp(join(tmpdir(), "acp-adapter-exe-"));
    agentPath = join(exeDir, "agent.mjs");
    const body = await readFile(FIXTURE, "utf8");
    await writeFile(agentPath, `#!${process.execPath}\n${body}`);
    await chmod(agentPath, 0o755);
    agentSha = createHash("sha256").update(await readFile(agentPath)).digest("hex");
  });

  afterAll(async () => {
    await rm(exeDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-adapter-test-"));
    logFile = join(dir, "requests.jsonl");
    adapter = new AcpAdapter({ launcher: createPlainAcpLauncher() });
  });

  afterEach(async () => {
    await adapter.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  const instance = (
    overrides: {
      mode?: string;
      role?: AcpInstanceSelection["role"];
      setupTimeoutMs?: number;
      delay?: number;
      record?: Partial<AcpAgentInstanceRecord>;
      expectedDigest?: string;
    } = {},
  ): AcpInstanceSelection => {
    const record: AcpAgentInstanceRecord = {
      schema: "datazup/acp-agent-instance/v1",
      id: "fixture-instance",
      agent: "fixture",
      version: "1",
      executablePath: agentPath,
      argv: [overrides.mode ?? "live", logFile, String(overrides.delay ?? 0)],
      binarySha256: agentSha,
      setupTimeoutMs: overrides.setupTimeoutMs ?? 60_000,
      billing: "local",
      agentHome: dir,
      roleCeiling: "reviewer",
      qualification: [],
      ...overrides.record,
    };
    return {
      record,
      expectedDigest: overrides.expectedDigest ?? acpInstanceDigest(record),
      role: overrides.role ?? "reviewer",
    };
  };

  const input = (
    prompt: string,
    agent: AcpInstanceSelection = instance(),
    extra: Record<string, unknown> = {},
  ) => ({
    prompt,
    workingDirectory: dir,
    options: { [ACP_INSTANCE_OPTION]: agent },
    ...extra,
  });

  const keep = (prompt: string, extra: Record<string, unknown> = {}) => {
    const base = input(prompt, instance(), extra);
    return {
      ...base,
      options: { ...base.options, [ACP_KEEP_SESSION_OPTION]: true },
    };
  };

  const methods = async (): Promise<string[]> =>
    (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) => (JSON.parse(line) as { method?: string }).method ?? "reply",
      );

  describe("construction", () => {
    it("has no default launcher: the host must pass one", () => {
      expect(() => new AcpAdapter(undefined as never)).toThrow(AcpError);
      expect(() => new AcpAdapter({} as never)).toThrow(/no default launcher/u);
      expect(() => new AcpAdapter({ launcher: {} } as never)).toThrow(
        /no default launcher/u,
      );
    });

    it("declares the acp provider and honest capabilities", () => {
      expect(adapter.providerId).toBe("acp");
      expect(adapter.getCapabilities()).toMatchObject({
        supportsResume: false,
        supportsFork: false,
        emitsToolCalls: true,
        executesToolLoop: true,
        supportsStreaming: true,
        supportsCostUsage: false,
      });
    });
  });

  describe("agent instance (gates C10 and C11)", () => {
    const counting = () => {
      const starts: string[] = [];
      const inner = createPlainAcpLauncher();
      return {
        starts,
        launcher: {
          start: (request: Parameters<typeof inner.start>[0]) => {
            starts.push(request.executablePath);
            return inner.start(request);
          },
        },
      };
    };

    it("starts the agent of a verified instance, with HOME set to its agent home", async () => {
      const events = await collect(adapter.execute(input("hello")));
      expect(events.at(-1)).toMatchObject({ type: "adapter:completed" });
    });

    it("sets the session mode of the record, and fails with one event when it is not offered or refused", async () => {
      const ok = await collect(adapter.execute(input("hi", instance({ mode: "modes", record: { sessionMode: "approve" } }))));
      expect(ok.at(-1)).toMatchObject({ type: "adapter:completed" });
      expect(await methods()).toContain("session/set_mode");
      for (const mode of ["modes", "modes-refuse"]) {
        const bad = await collect(adapter.execute(input("hi", instance({ mode, record: { sessionMode: mode === "modes" ? "plan" : "approve" } }))));
        expect(bad).toHaveLength(1);
        expect(bad[0]).toMatchObject({ type: "adapter:failed", code: "ACP_MODE_UNAVAILABLE" });
      }
      expect((await methods()).filter((method) => method === "session/prompt")).toHaveLength(1);
    });

    it("sets the config options of the record and fails with one event, before any prompt, when one is not offered", async () => {
      const ok = await collect(adapter.execute(input("hi", instance({ mode: "config", record: { configOptions: { model: "b" } } }))));
      expect(ok.at(-1)).toMatchObject({ type: "adapter:completed" });
      expect(await methods()).toContain("session/set_config_option");
      const bad = await collect(adapter.execute(input("hi", instance({ mode: "config", record: { configOptions: { model: "zzz" } } }))));
      expect(bad).toHaveLength(1);
      expect(bad[0]).toMatchObject({ type: "adapter:failed", code: "ACP_CONFIG_UNAVAILABLE" });
      expect((bad[0] as { error: string }).error).toContain("Refused: option model=zzz value not offered.");
      expect((await methods()).filter((method) => method === "session/prompt")).toHaveLength(1);
    });

    it("starts the agent with the literal settings and pass-through names of the record, and HOME from the agent home", async () => {
      const probe = join(dir, "env-probe.mjs");
      await writeFile(probe, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs'\nwriteFileSync(process.argv[2], JSON.stringify(process.env))\n`);
      await chmod(probe, 0o755);
      const sha = createHash("sha256").update(await readFile(probe)).digest("hex");
      process.env["ACP_PASS_ME"] = "passed";
      process.env["ACP_NOT_LISTED"] = "leaked";
      try {
        const out = join(dir, "env.json");
        const base = instance({ record: { executablePath: probe, binarySha256: sha, argv: [out], env: { set: { GOOSE_PROVIDER: "ollama" }, passThrough: ["ACP_PASS_ME", "ACP_ABSENT"] } } });
        await collect(adapter.execute(input("x", base)));
        const seen = JSON.parse(await readFile(out, "utf8")) as Record<string, string>;
        expect(seen).toMatchObject({ GOOSE_PROVIDER: "ollama", ACP_PASS_ME: "passed", HOME: dir });
        expect(seen).not.toHaveProperty("ACP_NOT_LISTED");
        expect(seen).not.toHaveProperty("ACP_ABSENT");
      } finally {
        delete process.env["ACP_PASS_ME"];
        delete process.env["ACP_NOT_LISTED"];
      }
    });

    it("refuses an executable whose SHA-256 differs from the record, before any process starts (C11)", async () => {
      const spy = counting();
      const guarded = new AcpAdapter({ launcher: spy.launcher });
      const wrong = "0".repeat(64);
      const events = await collect(
        guarded.execute(input("x", instance({ record: { binarySha256: wrong } }))),
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "adapter:failed", code: "ACP_INSTANCE_INVALID" });
      expect((events[0] as { error: string }).error).toContain("binary_mismatch");
      expect(spy.starts).toEqual([]);
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });

    it("refuses a changed executable even when the record and its digest were rewritten to match nothing else (C11)", async () => {
      const spy = counting();
      const guarded = new AcpAdapter({ launcher: spy.launcher });
      const original = await readFile(agentPath);
      try {
        await writeFile(agentPath, Buffer.concat([original, Buffer.from("\n// changed\n")]));
        const events = await collect(guarded.execute(input("x")));
        expect((events[0] as { error: string }).error).toContain("binary_mismatch");
        expect(spy.starts).toEqual([]);
      } finally {
        await writeFile(agentPath, original);
      }
    });

    it("refuses a record whose digest differs from the digest the caller bound (C11)", async () => {
      const spy = counting();
      const guarded = new AcpAdapter({ launcher: spy.launcher });
      const base = instance();
      const stale = acpInstanceDigest({ ...base.record as AcpAgentInstanceRecord, version: "0" });
      for (const expectedDigest of [stale, "", "sha256:xyz", undefined as never]) {
        const events = await collect(guarded.execute(input("x", { ...base, expectedDigest })));
        expect(events[0]).toMatchObject({ type: "adapter:failed", code: "ACP_INSTANCE_INVALID" });
        expect((events[0] as { error: string }).error).toContain("digest_mismatch");
      }
      expect(spy.starts).toEqual([]);
    });

    it("refuses a role above the ceiling of the instance, and the role implementer, before any start", async () => {
      const spy = counting();
      const guarded = new AcpAdapter({ launcher: spy.launcher });
      const over = await collect(
        guarded.execute(input("x", instance({ role: "reviewer", record: { roleCeiling: "interactive" } }))),
      );
      expect((over[0] as { error: string }).error).toContain("role_exceeds_ceiling");
      const implementer = await collect(
        guarded.execute(input("x", instance({ role: "implementer" as never, record: { roleCeiling: "implementer" } }))),
      );
      expect((implementer[0] as { error: string }).error).toContain("role_unsupported");
      expect(spy.starts).toEqual([]);
    });

    it("allows a role below the ceiling", async () => {
      const events = await collect(
        adapter.execute(input("hi", instance({ role: "interactive", record: { roleCeiling: "reviewer" } }))),
      );
      expect(events.at(-1)).toMatchObject({ type: "adapter:completed" });
    });

    it("refuses an invalid record or a selection that is not an object", async () => {
      const spy = counting();
      const guarded = new AcpAdapter({ launcher: spy.launcher });
      const base = instance();
      for (const selection of [
        { ...base, record: { ...(base.record as object), extra: 1 } },
        { ...base, record: "x" },
        undefined,
        null,
        "x",
      ]) {
        const events = await collect(guarded.execute({ prompt: "x", workingDirectory: dir, options: { [ACP_INSTANCE_OPTION]: selection } }));
        expect(events[0]).toMatchObject({ type: "adapter:failed", code: "ACP_INSTANCE_INVALID" });
      }
      expect(spy.starts).toEqual([]);
    });

    it("has no default launcher: the adapter source never builds one (C10)", async () => {
      const source = await readFile(fileURLToPath(new URL("./acp-adapter.ts", import.meta.url)), "utf8");
      expect(source).not.toContain("createPlainAcpLauncher");
      expect(() => new AcpAdapter({} as never)).toThrow(/no default launcher/u);
    });

    it("answers an execution without an instance, or without a working directory, with a failed event", async () => {
      const none = await collect(
        adapter.execute({ prompt: "x", workingDirectory: dir }),
      );
      expect(none).toHaveLength(1);
      expect(none[0]).toMatchObject({
        type: "adapter:failed",
        providerId: "acp",
        code: "ACP_INSTANCE_INVALID",
      });
      const noCwd = await collect(
        adapter.execute({
          prompt: "x",
          options: { [ACP_INSTANCE_OPTION]: instance() },
        }),
      );
      expect(noCwd[0]).toMatchObject({
        type: "adapter:failed",
        code: "ACP_CWD_REQUIRED",
      });
      const relative = await collect(
        adapter.execute({ ...input("x"), workingDirectory: "relative" }),
      );
      expect(relative[0]).toMatchObject({ code: "ACP_CWD_REQUIRED" });
    });
  });

  describe("execution", () => {
    it("emits started, deltas, message and exactly one completed event", async () => {
      const events = await collect(
        adapter.execute(input("hello", instance(), { correlationId: "c-1" })),
      );
      expect(events.map((event) => event.type)).toEqual([
        "adapter:started",
        "adapter:stream_delta",
        "adapter:stream_delta",
        "adapter:message",
        "adapter:completed",
      ]);
      expect(
        events.every(
          (event) => !("providerId" in event) || event.providerId === "acp",
        ),
      ).toBe(true);
      expect(events.at(-1)).toMatchObject({
        result: "hello:ok",
        stopReason: "end_turn",
        correlationId: "c-1",
      });
      expect(
        events.filter(
          (event) =>
            event.type === "adapter:completed" ||
            event.type === "adapter:failed",
        ),
      ).toHaveLength(1);
    });

    it("does not complete a turn that is acknowledged first and ends later", async () => {
      const events = await collect(adapter.execute(input("ack-late")));
      const firstDelta = events.findIndex(
        (event) => event.type === "adapter:stream_delta",
      );
      const completed = events.findIndex(
        (event) => event.type === "adapter:completed",
      );
      expect(firstDelta).toBeGreaterThan(-1);
      expect(completed).toBeGreaterThan(firstDelta + 1);
      expect(events[completed]).toMatchObject({ result: "ack done" });
    });

    it("takes a follow-up turn on the same live session and never loads or resumes an agent session", async () => {
      const first = await collect(adapter.execute(keep("one")));
      const sessionId = (first[0] as { sessionId: string }).sessionId;
      const second = await collect(
        adapter.resumeSession(sessionId, { prompt: "follow" }),
      );
      expect(second[0]).toMatchObject({
        type: "adapter:started",
        sessionId,
        isResume: true,
      });
      expect(second.at(-1)).toMatchObject({
        type: "adapter:completed",
        result: "one:ok",
      });
      expect(await methods()).toEqual([
        "initialize",
        "session/new",
        "session/prompt",
        "session/prompt",
      ]);
    });

    it("refuses a resume of a session this adapter does not hold", async () => {
      const events = await collect(
        adapter.resumeSession("acp-unknown", { prompt: "x" }),
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "adapter:failed",
        code: "ACP_SESSION_LOST",
        sessionId: "acp-unknown",
      });
    });

    it("drops a session whose process was lost and never re-sends the prompt", async () => {
      const first = await collect(adapter.execute(input("die")));
      expect(first.at(-1)).toMatchObject({
        type: "adapter:failed",
        code: "ACP_SESSION_LOST",
      });
      const sessionId = (first[0] as { sessionId: string }).sessionId;
      const again = await collect(
        adapter.resumeSession(sessionId, { prompt: "die" }),
      );
      expect(again[0]).toMatchObject({ code: "ACP_SESSION_LOST" });
      expect(
        (await methods()).filter((method) => method === "session/prompt"),
      ).toHaveLength(1);
    });

    it("reports a sign-in requirement and a protocol version other than 1 as failed events", async () => {
      const auth = await collect(
        adapter.execute(input("x", instance({ mode: "auth" }))),
      );
      expect(auth).toHaveLength(1);
      expect(auth[0]).toMatchObject({
        type: "adapter:failed",
        code: "ACP_AUTH_REQUIRED",
      });
      const v2 = await collect(
        adapter.execute(input("x", instance({ mode: "v2" }))),
      );
      expect(v2[0]).toMatchObject({
        type: "adapter:failed",
        code: "ACP_PROTOCOL_VERSION",
      });
    });

    it("waits for a slow start up to the instance's set-up timeout", async () => {
      const slow = instance({ mode: "slow", delay: 800, setupTimeoutMs: 120_000 });
      const events = await collect(adapter.execute(input("hi", slow)));
      expect(events.at(-1)).toMatchObject({ type: "adapter:completed" });
      const impatient = await collect(
        adapter.execute(
          input("hi", instance({ mode: "slow", delay: 800, setupTimeoutMs: 300 })),
        ),
      );
      expect(impatient[0]).toMatchObject({
        type: "adapter:failed",
        code: "ACP_SETUP_TIMEOUT",
      });
    });

    it("cancels the turn when the caller's signal aborts and keeps a cooperative session", async () => {
      const controller = new AbortController();
      const events: AgentEvent[] = [];
      for await (const event of adapter.execute(
        keep("wait", { signal: controller.signal }),
      )) {
        events.push(event);
        if (event.type === "adapter:stream_delta") controller.abort();
      }
      expect(events.at(-1)).toMatchObject({
        type: "adapter:failed",
        code: "EXECUTION_CANCELLED",
      });
      const sessionId = (events[0] as { sessionId: string }).sessionId;
      const next = await collect(
        adapter.resumeSession(sessionId, { prompt: "after" }),
      );
      expect(next.at(-1)).toMatchObject({ type: "adapter:completed" });
    });

    it("interrupts a running turn", async () => {
      const events: AgentEvent[] = [];
      for await (const event of adapter.execute(input("wait"))) {
        events.push(event);
        if (event.type === "adapter:stream_delta") adapter.interrupt();
      }
      expect(events.at(-1)).toMatchObject({
        type: "adapter:failed",
        code: "EXECUTION_CANCELLED",
      });
    });

    it("R2: dispose during a stalled set-up closes the process, waits for it and sends no prompt", async () => {
      const stalled = new AcpAdapter({ launcher: createPlainAcpLauncher() });
      const running = collect(stalled.execute(input("hello", instance({ mode: "new-hangs", setupTimeoutMs: 60_000 }))));
      await vi.waitFor(async () => expect(await methods()).toContain("session/new"), { timeout: 15_000 });
      const started = Date.now();
      await stalled.dispose();
      expect(Date.now() - started).toBeLessThan(10_000);
      const events = await running;
      expect(events.at(-1)).toMatchObject({ type: "adapter:failed" });
      expect(await methods()).not.toContain("session/prompt");
    });

    it("R2: interrupt during a stalled set-up cancels it", async () => {
      const stalled = new AcpAdapter({ launcher: createPlainAcpLauncher() });
      try {
        const running = collect(stalled.execute(input("hello", instance({ mode: "new-hangs", setupTimeoutMs: 60_000 }))));
        await vi.waitFor(async () => expect(await methods()).toContain("session/new"), { timeout: 15_000 });
        stalled.interrupt();
        const events = await running;
        expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
        expect(await methods()).not.toContain("session/prompt");
      } finally {
        await stalled.dispose();
      }
    });

    it("R2-1: an interrupt during the instance verification starts no process and sends no prompt", async () => {
      const early = new AcpAdapter({ launcher: createPlainAcpLauncher() });
      try {
        const stream = early.execute(input("hello", instance()));
        const first = stream.next();
        // The execution is still verifying its instance (first await); nothing has started.
        early.interrupt();
        const events: AgentEvent[] = [];
        const head = await first;
        if (!head.done) events.push(head.value);
        for await (const event of stream) events.push(event);
        expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
        // sleep-ok: proves an absence: a wrongly started real agent process would log within this time
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(await methods().catch(() => [])).not.toContain("initialize");
        expect(await methods().catch(() => [])).not.toContain("session/prompt");
      } finally {
        await early.dispose();
      }
    });

    it("R2-1, S2: a FIFO bound file is refused at once as not a regular file, without waiting for a writer or an interrupt", async () => {
      const fifo = join(dir, "bound.fifo");
      await new Promise<void>((resolve, reject) => {
        const child = spawn("mkfifo", [fifo], { stdio: "ignore" });
        child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("mkfifo"))));
      });
      const early = new AcpAdapter({ launcher: createPlainAcpLauncher() });
      try {
        const started = Date.now();
        const events = await collect(early.execute(input("hello", instance({ record: { boundFiles: [{ path: fifo, sha256: "0".repeat(64) }] } }))));
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(events.at(-1)).toMatchObject({ type: "adapter:failed" });
        expect(events.at(-1)).not.toMatchObject({ code: "EXECUTION_CANCELLED" });
        expect(await methods().catch(() => [])).not.toContain("initialize");
      } finally {
        await early.dispose();
      }
    });

    describe("S8: an execution created before dispose() or interrupt() starts nothing when it is first read", () => {
      it("dispose() after execute() and before the first read: no process, ACP_SESSION_LOST", async () => {
        const late = new AcpAdapter({ launcher: createPlainAcpLauncher() });
        const stream = late.execute(input("hello", instance()));
        await late.dispose();
        const events = await collect(stream);
        expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "ACP_SESSION_LOST" });
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
        // An execution created after the dispose works again.
        expect((await collect(late.execute(input("hello", instance())))).at(-1)).toMatchObject({ type: "adapter:completed" });
        await late.dispose();
      });

      it("interrupt() after execute() and before the first read: no process, EXECUTION_CANCELLED", async () => {
        const late = new AcpAdapter({ launcher: createPlainAcpLauncher() });
        try {
          const stream = late.execute(input("hello", instance()));
          late.interrupt();
          const events = await collect(stream);
          expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
          await expect(readFile(logFile, "utf8")).rejects.toThrow();
          expect((await collect(late.execute(input("hello", instance())))).at(-1)).toMatchObject({ type: "adapter:completed" });
        } finally {
          await late.dispose();
        }
      });

      it("a follow-up turn created before interrupt() is cancelled, not prompted", async () => {
        const first = await collect(adapter.execute(keep("one")));
        const sessionId = (first[0] as { sessionId: string }).sessionId;
        const stream = adapter.resumeSession(sessionId, { prompt: "follow" });
        adapter.interrupt();
        const events = await collect(stream);
        expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
        expect(await methods()).toEqual(["initialize", "session/new", "session/prompt"]);
      });
    });

    describe("S10: the executable must still resolve to the hashed file at the start", () => {
      /** A `current` link to the fixture agent, and a second, different executable the link can be switched to. */
      async function linked(): Promise<{ link: string; other: string }> {
        const other = join(dir, "agent-other.mjs");
        await writeFile(other, `#!${process.execPath}\n${await readFile(FIXTURE, "utf8")}\n// other\n`);
        await chmod(other, 0o755);
        const link = join(dir, "current");
        await symlink(agentPath, link);
        return { link, other };
      }

      // The switched-link case (a link moved between the hash and the start) is in acp-adapter-round12.test.ts: since
      // round 12 no host callback runs between the hash and the check, so the switch is made from a wrapped verification.

      it("the same link, not switched, starts and completes", async () => {
        const { link } = await linked();
        const events = await collect(adapter.execute(input("hello", instance({ record: { executablePath: link } }))));
        expect(events.at(-1)).toMatchObject({ type: "adapter:completed" });
      });
    });

    it("round 8, class 1 (round 12: by construction): an abort that comes from a host getter starts no process", async () => {
      const controller = new AbortController();
      let reads = 0;
      let starts = 0;
      const plain = createPlainAcpLauncher();
      // Since round 12 the host's limits are read once per execution, before the first check; the signal is aborted at that read.
      const hostLimits = {
        get maxFrameBytes(): number | undefined {
          if (++reads === 1) controller.abort();
          return undefined;
        },
      };
      const aborting = new AcpAdapter({ launcher: { start: (request) => { starts++; return plain.start(request); } }, limits: hostLimits });
      try {
        const events = await collect(aborting.execute({ ...input("hello", instance()), signal: controller.signal }));
        expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
        expect(starts).toBe(0);
      } finally {
        await aborting.dispose();
      }
    });

    it("R2-1: a signal that is already aborted before the first await starts nothing", async () => {
      const early = new AcpAdapter({ launcher: createPlainAcpLauncher() });
      try {
        const controller = new AbortController();
        controller.abort();
        const events = await collect(early.execute({ ...input("hello", instance()), signal: controller.signal }));
        expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
        expect(await methods().catch(() => [])).not.toContain("initialize");
      } finally {
        await early.dispose();
      }
    });

    it("R3: a refused (busy) follow-up that is drained does not cancel the turn that is running", async () => {
      const first = adapter.execute(keep("wait"));
      const started = await first.next();
      expect(started.done).toBe(false);
      const sessionId = (started.value as { sessionId: string }).sessionId;
      const second = await collect(adapter.resumeSession(sessionId, { prompt: "other" }));
      expect(second.at(-1)).toMatchObject({ type: "adapter:failed", code: "ACP_SESSION_BUSY" });
      // A cancel from the drained generator would reach the agent within this time.
      // sleep-ok: a cancel that must not be sent would reach the real agent process within this time
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await methods()).not.toContain("session/cancel");
      adapter.interrupt();
      const rest: AgentEvent[] = [];
      for await (const event of first) rest.push(event);
      expect(rest.at(-1)).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
    });

    it("cancels the turn when the consumer stops reading early", async () => {
      const stream = adapter.execute(input("wait"));
      await stream.next();
      await stream.return(undefined);
      expect((await methods()).includes("session/cancel")).toBe(true);
    });
  });

  describe("permission requests", () => {
    it("refuses them for the reviewer role", async () => {
      const events = await collect(
        adapter.execute(input("permission", instance({ role: "reviewer" }))),
      );
      expect(
        events.some((event) => event.type === "adapter:interaction_required"),
      ).toBe(false);
      expect(events.at(-1)).toMatchObject({
        result: '{"permission":"selected:reject"}',
      });
    });

    it("surfaces them with their options for the interactive role, answered through respondInteraction", async () => {
      const stream = adapter.execute(
        input("permission", instance({ role: "interactive" })),
      );
      const events: AgentEvent[] = [];
      for await (const event of stream) {
        events.push(event);
        if (event.type === "adapter:interaction_required") {
          expect(event.kind).toBe("permission");
          expect(event.options?.map((option) => option.optionId)).toEqual([
            "allow",
            "reject",
          ]);
          expect(adapter.respondInteraction(event.interactionId, "allow")).toBe(
            true,
          );
        }
      }
      expect(events.at(-1)).toMatchObject({
        result: '{"permission":"selected:allow"}',
      });
      expect(adapter.respondInteraction("no-such-interaction", "allow")).toBe(
        false,
      );
    });
  });

  describe("health, configuration and housekeeping", () => {
    it("reports health without binding an agent", async () => {
      await expect(adapter.healthCheck()).resolves.toEqual({
        healthy: true,
        providerId: "acp",
        sdkInstalled: true,
        cliAvailable: false,
      });
    });

    it("uses the configured working directory when the input has none", async () => {
      adapter.configure({ workingDirectory: dir });
      const events = await collect(
        adapter.execute({
          prompt: "x",
          options: { [ACP_INSTANCE_OPTION]: instance() },
        }),
      );
      expect(events.at(-1)).toMatchObject({ type: "adapter:completed" });
    });

    it("closes a session on request and then refuses a follow-up", async () => {
      const first = await collect(adapter.execute(input("one")));
      const sessionId = (first[0] as { sessionId: string }).sessionId;
      await adapter.closeSession(sessionId);
      const after = await collect(
        adapter.resumeSession(sessionId, { prompt: "x" }),
      );
      expect(after[0]).toMatchObject({ code: "ACP_SESSION_LOST" });
    });
  });

  describe("input is checked before any process starts (M4)", () => {
    const spy = () => {
      const starts: string[] = [];
      const inner = createPlainAcpLauncher();
      const launcher = {
        start: (request: Parameters<typeof inner.start>[0]) => {
          starts.push(request.executablePath);
          return inner.start(request);
        },
      };
      return { starts, adapter: new AcpAdapter({ launcher }) };
    };

    it.each([
      ["an empty prompt", ""],
      ["a blank prompt", "  \n\t "],
      ["a prompt that is not a string", 42],
      ["a missing prompt", undefined],
    ])("%s starts no process and ends as one refused event", async (_name, prompt) => {
      const { starts, adapter: spied } = spy();
      const events = await collect(spied.execute({ ...input("x"), prompt } as never));
      expect(starts).toEqual([]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "adapter:failed", code: "ACP_PROMPT_INVALID" });
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });

    it("refuses a prompt over the host's cap and over the record's own cap, with no process", async () => {
      const starts: string[] = [];
      const inner = createPlainAcpLauncher();
      const launcher = { start: (request: Parameters<typeof inner.start>[0]) => (starts.push(request.executablePath), inner.start(request)) };
      const capped = new AcpAdapter({ launcher, limits: { maxPromptBytes: 8 } });
      const host = await collect(capped.execute(input("123456789")));
      expect(host[0]).toMatchObject({ type: "adapter:failed", code: "ACP_PROMPT_INVALID" });
      const open = new AcpAdapter({ launcher });
      const recordCap = await collect(open.execute(input("123456789", instance({ record: { limits: { maxPromptBytes: 8 } } }))));
      expect(recordCap[0]).toMatchObject({ type: "adapter:failed", code: "ACP_PROMPT_INVALID" });
      expect(starts).toEqual([]);
      const fits = await collect(open.execute(input("12345678", instance({ record: { limits: { maxPromptBytes: 8 } } }))));
      expect(fits.at(-1)).toMatchObject({ type: "adapter:completed" });
      expect(starts).toHaveLength(1);
      await open.dispose();
    });

    it("R7: a record may raise the prompt cap above the host's, as the README says", async () => {
      const host = new AcpAdapter({ launcher: createPlainAcpLauncher(), limits: { maxPromptBytes: 8 } });
      try {
        const events = await collect(host.execute(input("123456789012", instance({ record: { limits: { maxPromptBytes: 16 } } }))));
        expect(events.at(-1)).toMatchObject({ type: "adapter:completed" });
        const over = await collect(host.execute(input("12345678901234567", instance({ record: { limits: { maxPromptBytes: 16 } } }))));
        expect(over[0]).toMatchObject({ type: "adapter:failed", code: "ACP_PROMPT_INVALID" });
      } finally {
        await host.dispose();
      }
    });

    it("refuses a relative working directory and a missing one before the instance is hashed or started", async () => {
      const { starts, adapter: spied } = spy();
      for (const workingDirectory of ["relative/dir", undefined]) {
        const events = await collect(spied.execute({ ...input("x"), workingDirectory } as never));
        expect(events[0]).toMatchObject({ type: "adapter:failed", code: "ACP_CWD_REQUIRED" });
      }
      expect(starts).toEqual([]);
    });

    it("refuses a changed or missing bound file with no process (M6)", async () => {
      const script = join(dir, "bound.js");
      await writeFile(script, "one");
      const sha = createHash("sha256").update("one").digest("hex");
      const selection = () => instance({ record: { boundFiles: [{ path: script, sha256: sha }] } });
      const { starts, adapter: spied } = spy();
      expect((await collect(spied.execute(input("x", selection())))).at(-1)).toMatchObject({ type: "adapter:completed" });
      expect(starts).toHaveLength(1);
      await writeFile(script, "two");
      const changed = await collect(spied.execute(input("x", selection())));
      expect(changed[0]).toMatchObject({ type: "adapter:failed", code: "ACP_INSTANCE_INVALID" });
      expect((changed[0] as { error: string }).error).toContain("bound_file_mismatch");
      await rm(script);
      const missing = await collect(spied.execute(input("x", selection())));
      expect((missing[0] as { error: string }).error).toContain("bound_file_unreadable");
      expect(starts).toHaveLength(1);
      await spied.dispose();
    });

    it("refuses an unknown role with no process", async () => {
      const { starts, adapter: spied } = spy();
      const events = await collect(spied.execute(input("x", { ...instance(), role: "root" as never })));
      expect(events[0]).toMatchObject({ type: "adapter:failed", code: "ACP_INSTANCE_INVALID" });
      expect(starts).toEqual([]);
    });
  });

  describe("review fixes of packet 1", () => {
    const refused: [string, unknown][] = [
      ["systemPrompt", "You are strict."],
      ["maxTurns", 3],
      ["maxBudgetUsd", 0],
      ["resumeSessionId", "old-session"],
      ["outputSchema", { type: "object" }],
      ["policyContext", { activePolicy: { sandboxMode: "read-only" } }],
      ["executionControlRequirement", { tools: "none" }],
    ];

    it.each(refused)("refuses %s before it starts a process (M2)", async (field, value) => {
      const events = await collect(adapter.execute(input("x", instance(), { [field]: value })));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "adapter:failed", code: "ACP_INPUT_UNSUPPORTED" });
      expect((events[0] as { error: string }).error).toContain(field);
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });

    it("points resumeSessionId at resumeSession (M2)", async () => {
      const events = await collect(adapter.execute(input("x", instance(), { resumeSessionId: "s" })));
      expect((events[0] as { error: string }).error).toContain("resumeSession(");
    });

    it("does not refuse empty values (M2)", async () => {
      const events = await collect(
        adapter.execute(input("hi", instance(), { systemPrompt: "", maxTurns: undefined, outputSchema: {}, policyContext: {} })),
      );
      expect(events.at(-1)).toMatchObject({ type: "adapter:completed" });
    });

    it("closes the session after the terminal event of execute by default (M3)", async () => {
      const first = await collect(adapter.execute(input("one")));
      const sessionId = (first[0] as { sessionId: string }).sessionId;
      await vi.waitFor(async () => {
        const after = await collect(adapter.resumeSession(sessionId, { prompt: "x" }));
        expect(after[0]).toMatchObject({ code: "ACP_SESSION_LOST" });
      });
      expect((await methods()).filter((method) => method === "session/prompt")).toHaveLength(1);
    });

    it("keeps the session when the adapter option or the execution says so (M3)", async () => {
      const keeper = new AcpAdapter({ launcher: createPlainAcpLauncher(), closeAfterTurn: false });
      try {
        const first = await collect(keeper.execute(input("one")));
        const sessionId = (first[0] as { sessionId: string }).sessionId;
        const second = await collect(keeper.resumeSession(sessionId, { prompt: "follow" }));
        expect(second.at(-1)).toMatchObject({ type: "adapter:completed" });
      } finally {
        await keeper.dispose();
      }
    });

    it("refuses a new session over maxSessions, and a bad maxSessions (M3)", async () => {
      const small = new AcpAdapter({ launcher: createPlainAcpLauncher(), maxSessions: 1 });
      try {
        const first = await collect(small.execute(keep("one")));
        expect(first.at(-1)).toMatchObject({ type: "adapter:completed" });
        const second = await collect(small.execute(keep("two")));
        expect(second).toHaveLength(1);
        expect(second[0]).toMatchObject({ type: "adapter:failed", code: "ACP_SESSION_LIMIT" });
        await small.closeSession((first[0] as { sessionId: string }).sessionId);
        await vi.waitFor(async () => {
          const third = await collect(small.execute(input("three")));
          expect(third.at(-1)).toMatchObject({ type: "adapter:completed" });
        }, { timeout: 15_000, interval: 100 });
      } finally {
        await small.dispose();
      }
      for (const bad of [0, -1, Number.NaN, 1.5])
        expect(() => new AcpAdapter({ launcher: createPlainAcpLauncher(), maxSessions: bad })).toThrow(AcpError);
      expect(DEFAULT_MAX_SESSIONS).toBe(4);
    });

    it("ends an interactive turn with its terminal event even when a permission is outstanding (M1)", async () => {
      const events = await collect(adapter.execute(input("permission-end", instance({ role: "interactive" }))));
      expect(events.some((event) => event.type === "adapter:interaction_required")).toBe(true);
      expect(events.at(-1)).toMatchObject({ type: "adapter:completed" });
      expect(events.filter((event) => event.type === "adapter:interaction_resolved")).toHaveLength(0);
    });

    it("names sessions with random UUIDs (L6)", async () => {
      const events = await collect(adapter.execute(input("one")));
      expect((events[0] as { sessionId: string }).sessionId).toMatch(/^acp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    });

    it("answers a prompt that is not a string with a failed event, not an exception (L7)", async () => {
      const events = await collect(adapter.execute(input(42 as never)));
      expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "ACP_PROMPT_INVALID" });
    });

    it("ends a cancel that the agent ignores as EXECUTION_CANCELLED (L8)", async () => {
      const impatient = new AcpAdapter({ launcher: createPlainAcpLauncher(), cancellationGraceMs: 300 });
      try {
        const events: AgentEvent[] = [];
        for await (const event of impatient.execute(input("wait", instance({ mode: "ignore-cancel" })))) {
          events.push(event);
          if (event.type === "adapter:stream_delta") impatient.interrupt();
        }
        expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
      } finally {
        await impatient.dispose();
      }
    });
  });

  describe("run-time allow-lists (gate C6)", () => {
    const packages = fileURLToPath(new URL("../../../", import.meta.url));
    const lists = [
      "agent-adapters/src/execution-control-admission.ts",
      "agent-adapters/src/dzupagent/agent-loader.ts",
      "agent-adapters/src/fleet-executors/adapter-fleet-mapper.ts",
      "adapter-rules/src/loader.ts",
    ];

    it.each(lists)("does not name acp in %s", (relative) => {
      const source = readFileSync(join(packages, relative), "utf8");
      expect(source.length).toBeGreaterThan(0);
      expect(source).not.toMatch(/["'`]acp["'`]/u);
    });
  });
});
