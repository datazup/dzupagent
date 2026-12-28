import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AcpSession,
  createPlainAcpLauncher,
  type AcpExecutionEvent,
  type AcpLauncher,
} from "./index.js";
import { CLOSE_BOUND_MS } from "./session.js";

const FIXTURE = fileURLToPath(
  new URL("./__fixtures__/agent.mjs", import.meta.url),
);
const GRACE_MS = 300;

interface Logged {
  id?: unknown;
  method?: string;
  result?: unknown;
}

// Round 11: three proofs that an acceptance check found missing (cancel with an open tool call and no process left,
// a second answer to one permission request, no invented usage).
describe("ACP session, round 11 proofs", () => {
  let dir: string;
  let logFile: string;
  let sessions: AcpSession[];
  let pids: number[];

  // The plain launcher, wrapped only to learn the pid of the agent's direct child.
  const inner = createPlainAcpLauncher();
  const launcher: AcpLauncher = {
    start(request) {
      const child = inner.start(request);
      const pid = (child as unknown as { pid?: number }).pid;
      if (typeof pid === "number") pids.push(pid);
      return child;
    },
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-session-r11-"));
    logFile = join(dir, "requests.jsonl");
    sessions = [];
    pids = [];
  });

  afterEach(async () => {
    await Promise.all(sessions.map((session) => session.close()));
    await rm(dir, { recursive: true, force: true });
  });

  async function open(
    mode: string,
    options: NonNullable<Parameters<typeof AcpSession.open>[1]> = {},
  ): Promise<AcpSession> {
    const session = await AcpSession.open(
      {
        launcher,
        executablePath: process.execPath,
        argv: [FIXTURE, mode, logFile, "0"],
        cwd: dir,
        sessionId: "local-session",
      },
      options,
    );
    sessions.push(session);
    return session;
  }

  const requests = async (): Promise<Logged[]> =>
    (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Logged);
  const waitForPrompt = async (): Promise<void> => {
    await vi.waitFor(async () => {
      expect(
        (await requests()).filter((r) => r.method === "session/prompt"),
      ).toHaveLength(1);
    });
  };
  const gone = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  };

  describe("cancel while a tool call is open", () => {
    it.each(["live", "ignore-cancel"])(
      "ends the turn within the grace plus the close bound, gives no tool result, and leaves no agent process (agent mode %s)",
      async (mode) => {
        const session = await open(mode, { cancellationGraceMs: GRACE_MS });
        const events: AcpExecutionEvent[] = [];
        const running = session.prompt({ prompt: "tool-open" }, (event) =>
          events.push(event),
        );
        await waitForPrompt();
        await vi.waitFor(() =>
          expect(events.map((event) => event.type)).toContain(
            "adapter:tool_call",
          ),
        );
        expect(pids).toHaveLength(1);
        const pid = pids[0] as number;
        expect(gone(pid)).toBe(false);
        expect(Number(await readFile(`${logFile}.pid`, "utf8"))).toBe(pid);

        const cancelledAt = Date.now();
        session.cancel();
        const terminal = await running;
        await session.close();
        const took = Date.now() - cancelledAt;

        expect(took).toBeLessThanOrEqual(GRACE_MS + CLOSE_BOUND_MS);
        expect(terminal).toMatchObject({
          type: "adapter:failed",
          code: "EXECUTION_CANCELLED",
        });
        const types = events.map((event) => event.type);
        expect(types).not.toContain("adapter:completed");
        expect(types).not.toContain("adapter:tool_result");
        expect(types.at(-1)).toBe("adapter:failed");
        // The direct child is gone once the session is closed.
        expect(gone(pid)).toBe(true);
      },
    );
  });

  describe("a second answer to the same permission request", () => {
    it("is refused (false) and nothing is sent to the agent for it", async () => {
      const session = await open("live", { role: "interactive" });
      const answers: boolean[] = [];
      const terminal = await session.prompt(
        { prompt: "permission" },
        (event) => {
          if (event.type === "adapter:interaction_required") {
            answers.push(
              session.respondPermission(event.interactionId, "allow"),
            );
            answers.push(
              session.respondPermission(event.interactionId, "allow"),
            );
            answers.push(
              session.respondPermission(event.interactionId, "reject"),
            );
          }
        },
      );
      expect(answers).toEqual([true, false, false]);
      expect(terminal).toMatchObject({
        result: '{"permission":"selected:allow"}',
      });
      // Give a stray second reply time to arrive, then count what the agent received for the one request.
      // sleep-ok: proves an absence: a stray second reply would reach the real agent process within this time
      await new Promise((resolve) => setTimeout(resolve, 200));
      const replies = (await requests()).filter(
        (entry) => entry.method === undefined && entry.id === "permission",
      );
      expect(replies).toHaveLength(1);
    });
  });

  describe("no invented usage", () => {
    const hasNoUsage = (event: AcpExecutionEvent): void => {
      expect(Object.keys(event)).not.toContain("usage");
      expect(event).not.toHaveProperty("usage");
    };

    it("a turn of an agent that reports no usage ends with no usage key (completed)", async () => {
      const session = await open("live");
      const events: AcpExecutionEvent[] = [];
      const terminal = await session.prompt({ prompt: "empty-end" }, (event) =>
        events.push(event),
      );
      expect(terminal.type).toBe("adapter:completed");
      for (const event of events) hasNoUsage(event);
    });

    it("a failed turn of such an agent ends with no usage key (failed)", async () => {
      const session = await open("live");
      const events: AcpExecutionEvent[] = [];
      const terminal = await session.prompt({ prompt: "die" }, (event) =>
        events.push(event),
      );
      expect(terminal.type).toBe("adapter:failed");
      for (const event of events) hasNoUsage(event);
    });

    it("a usage_update that the agent does send is not turned into a number in any event", async () => {
      const session = await open("live");
      const events: AcpExecutionEvent[] = [];
      // The default fixture turn sends `usage_update` with used 10 and size 100.
      const terminal = await session.prompt({ prompt: "plain" }, (event) =>
        events.push(event),
      );
      expect(terminal.type).toBe("adapter:completed");
      for (const event of events) hasNoUsage(event);
      // Clock values (`durationMs`, `timestamp`) can be 10 or 100 by chance.
      const text = JSON.stringify(events, (key: string, value: unknown) =>
        key === "durationMs" || key === "timestamp" ? undefined : value,
      );
      expect(text).not.toMatch(/usage|tokens|"used"|"size"/i);
      expect(text).not.toMatch(/\b(10|100)\b/);
    });
  });
});
