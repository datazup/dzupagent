import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { probeAcpInstance } from "./probe.js";
import { StderrTail, createPlainAcpLauncher } from "./launcher.js";
import { acpInstanceDigest, DZUP_ACP_EXIT as EXIT, dzupAcpMain as main, type AcpAgentInstanceRecord } from "./index.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/agent.mjs", import.meta.url));
const PACKAGE_DIR = fileURLToPath(new URL("../../", import.meta.url));
const AT = "2026-12-25T12:00:00.000Z";

// ---------------------------------------------------------------------------
// Inline copy of the Scripts `datazup/lane-result/v1` validator.
// Source: scripts repository, workspace/lib/lane-result-record.mjs, function validateLaneResult,
// Scripts commit 334e3b7a710a79c649abbfd3e884da3222c5f58b (file last changed in a91cebdbcd4b0d3402cc1b27113ba9cda530e093),
// file sha256 0e34ce592f7fe9e973789b989f7799bc2e1533a673b9e0c7a37355d6e12944db. The file does not fit any path of the packet,
// so the rules are restated here, typed, and nothing else of it is used.
// ---------------------------------------------------------------------------
const REQUIRED = ["schema", "packet", "status", "landed", "blockedBy", "requiredAuthority", "evidence", "recommendedNext", "at"];
const OPTIONAL = ["blocker", "wake", "outcome"];
const BLOCKER_KINDS = ["dependency", "authority", "gate", "review", "lease", "operator", "other"];
const PACKET_ID = /^(?=.{3,120}$)[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d{8}(?:-R\d+)?$/;
const SECRET_OR_URL = /(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S{8,}|https?:\/\//i;
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;
type Obj = Record<string, unknown>;
const isRecord = (value: unknown): value is Obj => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max: number): boolean => typeof value === "string" && value.trim().length > 0 && value.length <= max;
function instant(value: unknown): boolean {
  const m = typeof value === "string" ? INSTANT.exec(value) : null;
  if (!m || typeof value !== "string") return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return Boolean(days) && day >= 1 && day <= (days as number) && hour <= 23 && minute <= 59 && second <= 59 && Number.isFinite(Date.parse(value));
}
function unsafeStrings(value: unknown, errors: string[]): void {
  const stack: [unknown, string][] = [[value, ""]];
  const unsafe = (s: string): boolean => SECRET_OR_URL.test(s) || LINE_BREAKING.test(s);
  while (stack.length > 0) {
    const [item, at] = stack.pop() as [unknown, string];
    if (typeof item === "string") {
      if (unsafe(item)) errors.push(`unsafe:${at}`);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    for (const [key, child] of Object.entries(item)) stack.push([child, at ? `${at}.${key}` : key]);
  }
}
function validateLaneResult(value: unknown): string[] {
  if (!isRecord(value)) return ["record"];
  const errors: string[] = [];
  const has = (key: string): boolean => Object.hasOwn(value, key);
  for (const key of Object.keys(value)) if (!REQUIRED.includes(key) && !OPTIONAL.includes(key)) errors.push(`unknown:${key}`);
  for (const key of REQUIRED) if (!has(key)) errors.push(`${key}:missing`);
  if (has("schema") && value["schema"] !== "datazup/lane-result/v1") errors.push("schema");
  if (has("packet") && !(typeof value["packet"] === "string" && PACKET_ID.test(value["packet"]))) errors.push("packet");
  if (has("status") && !["done", "blocked"].includes(String(value["status"]))) errors.push("status");
  if (has("landed") && value["landed"] !== null) errors.push("landed");
  const blockedBy = value["blockedBy"];
  if (has("blockedBy")) {
    if (!Array.isArray(blockedBy) || blockedBy.length > 16) errors.push("blockedBy");
    else {
      for (const item of blockedBy as unknown[]) {
        if (!isRecord(item)) errors.push("blockedBy:item");
        else {
          for (const key of Object.keys(item)) if (!["kind", "text", "owner"].includes(key)) errors.push(`blockedBy:unknown:${key}`);
          if (!BLOCKER_KINDS.includes(String(item["kind"]))) errors.push("blockedBy:kind");
          if (!text(item["text"], 400)) errors.push("blockedBy:text");
          if (!text(item["owner"], 200)) errors.push("blockedBy:owner");
        }
      }
    }
  }
  const authority = value["requiredAuthority"];
  if (has("requiredAuthority") && !(Array.isArray(authority) && authority.length <= 16 && authority.every((item) => text(item, 400)))) errors.push("requiredAuthority");
  const evidence = value["evidence"];
  if (has("evidence")) {
    if (!Array.isArray(evidence) || evidence.length > 64) errors.push("evidence");
    else {
      for (const item of evidence as unknown[]) {
        if (!isRecord(item)) errors.push("evidence:item");
        else {
          for (const key of Object.keys(item)) if (!["kind", "ref"].includes(key)) errors.push(`evidence:unknown:${key}`);
          if (!(typeof item["kind"] === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(item["kind"]))) errors.push("evidence:kind");
          if (!text(item["ref"], 400)) errors.push("evidence:ref");
        }
      }
    }
  }
  if (has("recommendedNext") && value["recommendedNext"] !== null) errors.push("recommendedNext");
  if (has("at") && !instant(value["at"])) errors.push("at");
  if (has("blocker") && value["blocker"] !== null && !text(value["blocker"], 2000)) errors.push("blocker");
  if (has("outcome") && !text(value["outcome"], 2000)) errors.push("outcome");
  unsafeStrings(value, errors);
  if (errors.length === 0) {
    const done = value["status"] === "done";
    const blocked = value["blockedBy"] as unknown[];
    if (!done && blocked.length === 0) errors.push("rule:blocked_requires_blocked_by");
    if (done && blocked.length > 0) errors.push("rule:done_requires_empty_blocked_by");
    if (!done && !text(value["blocker"], 2000)) errors.push("rule:blocked_requires_blocker");
    if (done && has("blocker") && value["blocker"] !== null) errors.push("rule:done_forbids_blocker");
  }
  return errors;
}

describe("inline lane-result validator (self-check)", () => {
  it("accepts a minimal done record and refuses unknown keys, URLs and a missing blocker", () => {
    const done = { schema: "datazup/lane-result/v1", packet: "ACP-RUN-20261225", status: "done", landed: null, blockedBy: [], requiredAuthority: [], evidence: [], recommendedNext: null, at: AT };
    expect(validateLaneResult(done)).toEqual([]);
    expect(validateLaneResult({ ...done, extra: 1 })).toContain("unknown:extra");
    expect(validateLaneResult({ ...done, outcome: "see https://example.test" }).join()).toContain("unsafe");
    expect(validateLaneResult({ ...done, status: "blocked" })).toContain("rule:blocked_requires_blocked_by");
  });
});

// ---------------------------------------------------------------------------
describe("dzup-acp against the fixture agent (gate C13)", () => {
  let exeDir: string;
  let agentPath: string;
  let agentSha: string;
  let dir: string;
  let logFile: string;
  let instanceFile: string;
  let promptFile: string;
  let resultFile: string;

  beforeAll(async () => {
    exeDir = await mkdtemp(join(tmpdir(), "acp-cli-exe-"));
    agentPath = join(exeDir, "agent.mjs");
    await writeFile(agentPath, `#!${process.execPath}\n${await readFile(FIXTURE, "utf8")}`);
    await chmod(agentPath, 0o755);
    agentSha = createHash("sha256").update(await readFile(agentPath)).digest("hex");
  });
  afterAll(async () => {
    await rm(exeDir, { recursive: true, force: true });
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

  async function setup(prompt: string, rec: AcpAgentInstanceRecord = record()): Promise<string> {
    await writeFile(instanceFile, JSON.stringify(rec));
    await writeFile(promptFile, prompt);
    return acpInstanceDigest(rec);
  }

  interface Run {
    code: number;
    out: string[];
    err: string[];
    result: Record<string, unknown>;
  }

  async function run(
    digest: string,
    over: { role?: string; deadline?: string; containedBy?: string; extra?: string[]; signals?: EventEmitter; omit?: string; replace?: Record<string, string>; keep?: boolean } = {},
  ): Promise<Run> {
    // The program only creates its outputs: a test that runs again in the same folder starts from free paths (the test removes them, the program never does).
    if (over.keep !== true) await Promise.all([resultFile, `${resultFile}.answer.txt`, `${resultFile}.agent-stderr.txt`].map((path) => rm(path, { force: true })));
    const args = [
      "run",
      "--instance", instanceFile,
      "--expect-digest", digest,
      "--role", over.role ?? "reviewer",
      "--prompt-file", promptFile,
      "--cwd", dir,
      "--result-file", resultFile,
      "--deadline-seconds", over.deadline ?? "30",
      "--contained-by", over.containedBy ?? "lane unit acp-test, read-only checkout",
      "--at", AT,
      ...(over.extra ?? []),
    ];
    if (over.omit !== undefined) args.splice(args.indexOf(over.omit), 2);
    for (const [name, value] of Object.entries(over.replace ?? {})) args[args.indexOf(name) + 1] = value;
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(args, { stdout: (line) => out.push(line), stderr: (line) => err.push(line), signals: over.signals ?? new EventEmitter(), cwd: dir });
    // A file at the result path that is not JSON (a foreign file the run must leave alone) reads as no result.
    const resultIsFile = (await lstat(resultFile).catch(() => undefined))?.isFile() === true;
    const result = resultIsFile ? (JSON.parse(await readFile(resultFile, "utf8").catch(() => "{}").then((text) => (/^\s*[{[]/u.test(text) ? text : "{}"))) as Record<string, unknown>) : {};
    return { code, out, err, result };
  }

  const evidenceOf = (result: Record<string, unknown>, kind: string): string | undefined =>
    (result["evidence"] as { kind: string; ref: string }[] | undefined)?.find((item) => item.kind === kind)?.ref;
  const methods = async (): Promise<string[]> =>
    (await readFile(logFile, "utf8")).trim().split("\n").map((line) => (JSON.parse(line) as { method?: string }).method ?? "reply");

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-cli-test-"));
    logFile = join(dir, "requests.jsonl");
    instanceFile = join(dir, "instance.json");
    promptFile = join(dir, "prompt.txt");
    resultFile = join(dir, "result.json");
    return async () => rm(dir, { recursive: true, force: true });
  });

  describe("exit codes distinguish how a run ended", () => {
    it("ended: exit 0, a valid lane-result/v1 with the contained-by text, the instance digest and the stop reason", async () => {
      const digest = await setup("hello");
      const { code, result, out } = await run(digest);
      expect(code).toBe(EXIT.ended);
      expect(out).toEqual(["dzup-acp run: ended (exit 0)"]);
      expect(validateLaneResult(result)).toEqual([]);
      expect(result).toMatchObject({ status: "done", at: AT, landed: null });
      expect(evidenceOf(result, "instance_digest")).toBe(digest);
      expect(evidenceOf(result, "contained_by")).toBe("lane unit acp-test, read-only checkout");
      expect(evidenceOf(result, "stop_reason")).toBe("end_turn");
      expect(evidenceOf(result, "turn_end")).toBe("ended");
      const answer = evidenceOf(result, "answer_file") as string;
      const answerPath = answer.split(" ")[0] as string;
      expect(await readFile(answerPath, "utf8")).toBe("hello:ok");
      expect(answer).toContain(`sha256:${createHash("sha256").update("hello:ok").digest("hex")}`);
      expect(await methods()).toEqual(["initialize", "session/new", "session/prompt"]);
    });

    it.each(["max_tokens", "refusal", "max_turn_requests"])("M2: ended with stop reason %s: exit 15, and the lane result is blocked and says why", async (reason) => {
      const digest = await setup(reason);
      const { code, result } = await run(digest);
      expect(code).toBe(EXIT.endedNotEndTurn);
      expect(code).toBe(15);
      expect(validateLaneResult(result)).toEqual([]);
      expect(result["status"]).toBe("blocked");
      expect(evidenceOf(result, "stop_reason")).toBe(reason);
    });

    it("P8: the agent itself ends the turn with stop reason cancelled, with no signal: exit 10 and a cancelled result", async () => {
      const digest = await setup("cancelled");
      const { code, result } = await run(digest);
      expect(code).toBe(EXIT.cancelled);
      expect(evidenceOf(result, "turn_end")).toBe("cancelled");
    });

    it("P8: an end_turn whose answer is only white space is exit 15, like an empty one", async () => {
      const { exitOf } = await import("./cli-result.js");
      expect(exitOf({ kind: "ended", stopReason: "end_turn", text: " \n\t " })).toBe(EXIT.endedNotEndTurn);
      expect(exitOf({ kind: "ended", stopReason: "end_turn", text: "" })).toBe(EXIT.endedNotEndTurn);
      expect(exitOf({ kind: "ended", stopReason: "end_turn", text: "x" })).toBe(EXIT.ended);
    });

    it("cancelled: SIGTERM during a turn sends an ACP cancel and exits with the cancelled code", async () => {
      const digest = await setup("wait");
      const signals = new EventEmitter();
      const running = run(digest, { signals });
      await vi.waitFor(async () => expect(await methods()).toContain("session/prompt"), { timeout: 15_000 });
      signals.emit("SIGTERM");
      const { code, result } = await running;
      expect(code).toBe(EXIT.cancelled);
      expect(await methods()).toContain("session/cancel");
      expect(validateLaneResult(result)).toEqual([]);
      expect(result["status"]).toBe("blocked");
      expect(evidenceOf(result, "turn_end")).toBe("cancelled");
      expect(existsSync(`${resultFile}.answer.txt`)).toBe(false);
    });

    it("cancelled even when the agent ignores the cancel", async () => {
      const digest = await setup("wait", record({ mode: "ignore-cancel" }));
      const signals = new EventEmitter();
      const running = run(digest, { signals });
      await vi.waitFor(async () => expect(await methods()).toContain("session/prompt"), { timeout: 15_000 });
      signals.emit("SIGINT");
      expect((await running).code).toBe(EXIT.cancelled);
    });

    it("timed out: the deadline ends a turn that does not end", async () => {
      const digest = await setup("silent");
      const started = Date.now();
      const { code, result } = await run(digest, { deadline: "1" });
      expect(code).toBe(EXIT.timedOut);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(validateLaneResult(result)).toEqual([]);
      expect(evidenceOf(result, "turn_end")).toBe("timed_out");
    });

    it("failed: a process that dies mid-turn", async () => {
      const digest = await setup("die");
      const { code, result } = await run(digest);
      expect(code).toBe(EXIT.failed);
      expect(validateLaneResult(result)).toEqual([]);
      expect(evidenceOf(result, "turn_end")).toBe("failed:ACP_SESSION_LOST");
    });

    it("failed: an agent that needs a sign-in", async () => {
      const digest = await setup("x", record({ mode: "auth" }));
      const { code, result } = await run(digest);
      expect(code).toBe(EXIT.endedBeforePrompt);
      expect(evidenceOf(result, "turn_end")).toBe("failed:ACP_AUTH_REQUIRED");
      expect(await methods()).not.toContain("session/prompt");
    });

    it("refused before start: a digest that differs, with no process started", async () => {
      await setup("hello");
      const wrong = `sha256:${"0".repeat(64)}`;
      const { code, result } = await run(wrong);
      expect(code).toBe(EXIT.refusedBeforeStart);
      expect(validateLaneResult(result)).toEqual([]);
      expect(evidenceOf(result, "turn_end")).toBe("refused:digest_mismatch");
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });

    it("refused before start: an executable whose SHA-256 differs", async () => {
      const digest = await setup("hello", record({ binarySha256: "1".repeat(64) }));
      const { code, result } = await run(digest);
      expect(code).toBe(EXIT.refusedBeforeStart);
      expect(evidenceOf(result, "turn_end")).toBe("refused:binary_mismatch");
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });

    it("refused before start: a role above the ceiling, an unreadable instance file, an invalid record", async () => {
      const digest = await setup("hello", record({ roleCeiling: "interactive" }));
      expect((await run(digest, { role: "reviewer" })).code).toBe(EXIT.refusedBeforeStart);
      await rm(instanceFile);
      const missing = await run(digest);
      expect(missing.code).toBe(EXIT.refusedBeforeStart);
      expect(evidenceOf(missing.result, "turn_end")).toBe("refused:input_unreadable");
      await writeFile(instanceFile, JSON.stringify({ ...record(), extra: 1 }));
      expect((await run(digest)).code).toBe(EXIT.refusedBeforeStart);
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });

    it("usage errors exit 2 and write no result", async () => {
      const digest = await setup("hello");
      for (const omit of ["--prompt-file", "--contained-by", "--deadline-seconds"]) {
        const attempt = await run(digest, { omit });
        expect(attempt.code).toBe(EXIT.usage);
        expect(attempt.err[0]).toContain("missing");
      }
      expect((await run(digest, { role: "implementer" })).code).toBe(EXIT.usage);
      expect((await run(digest, { deadline: "0" })).code).toBe(EXIT.usage);
      expect((await run(digest, { deadline: "901" })).code).toBe(EXIT.usage);
      expect((await run(digest, { extra: ["--shell", "x"] })).code).toBe(EXIT.usage);
      expect(existsSync(resultFile)).toBe(false);
      expect(await main([], { stderr: () => {}, stdout: () => {} })).toBe(EXIT.usage);
      expect(await main(["fly"], { stderr: () => {}, stdout: () => {} })).toBe(EXIT.usage);
    });

    it("exits with its own code and a one-line message on a Node that is too old", async () => {
      const err: string[] = [];
      expect(await main(["--version"], { nodeVersion: "16.20.0", stderr: (line) => err.push(line), stdout: () => {} })).toBe(EXIT.nodeTooOld);
      expect(err).toEqual(["dzup-acp needs Node 18 or newer"]);
    });

    it("uses ten different codes", () => {
      const codes = [EXIT.ended, EXIT.usage, EXIT.cancelled, EXIT.timedOut, EXIT.failed, EXIT.refusedBeforeStart, EXIT.nodeTooOld, EXIT.endedNotEndTurn, EXIT.writeFailed, EXIT.endedBeforePrompt];
      expect(new Set(codes).size).toBe(10);
      expect([EXIT.endedNotEndTurn, EXIT.writeFailed, EXIT.endedBeforePrompt]).toEqual([15, 16, 17]);
    });
  });

  describe("result content", () => {
    it("withholds a contained-by text that holds a URL or a secret-looking pair, and stays valid", async () => {
      const digest = await setup("hello");
      for (const text of ["see https://example.test/x", "api_key=abcdefgh12345", "two\nlines"]) {
        const { code, result } = await run(digest, { containedBy: text });
        expect(code).toBe(EXIT.ended);
        expect(validateLaneResult(result)).toEqual([]);
        expect(evidenceOf(result, "contained_by")).toContain("withheld");
        expect(JSON.stringify(result)).not.toContain("example.test");
      }
    });

    it("refuses every permission request of an interactive run at once and counts them", async () => {
      const digest = await setup("permission", record({ roleCeiling: "reviewer" }));
      const { code, result } = await run(digest, { role: "interactive" });
      expect(code).toBe(EXIT.ended);
      expect(String(result["outcome"])).toContain("1 permission request(s) refused");
      const log = (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { result?: { outcome?: { outcome: string; optionId?: string } } });
      expect(log.find((entry) => entry.result?.outcome)?.result?.outcome).toMatchObject({ outcome: "selected", optionId: "reject" });
    });

    it("R1: an agent that offers an allow option named refuse still gets a refusal", async () => {
      const digest = await setup("permission-collide", record({ roleCeiling: "reviewer" }));
      const { code, result } = await run(digest, { role: "interactive" });
      expect(code).toBe(EXIT.ended);
      expect(String(result["outcome"])).toContain("1 permission request(s) refused");
      const log = (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { result?: { outcome?: { outcome: string; optionId?: string } } });
      expect(log.find((entry) => entry.result?.outcome)?.result?.outcome).toMatchObject({ outcome: "selected", optionId: "reject" });
    });

    it("passes none of the fields the adapter refuses", async () => {
      const digest = await setup("hello");
      expect((await run(digest)).result["status"]).toBe("done");
      const source = await readFile(fileURLToPath(new URL("./cli.ts", import.meta.url)), "utf8");
      for (const field of ["systemPrompt", "maxTurns", "maxBudgetUsd", "resumeSessionId", "outputSchema", "policyContext", "executionControlRequirement"]) {
        expect(source).not.toMatch(new RegExp(`\\b${field}\\s*:`, "u"));
      }
    });
  });

  describe("review 2 fixes", () => {
    it("M4: an empty, a blank and an invalid UTF-8 prompt file start no process and exit 13", async () => {
      const digest = await setup("");
      for (const content of ["", "  \n\t", Buffer.from([0xff, 0xfe, 0x41])]) {
        await writeFile(promptFile, content);
        const { code, result } = await run(digest);
        expect(code).toBe(EXIT.refusedBeforeStart);
        expect(validateLaneResult(result)).toEqual([]);
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
      }
      await writeFile(promptFile, "");
      expect(evidenceOf((await run(digest)).result, "turn_end")).toBe("refused:prompt_invalid");
    });

    it("an end_turn with no answer text is exit 15, status blocked with empty_answer, and a record the validator accepts", async () => {
      const digest = await setup("empty-end");
      const { code, result } = await run(digest);
      expect(code).toBe(EXIT.endedNotEndTurn);
      expect(validateLaneResult(result)).toEqual([]);
      expect(result["status"]).toBe("blocked");
      expect(evidenceOf(result, "stop_reason")).toBe("end_turn");
      expect(evidenceOf(result, "turn_end")).toBe("ended:empty_answer");
      expect(String(result["blocker"])).toContain("empty_answer");
    });

    it("an end_turn with some text stays exit 0 and done", async () => {
      const digest = await setup("hello");
      const { code, result } = await run(digest);
      expect(code).toBe(EXIT.ended);
      expect(result["status"]).toBe("done");
    });

    it("session/new errors: -32603 is a plain failed start (17), -32000 is the sign-in code, neither suggests the other", async () => {
      const generic = await run(await setup("x", record({ mode: "broken" })));
      expect(generic.code).toBe(EXIT.endedBeforePrompt);
      expect(evidenceOf(generic.result, "turn_end")).toBe("failed:ACP_UNAVAILABLE");
      expect(JSON.stringify(generic.result)).not.toMatch(/AUTH_REQUIRED|sign.?in|login/iu);
      const auth = await run(await setup("x", record({ mode: "auth" })));
      expect(evidenceOf(auth.result, "turn_end")).toBe("failed:ACP_AUTH_REQUIRED");
    });

    it("config options: set ones are listed in the evidence, an option the agent does not offer ends before any prompt (17)", async () => {
      const ok = await run(await setup("hello", record({ mode: "config", configOptions: { model: "b", effort: "y" } })));
      expect(ok.code).toBe(EXIT.ended);
      expect(evidenceOf(ok.result, "config_options")).toBe("effort=y,model=b");
      await rm(logFile);
      const bad = await run(await setup("hello", record({ mode: "config", configOptions: { model: "nope" } })));
      expect(bad.code).toBe(EXIT.endedBeforePrompt);
      expect(evidenceOf(bad.result, "turn_end")).toBe("failed:ACP_CONFIG_UNAVAILABLE");
      expect(evidenceOf(bad.result, "config_options")).toBeUndefined();
      expect(await methods()).not.toContain("session/prompt");
    });

    it("M5: the reviewer role refuses three requests and the result counts three", async () => {
      const digest = await setup("permission3");
      const { code, result } = await run(digest, { role: "reviewer" });
      expect(code).toBe(EXIT.ended);
      expect(String(result["outcome"])).toContain("3 permission request(s) refused");
    });

    it("M3: an unwritable result path gives one line and exit 16, never a throw", async () => {
      const digest = await setup("hello");
      const err: string[] = [];
      const missing = join(dir, "no-such-dir", "result.json");
      const args = ["run", "--instance", instanceFile, "--expect-digest", digest, "--role", "reviewer", "--prompt-file", promptFile, "--cwd", dir, "--result-file", missing, "--deadline-seconds", "30", "--contained-by", "x", "--at", AT];
      expect(await main(args, { stdout: () => {}, stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir })).toBe(EXIT.writeFailed);
      expect(err).toHaveLength(1);
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });

    describe("round 9: the program only creates its output files (R27 to R30)", () => {
      const sha = async (path: string): Promise<string> => createHash("sha256").update(await readFile(path)).digest("hex");
      const quiet = { stdout: () => {}, stderr: () => {}, signals: new EventEmitter() };
      /** What an entry looks like, so "left exactly as it was" is a comparison and not a guess. */
      const snapshot = async (path: string): Promise<string> => {
        const info = await lstat(path);
        const kind = info.isFile() ? `file:${await sha(path)}` : info.isSymbolicLink() ? `link:${await readlink(path)}` : info.isDirectory() ? "dir" : info.isFIFO() ? "fifo" : info.isSocket() ? "socket" : "other";
        return `${kind}:${info.ino}:${info.mode}`;
      };
      const sockets: Server[] = [];
      afterEach(async () => {
        await Promise.all(sockets.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
      });
      /** Every kind of directory entry that can stand at an output path. */
      const kinds: Record<string, (path: string) => Promise<void>> = {
        "regular file": (path) => writeFile(path, "my notes\n"),
        "earlier result of this program": (path) => writeFile(path, `${JSON.stringify({ schema: "datazup/lane-result/v1", status: "done" })}\n`),
        "symlink to a file": (path) => symlink(promptFile, path),
        "dangling symlink": (path) => symlink(join(dir, "nowhere"), path),
        "directory": (path) => mkdir(path),
        "FIFO": (path) =>
          new Promise<void>((resolve, reject) => {
            const child = spawn("mkfifo", [path], { stdio: "ignore" });
            child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("mkfifo"))));
          }),
        "socket": (path) =>
          new Promise<void>((resolve, reject) => {
            const server = createServer();
            sockets.push(server);
            server.once("error", reject);
            server.listen(path, () => resolve());
          }),
      };

      describe.each(Object.entries(kinds))("an existing %s", (_name, create) => {
        it.each(["result", "answer sidecar", "stderr sidecar"])("run: at the %s path it ends with exit 16, starts nothing and is left exactly as it was (R28 for FIFO and socket)", async (which) => {
          const digest = await setup("hello");
          const path = which === "result" ? resultFile : which === "answer sidecar" ? `${resultFile}.answer.txt` : `${resultFile}.agent-stderr.txt`;
          await create(path);
          const before = await snapshot(path);
          const { code, err, out } = await run(digest, { keep: true });
          expect(code).toBe(EXIT.writeFailed);
          expect(err).toHaveLength(1);
          expect(err[0]).toContain(path);
          expect(err[0]).toContain("already exists");
          expect(err[0]).toContain("nothing was removed or started");
          expect(out).toEqual([]);
          expect(await snapshot(path)).toBe(before);
          if (which !== "result") expect(existsSync(resultFile)).toBe(false);
          await expect(readFile(logFile, "utf8")).rejects.toThrow();
        });

        it("probe: at --out it ends with exit 16, starts nothing and is left exactly as it was", async () => {
          await setup("unused");
          const out = join(dir, "probe.json");
          await create(out);
          const before = await snapshot(out);
          const err: string[] = [];
          expect(await main(["probe", "--instance", instanceFile, "--out", out, "--at", AT], { ...quiet, stderr: (line) => err.push(line), cwd: dir })).toBe(EXIT.writeFailed);
          expect(err).toHaveLength(1);
          expect(err[0]).toContain("already exists");
          expect(err[0]).toContain("nothing was removed or started");
          expect(await snapshot(out)).toBe(before);
          await expect(readFile(logFile, "utf8")).rejects.toThrow();
        });
      });

      it("a path that cannot be checked (a parent that is a file) is exit 16 too, and nothing is started", async () => {
        const digest = await setup("hello");
        const { code, err } = await run(digest, { replace: { "--result-file": join(promptFile, "result.json") } });
        expect(code).toBe(EXIT.writeFailed);
        expect(err.join("\n")).toContain("nothing was removed or started");
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
      });

      it("an input at an output path (the prompt, the instance, a bound file, the executable, a sidecar that is the prompt, a link to the prompt) is never touched: exit 16", async () => {
        const bound = join(dir, "bound.js");
        await writeFile(bound, "console.log(1)\n");
        const boundSha = createHash("sha256").update("console.log(1)\n").digest("hex");
        const digest = await setup("hello", record({ boundFiles: [{ path: bound, sha256: boundSha }] }));
        const hard = join(dir, "hard.json");
        await link(promptFile, hard);
        const soft = join(dir, "soft.json");
        await symlink(promptFile, soft);
        for (const [name, target] of [["prompt", promptFile], ["instance", instanceFile], ["bound file", bound], ["executable", agentPath], ["hard link", hard], ["relative spelling", "./prompt.txt"], ["symlink", soft]] as const) {
          const before = await sha(promptFile);
          const { code } = await run(digest, { replace: { "--result-file": target }, keep: true });
          expect([name, code]).toEqual([name, EXIT.writeFailed]);
          expect(await sha(promptFile)).toBe(before);
        }
        expect(await sha(agentPath)).toBe(agentSha);
        // A record that does not parse, or a file that is not JSON, changes nothing: the path exists, so it stays.
        await writeFile(instanceFile, JSON.stringify({ ...record(), unrelated: 1 }));
        expect((await run(digest, { replace: { "--result-file": agentPath }, keep: true })).code).toBe(EXIT.writeFailed);
        await writeFile(instanceFile, "not json");
        expect((await run(digest, { replace: { "--result-file": agentPath }, keep: true })).code).toBe(EXIT.writeFailed);
        expect(await sha(agentPath)).toBe(agentSha);
        expect((await stat(agentPath)).mode & 0o111).not.toBe(0);
        const sidecarOwner = join(dir, "owner");
        await writeFile(`${sidecarOwner}.answer.txt`, "keep");
        expect((await run(digest, { replace: { "--result-file": sidecarOwner, "--prompt-file": `${sidecarOwner}.answer.txt` }, keep: true })).code).toBe(EXIT.writeFailed);
        expect(await readFile(`${sidecarOwner}.answer.txt`, "utf8")).toBe("keep");
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
      });

      it("probe: --out equal to the instance, the executable, or a link to either is exit 16 and the input is untouched", async () => {
        await setup("unused");
        const before = await sha(instanceFile);
        const soft = join(dir, "soft.json");
        await symlink(instanceFile, soft);
        for (const target of [instanceFile, agentPath, soft]) {
          expect(await main(["probe", "--instance", instanceFile, "--out", target, "--at", AT], { ...quiet, cwd: dir })).toBe(EXIT.writeFailed);
        }
        expect(await sha(instanceFile)).toBe(before);
        expect(await sha(agentPath)).toBe(agentSha);
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
      });

      it("a free path: the result is created with mode 0600 and no temp file stays", async () => {
        const digest = await setup("hello");
        const { code } = await run(digest);
        expect(code).toBe(EXIT.ended);
        expect((await lstat(resultFile)).mode & 0o777).toBe(0o600);
        expect((await readdir(dir)).filter((name) => name.endsWith(".tmp") || name.endsWith(".lnk"))).toEqual([]);
      });

      it("R27: an early end with the prompt named like the answer sidecar leaves the prompt, and still writes the cancelled result", async () => {
        const early = { on: (_signal: string, listener: () => void) => queueMicrotask(listener), off: () => {} };
        const digest = await setup("hello");
        const sidecar = `${resultFile}.answer.txt`;
        await writeFile(sidecar, "hello");
        const err: string[] = [];
        const args = ["run", "--instance", instanceFile, "--expect-digest", digest, "--role", "reviewer", "--prompt-file", sidecar, "--cwd", dir, "--result-file", resultFile, "--deadline-seconds", "30", "--contained-by", "x", "--at", AT];
        expect(await main(args, { stdout: () => {}, stderr: (line) => err.push(line), signals: early, cwd: dir })).toBe(EXIT.cancelled);
        expect(await readFile(sidecar, "utf8")).toBe("hello");
        expect(evidenceOf(JSON.parse(await readFile(resultFile, "utf8")) as Record<string, unknown>, "turn_end")).toBe("cancelled");
        // Without the early end the start check refuses the existing sidecar and removes nothing.
        await rm(resultFile);
        expect((await run(digest, { replace: { "--prompt-file": sidecar }, keep: true })).code).toBe(EXIT.writeFailed);
        expect(await readFile(sidecar, "utf8")).toBe("hello");
      });

      describe("an early signal or deadline still ends with a result, published exclusively", () => {
        const early = { on: (_signal: string, listener: () => void) => queueMicrotask(listener), off: () => {} };
        const earlyRun = async (digest: string): Promise<{ code: number; err: string[] }> => {
          const err: string[] = [];
          const args = ["run", "--instance", instanceFile, "--expect-digest", digest, "--role", "reviewer", "--prompt-file", promptFile, "--cwd", dir, "--result-file", resultFile, "--deadline-seconds", "30", "--contained-by", "x", "--at", AT];
          const code = await main(args, { stdout: () => {}, stderr: (line) => err.push(line), signals: early, cwd: dir });
          return { code, err };
        };

        it("(a) nothing at the result path: exit 10 and a valid cancelled result, no process", async () => {
          const digest = await setup("hello");
          expect((await earlyRun(digest)).code).toBe(EXIT.cancelled);
          const result = JSON.parse(await readFile(resultFile, "utf8")) as Record<string, unknown>;
          expect(validateLaneResult(result)).toEqual([]);
          expect(result["status"]).toBe("blocked");
          expect(evidenceOf(result, "turn_end")).toBe("cancelled");
          await expect(readFile(logFile, "utf8")).rejects.toThrow();
        });

        it("(b) an earlier result at the path: exit 16, the earlier file is exactly as it was, one line says no result of this run", async () => {
          const digest = await setup("hello");
          const earlier = `${JSON.stringify({ schema: "datazup/lane-result/v1", status: "done", marker: "OLD" })}\n`;
          await writeFile(resultFile, earlier);
          await writeFile(`${resultFile}.answer.txt`, "OLD ANSWER");
          const { code, err } = await earlyRun(digest);
          expect(code).toBe(EXIT.writeFailed);
          expect(err.join("\n")).toContain("left as it is");
          // Doubt (b): the entry may have been there before the run: the line does not say that it appeared.
          expect(err.join("\n")).not.toContain("appeared");
          expect(await readFile(resultFile, "utf8")).toBe(earlier);
          expect(await readFile(`${resultFile}.answer.txt`, "utf8")).toBe("OLD ANSWER");
        });
      });

      it("R29: a file that another process creates at the result path during the run is never replaced: exit 16, the file stays", async () => {
        const digest = await setup("wait", record({ mode: "ignore-cancel" }));
        const signals = new EventEmitter();
        const running = run(digest, { signals, deadline: "30" });
        await vi.waitFor(async () => expect(await methods()).toContain("session/prompt"), { timeout: 15_000 });
        await writeFile(resultFile, "FOREIGN\n");
        signals.emit("SIGHUP");
        const { code, err } = await running;
        expect(code).toBe(EXIT.writeFailed);
        expect(err.join("\n")).toContain("exists and was left as it is: no file of this run was written there");
        expect(await readFile(resultFile, "utf8")).toBe("FOREIGN\n");
        expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      });

      it("R29: the same for probe --out, created while the agent is slow to answer", async () => {
        await setup("unused", record({ mode: "slow" }));
        await writeFile(instanceFile, JSON.stringify(record({ argv: ["slow", logFile, "1500"] })));
        const out = join(dir, "probe.json");
        const err: string[] = [];
        const running = main(["probe", "--instance", instanceFile, "--out", out, "--at", AT], { ...quiet, stderr: (line) => err.push(line), cwd: dir });
        await vi.waitFor(async () => expect(await methods()).toContain("initialize"), { timeout: 15_000 });
        await writeFile(out, "FOREIGN\n");
        expect(await running).toBe(EXIT.writeFailed);
        expect(err.join("\n")).toContain("exists and was left as it is: no file of this run was written there");
        expect(await readFile(out, "utf8")).toBe("FOREIGN\n");
        expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      });

      it("R30: no non-test source of src/acp removes, renames over or truncates an entry other than its own temp file", async () => {
        const { readdirSync, readFileSync } = await import("node:fs");
        const folder = fileURLToPath(new URL("./", import.meta.url));
        const sources = readdirSync(folder).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
        const text = (name: string): string => readFileSync(join(folder, name), "utf8");
        const calls = (pattern: RegExp): Record<string, number> =>
          Object.fromEntries(sources.map((name) => [name, (text(name).match(pattern) ?? []).length] as const).filter(([, count]) => count > 0));
        expect(calls(/\b(?:rename|rm|rmdir|truncate|ftruncate|copyFile|writeFile|appendFile|createWriteStream)\s*\(/gu)).toEqual({ "cli-files.ts": 1 }); // handle.writeFile on this call's own temp file
        expect(calls(/\bunlink\s*\(/gu)).toEqual({ "cli-files.ts": 3 }); // the temp file of publishExclusive, and the two own files of checkPublishable
        expect(calls(/\blink\s*\(/gu)).toEqual({ "cli-files.ts": 2 }); // exclusive publication, and the start check's link between its own two files
        expect(text("cli-files.ts")).not.toMatch(/"w"|"a"|"r\+"|"w\+"/u);
      });
    });

    describe("round 10: the start check proves what publication needs, and a malformed digest is a usage error", () => {
      it("P4: a result name whose longest sidecar temp name is too long is exit 16 at the start: one line, nothing started, nothing left behind", async () => {
        const digest = await setup("hello");
        const tooLong = join(dir, `${"r".repeat(215)}.json`); // 220 characters: the stderr sidecar temp name would be 259
        const err: string[] = [];
        const args = ["run", "--instance", instanceFile, "--expect-digest", digest, "--role", "reviewer", "--prompt-file", promptFile, "--cwd", dir, "--result-file", tooLong, "--deadline-seconds", "30", "--contained-by", "x", "--at", AT];
        const before = (await readdir(dir)).sort();
        expect(await main(args, { stdout: () => {}, stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir })).toBe(EXIT.writeFailed);
        expect(err).toHaveLength(1);
        expect(err[0]).toContain("too long");
        expect(err[0]).toContain("nothing was started");
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
        expect((await readdir(dir)).sort()).toEqual(before);
      });

      it("a name that fits is checked with the sidecar's name and leaves no check file behind", async () => {
        const digest = await setup("hello");
        const fits = join(dir, `${"r".repeat(210)}.json`);
        const { code } = await run(digest, { replace: { "--result-file": fits }, keep: true });
        expect(code).toBe(EXIT.ended);
        expect((await readdir(dir)).filter((name) => name.endsWith(".tmp") || name.endsWith(".lnk"))).toEqual([]);
      });

      it("P9: run with a malformed --expect-digest is exit 2 before any file is touched, and a well-formed one that differs stays exit 13", async () => {
        const digest = await setup("hello");
        for (const bad of ["abc", `sha256:${"g".repeat(64)}`, "0".repeat(63), ""]) {
          const { code, err } = await run(digest, { replace: { "--expect-digest": bad }, keep: true });
          expect([bad, code]).toEqual([bad, EXIT.usage]);
          expect(err.join("\n")).toContain("--expect-digest");
          expect(existsSync(resultFile)).toBe(false);
          expect(existsSync(`${resultFile}.answer.txt`)).toBe(false);
        }
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
        expect((await run(digest, { replace: { "--expect-digest": `sha256:${"0".repeat(64)}` } })).code).toBe(EXIT.refusedBeforeStart);
      });
    });

    describe("round 9: publishExclusive", () => {
      it("creates a file with mode 0600, leaves no temp file, and refuses every existing entry without touching it", async () => {
        const { PublishError, publishExclusive } = await import("./cli-files.js");
        await publishExclusive(join(dir, "new.txt"), "content");
        expect(await readFile(join(dir, "new.txt"), "utf8")).toBe("content");
        expect((await lstat(join(dir, "new.txt"))).mode & 0o777).toBe(0o600);
        await writeFile(join(dir, "old.txt"), "OLD");
        await symlink(join(dir, "nowhere"), join(dir, "dangling"));
        for (const name of ["old.txt", "dangling"]) {
          await expect(publishExclusive(join(dir, name), "NEW")).rejects.toMatchObject({ reason: "exists" });
          await expect(publishExclusive(join(dir, name), "NEW")).rejects.toBeInstanceOf(PublishError);
        }
        expect(await readFile(join(dir, "old.txt"), "utf8")).toBe("OLD");
        expect(await readlink(join(dir, "dangling"))).toBe(join(dir, "nowhere"));
        await expect(publishExclusive(join(dir, "no-such-dir", "x"), "NEW")).rejects.toMatchObject({ reason: "failed" });
        expect((await readdir(dir)).filter((name) => name.endsWith(".tmp")).sort()).toEqual([]);
      });
    });

    describe("A1: probe --expect-digest", () => {
      const probeArgs = (out: string, extra: string[]): string[] => ["probe", "--instance", instanceFile, "--out", out, "--at", AT, ...extra];
      const quiet = { stdout: () => {}, stderr: () => {} };

      it("the right digest (with or without the sha256: prefix) starts and probes the fixture", async () => {
        const digest = await setup("unused");
        const out = join(dir, "probe.json");
        expect(await main(probeArgs(out, ["--expect-digest", digest]), { ...quiet, cwd: dir })).toBe(EXIT.ended);
        expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({ protocolVersion: 1, instanceDigest: digest });
        await rm(out);
        expect(await main(probeArgs(out, ["--expect-digest", digest.slice("sha256:".length)]), { ...quiet, cwd: dir })).toBe(EXIT.ended);
      });

      it("a wrong digest is refused with exit 13, starts nothing and leaves no probe record", async () => {
        await setup("unused");
        const out = join(dir, "probe.json");
        const err: string[] = [];
        expect(await main(probeArgs(out, ["--expect-digest", `sha256:${"0".repeat(64)}`]), { stdout: () => {}, stderr: (line) => err.push(line), cwd: dir })).toBe(EXIT.refusedBeforeStart);
        expect(err.join("\n")).toContain("digest_mismatch");
        expect(existsSync(out)).toBe(false);
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
      });

      it("a malformed value is a usage error (exit 2) and leaves an earlier output file untouched", async () => {
        await setup("unused");
        const out = join(dir, "probe.json");
        await writeFile(out, "OLD");
        for (const bad of ["abc", `sha256:${"g".repeat(64)}`, "0".repeat(63)]) {
          expect(await main(probeArgs(out, ["--expect-digest", bad]), { ...quiet, cwd: dir })).toBe(EXIT.usage);
        }
        expect(await readFile(out, "utf8")).toBe("OLD");
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
      });
    });

    describe("S9: SIGHUP ends a command like SIGTERM", () => {
      it("run: a SIGHUP during a turn cancels it with exit 10 and a result", async () => {
        const digest = await setup("wait", record({ mode: "ignore-cancel" }));
        const signals = new EventEmitter();
        const running = run(digest, { signals, deadline: "30" });
        await vi.waitFor(async () => expect(await methods()).toContain("session/prompt"), { timeout: 15_000 });
        signals.emit("SIGHUP");
        const { code, result } = await running;
        expect(code).toBe(EXIT.cancelled);
        expect(evidenceOf(result, "turn_end")).toBe("cancelled");
        expect(signals.listenerCount("SIGHUP")).toBe(0);
      });

      it("probe: a SIGHUP while the agent is silent ends it with exit 10", async () => {
        await setup("unused", record({ mode: "init-hangs" }));
        const signals = new EventEmitter();
        const running = main(["probe", "--instance", instanceFile, "--out", join(dir, "p.json"), "--at", AT], { stdout: () => {}, stderr: () => {}, signals, cwd: dir });
        await vi.waitFor(async () => expect(await methods()).toContain("initialize"), { timeout: 15_000 });
        signals.emit("SIGHUP");
        expect(await running).toBe(EXIT.cancelled);
        expect(signals.listenerCount("SIGHUP")).toBe(0);
      });

      it("digest registers SIGHUP like the other signals and removes it again", async () => {
        await setup("unused");
        const signals = new EventEmitter();
        const seen: number[] = [];
        signals.on("newListener", (name) => name === "SIGHUP" && seen.push(1));
        expect(await main(["digest", "--instance", instanceFile], { stdout: () => {}, stderr: () => {}, signals, cwd: dir })).toBe(EXIT.ended);
        expect(seen).toHaveLength(1);
        expect(signals.listenerCount("SIGHUP")).toBe(0);
      });
    });

    it("M3: probe reports a failure of its own with the failed code, and an unwritable output with 16", async () => {
      await setup("unused", record({ mode: "v2" }));
      const out = join(dir, "probe.json");
      const err: string[] = [];
      expect(await main(["probe", "--instance", instanceFile, "--out", out], { stdout: () => {}, stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir })).toBe(EXIT.failed);
      expect(err.join()).toContain("ACP_PROTOCOL_VERSION");
      await setup("unused");
      expect(await main(["probe", "--instance", instanceFile, "--out", join(dir, "nope", "p.json")], { stdout: () => {}, stderr: () => {}, signals: new EventEmitter(), cwd: dir })).toBe(EXIT.writeFailed);
    });

    it("exit 17: an agent that does not offer the pinned mode ends before any prompt", async () => {
      const digest = await setup("hello", record({ mode: "modes", sessionMode: "plan" }));
      const { code, result } = await run(digest);
      expect(code).toBe(EXIT.endedBeforePrompt);
      expect(evidenceOf(result, "turn_end")).toBe("failed:ACP_MODE_UNAVAILABLE");
      expect(await methods()).not.toContain("session/prompt");
    });

    it("exit 12 stays for a failure after the prompt was sent", async () => {
      const digest = await setup("die");
      expect((await run(digest)).code).toBe(EXIT.failed);
    });

    it("keeps the agent's stderr tail in a 0600 file next to the result when the run does not end with exit 0, and never in the result", async () => {
      const digest = await setup("stderr-die");
      const { code, result } = await run(digest);
      expect(code).toBe(EXIT.failed);
      const file = `${resultFile}.agent-stderr.txt`;
      expect(await readFile(file, "utf8")).toContain("AGENT-STDERR-LINE");
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(JSON.stringify(result)).not.toContain("AGENT-STDERR-LINE");
    });

    it("writes no stderr file for a run that ends with exit 0", async () => {
      const digest = await setup("hello");
      expect((await run(digest)).code).toBe(EXIT.ended);
      expect(existsSync(`${resultFile}.agent-stderr.txt`)).toBe(false);
    });

    it("never follows a symlink at the result path, and never replaces it", async () => {
      const digest = await setup("hello");
      const target = join(dir, "victim.txt");
      await writeFile(target, "keep");
      await symlink(target, resultFile);
      expect((await run(digest, { keep: true })).code).toBe(EXIT.writeFailed);
      expect(await readFile(target, "utf8")).toBe("keep");
      expect((await lstat(resultFile)).isSymbolicLink()).toBe(true);
      expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    });

    it("a repeated flag, a value starting with --, an invalid --packet and an invalid --at are usage errors", async () => {
      const digest = await setup("hello");
      expect((await run(digest, { extra: ["--role", "reviewer"] })).err[0]).toContain("twice");
      expect((await run(digest, { extra: ["--cwd", "--role"] })).code).toBe(EXIT.usage);
      const badValue = await main(["run", "--instance", "--cwd"], { stdout: () => {}, stderr: () => {}, cwd: dir });
      expect(badValue).toBe(EXIT.usage);
      for (const extra of [["--packet", "not a packet"], ["--packet", "acp-run-20261225"], ["--at", "yesterday"], ["--at", "2026-02-30T00:00:00Z"]]) {
        expect((await run(digest, { extra })).code).toBe(EXIT.usage);
      }
      expect((await run(digest, { extra: ["--packet", "ACP-DZA-RUNNER-NINEL-20261225-R1"] })).code).toBe(EXIT.ended);
      expect(await main(["probe", "--instance", instanceFile, "--out", join(dir, "p.json"), "--at", "bad"], { stdout: () => {}, stderr: () => {}, cwd: dir })).toBe(EXIT.usage);
    });

    it("a signal that arrives while the files are read still gives a result, and starts no process", async () => {
      const digest = await setup("hello");
      const early = { on: (_signal: string, listener: () => void) => queueMicrotask(listener), off: () => {} };
      const out: string[] = [];
      const args = ["run", "--instance", instanceFile, "--expect-digest", digest, "--role", "reviewer", "--prompt-file", promptFile, "--cwd", dir, "--result-file", resultFile, "--deadline-seconds", "30", "--contained-by", "x", "--at", AT];
      expect(await main(args, { stdout: (line) => out.push(line), stderr: () => {}, signals: early, cwd: dir })).toBe(EXIT.cancelled);
      expect(validateLaneResult(JSON.parse(await readFile(resultFile, "utf8")))).toEqual([]);
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });

    it("a signal during probe ends it with the cancelled code and leaves no output", async () => {
      await setup("unused", record({ mode: "init-hangs" }));
      const out = join(dir, "probe.json");
      const signals = new EventEmitter();
      const running = main(["probe", "--instance", instanceFile, "--out", out], { stdout: () => {}, stderr: () => {}, signals, cwd: dir });
      await vi.waitFor(async () => expect(await methods()).toContain("initialize"), { timeout: 15_000 });
      signals.emit("SIGTERM");
      expect(await running).toBe(EXIT.cancelled);
      expect(existsSync(out)).toBe(false);
    });

    it("digest prints the canonical digest as one hex line, and refuses an invalid record with 13", async () => {
      const digest = await setup("unused");
      const lines: string[] = [];
      expect(await main(["digest", "--instance", instanceFile], { stdout: (line) => lines.push(line), stderr: () => {}, cwd: dir })).toBe(EXIT.ended);
      expect(lines).toEqual([digest.slice("sha256:".length)]);
      await writeFile(instanceFile, JSON.stringify({ ...record(), extra: 1 }));
      const err: string[] = [];
      expect(await main(["digest", "--instance", instanceFile], { stdout: () => {}, stderr: (line) => err.push(line), cwd: dir })).toBe(EXIT.refusedBeforeStart);
      expect(err.join()).toContain("record_invalid");
      expect(await main(["digest"], { stdout: () => {}, stderr: () => {}, cwd: dir })).toBe(EXIT.usage);
    });
  });

  describe("review 3 fixes", () => {
    const gcPid = (): number => Number(readFileSync(`${logFile}.gcpid`, "utf8"));
    const killGc = (): void => {
      try {
        process.kill(gcPid(), "SIGKILL");
      } catch {
        // Gone already.
      }
    };

    it("M-1: an agent that exits while a detached grandchild holds its stderr still ends the run with a result and the stderr file", async () => {
      const digest = await setup("grandchild-exit");
      const started = Date.now();
      try {
        const { code, result } = await run(digest);
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(code).toBe(EXIT.failed);
        expect(validateLaneResult(result)).toEqual([]);
        expect(await readFile(`${resultFile}.agent-stderr.txt`, "utf8")).toContain("AGENT-STDERR-GC");
        expect(Number(evidenceOf(result, "agent_stderr_bytes"))).toBeGreaterThan(0);
      } finally {
        killGc();
      }
    }, 30_000);

    it("M-1: a cancelled agent that ignores the cancel while a grandchild holds its stderr still ends with exit 10 and a result", async () => {
      const digest = await setup("grandchild-wait", record({ mode: "ignore-cancel" }));
      const signals = new EventEmitter();
      const running = run(digest, { signals });
      try {
        await vi.waitFor(() => expect(existsSync(`${logFile}.gcpid`)).toBe(true), { timeout: 15_000 });
        const started = Date.now();
        signals.emit("SIGTERM");
        const { code, result } = await running;
        expect(Date.now() - started).toBeLessThan(15_000);
        expect(code).toBe(EXIT.cancelled);
        expect(validateLaneResult(result)).toEqual([]);
        expect(await readFile(`${resultFile}.agent-stderr.txt`, "utf8")).toContain("AGENT-STDERR-GC");
      } finally {
        killGc();
      }
    }, 40_000);

    it("a signal while the session is being set up ends the run as cancelled, with a result and no prompt", async () => {
      const digest = await setup("hello", record({ mode: "new-hangs" }));
      const signals = new EventEmitter();
      const running = run(digest, { signals });
      await vi.waitFor(async () => expect(await methods()).toContain("session/new"), { timeout: 15_000 });
      signals.emit("SIGTERM");
      const { code, result } = await running;
      expect(code).toBe(EXIT.cancelled);
      expect(validateLaneResult(result)).toEqual([]);
      expect(await methods()).not.toContain("session/prompt");
    });

    it("a signal after the turn has ended, while the result is written, changes neither the exit code nor the result", async () => {
      const digest = await setup("hello");
      const signals = new EventEmitter();
      const running = run(digest, { signals });
      await vi.waitFor(() => expect(existsSync(`${resultFile}.answer.txt`)).toBe(true), { timeout: 15_000 });
      signals.emit("SIGTERM");
      const { code, result } = await running;
      expect(code).toBe(EXIT.ended);
      expect(validateLaneResult(result)).toEqual([]);
      expect(result["status"]).toBe("done");
      expect(evidenceOf(result, "turn_end")).toBe("ended");
    });

    it("a config_option_update that confirms the value just set does not end the run", async () => {
      const { code, result } = await run(await setup("hello", record({ mode: "config-confirm", configOptions: { model: "b" } })));
      expect(code).toBe(EXIT.ended);
      expect(evidenceOf(result, "config_options")).toBe("model=b");
    });

    it("L-11: a probe whose agent leaves a grandchild holding stderr still returns", async () => {
      await setup("unused", record({ mode: "gc-init" }));
      const parsed = JSON.parse(await readFile(instanceFile, "utf8")) as AcpAgentInstanceRecord;
      const started = Date.now();
      try {
        const probe = await probeAcpInstance({ selection: { record: parsed }, launcher: createPlainAcpLauncher({ stderrTail: new StderrTail() }), cwd: dir, withSession: false, at: AT });
        expect(probe.protocolVersion).toBe(1);
        expect(Date.now() - started).toBeLessThan(10_000);
      } finally {
        killGc();
      }
    }, 30_000);

    describe("bound files at the CLI", () => {
      let bound: string;
      let boundSha: string;
      beforeEach(async () => {
        bound = join(dir, "bound.txt");
        await writeFile(bound, "bound content");
        boundSha = createHash("sha256").update("bound content").digest("hex");
      });

      it("run: a matching file starts the agent, a changed file exits 13 and starts no process", async () => {
        const digest = await setup("hello", record({ boundFiles: [{ path: bound, sha256: boundSha }] }));
        expect((await run(digest)).code).toBe(EXIT.ended);
        await rm(logFile);
        await writeFile(bound, "changed");
        const refused = await run(digest);
        expect(refused.code).toBe(EXIT.refusedBeforeStart);
        expect(validateLaneResult(refused.result)).toEqual([]);
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
      });

      it("probe: a changed file exits 13 and starts no process", async () => {
        await setup("unused", record({ boundFiles: [{ path: bound, sha256: boundSha }] }));
        await writeFile(bound, "changed");
        const out = join(dir, "probe.json");
        expect(await main(["probe", "--instance", instanceFile, "--out", out], { stdout: () => {}, stderr: () => {}, cwd: dir })).toBe(EXIT.refusedBeforeStart);
        expect(existsSync(out)).toBe(false);
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
      });

      it("digest: the bound file hash is part of the digest, so a record with another hash does not match the expected digest", async () => {
        const good = await setup("hello", record({ boundFiles: [{ path: bound, sha256: boundSha }] }));
        const other = acpInstanceDigest(record({ boundFiles: [{ path: bound, sha256: "3".repeat(64) }] }));
        expect(other).not.toBe(good);
        await writeFile(instanceFile, JSON.stringify(record({ boundFiles: [{ path: bound, sha256: "3".repeat(64) }] })));
        expect((await run(good)).code).toBe(EXIT.refusedBeforeStart);
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
      });
    });

    describe("from the repeat live turns", () => {
      it("a session mode the agent does not offer: exit 17 and the evidence names the mode and says not offered", async () => {
        const { code, result } = await run(await setup("hello", record({ mode: "modes", sessionMode: "nope" })));
        expect(code).toBe(EXIT.endedBeforePrompt);
        expect(evidenceOf(result, "turn_end")).toBe("failed:ACP_MODE_UNAVAILABLE");
        expect(validateLaneResult(result)).toEqual([]);
        expect(evidenceOf(result, "refused_setting")).toMatch(/nope.*not offered/u);
        expect(evidenceOf(result, "config_options")).toBeUndefined();
      });

      it("a session mode the agent refuses: the evidence says refused by the agent", async () => {
        const { code, result } = await run(await setup("hello", record({ mode: "modes-refuse", sessionMode: "approve" })));
        expect(code).toBe(EXIT.endedBeforePrompt);
        expect(evidenceOf(result, "refused_setting")).toMatch(/approve.*refused by the agent/u);
      });

      it("a config option value the agent does not offer: the evidence names the option and the value", async () => {
        const { code, result } = await run(await setup("hello", record({ mode: "config", configOptions: { model: "nope" } })));
        expect(code).toBe(EXIT.endedBeforePrompt);
        expect(evidenceOf(result, "turn_end")).toBe("failed:ACP_CONFIG_UNAVAILABLE");
        expect(validateLaneResult(result)).toEqual([]);
        expect(evidenceOf(result, "refused_setting")).toMatch(/model=nope.*not offered/u);
      });

      it("a config option the agent refuses: the evidence says refused by the agent", async () => {
        const { code, result } = await run(await setup("hello", record({ mode: "config-refuse", configOptions: { model: "b" } })));
        expect(code).toBe(EXIT.endedBeforePrompt);
        expect(evidenceOf(result, "refused_setting")).toMatch(/model=b.*refused by the agent/u);
      });

      it("a run that ends well has no refused_setting evidence", async () => {
        const { result } = await run(await setup("hello"));
        expect(evidenceOf(result, "refused_setting")).toBeUndefined();
      });

      it("the evidence always states the stderr tail size: 0 for a clean run, the file size for a failed one", async () => {
        const clean = await run(await setup("hello"));
        expect(evidenceOf(clean.result, "agent_stderr_bytes")).toBe("0");
        expect(validateLaneResult(clean.result)).toEqual([]);
        const failed = await run(await setup("stderr-die"));
        expect(failed.code).toBe(EXIT.failed);
        const size = (await stat(`${resultFile}.agent-stderr.txt`)).size;
        expect(size).toBeGreaterThan(0);
        expect(evidenceOf(failed.result, "agent_stderr_bytes")).toBe(String(size));
        expect(validateLaneResult(failed.result)).toEqual([]);
        await rm(`${resultFile}.agent-stderr.txt`);
        const quiet = await run(await setup("die"));
        expect(quiet.code).toBe(EXIT.failed);
        expect(existsSync(`${resultFile}.agent-stderr.txt`)).toBe(false);
        expect(evidenceOf(quiet.result, "agent_stderr_bytes")).toBe("0");
      });
    });
  });

  describe("dzup-acp probe", () => {
    it("writes the probe record, initialize only by default", async () => {
      const digest = await setup("unused");
      const out = join(dir, "probe.json");
      const lines: string[] = [];
      const code = await main(["probe", "--instance", instanceFile, "--out", out, "--at", AT, "--cwd", dir], { stdout: (line) => lines.push(line), stderr: () => {}, cwd: dir });
      expect(code).toBe(EXIT.ended);
      const probe = JSON.parse(await readFile(out, "utf8")) as Record<string, unknown>;
      expect(probe).toMatchObject({ schema: "datazup/acp-probe/v1", at: AT, instanceDigest: digest, protocolVersion: 1 });
      expect(typeof probe["startupMs"]).toBe("number");
      expect(probe).not.toHaveProperty("session");
      expect(await methods()).toEqual(["initialize"]);
    });

    it("opens one session with --session and still sends no prompt", async () => {
      await setup("unused");
      const out = join(dir, "probe.json");
      expect(await main(["probe", "--instance", instanceFile, "--session", "--out", out, "--cwd", dir], { stdout: () => {}, stderr: () => {}, cwd: dir })).toBe(EXIT.ended);
      expect((JSON.parse(await readFile(out, "utf8")) as { session: { ok: boolean } }).session.ok).toBe(true);
      expect(await methods()).toEqual(["initialize", "session/new"]);
    });

    it("refuses before start on a changed executable, and exits 2 on a missing flag", async () => {
      await setup("unused", record({ binarySha256: "2".repeat(64) }));
      const out = join(dir, "probe.json");
      expect(await main(["probe", "--instance", instanceFile, "--out", out], { stdout: () => {}, stderr: () => {}, cwd: dir })).toBe(EXIT.refusedBeforeStart);
      expect(await main(["probe", "--instance", instanceFile], { stdout: () => {}, stderr: () => {}, cwd: dir })).toBe(EXIT.usage);
      expect(existsSync(out)).toBe(false);
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  describe("S11: the library does not run the program when a host bundles it", () => {
    it("a host that bundles the library into its own one file runs only its own code", async () => {
      const hostDir = await mkdtemp(join(tmpdir(), "acp-host-"));
      try {
        const library = fileURLToPath(new URL("./index.ts", import.meta.url));
        await writeFile(join(hostDir, "host.ts"), `import { dzupAcpMain } from ${JSON.stringify(library)};\nconsole.log("host-ran", typeof dzupAcpMain);\n`);
        const esbuild = join(PACKAGE_DIR, "../../node_modules/esbuild/bin/esbuild");
        const built = await spawnOnce(process.execPath, [esbuild, join(hostDir, "host.ts"), "--bundle", "--format=esm", "--platform=node", `--outfile=${join(hostDir, "host.mjs")}`, "--log-level=error", "--banner:js=import { createRequire as __r } from 'node:module';const require = __r(import.meta.url);"], hostDir);
        expect(built.code).toBe(0);
        // The host's own arguments are the program's own arguments, as with `main(["--version"])`.
        const started = Date.now();
        const { code, stdout, stderr } = await spawnOnce(process.execPath, [join(hostDir, "host.mjs"), "--version"], hostDir);
        expect(stdout).toBe("host-ran function\n");
        expect(stderr).toBe("");
        expect(code).toBe(0);
        // No 2 s exit timer of the program.
        expect(Date.now() - started).toBeLessThan(1_900);
      } finally {
        await rm(hostDir, { recursive: true, force: true });
      }
    }, 60_000);

    it("the library entry module does not carry the start-up code", async () => {
      const source = await readFile(fileURLToPath(new URL("./cli.ts", import.meta.url)), "utf8");
      expect(source).not.toContain("process.argv");
      expect(source).not.toMatch(/process\.exit\(/u);
      expect(source).not.toContain("import.meta.url");
    });
  });

  // -------------------------------------------------------------------------
  describe("the one-file program", () => {
    let bundleDir: string;
    let emptyDir: string;
    let bundle: string;

    beforeAll(async () => {
      bundleDir = await mkdtemp(join(tmpdir(), "acp-bin-build-"));
      emptyDir = await mkdtemp(join(tmpdir(), "acp-bin-empty-"));
      const tsup = join(PACKAGE_DIR, "../../node_modules/tsup/dist/cli-default.js");
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [tsup, "--config", "tsup.config.ts"], {
          cwd: PACKAGE_DIR,
          env: { ...process.env, DZUP_ACP_BIN_ONLY: "1", DZUP_ACP_BIN_OUT: bundleDir },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => (output += chunk));
        child.stderr.on("data", (chunk: Buffer) => (output += chunk));
        child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`tsup exit ${code}: ${output.slice(-2000)}`))));
      });
      // Copy the single file alone into an empty directory: no node_modules, no package.json, no sibling file.
      bundle = join(emptyDir, "dzup-acp.mjs");
      await copyFile(join(bundleDir, "dzup-acp.mjs"), bundle);
    }, 240_000);
    afterAll(async () => {
      await rm(bundleDir, { recursive: true, force: true });
      await rm(emptyDir, { recursive: true, force: true });
    });

    const nodes = ["/usr/bin/node", process.execPath].filter((node, index, all) => existsSync(node) && all.indexOf(node) === index);

    it("is a single file and imports nothing but node: builtins", async () => {
      expect(await readdir(emptyDir)).toEqual(["dzup-acp.mjs"]);
      expect(await readdir(bundleDir)).toEqual(["dzup-acp.mjs"]);
      const source = await readFile(bundle, "utf8");
      expect(source.startsWith("#!/usr/bin/env node\n")).toBe(true);
      const specifiers = new Set<string>();
      for (const pattern of [/\bfrom\s*["']([^"']+)["']/gu, /(?:^|[^.\w])import\s*["']([^"']+)["']/gu, /\bimport\(\s*["']([^"']+)["']\s*\)/gu, /\brequire\(\s*["']([^"']+)["']\s*\)/gu]) {
        for (const match of source.matchAll(pattern)) specifiers.add(match[1] as string);
      }
      expect(specifiers.size).toBeGreaterThan(3);
      expect([...specifiers].filter((specifier) => !specifier.startsWith("node:"))).toEqual([]);
      expect(source).not.toContain("@dzupagent/");
      expect(source).not.toContain("@agentclientprotocol/sdk\"");
    });

    it.each(nodes)("prints its version under %s from an empty directory", async (node) => {
      const { code, stdout } = await spawnOnce(node, [bundle, "--version"], emptyDir);
      expect(code).toBe(0);
      expect(stdout.trim()).toBe("dzup-acp 1 (acp protocol 1)");
    });

    it.each(nodes)("probes the fixture agent under %s", async (node) => {
      await setup("unused");
      const out = join(emptyDir, "probe.json");
      const { code } = await spawnOnce(node, [bundle, "probe", "--instance", instanceFile, "--session", "--out", out, "--cwd", dir], emptyDir);
      expect(code).toBe(0);
      expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({ protocolVersion: 1, session: { ok: true } });
      await rm(out);
    });

    it.each(nodes)("runs one prompt to its end under %s and writes a valid result", async (node) => {
      const digest = await setup("hello");
      const { code } = await spawnOnce(node, runArgs(bundle, digest), emptyDir);
      expect(code).toBe(EXIT.ended);
      expect(validateLaneResult(JSON.parse(await readFile(resultFile, "utf8")))).toEqual([]);
    });

    it("exits with the cancelled code on a real SIGTERM during a turn, after an ACP cancel", async () => {
      const digest = await setup("wait");
      const child = spawn(process.execPath, runArgs(bundle, digest), { cwd: emptyDir, stdio: ["ignore", "pipe", "pipe"] });
      const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
      await vi.waitFor(async () => expect(await methods()).toContain("session/prompt"), { timeout: 20_000 });
      child.kill("SIGTERM");
      expect(await closed).toBe(EXIT.cancelled);
      expect(await methods()).toContain("session/cancel");
      expect(validateLaneResult(JSON.parse(await readFile(resultFile, "utf8")))).toEqual([]);
    });

    it.each(["digest", "probe", "run"])("S2: %s with a FIFO as the instance file ends the process itself with exit 13 within 5 s", async (command) => {
      const digest = await setup("hello");
      const fifo = join(emptyDir, `${command}.fifo`);
      await new Promise<void>((resolve, reject) => {
        const child = spawn("mkfifo", [fifo], { stdio: "ignore" });
        child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("mkfifo"))));
      });
      const args = command === "digest" ? [bundle, "digest", "--instance", fifo]
        : command === "probe" ? [bundle, "probe", "--instance", fifo, "--out", join(emptyDir, "probe-fifo.json")]
        : [...runArgs(bundle, digest).map((arg) => (arg === instanceFile ? fifo : arg))];
      const child = spawn(process.execPath, args, { cwd: emptyDir, stdio: ["ignore", "pipe", "pipe"] });
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
      // sleep-ok: upper bound of a race against a real child process; it never runs out in a passing test
      const timer = new Promise<"alive">((resolve) => setTimeout(() => resolve("alive"), 5_000));
      const outcome = await Promise.race([closed, timer]);
      if (outcome === "alive") child.kill("SIGKILL");
      expect(outcome).not.toBe("alive");
      expect(outcome).toMatchObject({ code: EXIT.refusedBeforeStart });
    }, 30_000);

    it("S5, S9: a real SIGKILL leaves no result file (nothing was written before it), and a real SIGHUP ends the run with exit 10 and a result", async () => {
      const digest = await setup("wait", record({ mode: "ignore-cancel" }));
      const killed = spawn(process.execPath, runArgs(bundle, digest), { cwd: emptyDir, stdio: ["ignore", "pipe", "pipe"] });
      const killedClosed = new Promise<number | null>((resolve) => killed.once("close", (code) => resolve(code)));
      await vi.waitFor(async () => expect(await methods()).toContain("session/prompt"), { timeout: 20_000 });
      killed.kill("SIGKILL");
      await killedClosed;
      expect(existsSync(resultFile)).toBe(false);
      await rm(logFile, { force: true });
      const hung = spawn(process.execPath, runArgs(bundle, digest), { cwd: emptyDir, stdio: ["ignore", "pipe", "pipe"] });
      const hungClosed = new Promise<number | null>((resolve) => hung.once("close", (code) => resolve(code)));
      await vi.waitFor(async () => expect(await methods()).toContain("session/prompt"), { timeout: 20_000 });
      hung.kill("SIGHUP");
      expect(await hungClosed).toBe(EXIT.cancelled);
      expect(validateLaneResult(JSON.parse(await readFile(resultFile, "utf8")))).toEqual([]);
    }, 60_000);

    it.each(nodes)("P1: under the node permission model (%s) run and probe refuse with exit 13 and never start the agent", async (node) => {
      const digest = await setup("hello");
      const flags = ["--permission", "--allow-fs-read=*", `--allow-fs-write=${dir}`, `--allow-fs-write=${emptyDir}`, "--allow-child-process"];
      const probed = await spawnOnce(node, [...flags, bundle, "probe", "--instance", instanceFile, "--out", join(emptyDir, "perm-probe.json")], emptyDir);
      expect(probed.stderr).toContain("launcher_refused");
      expect(probed.stderr).toContain("NODE_OPTIONS");
      expect(probed.code).toBe(EXIT.refusedBeforeStart);
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
      const ran = await spawnOnce(node, [...flags, ...runArgs(bundle, digest)], emptyDir);
      expect(ran.code).toBe(EXIT.refusedBeforeStart);
      // `run` names the reason like `probe` does: on stderr and in the result file.
      expect(ran.stderr).toContain("refused:launcher_refused");
      expect(ran.stderr).toContain("NODE_OPTIONS");
      expect(JSON.parse(await readFile(resultFile, "utf8")).evidence).toContainEqual({ kind: "turn_end", ref: "refused:launcher_refused" });
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    }, 30_000);

    it("refuses before start from the bundle too", async () => {
      await setup("hello");
      const { code } = await spawnOnce(process.execPath, runArgs(bundle, `sha256:${"0".repeat(64)}`), emptyDir);
      expect(code).toBe(EXIT.refusedBeforeStart);
      await expect(readFile(logFile, "utf8")).rejects.toThrow();
    });

    it("leaves a plain file, executable by node, of a size worth pinning", async () => {
      const info = await stat(bundle);
      expect(info.isFile()).toBe(true);
      expect(info.size).toBeGreaterThan(10_000);
      await mkdir(join(emptyDir, "unused"), { recursive: true });
    });

    function runArgs(file: string, digest: string): string[] {
      return [file, "run", "--instance", instanceFile, "--expect-digest", digest, "--role", "reviewer", "--prompt-file", promptFile, "--cwd", dir, "--result-file", resultFile, "--deadline-seconds", "60", "--contained-by", "bundle test"];
    }
  });

  describe("review 5 fixes", () => {
    it("R5: a signal that came first is not turned into a timeout by the deadline that follows", async () => {
      const digest = await setup("wait", record({ mode: "ignore-cancel" }));
      const signals = new EventEmitter();
      const running = run(digest, { signals, deadline: "1" });
      await vi.waitFor(async () => expect(await methods()).toContain("session/prompt"), { timeout: 15_000 });
      signals.emit("SIGTERM");
      const { code, result } = await running;
      expect(code).toBe(EXIT.cancelled);
      expect(evidenceOf(result, "turn_end")).toBe("cancelled");
    });

    describe("R6, S2: a FIFO is not a regular file and is refused at once", () => {
      let fifo: string;
      beforeEach(async () => {
        fifo = join(dir, "blocked.fifo");
        await new Promise<void>((resolve, reject) => {
          const child = spawn("mkfifo", [fifo], { stdio: "ignore" });
          child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("mkfifo"))));
        });
      });

      it("a FIFO as the prompt file: refused as unreadable input (exit 13) with a result, no process", async () => {
        const digest = await setup("hello");
        const started = Date.now();
        const { code, result } = await run(digest, { deadline: "30", replace: { "--prompt-file": fifo } });
        expect(code).toBe(EXIT.refusedBeforeStart);
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(validateLaneResult(result)).toEqual([]);
        await expect(readFile(logFile, "utf8")).rejects.toThrow();
      });

      it("a FIFO as the instance file: refused as unreadable input (exit 13) with a result", async () => {
        const digest = await setup("hello");
        const signals = new EventEmitter();
        const started = Date.now();
        const { code, result } = await run(digest, { signals, deadline: "30", replace: { "--instance": fifo } });
        expect(code).toBe(EXIT.refusedBeforeStart);
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(validateLaneResult(result)).toEqual([]);
      });

      it("S2: a device (/dev/zero) as the instance file is refused the same way", async () => {
        const digest = await setup("hello");
        const { code } = await run(digest, { deadline: "30", replace: { "--instance": "/dev/zero" } });
        expect(code).toBe(EXIT.refusedBeforeStart);
      });
    });

    it("R10: answer and stderr files of an earlier run do not stay beside a new result", async () => {
      const digest = await setup("hello");
      await writeFile(`${resultFile}.answer.txt`, "OLD ANSWER");
      await writeFile(`${resultFile}.agent-stderr.txt`, "OLD STDERR");
      expect((await run(`sha256:${"0".repeat(64)}`)).code).toBe(EXIT.refusedBeforeStart);
      expect(existsSync(`${resultFile}.answer.txt`)).toBe(false);
      expect(existsSync(`${resultFile}.agent-stderr.txt`)).toBe(false);
      await writeFile(`${resultFile}.agent-stderr.txt`, "OLD STDERR");
      expect((await run(digest)).code).toBe(EXIT.ended);
      expect(await readFile(`${resultFile}.answer.txt`, "utf8")).toBe("hello:ok");
      expect(existsSync(`${resultFile}.agent-stderr.txt`)).toBe(false);
    });

    it("R14: the prompt file may be as large as the record's own cap says, up to its ceiling", async () => {
      const big = "a".repeat(1.5 * 1024 * 1024);
      const limits = { maxPromptBytes: 2 * 1024 * 1024, maxFrameBytes: 4 * 1024 * 1024, maxTurnTextBytes: 4 * 1024 * 1024 };
      const digest = await setup(big, record({ limits }));
      expect((await run(digest)).code).toBe(EXIT.ended);
      // Over the record's cap: refused as unreadable input, no process.
      const over = await setup("a".repeat(2 * 1024 * 1024 + 1), record({ limits }));
      expect((await run(over)).code).toBe(EXIT.refusedBeforeStart);
      // No record limit: the 1 MiB default.
      const plain = await setup("a".repeat(1024 * 1024 + 1));
      expect((await run(plain)).code).toBe(EXIT.refusedBeforeStart);
    });

    it("R15, S2: a FIFO as the probe instance file is refused at once with exit 13 and no output", async () => {
      const fifo = join(dir, "probe.fifo");
      await new Promise<void>((resolve, reject) => {
        const child = spawn("mkfifo", [fifo], { stdio: "ignore" });
        child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("mkfifo"))));
      });
      const err: string[] = [];
      const started = Date.now();
      expect(await main(["probe", "--instance", fifo, "--out", join(dir, "p.json"), "--at", AT], { stdout: () => {}, stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir })).toBe(EXIT.refusedBeforeStart);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(existsSync(join(dir, "p.json"))).toBe(false);
    });

    it("R15-2, S2: a FIFO as the digest instance file is refused at once with exit 13", async () => {
      const fifo = join(dir, "digest.fifo");
      await new Promise<void>((resolve, reject) => {
        const child = spawn("mkfifo", [fifo], { stdio: "ignore" });
        child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("mkfifo"))));
      });
      const err: string[] = [];
      const started = Date.now();
      expect(await main(["digest", "--instance", fifo], { stdout: () => {}, stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir })).toBe(EXIT.refusedBeforeStart);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(err.join("\n")).toContain("unreadable");
    });

    it("R15-2: digest keeps the 256 KiB instance file limit", async () => {
      await writeFile(instanceFile, JSON.stringify({ pad: "x".repeat(300 * 1024) }));
      const err: string[] = [];
      expect(await main(["digest", "--instance", instanceFile], { stdout: () => {}, stderr: (line) => err.push(line), cwd: dir })).toBe(EXIT.refusedBeforeStart);
      expect(err.join("\n")).toContain("unreadable");
    });

    it("R11: an agent name and version with control characters print as one clean line", async () => {
      await setup("x", record({ mode: "hostile-info" }));
      const out: string[] = [];
      const code = await main(["probe", "--instance", instanceFile, "--out", join(dir, "p.json"), "--at", AT], { stdout: (line) => out.push(line), stderr: () => {}, signals: new EventEmitter(), cwd: dir });
      expect(code).toBe(EXIT.ended);
      expect(out).toHaveLength(1);
      expect(out[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
      expect(out[0]).toContain("dzup-acp probe: evildzup-acp run: ended (exit 0)");
    });

    it("R11: a record key with control characters is printed without them", async () => {
      const bad = { ...record(), ["bad\u001b[2Jkey\nforged: ok"]: 1 };
      await writeFile(instanceFile, JSON.stringify(bad));
      const err: string[] = [];
      const out: string[] = [];
      const code = await main(["digest", "--instance", instanceFile], { stdout: (line) => out.push(line), stderr: (line) => err.push(line), cwd: dir });
      expect(code).toBe(EXIT.refusedBeforeStart);
      expect(err).toHaveLength(1);
      expect(err[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
      expect(err[0]).toContain("key");
    });
  });
});

function spawnOnce(node: string, args: string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(node, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}
