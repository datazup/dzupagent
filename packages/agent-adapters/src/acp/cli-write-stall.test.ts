import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// A file system whose `link` never answers (the publication of every output file stalls), and a short write budget.
// Every other file call is the real one (round 9, R31).
// (The start check's own link, to a `.lnk` name, is the real one: it must pass for a run to start at all.)
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: (from: string, to: string) => (String(to).endsWith(".lnk") ? actual.link(from, to) : new Promise<never>(() => undefined)),
  };
});
vi.mock("./cli-files.js", async (original) => ({
  ...(await original<typeof import("./cli-files.js")>()),
  WRITE_BUDGET_MS: 400,
}));

import { acpInstanceDigest, DZUP_ACP_EXIT as EXIT, dzupAcpMain as main, type AcpAgentInstanceRecord } from "./index.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/agent.mjs", import.meta.url));
const AT = "2026-12-26T12:00:00.000Z";

describe("R31: a stalled write does not hold run or probe", () => {
  let exeDir: string;
  let agentPath: string;
  let agentSha: string;
  beforeAll(async () => {
    exeDir = await mkdtemp(join(tmpdir(), "acp-wstall-exe-"));
    agentPath = join(exeDir, "agent.mjs");
    await writeFile(agentPath, `#!${process.execPath}\n${await readFile(FIXTURE, "utf8")}`);
    await chmod(agentPath, 0o755);
    agentSha = createHash("sha256").update(await readFile(agentPath)).digest("hex");
  });
  afterAll(async () => rm(exeDir, { recursive: true, force: true }));

  async function inFolder(body: (dir: string, record: AcpAgentInstanceRecord) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "acp-wstall-"));
    try {
      const record: AcpAgentInstanceRecord = {
        schema: "datazup/acp-agent-instance/v1",
        id: "fixture",
        agent: "fixture",
        version: "1",
        executablePath: agentPath,
        argv: ["live", join(dir, "requests.jsonl"), "0"],
        binarySha256: agentSha,
        setupTimeoutMs: 20_000,
        billing: "local",
        agentHome: dir,
        roleCeiling: "reviewer",
        qualification: [],
      };
      await writeFile(join(dir, "instance.json"), JSON.stringify(record));
      await writeFile(join(dir, "prompt.txt"), "hello");
      await body(dir, record);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("run: the answer write and the result write each end within their budget with exit 16 and one line each", async () => {
    await inFolder(async (dir, record) => {
      const err: string[] = [];
      const started = Date.now();
      const code = await main(
        ["run", "--instance", join(dir, "instance.json"), "--expect-digest", acpInstanceDigest(record), "--role", "reviewer", "--prompt-file", join(dir, "prompt.txt"), "--cwd", dir, "--result-file", join(dir, "result.json"), "--deadline-seconds", "30", "--contained-by", "x", "--at", AT],
        { stdout: () => {}, stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir },
      );
      expect(code).toBe(EXIT.writeFailed);
      expect(Date.now() - started).toBeLessThan(12_000);
      expect(err.filter((line) => line.includes("was not written within its time budget"))).toHaveLength(2);
      expect(existsSync(join(dir, "result.json"))).toBe(false);
    });
  }, 30_000);

  it("probe: the output write ends within its budget with exit 16 and one line", async () => {
    await inFolder(async (dir) => {
      const err: string[] = [];
      const code = await main(["probe", "--instance", join(dir, "instance.json"), "--out", join(dir, "probe.json"), "--at", AT], { stdout: () => {}, stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir });
      expect(code).toBe(EXIT.writeFailed);
      expect(err).toHaveLength(1);
      expect(err[0]).toContain("was not written within its time budget");
    });
  }, 30_000);
});
