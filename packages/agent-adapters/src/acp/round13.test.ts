import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { chmod, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MessageTooLargeError, RequestError } from "@agentclientprotocol/sdk";
import { promptFailure, setupFailure } from "./error-mapping.js";
import { AcpPermissionBroker, AcpUpdateMapper } from "./event-mapping.js";
import {
  AcpSession,
  acpInstanceDigest,
  createPlainAcpLauncher,
  probeAcpInstance,
  verifyAcpInstance,
  type AcpAgentInstanceRecord,
  type AcpExecutionEvent,
  type AcpLauncher,
  type AcpProcess,
} from "./index.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/agent.mjs", import.meta.url));
const AT = "2026-12-27T12:00:00.000Z";
const plain = createPlainAcpLauncher();

/** Catches what the process would otherwise report as unhandled: the tests assert that nothing came. */
function trap(): { seen: unknown[]; stop: () => void } {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown): void => void seen.push(reason);
  const onException = (error: unknown): void => void seen.push(error);
  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onException);
  return {
    seen,
    stop: () => {
      process.off("unhandledRejection", onRejection);
      process.off("uncaughtException", onException);
    },
  };
}

/** The real launcher, with the child changed by `patch` (the object the host would hand back). */
const patched = (patch: (child: AcpProcess) => void, started: AcpProcess[] = []): AcpLauncher => ({
  start: (request) => {
    const child = plain.start(request);
    patch(child);
    started.push(child);
    return child;
  },
});
/** A child whose `kill` signals the process and then throws. */
const killThrows = (child: AcpProcess): void => {
  const kill = child.kill.bind(child);
  child.kill = (signal) => {
    kill(signal);
    throw new Error("kill failed");
  };
};
/** A child whose `once` throws for `close` and accepts every other event. */
const closeNotObservable = (child: AcpProcess): void => {
  const once = child.once.bind(child) as (event: string, listener: () => void) => unknown;
  (child as { once: unknown }).once = (event: string, listener: () => void) => {
    if (event === "close") throw new Error("no close");
    return once(event, listener);
  };
};
const settled = (ms = 150): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("round 13", () => {
  let dir: string;
  let logFile: string;
  let exeDir: string;
  let agentPath: string;
  let agentSha: string;

  beforeAll(async () => {
    exeDir = await mkdtemp(join(tmpdir(), "acp-r13-exe-"));
    agentPath = join(exeDir, "agent.mjs");
    await writeFile(agentPath, `#!${process.execPath}\n${await readFile(FIXTURE, "utf8")}`);
    await chmod(agentPath, 0o755);
    agentSha = createHash("sha256").update(await readFile(agentPath)).digest("hex");
  });
  afterAll(async () => {
    await rm(exeDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-r13-"));
    logFile = join(dir, "requests.jsonl");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const spec = (launcher: AcpLauncher, mode = "live") => ({
    launcher,
    executablePath: process.execPath,
    argv: [FIXTURE, mode, logFile, "0"],
    cwd: dir,
    sessionId: "local-session",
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
      roleCeiling: "interactive",
      qualification: [],
      ...rest,
    };
  };
  const probe = (rec: unknown, launcher: AcpLauncher, extra: { withSession?: boolean; timeoutMs?: number; signal?: AbortSignal } = {}) =>
    probeAcpInstance({ selection: { record: rec as AcpAgentInstanceRecord }, launcher, cwd: dir, at: AT, ...extra });
  const prompts = async (): Promise<string[]> =>
    (await readFile(logFile, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: { text: string }[] } })
      .filter((entry) => entry.method === "session/prompt")
      .map((entry) => entry.params?.prompt?.[0]?.text ?? "");

  describe("class 2 (R39): a registration on the child that throws is the child's failure", () => {
    it("R39: a child whose `once` throws for close: open rejects, the child is released, nothing is unhandled", async () => {
      const t = trap();
      const started: AcpProcess[] = [];
      await expect(AcpSession.open(spec(patched(closeNotObservable, started)), {})).rejects.toMatchObject({ code: "ACP_UNAVAILABLE" });
      await settled();
      t.stop();
      expect(t.seen).toEqual([]);
      const child = started[0] as AcpProcess;
      expect(child.signalCode ?? child.exitCode).not.toBeNull();
      expect(child.stdin.destroyed).toBe(true);
    });

    it("R39: the same for the probe", async () => {
      const t = trap();
      const started: AcpProcess[] = [];
      await expect(probe(record(), patched(closeNotObservable, started))).rejects.toMatchObject({ code: "ACP_UNAVAILABLE" });
      await settled();
      t.stop();
      expect(t.seen).toEqual([]);
      const child = started[0] as AcpProcess;
      expect(child.signalCode ?? child.exitCode).not.toBeNull();
    });
  });

  describe("class 2 (R44): a kill that throws changes neither the error nor the cleanup", () => {
    it.each([
      ["set-up timeout", () => record({ mode: "init-hangs" }), { timeoutMs: 400 }, "ACP_SETUP_TIMEOUT"],
      ["frame limit", () => record({ mode: "modes", limits: { maxSessionFrames: 1 } }), { withSession: true }, "ACP_OUTPUT_LIMIT"],
    ] as const)("probe %s ends with its own error, the pipes are destroyed, nothing is uncaught", async (_name, makeRecord, extra, code) => {
      const rec = makeRecord();
      const t = trap();
      const started: AcpProcess[] = [];
      await expect(probe(rec, patched(killThrows, started), extra)).rejects.toMatchObject({ code });
      await settled();
      t.stop();
      expect(t.seen).toEqual([]);
      const child = started[0] as AcpProcess;
      expect([child.stdin.destroyed, child.stdout.destroyed]).toEqual([true, true]);
    });

    it("probe cancellation ends as cancelled", async () => {
      const t = trap();
      const controller = new AbortController();
      const started: AcpProcess[] = [];
      const running = probe(record({ mode: "init-hangs" }), patched(killThrows, started), { signal: controller.signal });
      await settled(600);
      controller.abort();
      await expect(running).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      await settled();
      t.stop();
      expect(t.seen).toEqual([]);
      expect(started[0]?.stdout.destroyed).toBe(true);
    });

    it("the final cleanup of a probe that succeeded: the record is returned, the pipes destroyed", async () => {
      const t = trap();
      const started: AcpProcess[] = [];
      const result = await probe(record(), patched(killThrows, started));
      await settled();
      t.stop();
      expect(result.protocolVersion).toBe(1);
      expect(t.seen).toEqual([]);
      expect([started[0]?.stdin.destroyed, started[0]?.stdout.destroyed]).toEqual([true, true]);
    });

    it("session: close, prompt timeout and cancel with a kill that throws end with their own error", async () => {
      const t = trap();
      const started: AcpProcess[] = [];
      const session = await AcpSession.open(spec(patched(killThrows, started)), { promptTimeoutMs: 300, cancellationGraceMs: 200 });
      await expect(session.prompt({ prompt: "silent" }, () => {})).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_PROMPT_TIMEOUT" });
      await session.close();
      const second = await AcpSession.open(spec(patched(killThrows, started)), { cancellationGraceMs: 200 });
      const controller = new AbortController();
      const turn = second.prompt({ prompt: "silent", signal: controller.signal }, () => {});
      await settled(300);
      controller.abort();
      await expect(turn).resolves.toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
      await second.close();
      await settled();
      t.stop();
      expect(t.seen).toEqual([]);
      expect(started.map((child) => child.stdout.destroyed)).toEqual([true, true]);
    });
  });

  describe("class 1 (R40): prompt() reads the turn once and subscribes before it looks", () => {
    const open = (): Promise<AcpSession> => AcpSession.open(spec(plain), {});

    it("R40: a prompt getter that aborts the input signal: nothing is sent, the turn ends cancelled", async () => {
      const session = await open();
      const controller = new AbortController();
      const events: AcpExecutionEvent[] = [];
      const turn = { signal: controller.signal } as { prompt: string; signal: AbortSignal };
      Object.defineProperty(turn, "prompt", { get: () => (controller.abort(), "hello"), enumerable: true });
      await expect(session.prompt(turn, (event) => events.push(event))).resolves.toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
      expect(events.map((event) => event.type)).toEqual(["adapter:failed"]);
      expect(await prompts()).toEqual([]);
      expect(session.isClosed).toBe(false);
      await session.close();
    });

    it("R40: the value that was size-checked is the value that is sent, and every field is read once", async () => {
      const session = await open();
      const reads = { prompt: 0, correlationId: 0, signal: 0 };
      const controller = new AbortController();
      const turn = {};
      Object.defineProperty(turn, "prompt", { enumerable: true, get: () => (++reads.prompt === 1 ? "checked text" : "x".repeat(3 * 1024 * 1024)) });
      Object.defineProperty(turn, "correlationId", { enumerable: true, get: () => (reads.correlationId++, "c1") });
      Object.defineProperty(turn, "signal", { enumerable: true, get: () => (reads.signal++, controller.signal) });
      await session.prompt(turn as { prompt: string }, () => {});
      expect(reads).toEqual({ prompt: 1, correlationId: 1, signal: 1 });
      expect(await prompts()).toEqual(["checked text"]);
      await session.close();
    });

    it("R40: a replaced input.signal changes nothing: the listener leaves the original, which cannot cancel a later turn", async () => {
      const session = await open();
      const original = new AbortController();
      const replacement = new AbortController();
      const turn: { prompt: string; signal: AbortSignal } = { prompt: "first", signal: original.signal };
      const first = session.prompt(turn, (event) => {
        if (event.type === "adapter:started") turn.signal = replacement.signal;
      });
      await first;
      expect(getEventListeners(original.signal, "abort")).toHaveLength(0);
      expect(getEventListeners(replacement.signal, "abort")).toHaveLength(0);
      const later = await session.prompt({ prompt: "second" }, () => {
        original.abort();
      });
      expect(later).toMatchObject({ type: "adapter:completed" });
      await session.close();
    });
  });

  describe("class 1 (R41): the probe subscribes to the signal before the record is parsed", () => {
    it("R41: a record getter that aborts the signal while a bound-file read would stall: cancelled, not a set-up timeout", async () => {
      const big = join(dir, "big.bin");
      const handle = await open(big, "w");
      await handle.truncate(4 * 1024 ** 3);
      await handle.close();
      const controller = new AbortController();
      const rec = record({ boundFiles: [{ path: big, sha256: "0".repeat(64) }] });
      Object.defineProperty(rec, "version", { enumerable: true, get: () => (controller.abort(), "1") });
      let starts = 0;
      const launcher: AcpLauncher = { start: (request) => (starts++, plain.start(request)) };
      await expect(probe(rec, launcher, { timeoutMs: 300, signal: controller.signal })).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      expect(starts).toBe(0);
    });
  });

  describe("class 1 (R42): verifyAcpInstance reads its request once and returns the role it checked", () => {
    it("R42: a role changed while the files are hashed is not the role of the result", async () => {
      const rec = record({ roleCeiling: "interactive" });
      const request = { record: rec, expectedDigest: acpInstanceDigest(rec), role: "interactive" as "interactive" | "implementer" };
      const verifying = verifyAcpInstance(request);
      request.role = "implementer"; // the function is suspended at its first await: the checks are behind it
      await expect(verifying).resolves.toMatchObject({ role: "interactive" });
    });

    it("R42: record, expected digest and role are each read exactly once", async () => {
      const rec = record();
      const reads = { record: 0, expectedDigest: 0, role: 0 };
      const request = {};
      Object.defineProperty(request, "record", { enumerable: true, get: () => (reads.record++, rec) });
      Object.defineProperty(request, "expectedDigest", { enumerable: true, get: () => (reads.expectedDigest++, acpInstanceDigest(rec)) });
      Object.defineProperty(request, "role", { enumerable: true, get: () => (reads.role++, "interactive") });
      await verifyAcpInstance(request as Parameters<typeof verifyAcpInstance>[0]);
      expect(reads).toEqual({ record: 1, expectedDigest: 1, role: 1 });
    });
  });

  describe("class 3 (R43): no resolution event reports an outcome that is not the one sent", () => {
    const answeredAndCancelled = async (role: "interactive" | "reviewer"): Promise<{ events: AcpExecutionEvent[]; reply: unknown }> => {
      const session = await AcpSession.open(spec(plain), { role });
      const events: AcpExecutionEvent[] = [];
      await session.prompt({ prompt: "permission" }, (event) => {
        events.push(event);
        if (event.type === "adapter:interaction_required") {
          session.respondPermission(event.interactionId, "allow"); // the answer is out of the broker ...
          session.cancel(); // ... and the turn is cancelled in the same callback
        }
        if (role === "reviewer" && event.type === "adapter:started") session.cancel();
      });
      const reply = (await readFile(logFile, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id?: unknown; result?: unknown; method?: string })
        .find((entry) => entry.method === undefined && entry.id === "permission");
      await session.close();
      return { events, reply: (reply?.result as { outcome?: unknown } | undefined)?.outcome };
    };

    it("R43: the allow that is overtaken by a cancel is reported as cancelled, and cancelled is what the agent gets", async () => {
      const { events, reply } = await answeredAndCancelled("interactive");
      const resolved = events.filter((event) => event.type === "adapter:interaction_resolved");
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({ answer: "cancelled" });
      expect(reply).toEqual({ outcome: "cancelled" });
      expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
    });

    it("R43: a reviewer's refusal overtaken by a cancel is reported as cancelled (still an auto-deny)", async () => {
      const { events, reply } = await answeredAndCancelled("reviewer");
      const resolved = events.filter((event) => event.type === "adapter:interaction_resolved");
      for (const event of resolved) expect(event).toMatchObject({ answer: "cancelled", resolvedBy: "auto-deny" });
      expect((reply as { outcome?: string } | undefined)?.outcome ?? "cancelled").toBe("cancelled");
    });
  });

  describe("class 4 (R45): one mapping of a caught error to an ACP code, in the probe and in the session", () => {
    it("R45: a valid initialize answer above the frame cap is ACP_OUTPUT_LIMIT from the probe", async () => {
      await expect(probe(record({ mode: "big-init" }), plain)).rejects.toMatchObject({ code: "ACP_OUTPUT_LIMIT" });
    });

    it("R45: and from the session (same frame cap)", async () => {
      await expect(AcpSession.open(spec(plain, "big-init"), {})).rejects.toMatchObject({ code: "ACP_OUTPUT_LIMIT" });
    });
  });

  describe("class 3 (R43) at the broker: the final check runs before the event and its outcome is the event's answer", () => {
    const request = {
      sessionId: "s",
      toolCall: { toolCallId: "t", title: "Write" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    } as const;

    it.each(["interactive", "reviewer"] as const)("%s: a final check that answers cancelled is what is returned and what is reported", async (role) => {
      const broker = new AcpPermissionBroker({ role, sessionId: "s", timeoutMs: 10_000 });
      const events: { type: string; answer?: string }[] = [];
      const decided = await broker.decide(request as never, undefined, (event) => {
        events.push(event as never);
        if (event.type === "adapter:interaction_required") broker.respond(event.interactionId, "allow");
      }, () => ({ outcome: { outcome: "cancelled" as const } }));
      expect(decided.outcome).toEqual({ outcome: "cancelled" });
      expect((decided.resolved as { answer?: string } | undefined)?.answer).toBe("cancelled");
      expect(events.some((event) => event.type === "adapter:interaction_resolved")).toBe(false); // the session emits it, after the hand-off
    });

    it("interactive: without an override the answer is the chosen option, in the event and in the return", async () => {
      const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "s", timeoutMs: 10_000 });
      const decided = await broker.decide(request as never, undefined, (event) => {
        if (event.type === "adapter:interaction_required") broker.respond(event.interactionId, "allow");
      });
      expect(decided.outcome).toEqual({ outcome: "selected", optionId: "allow" });
      expect((decided.resolved as { answer?: string } | undefined)?.answer).toBe("allow");
    });
  });

  describe("class 4 (R45): the shared mapping table", () => {
    it("set-up: wire failures, authentication, malformed-request answers, other protocol errors, and what is no protocol error", () => {
      expect(setupFailure(new MessageTooLargeError(10), "ACP_UNAVAILABLE").code).toBe("ACP_OUTPUT_LIMIT");
      expect(setupFailure(new RequestError(-32000, "auth"), "ACP_UNAVAILABLE").code).toBe("ACP_AUTH_REQUIRED");
      for (const code of [-32600, -32601, -32602]) expect(setupFailure(new RequestError(code, "x"), "ACP_UNAVAILABLE").code).toBe("ACP_INCOMPATIBLE");
      expect(setupFailure(new RequestError(-32603, "x"), "ACP_INCOMPATIBLE").code).toBe("ACP_UNAVAILABLE");
      expect(setupFailure(new Error("stream"), "ACP_UNAVAILABLE").code).toBe("ACP_UNAVAILABLE");
      expect(setupFailure(new Error("shape"), "ACP_INCOMPATIBLE").code).toBe("ACP_INCOMPATIBLE");
    });

    it("prompt: wire failures, authentication, a lost session, anything else", () => {
      expect(promptFailure(new MessageTooLargeError(10)).code).toBe("ACP_OUTPUT_LIMIT");
      expect(promptFailure(new RequestError(-32000, "auth")).code).toBe("ACP_AUTH_REQUIRED");
      expect(promptFailure(new RequestError(-32002, "gone")).code).toBe("ACP_SESSION_LOST");
      expect(promptFailure(new Error("x")).code).toBe("ACP_PROMPT_FAILED");
    });
  });

  describe("class 1: the mapper reads the host's context once", () => {
    it("every field of the context is read once, however many events follow", () => {
      const reads = { sessionId: 0, correlationId: 0 };
      const context = {};
      Object.defineProperty(context, "sessionId", { enumerable: true, get: () => (reads.sessionId++, "local") });
      Object.defineProperty(context, "correlationId", { enumerable: true, get: () => (reads.correlationId++, "corr") });
      const mapper = new AcpUpdateMapper(context as { sessionId: string });
      mapper.started(false);
      mapper.failed("ACP_PROMPT_FAILED");
      mapper.complete("end_turn", Date.now());
      expect(reads).toEqual({ sessionId: 1, correlationId: 1 });
    });
  });
});
