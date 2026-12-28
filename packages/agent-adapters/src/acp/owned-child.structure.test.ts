import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIR = fileURLToPath(new URL(".", import.meta.url));
/** Non-test sources of `src/acp/`, comments removed (the rules below are about code). */
const sources = readdirSync(DIR)
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
  .map((name) => ({ name, text: readFileSync(join(DIR, name), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "") }));

const count = (text: string, pattern: RegExp): number => [...text.matchAll(pattern)].length;

describe("structure: one owner for a host-returned child, one place that subscribes to a signal", () => {
  it("no raw call or pipe access on a child outside owned-child.ts, except the listed ones", () => {
    // Calls on a child (kill, listeners, pipes, exit state) by name, and any `.stdin/.stdout/.stderr` access.
    const raw = /\b(?:child|started|raw|spawned)\s*\.\s*(?:kill|on|once|off|removeListener|stdin|stdout|stderr|exitCode|signalCode|pid)\b|\.\s*(?:stdin|stdout|stderr)\s*\./gu;
    const found: Record<string, number> = {};
    for (const { name, text } of sources) {
      if (name === "owned-child.ts") continue;
      const n = count(text, raw);
      if (n > 0) found[name] = n;
    }
    // launcher.ts: the plain launcher's own spawn (`child.stderr` read once into a local, not a host child);
    // cli.ts: `process.stdout.write` and `process.stderr.write` of the program itself (two lines).
    expect(found).toEqual({ "launcher.ts": 1, "cli.ts": 2 });
  });

  it("owned-child.ts is the only file that calls kill, once, off or removeListener on anything", () => {
    for (const { name, text } of sources) {
      if (name === "owned-child.ts") continue;
      expect(count(text, /(?<!\bowned)(?<!#owned)\.\s*(?:kill|removeListener)\s*\(/gu), `${name}: kill/removeListener`).toBe(0);
      // `.once(` / `.off(` are used on deps.signals (process signals of the program) in cli.ts and cli-probe.ts only.
      const allowed = name === "cli.ts" || name === "cli-probe.ts" ? 2 : 0;
      expect(count(text, /\.\s*(?:once|off)\s*\(/gu), `${name}: once/off`).toBeLessThanOrEqual(allowed);
    }
  });

  it("addEventListener('abort') appears only inside the helper abort.ts", () => {
    for (const { name, text } of sources) {
      if (name === "abort.ts") continue;
      expect(count(text, /addEventListener\s*\(/gu), `${name}: addEventListener`).toBe(0);
      expect(count(text, /removeEventListener\s*\(/gu), `${name}: removeEventListener`).toBe(0);
    }
    const helper = sources.find((entry) => entry.name === "abort.ts");
    expect(count(helper?.text ?? "", /addEventListener\s*\(\s*["']abort["']/gu)).toBe(1);
  });
});
