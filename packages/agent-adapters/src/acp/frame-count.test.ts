import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AcpSession, createPlainAcpLauncher } from "./index.js";
import { DEFAULT_LIMITS } from "./launcher.js";
import { meteredInput } from "./session-wire.js";

/**
 * Round 21 (R71): `maxSessionFrames` counts LINES of the agent's output. A last line without a newline is a line too: it
 * is counted when the output ends, before it is checked, so the frame after the limit is refused with ACP_OUTPUT_LIMIT
 * whether or not the agent terminates it.
 */
const ok = (n: number): string =>
  JSON.stringify({ jsonrpc: "2.0", id: n, result: {} });

async function drain(
  chunks: (string | Uint8Array)[],
  maxSessionFrames: number,
): Promise<{ passed: number; thrown?: string; failed: string[] }> {
  const failed: string[] = [];
  const source = Readable.from(
    chunks.map((chunk) => Buffer.from(chunk)),
    { objectMode: false },
  );
  const reader = meteredInput(
    source,
    { ...DEFAULT_LIMITS, maxSessionFrames },
    (error) => failed.push(error.code),
  ).getReader();
  let passed = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) return { passed, failed };
      passed += step.value.byteLength;
    }
  } catch (error) {
    return {
      passed,
      failed,
      thrown: (error as { code?: string }).code ?? String(error),
    };
  }
}

describe("round 21 (R71): the session frame limit counts an unterminated last line", () => {
  const LIMIT = 3;
  const lines = (n: number): string =>
    Array.from({ length: n }, (_, i) => ok(i) + "\n").join("");

  it("exactly the limit in terminated lines passes; one more terminated line is refused (the rule before this round)", async () => {
    expect(await drain([lines(LIMIT)], LIMIT)).toEqual({
      passed: Buffer.byteLength(lines(LIMIT)),
      failed: [],
    });
    expect(await drain([lines(LIMIT + 1)], LIMIT)).toMatchObject({
      thrown: "ACP_OUTPUT_LIMIT",
      failed: ["ACP_OUTPUT_LIMIT"],
    });
  });

  it("one line under the limit plus an unterminated well formed tail passes: the tail is the last allowed frame", async () => {
    const text = lines(LIMIT - 1) + ok(9);
    expect(await drain([text], LIMIT)).toEqual({
      passed: Buffer.byteLength(text),
      failed: [],
    });
  });

  it("the limit in terminated lines plus an unterminated well formed tail is refused with ACP_OUTPUT_LIMIT", async () => {
    expect(await drain([lines(LIMIT) + ok(9)], LIMIT)).toMatchObject({
      thrown: "ACP_OUTPUT_LIMIT",
      failed: ["ACP_OUTPUT_LIMIT"],
    });
  });

  it("the same when the tail arrives in its own chunks, byte by byte", async () => {
    const tail = [...Buffer.from(ok(9))].map((byte) => Uint8Array.of(byte));
    expect(await drain([lines(LIMIT), ...tail], LIMIT)).toMatchObject({
      thrown: "ACP_OUTPUT_LIMIT",
      failed: ["ACP_OUTPUT_LIMIT"],
    });
    expect(await drain([lines(LIMIT - 1), ...tail], LIMIT)).toMatchObject({
      failed: [],
    });
  });

  it("the limit is checked before the frame: a malformed tail after the limit is ACP_OUTPUT_LIMIT, within it ACP_FRAME_INVALID", async () => {
    expect(await drain([lines(LIMIT) + "[1]"], LIMIT)).toMatchObject({
      thrown: "ACP_OUTPUT_LIMIT",
      failed: ["ACP_OUTPUT_LIMIT"],
    });
    expect(await drain([lines(LIMIT - 1) + "[1]"], LIMIT)).toMatchObject({
      thrown: "ACP_FRAME_INVALID",
      failed: ["ACP_FRAME_INVALID"],
    });
  });

  it("every line counts, an empty one and a white space tail too (the count is of lines, as for terminated ones)", async () => {
    expect(await drain([lines(LIMIT - 1) + "\n"], LIMIT)).toMatchObject({
      failed: [],
    });
    expect(await drain([lines(LIMIT) + "\n"], LIMIT)).toMatchObject({
      thrown: "ACP_OUTPUT_LIMIT",
    });
    expect(await drain([lines(LIMIT) + " "], LIMIT)).toMatchObject({
      thrown: "ACP_OUTPUT_LIMIT",
    });
  });

  it("output that ends on a newline has no tail: nothing is added to the count at the end", async () => {
    expect(await drain([lines(LIMIT - 1), ok(7), "\n"], LIMIT)).toMatchObject({
      failed: [],
    });
    expect(await drain([], LIMIT)).toEqual({ passed: 0, failed: [] });
  });
});

/**
 * The same at wire level, with the real SDK. The agent answers `initialize` and `session/new` with one terminated line each
 * (two frames), then answers the prompt WITHOUT a newline and ends its output: a third line.
 */
const AGENT = `
const rl = require('readline').createInterface({ input: process.stdin });
const text = (o) => JSON.stringify({ jsonrpc: '2.0', ...o });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') process.stdout.write(text({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  else if (m.method === 'session/new') process.stdout.write(text({ id: m.id, result: { sessionId: 'n1' } }) + '\\n');
  else if (m.method === 'session/prompt') process.stdout.write(text({ id: m.id, result: { stopReason: 'end_turn' } }), () => process.exit(0));
});
`;

describe("round 21 (R71), wire level: a prompt answer without a newline as the frame after the limit", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-fcount-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const run = async (
    maxSessionFrames: number,
  ): Promise<{ type: string; code?: string }> => {
    const session = await AcpSession.open(
      {
        launcher: createPlainAcpLauncher(),
        executablePath: process.execPath,
        argv: ["-e", AGENT],
        cwd: dir,
        sessionId: "s",
      },
      { limits: { maxSessionFrames } },
    );
    const result = await session.prompt({ prompt: "go" }, () => {});
    await session.close();
    return {
      type: result.type,
      ...("code" in result ? { code: String(result.code) } : {}),
    };
  };

  it("with a limit of two frames the unterminated third one ends the turn with ACP_OUTPUT_LIMIT", async () => {
    expect(await run(2)).toEqual({
      type: "adapter:failed",
      code: "ACP_OUTPUT_LIMIT",
    });
  });

  it("control: with a limit of three frames the same output is not a limit refusal", async () => {
    const result = await run(3);
    if (process.env["ACP_R71_TABLE"])
      console.log(`R71 | limit 3 | ${result.type} ${result.code ?? ""}`);
    // Observed with the pinned SDK: it uses a last line without a newline, so the turn completes. That is why the
    // tail must be counted.
    expect(result).toEqual({ type: "adapter:completed" });
  });
});
