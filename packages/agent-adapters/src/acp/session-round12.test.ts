import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AcpSession,
  createPlainAcpLauncher,
  type AcpLauncher,
  type AcpProcess,
} from "./index.js";
import { CLOSE_BOUND_MS, EXIT_DRAIN_MS } from "./session.js";
import { OwnedChild } from "./owned-child.js";

const FIXTURE = fileURLToPath(
  new URL("./__fixtures__/agent.mjs", import.meta.url),
);

/** A child that behaves like a process whose `stdout` pipe is unusable while a descendant keeps `stderr` open. */
class FakeChild extends EventEmitter {
  stdin: PassThrough | undefined = new PassThrough();
  stdout: PassThrough | undefined;
  stderr: PassThrough | undefined = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: string[] = [];

  constructor(withStdout = false) {
    super();
    this.stdout = withStdout ? new PassThrough() : undefined;
    // `close` follows the end of every pipe this side holds: it comes once stderr is destroyed.
    this.stderr?.once("close", () => this.emit("close"));
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal ?? "SIGTERM");
    process.nextTick(() => {
      this.signalCode = "SIGKILL";
      this.emit("exit");
    });
    return true;
  }
}

describe("ACP session, round 12", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-session-r12-"));
  });
  afterEach(async () => {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  const spec = (launcher: AcpLauncher) => ({
    launcher,
    executablePath: process.execPath,
    argv: [FIXTURE, "live", join(dir, "log.jsonl"), "0"],
    cwd: dir,
    sessionId: "local-session",
  });

  describe("R36: nothing the host supplies is evaluated between a cancellation check and the start", () => {
    it("a limits getter that aborts the set-up signal: the launcher is never started", async () => {
      const controller = new AbortController();
      let starts = 0;
      const launcher: AcpLauncher = {
        start: () => (starts++, new FakeChild() as unknown as AcpProcess),
      };
      const limits = {
        get maxFrameBytes(): number | undefined {
          controller.abort();
          return undefined;
        },
      };
      await expect(
        AcpSession.open(spec(launcher), {
          limits,
          setupSignal: controller.signal,
        }),
      ).rejects.toMatchObject({ code: "EXECUTION_CANCELLED" });
      expect(starts).toBe(0);
    });

    it("a getter that aborts the lifetime signal: the launcher is never started", async () => {
      const controller = new AbortController();
      let starts = 0;
      const launcher: AcpLauncher = {
        start: () => (starts++, new FakeChild() as unknown as AcpProcess),
      };
      const options = {
        get sessionTtlMs(): number | undefined {
          controller.abort();
          return undefined;
        },
        signal: controller.signal,
      };
      await expect(
        AcpSession.open(spec(launcher), options),
      ).rejects.toMatchObject({ code: "ACP_UNAVAILABLE" });
      expect(starts).toBe(0);
    });

    it("every field of the spec and the options is read exactly once per open", async () => {
      const reads: Record<string, number> = {};
      const counted = <T extends object>(label: string, values: T): T => {
        const object = {} as T;
        for (const key of Object.keys(values) as (keyof T & string)[]) {
          const value = values[key];
          reads[`${label}.${key}`] = 0;
          Object.defineProperty(object, key, {
            enumerable: true,
            get: () => ((reads[`${label}.${key}`] as number)++, value),
          });
        }
        return object;
      };
      const plain = createPlainAcpLauncher();
      const base = spec({ start: (request) => plain.start(request) });
      const controller = new AbortController();
      const hostSpec = counted("spec", base);
      const hostOptions = counted("options", {
        role: "reviewer" as const,
        setupTimeoutMs: 20_000,
        promptTimeoutMs: 20_000,
        cancellationGraceMs: 300,
        sessionTtlMs: 60_000,
        permissionTimeoutMs: 20_000,
        limits: counted("limits", {
          maxPromptBytes: 4096,
          maxFrameBytes: 65_536,
          maxSessionWireBytes: 1_000_000,
          maxTurnTextBytes: 4096,
          maxSessionFrames: 1000,
        }),
        signal: controller.signal,
        setupSignal: controller.signal,
        sessionMode: undefined,
        configOptions: undefined,
      });
      const session = await AcpSession.open(hostSpec, hostOptions);
      try {
        const terminal = await session.prompt(
          { prompt: "hello" },
          () => undefined,
        );
        expect(terminal.type).toBe("adapter:completed");
      } finally {
        await session.close();
      }
      expect(Object.values(reads).every((count) => count === 1)).toBe(true);
      expect(Object.keys(reads)).toHaveLength(21);
    });
  });

  describe("R35: a started child is owned on every path, also when the constructor fails", () => {
    it("a child with an unusable stdout: no uncaught exception, killed, the pipes that exist destroyed, open rejects within the close bound", async () => {
      vi.useFakeTimers();
      const child = new FakeChild();
      const launcher: AcpLauncher = {
        start: () => child as unknown as AcpProcess,
      };
      // No timer is advanced before the rejection: it came from the `close` event, not from the bound.
      await expect(AcpSession.open(spec(launcher), {})).rejects.toBeDefined();
      expect(child.kills).toEqual(["SIGKILL"]);
      expect(child.stdin?.destroyed).toBe(true);
      expect(child.stderr?.destroyed).toBe(true);
      // The drain timer of `destroyPipesAfterExit` (it dereferenced the missing stdout) must have nothing left to do.
      await vi.advanceTimersByTimeAsync(EXIT_DRAIN_MS + 500);
    });

    it("a child whose close never comes: open still rejects, after the close bound", async () => {
      vi.useFakeTimers();
      const child = new FakeChild();
      child.stderr?.removeAllListeners("close");
      const launcher: AcpLauncher = {
        start: () => child as unknown as AcpProcess,
      };
      let rejected = false;
      const opening = AcpSession.open(spec(launcher), {}).catch(() => {
        rejected = true;
      });
      await vi.advanceTimersByTimeAsync(CLOSE_BOUND_MS - 1);
      expect(rejected).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      await opening;
      expect(rejected).toBe(true);
      await vi.advanceTimersByTimeAsync(EXIT_DRAIN_MS + 500);
    });

    it("the routine is idempotent and skips a missing pipe: a second release kills nothing again", () => {
      const child = new FakeChild();
      OwnedChild.adopt(child).release();
      OwnedChild.adopt(child).release();
      expect(child.kills).toEqual(["SIGKILL"]);
      expect(child.stdin?.destroyed).toBe(true);
      expect(() => OwnedChild.adopt({ kill: () => true }).release()).not.toThrow();
      expect(() => OwnedChild.adopt(undefined).release()).not.toThrow();
    });

    it("the drain after exit tolerates a child without a pipe", async () => {
      vi.useFakeTimers();
      const child = new FakeChild();
      OwnedChild.adopt(child).destroyPipesAfterExit(10);
      child.emit("exit");
      await vi.advanceTimersByTimeAsync(50);
      expect(child.stdin?.destroyed).toBe(true);
      expect(child.stderr?.destroyed).toBe(true);
    });

    it("a session that opened closes twice without a second kill", async () => {
      const plain = createPlainAcpLauncher();
      let child: AcpProcess | undefined;
      const session = await AcpSession.open(
        spec({ start: (request) => (child = plain.start(request)) }),
        {},
      );
      await session.close();
      await session.close();
      expect(child?.signalCode ?? child?.exitCode).not.toBeNull();
    });
  });
});
