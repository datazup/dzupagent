import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A file system that never answers an open: every file access of the program stalls. Nothing but the signal or the
// deadline can end a command, and nothing may start or be written meanwhile (round 8, R17 and class 2).
vi.mock("./regular-file.js", async (original) => ({
  ...(await original<typeof import("./regular-file.js")>()),
  openRegularFile: () => (stalled.onStall?.("open"), new Promise<never>(() => undefined)),
}));

// Round 10 (P6): a short bound for the steps before the agent is looked at, so that a test does not wait 30 s.
vi.mock("./cli-files.js", async (original) => ({
  ...(await original<typeof import("./cli-files.js")>()),
  PREPARE_BOUND_MS: 300,
}));

// Round 9 (R30): the check of one path can stall too, and every removal the program asks for is recorded.
// `onStall` tells a test that the stalled open or the stalled check of a path was really reached.
const stalled = vi.hoisted(() => ({
  lstatEnds: "" as string,
  removed: [] as string[],
  onStall: undefined as ((kind: "open" | "lstat") => void) | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: (path: string, ...rest: unknown[]) =>
      stalled.lstatEnds !== "" && String(path).endsWith(stalled.lstatEnds) ? (stalled.onStall?.("lstat"), new Promise<never>(() => undefined)) : (actual.lstat as (...args: unknown[]) => Promise<unknown>)(path, ...rest),
    unlink: (path: string) => (stalled.removed.push(String(path)), actual.unlink(path)),
    rm: (path: string, ...rest: unknown[]) => (stalled.removed.push(String(path)), (actual.rm as (...args: unknown[]) => Promise<void>)(path, ...rest)),
    rename: (from: string, to: string) => (stalled.removed.push(`rename ${String(from)} ${String(to)}`), actual.rename(from, to)),
  };
});

import { DZUP_ACP_EXIT as EXIT, dzupAcpMain as main } from "./index.js";

const AT = "2026-12-25T12:00:00.000Z";

/** Ends when the program is inside the stalled call of this kind. Ask for it before the program is started. */
const stallReached = (wanted: "open" | "lstat"): Promise<void> =>
  new Promise((resolve) => {
    stalled.onStall = (kind) => {
      if (kind === wanted) resolve();
    };
  });

