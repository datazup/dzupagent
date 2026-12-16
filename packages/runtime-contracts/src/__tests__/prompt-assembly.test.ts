import { describe, expect, it } from "vitest";

import {
  PROMPT_ASSEMBLY_MANIFEST_SCHEMA,
  PROMPT_CONTEXT_FRESHNESS,
  PROMPT_INSTRUCTION_LAYER_KINDS,
  validatePromptAssemblyManifest,
} from "../prompt-assembly.js";

const sha = (n: number): string => `sha256:${n.toString(16).padStart(64, "0")}`;

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: PROMPT_ASSEMBLY_MANIFEST_SCHEMA,
    manifestId: "chat-turn:42",
    createdAt: "2026-12-05T10:00:00Z",
    provider: { id: "anthropic", model: "claude-haiku-5-5" },
    profiles: { personaRef: "persona/assistant", taskRef: "task/chat", roleRef: "role/assistant", blueprint: { id: "bp", version: 2 } },
    instructionLayers: [
      { kind: "system", ref: "system/base", contentSha256: sha(1), tokens: 100 },
      { kind: "role", ref: "role/assistant", contentSha256: sha(2), tokens: 20 },
    ],
    contextItems: [
      { id: "m1", source: "memory", trust: "untrusted", contentSha256: sha(10), tokens: 30,
        provenance: { ref: "memory/agent-chat-observations", revision: "v3" }, freshness: "current", dedupKey: sha(100) },
      { id: "c1", source: "conversation", trust: "untrusted", contentSha256: sha(11), tokens: 50,
        provenance: { ref: "conversation/turn-41" }, freshness: "unknown" },
    ],
    omissions: [{ id: "m2", source: "memory", reasonCode: "duplicate" }],
    budget: { limitTokens: 1000, usedTokens: 200, compression: "none" },
    cache: { markers: [{ afterInstructionLayer: 1 }] },
    output: { structuredOutputSchemaRef: "schema/answer@1", nextActionSchema: "datazup/next-action/v1" },
    retention: { class: "run", rawContentRetained: false },
    ...overrides,
  };
}

const codes = (value: unknown): readonly string[] => validatePromptAssemblyManifest(value).errors;

