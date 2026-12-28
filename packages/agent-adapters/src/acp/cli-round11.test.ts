import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  acpInstanceDigest,
  DZUP_ACP_EXIT as EXIT,
  dzupAcpMain as main,
  type AcpAgentInstanceRecord,
} from "./index.js";

const FIXTURE = fileURLToPath(
  new URL("./__fixtures__/agent.mjs", import.meta.url),
);
const AT = "2026-12-25T12:00:00.000Z";

// Round 11: the runner side of the cancel-with-an-open-tool-call proof and of the no-invented-usage proof.
describe("dzup-acp round 11 proofs against the fixture agent", () => {
  let exeDir: string;
  let agentPath: string;
  let agentSha: string;
  let dir: string;
  let logFile: string;
  let instanceFile: string;
  let promptFile: string;
  let resultFile: string;

  beforeAll(async () => {
    exeDir = await mkdtemp(join(tmpdir(), "acp-cli-r11-exe-"));
    agentPath = join(exeDir, "agent.mjs");
    await writeFile(
      agentPath,
      `#!${process.execPath}\n${await readFile(FIXTURE, "utf8")}`,
    );
    await chmod(agentPath, 0o755);
    agentSha = createHash("sha256")
      .update(await readFile(agentPath))
      .digest("hex");
  });
  afterAll(async () => {
    await rm(exeDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-cli-r11-"));
    logFile = join(dir, "requests.jsonl");
    instanceFile = join(dir, "instance.json");
    promptFile = join(dir, "prompt.txt");
    resultFile = join(dir, "result.json");
    return async () => rm(dir, { recursive: true, force: true });
  });

  async function setup(prompt: string, mode = "live"): Promise<string> {
    const rec: AcpAgentInstanceRecord = {
      schema: "datazup/acp-agent-instance/v1",
      id: "fixture",
      agent: "fixture",
      version: "1",
      executablePath: agentPath,
      argv: [mode, logFile, "0"],
      binarySha256: agentSha,
      setupTimeoutMs: 20_000,
      billing: "local",
      agentHome: dir,
      roleCeiling: "reviewer",
      qualification: [],
    };
    await writeFile(instanceFile, JSON.stringify(rec));
    await writeFile(promptFile, prompt);
    return acpInstanceDigest(rec);
  }

  async function run(
    digest: string,
    signals = new EventEmitter(),
  ): Promise<{ code: number; raw: string }> {
    const code = await main(
      [
        "run",
        "--instance",
        instanceFile,
        "--expect-digest",
        digest,
        "--role",
        "reviewer",
        "--prompt-file",
        promptFile,
        "--cwd",
        dir,
        "--result-file",
        resultFile,
        "--deadline-seconds",
        "30",
        "--contained-by",
        "lane unit acp-test, read-only checkout",
        "--at",
        AT,
      ],
      { stdout: () => {}, stderr: () => {}, signals, cwd: dir },
    );
    return { code, raw: await readFile(resultFile, "utf8") };
  }

  const gone = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  };

  it.each(["live", "ignore-cancel"])(
    "a signal while a tool call is open: exit 10, the turn is cancelled and the agent pid is gone (agent mode %s)",
    async (mode) => {
      const digest = await setup("tool-open", mode);
      const signals = new EventEmitter();
      const running = run(digest, signals);
      await vi.waitFor(
        async () =>
          expect(await readFile(`${logFile}.pid`, "utf8")).not.toBe(""),
        { timeout: 15_000 },
      );
      const pid = Number(await readFile(`${logFile}.pid`, "utf8"));
      expect(gone(pid)).toBe(false);
      signals.emit("SIGTERM");
      const { code, raw } = await running;
      expect(code).toBe(EXIT.cancelled);
      expect(code).toBe(10);
      const result = JSON.parse(raw) as {
        status: string;
        evidence: { kind: string; ref: string }[];
      };
      expect(result.status).toBe("blocked");
      expect(result.evidence).toContainEqual({
        kind: "turn_end",
        ref: "cancelled",
      });
      // `main` returns only after the session was disposed: the direct child must be gone by now.
      expect(gone(pid)).toBe(true);
    },
    60_000,
  );

  it.each([
    [
      "an agent that reports no usage (ended with an empty answer)",
      "empty-end",
    ],
    ["an agent that sends a usage_update (dropped)", "hello"],
  ])(
    "the lane result of %s carries no usage or token number",
    async (_name, prompt) => {
      const digest = await setup(prompt);
      const { raw } = await run(digest);
      const result = JSON.parse(raw) as Record<string, unknown>;
      expect(Object.keys(result)).not.toContain("usage");
      expect(raw).not.toMatch(/usage|tokens/i);
      expect(raw).not.toMatch(/"(used|size)"/);
      // No evidence entry is about usage, tokens or cost.
    for (const item of result["evidence"] as {
        kind: string;
        ref: string;
      }[]) {
        expect(item.kind).not.toMatch(/usage|token|cost/i);
      }
    },
    60_000,
  );
});
