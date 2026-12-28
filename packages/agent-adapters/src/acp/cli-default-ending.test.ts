import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// An adapter whose event stream ends without a terminal event, after a prompt was sent (round 10, the default ending).
const script = vi.hoisted(() => ({ events: [] as { type: string }[] }));
vi.mock("./acp-adapter.js", async (original) => ({
  ...(await original<typeof import("./acp-adapter.js")>()),
  AcpAdapter: class {
    async *execute(): AsyncGenerator<{ type: string }> {
      for (const event of script.events) yield event;
    }
    refuseInteraction(): boolean {
      return false;
    }
    async dispose(): Promise<void> {}
  },
}));

import { acpInstanceDigest, DZUP_ACP_EXIT as EXIT, dzupAcpMain as main, type AcpAgentInstanceRecord } from "./index.js";

describe("the ending of a stream that ends without a terminal event", () => {
  async function runWith(events: { type: string }[]): Promise<{ code: number; result: { evidence: { kind: string; ref: string }[] } }> {
    script.events = events;
    const dir = await mkdtemp(join(tmpdir(), "acp-default-ending-"));
    try {
      const record: AcpAgentInstanceRecord = {
        schema: "datazup/acp-agent-instance/v1",
        id: "fixture",
        agent: "fixture",
        version: "1",
        executablePath: process.execPath,
        argv: [],
        binarySha256: "0".repeat(64),
        setupTimeoutMs: 20_000,
        billing: "local",
        agentHome: dir,
        roleCeiling: "reviewer",
        qualification: [],
      };
      await writeFile(join(dir, "instance.json"), JSON.stringify(record));
      await writeFile(join(dir, "prompt.txt"), "hello");
      const code = await main(
        ["run", "--instance", join(dir, "instance.json"), "--expect-digest", acpInstanceDigest(record), "--role", "reviewer", "--prompt-file", join(dir, "prompt.txt"), "--cwd", dir, "--result-file", join(dir, "result.json"), "--deadline-seconds", "30", "--contained-by", "x", "--at", "2026-12-26T12:00:00.000Z"],
        { stdout: () => {}, stderr: () => {}, signals: new EventEmitter(), cwd: dir },
      );
      return { code, result: JSON.parse(await readFile(join(dir, "result.json"), "utf8")) as { evidence: { kind: string; ref: string }[] } };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("after the prompt was sent: failed (exit 12), not 'no model call' (exit 17)", async () => {
    const { code } = await runWith([{ type: "adapter:started" }]);
    expect(code).toBe(EXIT.failed);
  });

  it("before any prompt was sent: exit 17, as before", async () => {
    const { code } = await runWith([]);
    expect(code).toBe(EXIT.endedBeforePrompt);
  });
});
