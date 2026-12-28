import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// A file system without hard links: every `link` is refused. Every other file call is the real one (round 10, P3).
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  link: () => Promise.reject(Object.assign(new Error("operation not permitted"), { code: "EPERM" })),
}));

import { acpInstanceDigest, DZUP_ACP_EXIT as EXIT, dzupAcpMain as main, type AcpAgentInstanceRecord } from "./index.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/agent.mjs", import.meta.url));
const AT = "2026-12-26T12:00:00.000Z";

describe("P3: a file system without hard links is found at the start, before anything is started", () => {
  let exeDir: string;
  let agentPath: string;
  let agentSha: string;
  beforeAll(async () => {
    exeDir = await mkdtemp(join(tmpdir(), "acp-nolink-exe-"));
    agentPath = join(exeDir, "agent.mjs");
    await writeFile(agentPath, `#!${process.execPath}\n${await readFile(FIXTURE, "utf8")}`);
    await chmod(agentPath, 0o755);
    agentSha = createHash("sha256").update(await readFile(agentPath)).digest("hex");
  });
  afterAll(async () => rm(exeDir, { recursive: true, force: true }));

  async function inFolder(body: (dir: string, record: AcpAgentInstanceRecord) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "acp-nolink-"));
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

  it("run: exit 16 with one line that names the missing hard links, no agent started, no check file left", async () => {
    await inFolder(async (dir, record) => {
      const before = (await readdir(dir)).sort();
      const err: string[] = [];
      const code = await main(
        ["run", "--instance", join(dir, "instance.json"), "--expect-digest", acpInstanceDigest(record), "--role", "reviewer", "--prompt-file", join(dir, "prompt.txt"), "--cwd", dir, "--result-file", join(dir, "result.json"), "--deadline-seconds", "30", "--contained-by", "x", "--at", AT],
        { stdout: () => {}, stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir },
      );
      expect(code).toBe(EXIT.writeFailed);
      expect(err).toHaveLength(1);
      expect(err[0]).toContain("hard links");
      expect(err[0]).toContain("nothing was started");
      await expect(readFile(join(dir, "requests.jsonl"), "utf8")).rejects.toThrow();
      expect((await readdir(dir)).sort()).toEqual(before);
    });
  }, 30_000);

  it("probe: the same, before the instance is verified", async () => {
    await inFolder(async (dir) => {
      const before = (await readdir(dir)).sort();
      const err: string[] = [];
      const code = await main(["probe", "--instance", join(dir, "instance.json"), "--out", join(dir, "probe.json"), "--at", AT], { stdout: () => {}, stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir });
      expect(code).toBe(EXIT.writeFailed);
      expect(err).toHaveLength(1);
      expect(err[0]).toContain("hard links");
      await expect(readFile(join(dir, "requests.jsonl"), "utf8")).rejects.toThrow();
      expect((await readdir(dir)).sort()).toEqual(before);
    });
  }, 30_000);
});
