import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LIMITS, FrameChecker } from "./launcher.js";
import {
  AcpError,
  AcpSession,
  StderrTail,
  createPlainAcpLauncher,
  type AcpExecutionEvent,
  type AcpLauncher,
  type AcpSessionOptions,
} from "./index.js";

const FIXTURE = fileURLToPath(
  new URL("./__fixtures__/agent.mjs", import.meta.url),
);

interface Logged {
  method?: string;
  params?: Record<string, unknown>;
}

describe("ACP v1 client session against the fixture agent", () => {
  let dir: string;
  let logFile: string;
  let sessions: AcpSession[];
  const launcher = createPlainAcpLauncher();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-session-test-"));
    logFile = join(dir, "requests.jsonl");
    sessions = [];
  });

  afterEach(async () => {
    await Promise.all(sessions.map((session) => session.close()));
    await rm(dir, { recursive: true, force: true });
  });

  const spec = (
    mode = "live",
    delayMs = 0,
    withLauncher: AcpLauncher = launcher,
  ) => ({
    launcher: withLauncher,
    executablePath: process.execPath,
    argv: [FIXTURE, mode, logFile, String(delayMs)],
    cwd: dir,
    sessionId: "local-session",
  });

  async function open(
    mode = "live",
    options: AcpSessionOptions = {},
    delayMs = 0,
  ): Promise<AcpSession> {
    const session = await AcpSession.open(spec(mode, delayMs), options);
    sessions.push(session);
    return session;
  }

  const requests = async (): Promise<Logged[]> =>
    (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Logged);
  const methods = async (): Promise<(string | undefined)[]> =>
    (await requests()).map((request) => request.method);
  const promptsReceived = async (): Promise<number> =>
    (await methods()).filter((method) => method === "session/prompt").length;
  const types = (events: AcpExecutionEvent[]): string[] =>
    events.map((event) => event.type);

  it("runs a normal turn and a follow-up on the same live session, keeping the agent session id private", async () => {
    const session = await open();
    const first: AcpExecutionEvent[] = [];
    const second: AcpExecutionEvent[] = [];
    await session.prompt(
      { prompt: "first", correlationId: "turn-one" },
      (event) => first.push(event),
    );
    expect(types(first)).toEqual([
      "adapter:started",
      "adapter:stream_delta",
      "adapter:stream_delta",
      "adapter:message",
      "adapter:completed",
    ]);
    expect(first[0]).toMatchObject({
      providerId: "acp",
      sessionId: "local-session",
      isResume: false,
      correlationId: "turn-one",
    });
    expect(first.at(-1)).toMatchObject({
      type: "adapter:completed",
      result: "first:ok",
      stopReason: "end_turn",
    });
    await session.prompt({ prompt: "follow" }, (event) => second.push(event));
    expect(second[0]).toMatchObject({
      type: "adapter:started",
      isResume: true,
    });
    expect(second.at(-1)).toMatchObject({
      type: "adapter:completed",
      result: "first:ok",
      stopReason: "end_turn",
    });
    expect(JSON.stringify([first, second])).not.toContain("PRIVATE-NATIVE-ID");
    expect(await methods()).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "session/prompt",
    ]);
  });

  it("drops other sessions, thoughts and usage updates", async () => {
    const session = await open();
    const events: AcpExecutionEvent[] = [];
    await session.prompt({ prompt: "plain" }, (event) => events.push(event));
    const text = JSON.stringify(events);
    expect(text).not.toContain("wrong-session");
    expect(text).not.toContain("private-thought");
    expect(types(events)).not.toContain("adapter:progress");
  });

  it.each(["max_tokens", "max_turn_requests", "refusal"])(
    "reports the stop reason %s on a completed turn",
    async (stopReason) => {
      const session = await open();
      await expect(
        session.prompt({ prompt: stopReason }, () => {}),
      ).resolves.toMatchObject({
        type: "adapter:completed",
        stopReason,
      });
    },
  );

  it("maps plan, tool call and tool result updates onto the existing events", async () => {
    const session = await open();
    const events: AcpExecutionEvent[] = [];
    await session.prompt({ prompt: "tools" }, (event) => events.push(event));
    expect(types(events)).toEqual([
      "adapter:started",
      "adapter:progress",
      "adapter:tool_call",
      "adapter:progress",
      "adapter:tool_result",
      "adapter:tool_call",
      "adapter:tool_result",
      "adapter:stream_delta",
      "adapter:message",
      "adapter:completed",
    ]);
    expect(events[1]).toMatchObject({ phase: "plan", current: 1, total: 2 });
    expect(events[2]).toMatchObject({
      toolName: "read_file",
      toolCallId: "call-1",
      input: { path: "src/a.ts" },
    });
    expect(events[4]).toMatchObject({
      toolName: "read_file",
      output: "file body",
      isError: false,
    });
    expect(events[6]).toMatchObject({
      toolName: "Run tests",
      output: '{"exit":1}',
      isError: true,
    });
  });

  describe("turn model: only a stop reason ends a turn", () => {
    it("does not complete a turn that was acknowledged first and ends later", async () => {
      const session = await open();
      let settled = false;
      let settledAtAck: boolean | undefined;
      const events: AcpExecutionEvent[] = [];
      const running = session.prompt({ prompt: "ack-late" }, (event) => {
        events.push(event);
        if (event.type === "adapter:stream_delta" && event.content === "ack ")
          settledAtAck = settled;
      });
      void running.then(() => {
        settled = true;
      });
      const terminal = await running;
      expect(settledAtAck).toBe(false);
      expect(types(events)).toEqual([
        "adapter:started",
        "adapter:progress",
        "adapter:stream_delta",
        "adapter:stream_delta",
        "adapter:message",
        "adapter:completed",
      ]);
      expect(terminal).toMatchObject({
        type: "adapter:completed",
        result: "ack done",
        stopReason: "end_turn",
      });
    });

    it("fails, and does not complete, a prompt response that carries no stop reason", async () => {
      const session = await open();
      const events: AcpExecutionEvent[] = [];
      await expect(
        session.prompt({ prompt: "ack-no-stop" }, (event) =>
          events.push(event),
        ),
      ).resolves.toMatchObject({
        type: "adapter:failed",
        code: "ACP_PROMPT_FAILED",
      });
      expect(types(events)).not.toContain("adapter:completed");
      expect(session.isClosed).toBe(true);
    });

    it("fails on a stop reason that version 1 does not define", async () => {
      const session = await open();
      await expect(
        session.prompt({ prompt: "invalid-stop" }, () => {}),
      ).resolves.toMatchObject({
        type: "adapter:failed",
        code: "ACP_PROMPT_FAILED",
      });
    });
  });

  it("relays cancellation, ends the turn as cancelled and keeps a cooperative session", async () => {
    const session = await open();
    const controller = new AbortController();
    const events: AcpExecutionEvent[] = [];
    const running = session.prompt(
      { prompt: "wait", signal: controller.signal },
      (event) => {
        events.push(event);
        if (event.type === "adapter:stream_delta") controller.abort();
      },
    );
    await expect(
      session.prompt({ prompt: "must-not-send" }, () => {}),
    ).resolves.toMatchObject({ code: "ACP_SESSION_BUSY" });
    await expect(running).resolves.toMatchObject({
      type: "adapter:failed",
      code: "EXECUTION_CANCELLED",
    });
    expect(types(events)).toEqual([
      "adapter:started",
      "adapter:stream_delta",
      "adapter:failed",
    ]);
    await expect(
      session.prompt({ prompt: "follow" }, () => {}),
    ).resolves.toMatchObject({ type: "adapter:completed" });
    expect(await methods()).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "session/cancel",
      "session/prompt",
    ]);
  });

  it("kills an agent that ignores cancel and refuses a follow-up on the lost session", async () => {
    const session = await open("ignore-cancel", { cancellationGraceMs: 300 });
    const running = session.prompt({ prompt: "wait" }, () => {});
    await vi_waitForPrompt();
    session.cancel();
    await expect(running).resolves.toMatchObject({
      type: "adapter:failed",
      code: "EXECUTION_CANCELLED",
    });
    await expect(
      session.prompt({ prompt: "follow" }, () => {}),
    ).resolves.toMatchObject({ code: "ACP_SESSION_LOST" });
    expect(await promptsReceived()).toBe(1);
  });

  async function vi_waitForPrompt(): Promise<void> {
    const { vi } = await import("vitest");
    await vi.waitFor(async () => {
      expect(await promptsReceived()).toBe(1);
    });
  }

  it.each(["cancel-exits", "cancel-errors"])("R4: a cancel asked for first stays EXECUTION_CANCELLED when the agent then fails (%s)", async (mode) => {
    const session = await open(mode, { cancellationGraceMs: 2_000 });
    const running = session.prompt({ prompt: "wait" }, () => {});
    await vi_waitForPrompt();
    session.cancel();
    await expect(running).resolves.toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
  });

  it.each(["cancel-exits", "cancel-errors"])("R4: a prompt timeout stays ACP_PROMPT_TIMEOUT when the agent then fails (%s)", async (mode) => {
    const session = await open(mode, { promptTimeoutMs: 300, cancellationGraceMs: 2_000 });
    await expect(session.prompt({ prompt: "wait" }, () => {})).resolves.toMatchObject({ type: "adapter:failed", code: "ACP_PROMPT_TIMEOUT" });
  });

  it("closes a turn that outlives its prompt timeout, with a timeout code", async () => {
    const session = await open("live", {
      promptTimeoutMs: 300,
      cancellationGraceMs: 200,
    });
    await expect(
      session.prompt({ prompt: "silent" }, () => {}),
    ).resolves.toMatchObject({
      type: "adapter:failed",
      code: "ACP_PROMPT_TIMEOUT",
    });
    expect(session.isClosed).toBe(true);
  });

  describe("round 8: nothing goes out after a cancel or an abort", () => {
    it("R19: an allow given just before a cancel is not sent; the agent gets `cancelled`", async () => {
      const session = await open("live", { role: "interactive" });
      const terminal = await session.prompt({ prompt: "permission" }, (event) => {
        if (event.type === "adapter:interaction_required") {
          // The host answers and cancels in the same callback: the answer is already out of the broker.
          expect(session.respondPermission(event.interactionId, "allow")).toBe(true);
          session.cancel();
        }
      });
      expect(terminal).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
      const reply = (await requests()).find((request) => request.method === undefined && (request as { id?: unknown }).id === "permission") as
        | { result?: { outcome?: { outcome?: string; optionId?: string } } }
        | undefined;
      expect(reply?.result?.outcome).toEqual({ outcome: "cancelled" });
    });

    it("R19: an allow given just before the session is closed is not sent either", async () => {
      const session = await open("live", { role: "interactive" });
      const terminal = await session.prompt({ prompt: "permission" }, (event) => {
        if (event.type === "adapter:interaction_required") {
          session.respondPermission(event.interactionId, "allow");
          void session.close();
        }
      });
      expect(terminal.type).toBe("adapter:failed");
      const reply = (await requests()).find((request) => request.method === undefined && (request as { id?: unknown }).id === "permission") as
        | { result?: { outcome?: { outcome?: string } } }
        | undefined;
      expect(reply?.result?.outcome?.outcome ?? "cancelled").toBe("cancelled");
    });

    /** A launcher that starts the real process and aborts `controller` before it returns, as a host launcher may. */
    const abortingLauncher = (controller: AbortController): AcpLauncher => ({
      start: (request) => {
        const child = launcher.start(request);
        controller.abort();
        return child;
      },
    });

    it("R20: a lifetime signal aborted while the launcher starts ends the session at once and sends nothing", async () => {
      const controller = new AbortController();
      await expect(AcpSession.open(spec("live", 0, abortingLauncher(controller)), { signal: controller.signal })).rejects.toBeInstanceOf(AcpError);
      expect(await readFile(logFile, "utf8").catch(() => "")).not.toContain("initialize");
    });

    it("R20: a set-up signal aborted while the launcher starts ends the opening as cancelled, without waiting for the set-up timeout", async () => {
      const controller = new AbortController();
      const started = Date.now();
      await expect(AcpSession.open(spec("live", 0, abortingLauncher(controller)), { setupSignal: controller.signal, setupTimeoutMs: 30_000 })).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await readFile(logFile, "utf8").catch(() => "")).not.toContain("initialize");
    });

    it("class 1: a set-up signal aborted after initialize sends no session/new", async () => {
      const controller = new AbortController();
      const session = AcpSession.open(spec("slow", 300), { setupSignal: controller.signal });
      await vi.waitFor(async () => expect(await methods()).toContain("initialize"), { timeout: 10_000 });
      controller.abort();
      await expect(session).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      expect(await methods()).not.toContain("session/new");
    });
  });

  describe("permission policy", () => {
    it("reviewer refuses a permission request with the reject_once option when it is offered", async () => {
      const session = await open("live", { role: "reviewer" });
      const events: AcpExecutionEvent[] = [];
      const terminal = await session.prompt({ prompt: "permission" }, (event) =>
        events.push(event),
      );
      expect(terminal).toMatchObject({
        type: "adapter:completed",
        result: '{"permission":"selected:reject"}',
      });
      expect(types(events)).toContain("adapter:interaction_resolved");
      expect(types(events)).not.toContain("adapter:interaction_required");
      expect(
        events.find((event) => event.type === "adapter:interaction_resolved"),
      ).toMatchObject({ resolvedBy: "auto-deny" });
    });

    it("reviewer answers cancelled when no reject_once option is offered", async () => {
      const session = await open("live", { role: "reviewer" });
      await expect(
        session.prompt({ prompt: "permission-allow-only" }, () => {}),
      ).resolves.toMatchObject({ result: '{"permission":"cancelled"}' });
    });

    it("the default role is reviewer", async () => {
      const session = await open();
      expect(session.role).toBe("reviewer");
      await expect(
        session.prompt({ prompt: "permission" }, () => {}),
      ).resolves.toMatchObject({ result: '{"permission":"selected:reject"}' });
    });

    it("interactive surfaces the request with its option list and answers from the host", async () => {
      const session = await open("live", { role: "interactive" });
      const events: AcpExecutionEvent[] = [];
      const terminal = await session.prompt(
        { prompt: "permission" },
        (event) => {
          events.push(event);
          if (event.type === "adapter:interaction_required") {
            expect(
              session.respondPermission(event.interactionId, "allow"),
            ).toBe(true);
          }
        },
      );
      const required = events.find(
        (event) => event.type === "adapter:interaction_required",
      );
      expect(required).toMatchObject({
        kind: "permission",
        providerId: "acp",
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "reject", name: "Reject once", kind: "reject_once" },
        ],
      });
      expect(
        events.find((event) => event.type === "adapter:interaction_resolved"),
      ).toMatchObject({ answer: "allow", resolvedBy: "caller" });
      expect(terminal).toMatchObject({
        result: '{"permission":"selected:allow"}',
      });
      expect(session.respondPermission("unknown-id", "allow")).toBe(false);
    });

    it.each([
      ["an answer that names no offered option", "banana", "selected:reject"],
      ["a generic no", "no", "selected:reject"],
      [
        "a generic yes, taken as the first single-use allow",
        "yes",
        "selected:allow",
      ],
    ])("interactive treats %s correctly", async (_name, answer, expected) => {
      const session = await open("live", { role: "interactive" });
      const terminal = await session.prompt(
        { prompt: "permission" },
        (event) => {
          if (event.type === "adapter:interaction_required")
            session.respondPermission(event.interactionId, answer);
        },
      );
      expect(terminal).toMatchObject({
        result: `{"permission":"${expected}"}`,
      });
    });

    it("interactive refuses when nobody answers in time", async () => {
      const session = await open("live", {
        role: "interactive",
        permissionTimeoutMs: 200,
      });
      const events: AcpExecutionEvent[] = [];
      const terminal = await session.prompt({ prompt: "permission" }, (event) =>
        events.push(event),
      );
      expect(terminal).toMatchObject({
        result: '{"permission":"selected:reject"}',
      });
      expect(
        events.find((event) => event.type === "adapter:interaction_resolved"),
      ).toMatchObject({ resolvedBy: "timeout-fallback" });
    });
  });

  it("refuses every file, terminal, unknown and elicitation callback", async () => {
    const session = await open();
    await expect(
      session.prompt({ prompt: "callbacks" }, () => {}),
    ).resolves.toMatchObject({
      type: "adapter:completed",
      result:
        '{"read":-32601,"write":-32601,"terminal":-32601,"unknown":-32601}',
    });
  });

  describe("limits and broken agents invalidate the live session", () => {
    it("fails on a malformed frame", async () => {
      const session = await open();
      const terminal = await session.prompt({ prompt: "malformed" }, () => {});
      expect(terminal).toMatchObject({
        type: "adapter:failed",
        code: "ACP_FRAME_INVALID",
      });
      expect(session.isClosed).toBe(true);
      await expect(
        session.prompt({ prompt: "follow" }, () => {}),
      ).resolves.toMatchObject({ code: "ACP_SESSION_LOST" });
    });

    it("S6: a response with a string id ends the session as ACP_FRAME_INVALID and nothing reaches the console", async () => {
      const printed = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await expect(open("string-id")).rejects.toMatchObject({ code: "ACP_FRAME_INVALID" });
        expect(printed).not.toHaveBeenCalled();
      } finally {
        printed.mockRestore();
      }
    });

    it("fails on a frame over the frame limit", async () => {
      const session = await open("live", { limits: { maxFrameBytes: 16_384 } });
      await expect(
        session.prompt({ prompt: "oversize-frame" }, () => {}),
      ).resolves.toMatchObject({
        type: "adapter:failed",
        code: "ACP_OUTPUT_LIMIT",
      });
      expect(session.isClosed).toBe(true);
    });

    it("fails on assistant output over the turn limit", async () => {
      const session = await open("live", {
        limits: { maxTurnTextBytes: 6_000 },
      });
      await expect(
        session.prompt({ prompt: "oversize" }, () => {}),
      ).resolves.toMatchObject({
        type: "adapter:failed",
        code: "ACP_OUTPUT_LIMIT",
      });
      expect(session.isClosed).toBe(true);
    });

    it("fails on a prompt over the input limit without sending it", async () => {
      const session = await open("live", { limits: { maxPromptBytes: 10 } });
      await expect(
        session.prompt({ prompt: "x".repeat(11) }, () => {}),
      ).resolves.toMatchObject({ code: "ACP_PROMPT_INVALID" });
      expect(await promptsReceived()).toBe(0);
    });

    it("reports a process that exits mid-turn as a lost session", async () => {
      const session = await open();
      await expect(
        session.prompt({ prompt: "die" }, () => {}),
      ).resolves.toMatchObject({
        type: "adapter:failed",
        code: "ACP_SESSION_LOST",
      });
      expect(session.isClosed).toBe(true);
    });

    it("never sends a prompt again after the process is lost", async () => {
      const session = await open();
      await session.prompt({ prompt: "die" }, () => {});
      const events: AcpExecutionEvent[] = [];
      await expect(
        session.prompt({ prompt: "again" }, (event) => events.push(event)),
      ).resolves.toMatchObject({ code: "ACP_SESSION_LOST" });
      await expect(
        session.prompt({ prompt: "and again" }, () => {}),
      ).resolves.toMatchObject({ code: "ACP_SESSION_LOST" });
      expect(types(events)).toEqual(["adapter:failed"]);
      expect(await promptsReceived()).toBe(1);
    });
  });

  describe("review fixes of packet 1", () => {
    it("drops every event of a turn after its terminal event, and refuses a late answer (M1)", async () => {
      const session = await open("live", { role: "interactive" });
      const events: AcpExecutionEvent[] = [];
      const terminal = await session.prompt({ prompt: "permission-end" }, (event) => events.push(event));
      const request = events.find((event) => event.type === "adapter:interaction_required");
      expect(request).toBeDefined();
      // sleep-ok: proves an absence: a late event from the real agent process would arrive within this time
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(events.at(-1)).toBe(terminal);
      expect(events.filter((event) => event.type === "adapter:interaction_resolved")).toHaveLength(0);
      const id = (request as { interactionId: string }).interactionId;
      expect(session.respondPermission(id, "allow")).toBe(false);
    });

    it("delivers the answer of an agent that replies and then exits (L1)", async () => {
      const session = await open();
      await expect(session.prompt({ prompt: "reply-exit" }, () => {})).resolves.toMatchObject({
        type: "adapter:completed",
        result: "bye",
      });
    });

    it("refuses a limit override that is zero, negative, fractional or NaN, and keeps the default for undefined (L5)", async () => {
      for (const bad of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
        await expect(open("live", { limits: { maxFrameBytes: bad } })).rejects.toMatchObject({ code: "ACP_OPTION_INVALID" });
      }
      const session = await open("live", { limits: { maxFrameBytes: undefined } });
      await expect(session.prompt({ prompt: "x" }, () => {})).resolves.toMatchObject({ type: "adapter:completed" });
      expect(DEFAULT_LIMITS.maxPromptBytes).toBe(1024 * 1024);
    });

    it("yields a failed event for a prompt that is not a string (L7)", async () => {
      const session = await open();
      await expect(session.prompt({ prompt: 42 as never }, () => {})).resolves.toMatchObject({
        type: "adapter:failed",
        code: "ACP_PROMPT_INVALID",
      });
      expect(session.isClosed).toBe(false);
    });

    it("refuses a working directory that is not absolute, before any process starts (L11)", async () => {
      await expect(AcpSession.open({ ...spec(), cwd: "relative/dir" })).rejects.toMatchObject({ code: "ACP_CWD_REQUIRED" });
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });

    it("kills the process when the connection cannot be set up (L9)", async () => {
      const killed: string[] = [];
      const broken: AcpLauncher = {
        start: (request) => {
          const child = launcher.start(request);
          // A stdout that is not a stream makes the wiring throw after the start.
          Object.defineProperty(child, "stdout", { value: undefined });
          const kill = child.kill.bind(child);
          child.kill = (signal) => {
            killed.push(String(signal));
            return kill(signal);
          };
          return child;
        },
      };
      await expect(AcpSession.open(spec("live", 0, broken))).rejects.toBeDefined();
      expect(killed).toContain("SIGKILL");
    });

    it("round 10: the child has its error listener before any later set-up statement can throw (a spawn error is not an unhandled event)", async () => {
      const listeners: number[] = [];
      const broken: AcpLauncher = {
        start: (request) => {
          // A directory that does not exist: the spawn error is emitted on the next tick.
          const child = launcher.start({ ...request, cwd: join(dir, "no-such-dir") });
          const once = child.once.bind(child);
          // The first set-up statement after the `close` promise throws.
          child.once = ((event: "close" | "exit", listener: () => void) => {
            if (event === "exit") throw new Error("set-up failed");
            return once(event, listener);
          }) as typeof child.once;
          const kill = child.kill.bind(child);
          child.kill = (signal) => {
            listeners.push((child as unknown as { listenerCount(event: string): number }).listenerCount("error"));
            return kill(signal);
          };
          return child;
        },
      };
      await expect(AcpSession.open(spec("live", 0, broken))).rejects.toBeDefined();
      expect(listeners.length).toBeGreaterThan(0);
      expect(listeners.every((count) => count > 0)).toBe(true);
    });

    it("reports a missing executable as unavailable (test gap)", async () => {
      await expect(
        AcpSession.open({ ...spec(), executablePath: join(dir, "no-such-agent") }),
      ).rejects.toMatchObject({ code: "ACP_UNAVAILABLE" });
    });

    it("ends the session on the session-wide byte limit (test gap)", async () => {
      const session = await open("live", { limits: { maxSessionWireBytes: 600 } });
      const first = await session.prompt({ prompt: "one" }, () => {});
      const second = first.type === "adapter:failed" ? first : await session.prompt({ prompt: "two" }, () => {});
      expect(second).toMatchObject({ type: "adapter:failed", code: "ACP_OUTPUT_LIMIT" });
      expect(session.isClosed).toBe(true);
    });

    it("ends the session on the session-wide frame limit (test gap)", async () => {
      const session = await open("live", { limits: { maxSessionFrames: 4 } });
      const terminal = await session.prompt({ prompt: "one" }, () => {});
      expect(terminal).toMatchObject({ type: "adapter:failed", code: "ACP_OUTPUT_LIMIT" });
      expect(session.isClosed).toBe(true);
    });

    it("unrefs the idle timer so an idle session does not keep the host alive (M3)", async () => {
      const timers: { delay: unknown; timer: NodeJS.Timeout }[] = [];
      const real = globalThis.setTimeout;
      const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, delay?: number, ...rest: unknown[]) => {
        const timer = (real as (...args: unknown[]) => NodeJS.Timeout)(fn, delay, ...rest);
        timers.push({ delay, timer });
        return timer;
      }) as never);
      try {
        await open("live", { sessionTtlMs: 777_777 });
      } finally {
        spy.mockRestore();
      }
      const idle = timers.filter((entry) => entry.delay === 777_777);
      expect(idle.length).toBeGreaterThan(0);
      for (const entry of idle) expect(entry.timer.hasRef()).toBe(false);
    });
  });

  describe("session mode (ACP v1 session/set_mode)", () => {
    it("sets an offered mode right after session/new and before any prompt", async () => {
      const session = await open("modes", { sessionMode: "approve" });
      await session.prompt({ prompt: "hi" }, () => {});
      const log = await requests();
      expect(log.map((entry) => entry.method)).toEqual(["initialize", "session/new", "session/set_mode", "session/prompt"]);
      expect(log[2]?.params).toEqual({ sessionId: "PRIVATE-NATIVE-ID", modeId: "approve" });
    });

    it("sends no set_mode request when the record names no mode", async () => {
      await open("modes");
      expect(await methods()).toEqual(["initialize", "session/new"]);
    });

    it("ends set-up with ACP_MODE_UNAVAILABLE when the mode is not offered, without any prompt or set_mode", async () => {
      await expect(open("modes", { sessionMode: "plan" })).rejects.toMatchObject({ code: "ACP_MODE_UNAVAILABLE" });
      await expect(open("live", { sessionMode: "auto" })).rejects.toMatchObject({ code: "ACP_MODE_UNAVAILABLE" });
      expect((await methods()).filter((method) => method === "session/set_mode" || method === "session/prompt")).toEqual([]);
    });

    it("ends set-up with ACP_MODE_UNAVAILABLE when the agent refuses the mode", async () => {
      await expect(open("modes-refuse", { sessionMode: "approve" })).rejects.toMatchObject({ code: "ACP_MODE_UNAVAILABLE" });
      const log = await methods();
      expect(log).toContain("session/set_mode");
      expect(log).not.toContain("session/prompt");
    });
  });

  describe("config options after session/new", () => {
    const setCalls = async () => (await requests()).filter((entry) => entry.method === "session/set_config_option").map((entry) => entry.params);

    it("sets offered options in id order, a flat select and a grouped select, before any prompt", async () => {
      const session = await open("config", { configOptions: { model: "b", effort: "y" } });
      await session.prompt({ prompt: "hi" }, () => {});
      expect(await methods()).toEqual(["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt"]);
      expect(await setCalls()).toEqual([
        { sessionId: "PRIVATE-NATIVE-ID", configId: "effort", value: "y" },
        { sessionId: "PRIVATE-NATIVE-ID", configId: "model", value: "b" },
      ]);
    });

    it("sets the session mode first, then the options", async () => {
      await open("config-modes", { sessionMode: "approve", configOptions: { model: "b" } });
      expect(await methods()).toEqual(["initialize", "session/new", "session/set_mode", "session/set_config_option"]);
    });

    it.each([
      ["an option the agent does not offer", { colour: "red" }],
      ["a value the option does not offer", { model: "zzz" }],
      ["a boolean for a select option", { model: true }],
      ["a string for an option that is not offered as select", { colour: "x" }],
    ])("ends set-up with ACP_CONFIG_UNAVAILABLE for %s, with no request and no prompt", async (_name, configOptions) => {
      await expect(open("config", { configOptions })).rejects.toMatchObject({ code: "ACP_CONFIG_UNAVAILABLE" });
      expect((await methods()).filter((method) => method === "session/set_config_option" || method === "session/prompt")).toEqual([]);
    });

    it("ends set-up with ACP_CONFIG_UNAVAILABLE when the agent refuses, and when no options are offered at all", async () => {
      await expect(open("config-refuse", { configOptions: { model: "b" } })).rejects.toMatchObject({ code: "ACP_CONFIG_UNAVAILABLE" });
      expect(await methods()).not.toContain("session/prompt");
      await expect(open("live", { configOptions: { model: "b" } })).rejects.toMatchObject({ code: "ACP_CONFIG_UNAVAILABLE" });
    });

    it("names what was refused: not offered, value not offered, refused by the agent, mode not offered", async () => {
      const detailOf = async (mode: string, options: AcpSessionOptions): Promise<string | undefined> =>
        ((await AcpSession.open(spec(mode), options).catch((error: unknown) => error)) as AcpError).detail;
      expect(await detailOf("config", { configOptions: { colour: "red" } })).toBe("option colour=red not offered");
      expect(await detailOf("config", { configOptions: { model: "zzz" } })).toBe("option model=zzz value not offered");
      expect(await detailOf("config-refuse", { configOptions: { model: "b" } })).toBe("option model=b refused by the agent");
      expect(await detailOf("modes", { sessionMode: "plan" })).toBe("mode plan not offered");
      expect(await detailOf("modes-refuse", { sessionMode: "approve" })).toBe("mode approve refused by the agent");
    });

    it("sends no request at all when one entry of several is not offered (L-1)", async () => {
      await expect(open("config", { configOptions: { effort: "y", model: "zzz" } })).rejects.toMatchObject({ code: "ACP_CONFIG_UNAVAILABLE" });
      expect(await methods()).toEqual(["initialize", "session/new"]);
    });

    it("sends no set_config_option request when the record names none", async () => {
      await open("config");
      expect(await methods()).toEqual(["initialize", "session/new"]);
    });
  });

  describe("departure during set-up and later (L-4)", () => {
    it("ends set-up with ACP_MODE_UNAVAILABLE when the agent leaves the pinned mode right after set_mode", async () => {
      await expect(open("modes-drift", { sessionMode: "approve" })).rejects.toMatchObject({ code: "ACP_MODE_UNAVAILABLE" });
      expect(await methods()).not.toContain("session/prompt");
    });

    it("ends set-up with ACP_CONFIG_UNAVAILABLE when the agent moves an option it was just given", async () => {
      await expect(open("config-drift", { configOptions: { model: "b" } })).rejects.toMatchObject({ code: "ACP_CONFIG_UNAVAILABLE" });
      expect(await methods()).not.toContain("session/prompt");
    });
  });

  describe("an agent whose grandchild holds standard error (M-1)", () => {
    const gcpid = (): number => Number(readFileSync(`${logFile}.gcpid`, "utf8"));
    const stop = (): void => {
      try { process.kill(gcpid(), "SIGKILL"); } catch { /* already gone */ }
    };
    const withTail = () => {
      const tail = new StderrTail();
      return { tail, launcher: createPlainAcpLauncher({ stderrTail: tail }) };
    };

    it("ends the turn shortly after the agent exits although a grandchild keeps stderr open", async () => {
      const { tail, launcher: piped } = withTail();
      const session = await AcpSession.open(spec("live", 0, piped), { promptTimeoutMs: 60_000 });
      sessions.push(session);
      const started = Date.now();
      try {
        const terminal = await session.prompt({ prompt: "grandchild-exit" }, () => {});
        expect(terminal).toMatchObject({ type: "adapter:failed", code: "ACP_SESSION_LOST" });
        await session.closed;
        expect(Date.now() - started).toBeLessThan(4500);
        expect(tail.bytes().toString("utf8")).toContain("AGENT-STDERR-GC");
      } finally {
        stop();
      }
    }, 20_000);

    it("closes a cancelled session whose agent ignores the cancel and whose grandchild holds stderr", async () => {
      const { launcher: piped } = withTail();
      const session = await AcpSession.open(spec("ignore-cancel", 0, piped), { promptTimeoutMs: 60_000, cancellationGraceMs: 500 });
      sessions.push(session);
      const started = Date.now();
      try {
        const running = session.prompt({ prompt: "grandchild-wait" }, () => {});
        await vi.waitFor(async () => expect((await methods()).includes("session/prompt")).toBe(true), { timeout: 10_000 });
        await vi.waitFor(() => expect(existsSync(`${logFile}.gcpid`)).toBe(true), { timeout: 10_000 });
        session.cancel();
        expect(await running).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
        await session.closed;
        expect(Date.now() - started).toBeLessThan(8000);
      } finally {
        stop();
      }
    }, 25_000);
  });

  describe("JSON-RPC errors of session/new", () => {
    it("maps -32603 (Goose without a provider) to a plain failed start, never to a sign-in requirement", async () => {
      const failure = (await AcpSession.open(spec("broken")).catch((error: unknown) => error)) as AcpError;
      expect(failure).toMatchObject({ code: "ACP_UNAVAILABLE" });
      expect(failure.message).not.toMatch(/sign in|auth|login/iu);
    });

    it("maps -32000 (authentication required) to ACP_AUTH_REQUIRED", async () => {
      await expect(AcpSession.open(spec("auth"))).rejects.toMatchObject({ code: "ACP_AUTH_REQUIRED" });
    });
  });

  describe("a mode change during a turn (L-j)", () => {
    it("fails the turn with ACP_MODE_UNAVAILABLE and closes the session when the agent leaves the pinned mode", async () => {
      const session = await open("modes", { sessionMode: "approve" });
      const events: AcpExecutionEvent[] = [];
      const terminal = await session.prompt({ prompt: "mode-switch" }, (event) => events.push(event));
      expect(terminal).toMatchObject({ type: "adapter:failed", code: "ACP_MODE_UNAVAILABLE" });
      expect(session.isClosed).toBe(true);
    });

    it("lets a report of the pinned mode itself pass", async () => {
      const session = await open("modes", { sessionMode: "approve" });
      await expect(session.prompt({ prompt: "mode-same" }, () => {})).resolves.toMatchObject({ type: "adapter:completed" });
      expect(session.isClosed).toBe(false);
    });

    it("ignores mode reports when the record pins no mode", async () => {
      const session = await open("modes");
      await expect(session.prompt({ prompt: "mode-same" }, () => {})).resolves.toMatchObject({ type: "adapter:completed" });
    });
  });

  describe("an agent whose grandchild keeps stdout open (L-k)", () => {
    it("closes the session shortly after the agent exits instead of waiting for the prompt timeout", async () => {
      const { EventEmitter } = await import("node:events");
      const { PassThrough } = await import("node:stream");
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: () => true,
      });
      stdout.on("close", () => child.emit("close"));
      // Answers initialize and session/new, then exits and leaves stdout open.
      stdin.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          const message = JSON.parse(line) as { id?: number; method?: string };
          const answer = message.method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} } : message.method === "session/new" ? { sessionId: "S" } : undefined;
          if (answer !== undefined) stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: answer })}\n`);
          if (message.method === "session/prompt") {
            child.exitCode = 0;
            child.emit("exit", 0, null);
          }
        }
      });
      const started = Date.now();
      const session = await AcpSession.open({ ...spec(), launcher: { start: () => child as never } }, { promptTimeoutMs: 60_000 });
      sessions.push(session);
      const terminal = await session.prompt({ prompt: "hi" }, () => {});
      expect(terminal).toMatchObject({ type: "adapter:failed", code: "ACP_SESSION_LOST" });
      expect(Date.now() - started).toBeLessThan(10_000);
    }, 20_000);
  });

  describe("set-up", () => {
    it("reports a sign-in requirement without vendor diagnostics", async () => {
      const failure = await AcpSession.open(spec("auth")).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(AcpError);
      expect(failure).toMatchObject({ code: "ACP_AUTH_REQUIRED" });
      expect(String((failure as Error).message)).not.toContain(
        "PRIVATE-PROVIDER-DIAGNOSTIC",
      );
      expect(await methods()).toEqual(["initialize", "session/new"]);
    });

    it("waits for a slow start within the set-up timeout, and times out beyond it", async () => {
      const slow = await open("slow", { setupTimeoutMs: 120_000 }, 1_200);
      expect(slow.isClosed).toBe(false);
      await expect(
        AcpSession.open(spec("slow", 1_200), { setupTimeoutMs: 400 }),
      ).rejects.toMatchObject({ code: "ACP_SETUP_TIMEOUT" });
    });

    it("accepts set-up timeouts up to 120 s and more, and refuses an absurd one", async () => {
      await expect(
        AcpSession.open(spec(), { setupTimeoutMs: 300_001 }),
      ).rejects.toMatchObject({ code: "ACP_OPTION_INVALID" });
      const session = await open("live", { setupTimeoutMs: 300_000 });
      expect(session.isClosed).toBe(false);
    });

    it("cancels set-up when the set-up signal aborts, and ignores that signal once the session is open", async () => {
      const controller = new AbortController();
      const pending = AcpSession.open(spec("slow", 5_000), { setupSignal: controller.signal });
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      const second = new AbortController();
      const session = await open("live", { setupSignal: second.signal });
      second.abort();
      expect(session.isClosed).toBe(false);
    });

    it("refuses an agent that answers a protocol version other than 1, before opening a session", async () => {
      await expect(AcpSession.open(spec("v2"))).rejects.toMatchObject({
        code: "ACP_PROTOCOL_VERSION",
      });
      expect(await methods()).toEqual(["initialize"]);
    });

    it.each([
      ["broken", "ACP_UNAVAILABLE"],
      ["exits", "ACP_UNAVAILABLE"],
      ["init-hangs", "ACP_SETUP_TIMEOUT"],
      ["new-hangs", "ACP_SETUP_TIMEOUT"],
    ])("classifies the %s agent as %s", async (mode, code) => {
      await expect(
        AcpSession.open(spec(mode), { setupTimeoutMs: 5_000 }),
      ).rejects.toMatchObject({ code });
    });

    it("reports a launcher that throws as unavailable", async () => {
      const failing: AcpLauncher = {
        start: () => {
          throw new Error("PRIVATE-LAUNCH-DETAIL");
        },
      };
      const failure = await AcpSession.open(spec("live", 0, failing)).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: "ACP_UNAVAILABLE" });
      expect(String((failure as Error).message)).not.toContain(
        "PRIVATE-LAUNCH-DETAIL",
      );
    });
  });

  describe("capabilities offered to the agent", () => {
    it("declares no file and no terminal capability, offers version 1 and passes no MCP server", async () => {
      await open();
      const [initialize, created] = await requests();
      expect(initialize?.method).toBe("initialize");
      const params = initialize?.params as {
        protocolVersion: number;
        clientCapabilities: Record<string, unknown>;
      };
      expect(params.protocolVersion).toBe(1);
      const truthy: string[] = [];
      const walk = (value: unknown, path: string): void => {
        if (value === true) truthy.push(path);
        else if (typeof value === "object" && value !== null) {
          for (const [key, inner] of Object.entries(value))
            walk(inner, `${path}.${key}`);
        }
      };
      walk(params.clientCapabilities, "clientCapabilities");
      expect(truthy).toEqual([]);
      expect(params.clientCapabilities).toMatchObject({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      });
      expect(created?.method).toBe("session/new");
      expect(created?.params).toMatchObject({ cwd: dir, mcpServers: [] });
    });

    it("never loads or resumes an agent session", async () => {
      const session = await open();
      await session.prompt({ prompt: "a" }, () => {});
      const names = (await methods()).filter(
        (method): method is string => typeof method === "string",
      );
      expect(names.filter((name) => /load|resume|fork/u.test(name))).toEqual(
        [],
      );
    });
  });

  it("closes an idle session after its idle expiry", async () => {
    const session = await open("live", { sessionTtlMs: 300 });
    await session.closed;
    expect(session.isClosed).toBe(true);
  });

  it("aborts an in-flight prompt when the lifetime signal fires", async () => {
    const controller = new AbortController();
    const session = await open("live", { signal: controller.signal });
    await expect(
      session.prompt({ prompt: "wait" }, (event) => {
        if (event.type === "adapter:stream_delta") controller.abort();
      }),
    ).resolves.toMatchObject({ code: "ACP_SESSION_LOST" });
    expect(session.isClosed).toBe(true);
  });

  it("contains an observer that throws", async () => {
    const session = await open();
    await expect(
      session.prompt({ prompt: "x" }, () => {
        throw new Error("observer");
      }),
    ).resolves.toMatchObject({ type: "adapter:failed" });
  });
});

describe("FrameChecker", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it("accepts JSON objects, blank lines and a line split across chunks", () => {
    const checker = new FrameChecker(1024);
    expect(checker.accept(bytes('{"jsonrpc":"2.0",'))).toBe(true);
    expect(checker.accept(bytes('"id":1}\n\n{"a":1}\n'))).toBe(true);
  });

  it("rejects a complete line that is not JSON, or not a JSON object", () => {
    expect(new FrameChecker(1024).accept(bytes("{broken\n"))).toBe(false);
    expect(new FrameChecker(1024).accept(bytes("[1,2]\n"))).toBe(false);
    expect(new FrameChecker(1024).accept(bytes("42\n"))).toBe(false);
    const split = new FrameChecker(1024);
    expect(split.accept(bytes('{"a":'))).toBe(true);
    expect(split.accept(bytes("oops}\n"))).toBe(false);
  });

  it("S6: a response frame whose id is neither a number nor null is rejected; requests, notifications and numeric or null ids pass", () => {
    const accepts = (line: string): boolean => new FrameChecker(1024).accept(bytes(`${line}\n`));
    expect(accepts('{"jsonrpc":"2.0","id":"x","result":{}}')).toBe(false);
    expect(accepts('{"jsonrpc":"2.0","id":"\\u001b[31m","error":{"code":1,"message":"m"}}')).toBe(false);
    expect(accepts('{"jsonrpc":"2.0","id":{"a":1},"result":{}}')).toBe(false);
    expect(accepts('{"jsonrpc":"2.0","id":true,"result":{}}')).toBe(false);
    expect(accepts('{"jsonrpc":"2.0","id":7,"result":{}}')).toBe(true);
    expect(accepts('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"m"}}')).toBe(true);
    // A request from the agent may carry any id the agent likes; it has a method.
    // Round 18b: a permission request passes only when the broker's own reader accepts it (params {} is refused).
    expect(accepts('{"jsonrpc":"2.0","id":"req-1","method":"session/request_permission","params":{"sessionId":"s","toolCall":{"toolCallId":"t"},"options":[{"optionId":"a","name":"A","kind":"allow_once"}]}}')).toBe(true);
    expect(accepts('{"jsonrpc":"2.0","id":"req-1","method":"session/request_permission","params":{}}')).toBe(false);
    // Round 18: an update passes only when its envelope and every field the client reads are well formed (params {} is not).
    expect(accepts('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"plan","entries":[]}}}')).toBe(true);
    expect(accepts('{"jsonrpc":"2.0","method":"session/update","params":{}}')).toBe(false);
  });

  it("leaves a line over the frame limit to the SDK and resumes at the next line", () => {
    const checker = new FrameChecker(8);
    expect(checker.accept(bytes("{not json but long"))).toBe(true);
    expect(checker.accept(bytes(" still\n"))).toBe(true);
    expect(checker.accept(bytes("{bad\n"))).toBe(false);
  });
});
