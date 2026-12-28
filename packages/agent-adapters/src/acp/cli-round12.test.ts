import { describe, expect, it } from "vitest";
import { main } from "./cli.js";

// A regression guard (it passed on the code of round 11 too): the host's deps are read once per field in `main`.
describe("dzup-acp main, round 12: the host's deps are read once per field", () => {
  it("each field of deps is read exactly once, whatever the command", async () => {
    const reads: Record<string, number> = {};
    const deps = {} as Record<string, unknown>;
    const lines: string[] = [];
    const values: Record<string, unknown> = {
      now: () => new Date(0),
      signals: { on: () => undefined, off: () => undefined },
      stdout: (line: string) => lines.push(line),
      stderr: (line: string) => lines.push(line),
      cwd: "/",
      nodeVersion: "24.0.0",
    };
    for (const key of Object.keys(values)) {
      reads[key] = 0;
      Object.defineProperty(deps, key, { enumerable: true, get: () => ((reads[key] as number)++, values[key]) });
    }
    expect(await main(["--version"], deps)).toBe(0);
    expect(await main(["probe"], deps)).toBe(2);
    expect(reads).toEqual({ now: 2, signals: 2, stdout: 2, stderr: 2, cwd: 2, nodeVersion: 2 });
  });
});
