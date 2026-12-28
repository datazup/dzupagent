import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AcpSession,
  acpInstanceDigest,
  createPlainAcpLauncher,
  probeAcpInstance,
  sha256OfExecutable,
  verifyAcpInstance,
  type AcpAgentInstanceRecord,
  type AcpLauncher,
  type AcpProcess,
} from "./index.js";

const MINI = fileURLToPath(new URL("./__fixtures__/mini-agent.mjs", import.meta.url));
const plain = createPlainAcpLauncher();
const nodeSha = createHash("sha256").update(readFileSync(process.execPath)).digest("hex");

describe("round 14, group 2: probe and session parity", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-r14p-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const record = (mode: string, extra: Partial<AcpAgentInstanceRecord> = {}): AcpAgentInstanceRecord => ({
    schema: "datazup/acp-agent-instance/v1",
    id: "mini",
    agent: "mini",
    version: "1",
    executablePath: process.execPath,
    argv: [MINI, mode],
    binarySha256: nodeSha,
    setupTimeoutMs: 20_000,
    billing: "local",
    agentHome: dir,
    roleCeiling: "interactive",
    qualification: [],
    ...extra,
  });
  const probe = (rec: AcpAgentInstanceRecord, launcher: AcpLauncher = plain, extra: { withSession?: boolean; timeoutMs?: number } = {}) =>
    probeAcpInstance({ selection: { record: rec }, launcher, cwd: dir, at: "2026-12-27T12:00:00.000Z", ...extra });
  const session = (mode: string) =>
    AcpSession.open({ launcher: plain, executablePath: process.execPath, argv: [MINI, mode], cwd: dir, sessionId: "s" }, {});

  it("Q6: an agent that exits while a grandchild holds stdout ends the probe in about a second, not at the set-up timeout", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
      kill: () => true,
    });
    // As a real child: `close` follows when stdout has been destroyed.
    child.stdout.on("close", () => child.emit("close"));
    const started = Date.now();
    await expect(probe(record("ok"), {
      start: () => {
        // The agent exits when the first request of the probe has arrived, so while the probe waits for the answer.
        child.stdin.once("data", () => {
          setImmediate(() => {
            child.exitCode = 1;
            child.emit("exit");
          });
        });
        return child as unknown as AcpProcess;
      },
    })).rejects.toMatchObject({ code: "ACP_UNAVAILABLE" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("Q7: a probe timeout that is no whole number of milliseconds in range is ACP_OPTION_INVALID, as for a session", async () => {
    for (const bad of [Number.NaN, 0, -5, 1.5, 301_000, Number.POSITIVE_INFINITY, "x" as unknown as number]) {
      await expect(probe(record("ok"), plain, { timeoutMs: bad })).rejects.toMatchObject({ code: "ACP_OPTION_INVALID" });
    }
  });

  it.each([["init-empty"], ["init-string-version"]])("Q8: an initialize answer without protocol version 1 (%s) is ACP_PROTOCOL_VERSION in the probe and in the session", async (mode) => {
    await expect(probe(record(mode))).rejects.toMatchObject({ code: "ACP_PROTOCOL_VERSION" });
    await expect(session(mode)).rejects.toMatchObject({ code: "ACP_PROTOCOL_VERSION" });
  });

  it("Q8: an authentication error on initialize is ACP_AUTH_REQUIRED in both", async () => {
    await expect(probe(record("init-auth"))).rejects.toMatchObject({ code: "ACP_AUTH_REQUIRED" });
    await expect(session("init-auth")).rejects.toMatchObject({ code: "ACP_AUTH_REQUIRED" });
  });

  it("Q8: a session id over 4096 characters and a malformed session/new are ACP_INCOMPATIBLE in both; the probe records them as ok: false", async () => {
    expect((await probe(record("new-long-id"), plain, { withSession: true })).session).toEqual({ ok: false, code: "ACP_INCOMPATIBLE" });
    await expect(session("new-long-id")).rejects.toMatchObject({ code: "ACP_INCOMPATIBLE" });
    expect((await probe(record("new-invalid-params"), plain, { withSession: true })).session).toEqual({ ok: false, code: "ACP_INCOMPATIBLE" });
    await expect(session("new-invalid-params")).rejects.toMatchObject({ code: "ACP_INCOMPATIBLE" });
  });

  it("Q8: a session/new answer above the frame cap is ACP_OUTPUT_LIMIT from the probe, not a success record", async () => {
    await expect(probe(record("new-big"), plain, { withSession: true })).rejects.toMatchObject({ code: "ACP_OUTPUT_LIMIT" });
    await expect(session("new-big")).rejects.toMatchObject({ code: "ACP_OUTPUT_LIMIT" });
  });

  describe("Q9: hashing ends with the caller", () => {
    const sparse = async (bytes: number): Promise<string> => {
      const path = join(dir, `sparse-${bytes}.bin`);
      const handle = await open(path, "w");
      await handle.truncate(bytes);
      await handle.close();
      return path;
    };
    const rchar = (): number => Number(/rchar: (\d+)/u.exec(readFileSync("/proc/self/io", "utf8"))?.[1]);

    it("a cancelled verification stops reading", async () => {
      const big = await sparse(3 * 1024 ** 3); // under the cap: only the signal can stop it
      const rec = record("ok", { boundFiles: [{ path: big, sha256: "0".repeat(64) }] });
      const controller = new AbortController();
      const verifying = verifyAcpInstance({ record: rec, expectedDigest: acpInstanceDigest(rec), role: "interactive", signal: controller.signal });
      verifying.catch(() => undefined);
      // sleep-ok: the real hash of a large file must be under way before it is aborted
      await new Promise((resolve) => setTimeout(resolve, 200));
      const atAbort = rchar();
      controller.abort();
      await expect(verifying).rejects.toMatchObject({ reason: "bound_file_unreadable" });
      // Between the abort and the end of the verification at most a few chunks are read (not the rest of 3 GiB).
      expect(rchar() - atAbort).toBeLessThan(64 * 1024 * 1024);
    });

    it("a file above the byte cap is refused", async () => {
      const file = join(dir, "grows.bin");
      await writeFile(file, Buffer.alloc(3 * 1024 * 1024));
      await expect(sha256OfExecutable(file, undefined, 1024 * 1024)).rejects.toMatchObject({ reason: "binary_unreadable" });
      await expect(sha256OfExecutable(file, undefined, 4 * 1024 * 1024)).resolves.toMatch(/^[0-9a-f]{64}$/u);
    });

    it("a timed-out probe leaves no hash running", async () => {
      const big = await sparse(8 * 1024 ** 3);
      const rec = record("ok", { boundFiles: [{ path: big, sha256: "0".repeat(64) }] });
      await expect(probe(rec, plain, { timeoutMs: 300 })).rejects.toMatchObject({ code: "ACP_SETUP_TIMEOUT" });
      const before = rchar();
      // sleep-ok: measures the bytes this process really reads in this time after the timeout
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(rchar() - before).toBeLessThan(64 * 1024 * 1024);
    });
  });
});