describe("validatePromptAssemblyManifest: shape", () => {
  it("accepts a complete manifest and returns a frozen result", () => {
    const result = validatePromptAssemblyManifest(manifest());
    expect(result).toEqual({ ok: true, errors: [] });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.errors)).toBe(true);
  });

  it("refuses non-records without throwing", () => {
    for (const value of [null, undefined, 1, "x", [], () => 1]) {
      expect(validatePromptAssemblyManifest(value).ok).toBe(false);
    }
  });

  it("refuses unknown and missing keys at each level", () => {
    expect(codes(manifest({ extra: 1 }))).toContain("unknown:manifest.extra");
    const { budget: _b, ...rest } = manifest();
    expect(codes(rest)).toContain("manifest.budget:missing");
    expect(codes(manifest({ provider: { id: "x", region: "eu" } }))).toContain("unknown:provider.region");
  });

  it("refuses a wrong schema, id, instant and enum values", () => {
    expect(codes(manifest({ schema: "dzupagent.promptAssemblyManifest/v2" }))).toContain("schema");
    expect(codes(manifest({ manifestId: "has space" }))).toContain("manifestId");
    expect(codes(manifest({ createdAt: "2026-02-30T00:00:00Z" }))).toContain("createdAt");
    expect(codes(manifest({ retention: { class: "forever", rawContentRetained: false } }))).toContain("retention.class");
    expect(codes(manifest({ retention: { class: "run", rawContentRetained: true } }))).toContain("retention.rawContentRetained");
    expect(codes(manifest({ output: { nextActionSchema: "datazup/next-action/v2" } }))).toContain("output.nextActionSchema");
  });

  it("enforces the exact domains of refs and token counts", () => {
    expect(codes(manifest({ provider: { id: "a".repeat(129) } }))).toContain("provider.id");
    expect(codes(manifest({ profiles: { taskRef: "bad\u0007ref" } }))).toContain("profiles.taskRef");
    expect(codes(manifest({ profiles: { blueprint: { id: "bp", version: 0 } } }))).toContain("profiles.blueprint.version");
    for (const tokens of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 10_000_001]) {
      const layers = [{ kind: "system", ref: "s", contentSha256: sha(1), tokens }];
      expect(codes(manifest({ instructionLayers: layers }))).toContain("instructionLayers[0].tokens");
    }
    expect(codes(manifest({ budget: { limitTokens: 0, usedTokens: 0, compression: "none" } }))).toContain("budget.limitTokens");
  });

  it("reports each invalid budget field under its own code", () => {
    for (const bad of [-1, 1.5, Number.NaN, 10_000_001, "9"]) {
      expect(codes(manifest({ budget: { limitTokens: 1000, usedTokens: bad, compression: "none" } }))).toEqual(["budget.usedTokens"]);
      expect(codes(manifest({ budget: { limitTokens: bad, usedTokens: 0, compression: "none" } }))).toContain("budget.limitTokens");
      expect(codes(manifest({ budget: { limitTokens: 1000, usedTokens: 200, compression: "compressed", beforeTokens: bad } })))
        .toContain("budget.beforeTokens");
    }
    expect(codes(manifest({ budget: { limitTokens: 1000, usedTokens: 200, compression: "gzip" } }))).toContain("budget.compression");
  });

  it("refuses a digest with a trailing line terminator", () => {
    for (const tail of ["\n", "\r\n", "\u2028"]) {
      const layers = [{ kind: "system", ref: "s", contentSha256: `${sha(1)}${tail}`, tokens: 1 }];
      expect(codes(manifest({ instructionLayers: layers, budget: { limitTokens: 10, usedTokens: 1, compression: "none" }, contextItems: [], omissions: [] })))
        .toContain("instructionLayers[0].contentSha256");
    }
  });

  it("never throws, whatever inspecting the value does", () => {
    const thrower = (): never => { throw new Error("boom"); };
    const hostile: unknown[] = [
      new Proxy({}, { ownKeys: thrower }),
      new Proxy({}, { get: thrower, has: thrower, getOwnPropertyDescriptor: thrower, ownKeys: () => ["schema"] }),
      Object.defineProperty(manifest(), "instructionLayers", { get: thrower, enumerable: true }),
      Object.defineProperty(manifest(), "budget", { get: thrower, enumerable: true }),
      manifest({ instructionLayers: new Proxy([], { get: thrower }) }),
      manifest({ contextItems: new Proxy([{}], { get: thrower }) }),
    ];
    for (const value of hostile) {
      const result = validatePromptAssemblyManifest(value);
      expect(result.ok).toBe(false);
      expect(Object.isFrozen(result)).toBe(true);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  it("treats an explicitly present beforeTokens as present, even when undefined", () => {
    const budget = (extra: Record<string, unknown>, compression = "none"): Record<string, unknown> =>
      ({ limitTokens: 1000, usedTokens: 200, compression, ...extra });
    expect(codes(manifest({ budget: budget({ beforeTokens: undefined }) }))).toContain("budget.beforeTokens");
    expect(codes(manifest({ budget: budget({ beforeTokens: undefined }, "compressed") }))).toContain("budget.beforeTokens");
    expect(codes(manifest({ budget: budget({ beforeTokens: 900 }) }))).toContain("rule:compression_before");
    expect(validatePromptAssemblyManifest(manifest({ budget: budget({}) })).ok).toBe(true);
  });

  it("refuses every optional field that is present but undefined, and accepts its omission", () => {
    const base = manifest();
    const withUndefined: Array<[string, Record<string, unknown>]> = [
      ["provider.model", manifest({ provider: { id: "anthropic", model: undefined } })],
      ["profiles.personaRef", manifest({ profiles: { personaRef: undefined } })],
      ["profiles.taskRef", manifest({ profiles: { taskRef: undefined } })],
      ["profiles.roleRef", manifest({ profiles: { roleRef: undefined } })],
      ["profiles.blueprint", manifest({ profiles: { blueprint: undefined } })],
      ["output.structuredOutputSchemaRef", manifest({ output: { structuredOutputSchemaRef: undefined, nextActionSchema: "datazup/next-action/v1" } })],
      ["output.nextActionSchema", manifest({ output: { structuredOutputSchemaRef: "schema/answer@1", nextActionSchema: undefined } })],
      ["budget.beforeTokens", manifest({ budget: { limitTokens: 1000, usedTokens: 200, compression: "none", beforeTokens: undefined } })],
    ];
    for (const [field, value] of withUndefined) {
      expect(validatePromptAssemblyManifest(value).ok, field).toBe(false);
    }
    const items = base.contextItems as Array<Record<string, unknown>>;
    const itemUndefined = manifest({ contextItems: [{ ...items[0], dedupKey: undefined }, items[1]] });
    expect(validatePromptAssemblyManifest(itemUndefined).ok, "contextItems[].dedupKey").toBe(false);
    const revisionUndefined = manifest({ contextItems: [{ ...items[0], provenance: { ref: "memory/x", revision: undefined } }, items[1]] });
    expect(validatePromptAssemblyManifest(revisionUndefined).ok, "provenance.revision").toBe(false);
    expect(codes(manifest({ profiles: { blueprint: undefined } }))).toContain("profiles.blueprint:type");
    expect(validatePromptAssemblyManifest(manifest({ profiles: { personaRef: "persona/assistant" } })).ok).toBe(true);
  });

  it("validates every array position, holes included", () => {
    const holes = (length: number): unknown[] => new Array(length);
    expect(codes(manifest({ instructionLayers: holes(1) }))).toContain("instructionLayers[0]:type");
    expect(validatePromptAssemblyManifest(manifest({ instructionLayers: holes(1) })).ok).toBe(false);
    expect(codes(manifest({ contextItems: holes(2) }))).toContain("contextItems[0]:type");
    expect(codes(manifest({ omissions: holes(1) }))).toContain("omissions[0]:type");
    expect(codes(manifest({ cache: { markers: holes(1) } }))).toContain("cache.markers[0]:type");
  });

  it("keeps the documented vocabularies", () => {
    expect(PROMPT_INSTRUCTION_LAYER_KINDS).toEqual(["system", "persona", "task", "role", "blueprint-overlay", "provider-overlay"]);
    expect(PROMPT_CONTEXT_FRESHNESS).toEqual(["current", "stale", "unknown"]);
    const item = { ...(manifest().contextItems as Record<string, unknown>[])[1], freshness: "admitted-stale" };
    expect(codes(manifest({ contextItems: [item], budget: { limitTokens: 1000, usedTokens: 170, compression: "none" } })))
      .toContain("contextItems[0].freshness");
  });
});

describe("validatePromptAssemblyManifest: rules", () => {
  const items = manifest().contextItems as Record<string, unknown>[];

  it("rule 2: context never doubles as an instruction", () => {
    const item = { ...items[1], contentSha256: sha(1) };
    expect(codes(manifest({ contextItems: [items[0], item] }))).toContain("rule:context_as_instruction");
    expect(codes(manifest({ contextItems: [{ ...items[0], trust: "trusted" }, items[1]] }))).toContain("contextItems[0].trust");
  });

  it("rule 3: no duplicate ids or duplicate context", () => {
    expect(codes(manifest({ contextItems: [items[0], { ...items[1], id: "m1" }] }))).toContain("rule:duplicate_id");
    expect(codes(manifest({ contextItems: [items[0], { ...items[1], dedupKey: sha(100) }] }))).toContain("rule:duplicate_context");
    expect(codes(manifest({ omissions: [{ id: "x", source: "memory", reasonCode: "budget" }, { id: "x", source: "file", reasonCode: "scope" }] })))
      .toContain("rule:duplicate_id");
  });

  it("rule 4: an omitted id is not included", () => {
    expect(codes(manifest({ omissions: [{ id: "m1", source: "memory", reasonCode: "budget" }] }))).toContain("rule:omitted_and_included");
  });

  it("rule 5: a stale source is omitted, never included", () => {
    expect(codes(manifest({ contextItems: [items[0], { ...items[1], freshness: "stale" }] }))).toContain("rule:stale_included");
    const ok = manifest({
      contextItems: [items[0]],
      omissions: [{ id: "c1", source: "conversation", reasonCode: "stale" }],
      budget: { limitTokens: 1000, usedTokens: 150, compression: "none" },
    });
    expect(validatePromptAssemblyManifest(ok)).toEqual({ ok: true, errors: [] });
  });

  it("rule 6: budget arithmetic", () => {
    expect(codes(manifest({ budget: { limitTokens: 1000, usedTokens: 199, compression: "none" } }))).toContain("rule:budget_sum");
    expect(codes(manifest({ budget: { limitTokens: 150, usedTokens: 200, compression: "none" } }))).toContain("rule:budget_exceeded");
    expect(validatePromptAssemblyManifest(manifest({ budget: { limitTokens: 150, usedTokens: 200, compression: "over-budget" } })).ok)
      .toBe(true);
    expect(codes(manifest({ budget: { limitTokens: 1000, usedTokens: 200, compression: "compressed", beforeTokens: 200 } })))
      .toContain("rule:compression_before");
    expect(validatePromptAssemblyManifest(manifest({ budget: { limitTokens: 1000, usedTokens: 200, compression: "compressed", beforeTokens: 900 } })).ok)
      .toBe(true);
    expect(codes(manifest({ budget: { limitTokens: 1000, usedTokens: 200, compression: "none", beforeTokens: 900 } })))
      .toContain("rule:compression_before");
  });

  it("rule 7: cache markers end inside the instruction prefix, strictly increasing", () => {
    expect(codes(manifest({ cache: { markers: [{ afterInstructionLayer: 2 }] } }))).toContain("rule:cache_marker_range");
    expect(codes(manifest({ cache: { markers: [{ afterInstructionLayer: 1 }, { afterInstructionLayer: 0 }] } })))
      .toContain("rule:cache_marker_range");
    expect(codes(manifest({ cache: { markers: [{ afterInstructionLayer: 0 }, { afterInstructionLayer: 0 }] } })))
      .toContain("rule:cache_marker_range");
    expect(validatePromptAssemblyManifest(manifest({ cache: { markers: [{ afterInstructionLayer: 0 }, { afterInstructionLayer: 1 }] } })).ok)
      .toBe(true);
  });

  it("rule 8: no secret or URL in a ref", () => {
    const url = { ...items[0], provenance: { ref: "https://example.invalid/doc" } };
    expect(codes(manifest({ contextItems: [url, items[1]] }))).toContain("rule:secret_or_url");
    expect(codes(manifest({ profiles: { roleRef: "token=abcdefgh12" } }))).toContain("rule:secret_or_url");
  });
});
