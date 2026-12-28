import { createHash } from "node:crypto";
import { renameSync, symlinkSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@dzupagent/adapter-types";

// The verification is replaced by one the test controls: it never ends, or it ends only on request.
const control = vi.hoisted(() => ({ verifyCalls: 0, never: true, afterVerify: undefined as (() => void) | undefined }));
vi.mock("./instance.js", async () => {
  const actual = await vi.importActual<typeof import("./instance.js")>("./instance.js");
  return {
    ...actual,
    verifyAcpInstance: (...args: Parameters<typeof actual.verifyAcpInstance>) => {
      control.verifyCalls++;
      if (control.never) return new Promise<never>(() => undefined);
      const verified = actual.verifyAcpInstance(...args);
      return control.afterVerify === undefined ? verified : verified.then((value) => (control.afterVerify?.(), value));
    },
  };
});

import { ACP_INSTANCE_OPTION, AcpAdapter, acpInstanceDigest, createPlainAcpLauncher, type AcpAgentInstanceRecord, type AcpLauncher } from "./index.js";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/agent.mjs", import.meta.url));

async function collect(stream: AsyncGenerator<AgentEvent, void, undefined>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("AcpAdapter, round 12: host values are read once, before the first epoch check", () => {
  let dir: string;
  let starts: number;
  const launcher: AcpLauncher = {
    start: () => {
      starts++;
      throw new Error("no process is started in this file");
    },
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-adapter-r12-"));
    starts = 0;
    control.verifyCalls = 0;
    control.never = true;
    control.afterVerify = undefined;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const selection = { record: { schema: "x" }, expectedDigest: "sha256:" + "0".repeat(64), role: "reviewer" as const };
  const input = (extra: Record<string, unknown> = {}) => ({
    prompt: "hello",
    workingDirectory: dir,
    options: { [ACP_INSTANCE_OPTION]: selection },
    ...extra,
  });

  it("R37: a limits getter that calls interrupt() ends the execution as interrupted at once, while a verification would never end", async () => {
    const holder: { adapter?: AcpAdapter } = {};
    const limits = {
      get maxFrameBytes(): number | undefined {
        holder.adapter?.interrupt();
        return undefined;
      },
    };
    const adapter = new AcpAdapter({ launcher, limits });
    holder.adapter = adapter;
    // An execution that waited for the verification would never end: the time limit of this test is the bound.
    const events = await collect(adapter.execute(input()));
    expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "EXECUTION_CANCELLED" });
    expect(starts).toBe(0);
    await adapter.dispose();
  }, 4_000);

  it("an input getter that calls interrupt() or dispose() is seen by the epoch checks: nothing is verified or started", async () => {
    const adapter = new AcpAdapter({ launcher });
    // `input()` spreads its argument, which would run a getter at once: the getters are defined on the finished object.
    const interrupting = input();
    Object.defineProperty(interrupting, "workingDirectory", { enumerable: true, get: () => (adapter.interrupt(), dir) });
    const first = await collect(adapter.execute(interrupting));
    expect(first.at(-1)).toMatchObject({ code: "EXECUTION_CANCELLED" });
    const disposing = input();
    Object.defineProperty(disposing, "prompt", { enumerable: true, get: () => (void adapter.dispose(), "hello") });
    const second = await collect(adapter.execute(disposing));
    expect(second.at(-1)).toMatchObject({ code: "ACP_SESSION_LOST" });
    expect(control.verifyCalls).toBe(0);
    expect(starts).toBe(0);
  });

  it("every field of the input and of the adapter's options is read once per execution", async () => {
    const reads: Record<string, number> = {};
    const counted = <T extends object>(label: string, values: T): T => {
      const object = {} as T;
      for (const key of Object.keys(values) as (keyof T & string)[]) {
        const value = values[key];
        reads[`${label}.${key}`] = 0;
        Object.defineProperty(object, key, { enumerable: true, get: () => ((reads[`${label}.${key}`] as number)++, value) });
      }
      return object;
    };
    const adapter = new AcpAdapter(
      counted("options", {
        launcher,
        limits: counted("limits", { maxPromptBytes: 4096, maxFrameBytes: 65_536 }),
        promptTimeoutMs: 20_000,
        cancellationGraceMs: 300,
        sessionTtlMs: 60_000,
        closeAfterTurn: true,
      }),
    );
    for (const key of Object.keys(reads)) reads[key] = 0; // the constructor's own reads are not under test
    control.never = false;
    const events = await collect(
      adapter.execute(
        counted("input", {
          prompt: "hello",
          workingDirectory: dir,
          correlationId: "corr",
          signal: undefined,
          options: counted("inputOptions", { [ACP_INSTANCE_OPTION]: counted("selection", selection) }),
        }),
      ),
    );
    expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "ACP_INSTANCE_INVALID" });
    const wrong = Object.entries(reads).filter(([key, count]) => count !== 1 && !key.startsWith("options.launcher"));
    expect(wrong).toEqual([]);
    expect(reads["limits.maxFrameBytes"]).toBe(1);
    await adapter.dispose();
  });

  it("S10 (moved here in round 12): a link switched between the hash and the start is refused before the start", async () => {
    const body = await readFile(FIXTURE, "utf8");
    const agent = join(dir, "agent.mjs");
    const other = join(dir, "agent-other.mjs");
    await writeFile(agent, `#!${process.execPath}\n${body}`);
    await writeFile(other, `#!${process.execPath}\n${body}\n// other\n`);
    await chmod(agent, 0o755);
    await chmod(other, 0o755);
    const link = join(dir, "current");
    await symlink(agent, link);
    const record: AcpAgentInstanceRecord = {
      schema: "datazup/acp-agent-instance/v1",
      id: "fixture-instance",
      agent: "fixture",
      version: "1",
      executablePath: link,
      argv: ["live", join(dir, "log.jsonl"), "0"],
      binarySha256: createHash("sha256").update(await readFile(agent)).digest("hex"),
      setupTimeoutMs: 20_000,
      billing: "local",
      agentHome: dir,
      roleCeiling: "reviewer",
      qualification: [],
    };
    control.never = false;
    // The switch happens after the verification returned and before the last look at the link.
    control.afterVerify = () => {
      symlinkSync(other, `${link}.next`);
      renameSync(`${link}.next`, link);
    };
    const plain = createPlainAcpLauncher();
    const counting: AcpLauncher = { start: (request) => (starts++, plain.start(request)) };
    const adapter = new AcpAdapter({ launcher: counting });
    try {
      const events = await collect(
        adapter.execute({ prompt: "hello", workingDirectory: dir, options: { [ACP_INSTANCE_OPTION]: { record, expectedDigest: acpInstanceDigest(record), role: "reviewer" } } }),
      );
      expect(events.at(-1)).toMatchObject({ type: "adapter:failed", code: "ACP_INSTANCE_INVALID" });
      expect((events.at(-1) as { error: string }).error).toContain("binary_mismatch");
      expect(starts).toBe(0);
    } finally {
      await adapter.dispose();
    }
  });
});
