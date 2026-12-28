import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Only the answer file's write fails; every other write is the real one. No seam in the program.
vi.mock("./cli-files.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./cli-files.js")>();
  return {
    ...original,
    publishExclusive: (path: string, content: string | Uint8Array, budgetMs?: number) =>
      path.endsWith(".answer.txt") ? Promise.reject(new Error("disk full")) : original.publishExclusive(path, content, budgetMs),
  };
});

import { acpInstanceDigest, DZUP_ACP_EXIT as EXIT, dzupAcpMain as main, type AcpAgentInstanceRecord } from "./index.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/agent.mjs", import.meta.url));

describe("dzup-acp run: the answer file cannot be written", () => {
  let exeDir: string;
  let agentPath: string;
  let agentSha: string;
  beforeAll(async () => {
    exeDir = await mkdtemp(join(tmpdir(), "acp-answer-exe-"));
    agentPath = join(exeDir, "agent.mjs");
    await writeFile(agentPath, `#!${process.execPath}\n${await readFile(FIXTURE, "utf8")}`);
    await chmod(agentPath, 0o755);
    agentSha = createHash("sha256").update(await readFile(agentPath)).digest("hex");
  });
  afterAll(async () => rm(exeDir, { recursive: true, force: true }));

  it("ANSWER_FILE_WRITE: exit 16, a failed result, no answer reference", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-answer-test-"));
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
      const err: string[] = [];
      const out: string[] = [];
      const code = await main(
        ["run", "--instance", join(dir, "instance.json"), "--expect-digest", acpInstanceDigest(record), "--role", "reviewer", "--prompt-file", join(dir, "prompt.txt"), "--cwd", dir, "--result-file", join(dir, "result.json"), "--deadline-seconds", "30", "--contained-by", "lane unit acp-test, read-only checkout", "--at", "2026-12-25T12:00:00.000Z"],
        { stdout: (line) => out.push(line), stderr: (line) => err.push(line), signals: new EventEmitter(), cwd: dir },
      );
      expect(code).toBe(EXIT.writeFailed);
      expect(err.join("\n")).toContain("the answer file");
      expect(out).toEqual(["dzup-acp run: failed (exit 16)"]);
      const result = JSON.parse(await readFile(join(dir, "result.json"), "utf8")) as Record<string, unknown>;
      expect(result["status"]).toBe("blocked");
      expect(JSON.stringify(result)).not.toContain("answer.txt");
      expect(existsSync(join(dir, "result.json.answer.txt"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