describe("a stalled file system does not hold a command past its signal or deadline", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-stall-"));
    await writeFile(join(dir, "instance.json"), "{}");
    await writeFile(join(dir, "prompt.txt"), "hello");
    stalled.lstatEnds = "";
    stalled.onStall = undefined;
    stalled.removed.length = 0;
    return async () => {
      stalled.lstatEnds = "";
      await rm(dir, { recursive: true, force: true });
    };
  });
  const runArgs = (deadline: string): string[] => [
    "run", "--instance", join(dir, "instance.json"), "--expect-digest", `sha256:${"0".repeat(64)}`, "--role", "reviewer",
    "--prompt-file", join(dir, "prompt.txt"), "--cwd", dir, "--result-file", join(dir, "result.json"), "--deadline-seconds", deadline,
    "--contained-by", "x", "--at", AT,
  ];

  it("run: the deadline ends the stalled instance read with the timed-out code", async () => {
    const started = Date.now();
    const err: string[] = [];
    const code = await main(runArgs("1"), { stdout: () => {}, stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir });
    expect(code).toBe(EXIT.timedOut);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);

  it("run: a signal ends the stalled read with the cancelled code", async () => {
    const signals = new EventEmitter();
    const reached = stallReached("open");
    const running = main(runArgs("30"), { stdout: () => {}, stderr: () => {}, signals, cwd: dir });
    await reached;
    signals.emit("SIGTERM");
    expect(await running).toBe(EXIT.cancelled);
  }, 15_000);

  it("probe: a signal ends the stalled read with the cancelled code and writes nothing", async () => {
    const signals = new EventEmitter();
    const reached = stallReached("open");
    const running = main(["probe", "--instance", join(dir, "instance.json"), "--out", join(dir, "probe.json"), "--at", AT], { stdout: () => {}, stderr: () => {}, signals, cwd: dir });
    await reached;
    signals.emit("SIGHUP");
    expect(await running).toBe(EXIT.cancelled);
    expect(existsSync(join(dir, "probe.json"))).toBe(false);
  }, 15_000);

  it("digest: a signal ends the stalled read with the cancelled code", async () => {
    const signals = new EventEmitter();
    const reached = stallReached("open");
    const running = main(["digest", "--instance", join(dir, "instance.json")], { stdout: () => {}, stderr: () => {}, signals, cwd: dir });
    await reached;
    signals.emit("SIGINT");
    expect(await running).toBe(EXIT.cancelled);
    expect(await readFile(join(dir, "instance.json"), "utf8")).toBe("{}");
  }, 15_000);

  it("P6: digest has a time bound of its own: a read that never answers ends with the set-up timeout code, as in probe", async () => {
    const err: string[] = [];
    const started = Date.now();
    expect(await main(["digest", "--instance", join(dir, "instance.json")], { stdout: () => {}, stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir })).toBe(EXIT.timedOut);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(err).toEqual(["dzup-acp digest: ACP_SETUP_TIMEOUT"]);
    // The same stall under probe gives the same code and line.
    const probeErr: string[] = [];
    expect(await main(["probe", "--instance", join(dir, "instance.json"), "--out", join(dir, "probe.json"), "--at", AT], { stdout: () => {}, stderr: (line) => probeErr.push(line), signals: new EventEmitter(), cwd: dir })).toBe(EXIT.timedOut);
    expect(probeErr).toEqual(["dzup-acp probe: ACP_SETUP_TIMEOUT"]);
  }, 15_000);

  describe("round 8 follow-up: an early end still leaves a result when the path can be checked in time", () => {
    const resultPath = (): string => join(dir, "result.json");
    const quiet = (err: string[]) => ({ stdout: () => {}, stderr: (line: string) => err.push(line), cwd: dir });

    it("(d) deadline, nothing at the result path: exit 11 and a valid timed-out result", async () => {
      const code = await main(runArgs("1"), { ...quiet([]), signals: new EventEmitter() });
      expect(code).toBe(EXIT.timedOut);
      const result = JSON.parse(await readFile(resultPath(), "utf8")) as { status: string; evidence: { kind: string; ref: string }[] };
      expect(result.status).toBe("blocked");
      expect(result.evidence).toContainEqual({ kind: "turn_end", ref: "timed_out" });
    }, 15_000);

    it("(d) signal, nothing at the result path: exit 10 and a cancelled result", async () => {
      const signals = new EventEmitter();
      const reached = stallReached("open");
      const running = main(runArgs("30"), { ...quiet([]), signals });
      await reached;
      signals.emit("SIGTERM");
      expect(await running).toBe(EXIT.cancelled);
      expect(JSON.parse(await readFile(resultPath(), "utf8"))).toMatchObject({ status: "blocked" });
    }, 15_000);

    it("(e) an earlier file at the result path: exit 16 at once (the path exists), file untouched, no hang", async () => {
      const earlier = JSON.stringify({ schema: "datazup/lane-result/v1", status: "done" });
      await writeFile(resultPath(), earlier);
      const err: string[] = [];
      const started = Date.now();
      expect(await main(runArgs("1"), { ...quiet(err), signals: new EventEmitter() })).toBe(EXIT.writeFailed);
      expect(Date.now() - started).toBeLessThan(6_000);
      expect(err.join("\n")).toContain("nothing was removed or started");
      expect(createHash("sha256").update(await readFile(resultPath())).digest("hex")).toBe(createHash("sha256").update(earlier).digest("hex"));
    }, 15_000);

    it("R30: a check of the result path that never answers, then a signal: the result is published once, nothing is removed, and nothing removes it later", async () => {
      stalled.lstatEnds = "result.json";
      const signals = new EventEmitter();
      const reached = stallReached("lstat");
      const running = main(runArgs("30"), { ...quiet([]), signals });
      await reached;
      signals.emit("SIGTERM");
      expect(await running).toBe(EXIT.cancelled);
      const written = await readFile(resultPath(), "utf8");
      expect(JSON.parse(written)).toMatchObject({ status: "blocked" });
      // The stalled check never answers, so nothing is left that could run later: only the temp file of the publication itself was ever unlinked.
      expect(await readFile(resultPath(), "utf8")).toBe(written);
      expect(stalled.removed.filter((path) => !/\.tmp$|\.probe$/u.test(path))).toEqual([]);
    }, 15_000);

    it("R30: the same with an earlier file at the result path: exit 16, the earlier file stays, nothing is removed", async () => {
      stalled.lstatEnds = "result.json";
      const earlier = JSON.stringify({ schema: "datazup/lane-result/v1", status: "done" });
      await writeFile(resultPath(), earlier);
      const signals = new EventEmitter();
      const reached = stallReached("lstat");
      const running = main(runArgs("30"), { ...quiet([]), signals });
      await reached;
      signals.emit("SIGTERM");
      expect(await running).toBe(EXIT.writeFailed);
      expect(await readFile(resultPath(), "utf8")).toBe(earlier);
      expect(stalled.removed.filter((path) => !/\.tmp$|\.probe$/u.test(path))).toEqual([]);
    }, 15_000);
  });
});
