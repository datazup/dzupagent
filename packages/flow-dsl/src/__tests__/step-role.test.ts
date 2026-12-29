/**
 * `role` on `adapter.run` and `worker.dispatch`, and `reasoningEffort` of
 * `worker.dispatch`, in flow text: normalizer, formatter, round trip and the
 * label of the derived graph.
 */
import { describe, expect, it } from "vitest";

import type {
  AdapterRunNode,
  FlowDocumentV1,
  FlowNode,
  WorkerDispatchNode,
} from "@dzupagent/flow-ast";

import { canonicalizeDsl } from "../canonicalize-dsl.js";
import { documentToGraph } from "../document-to-graph.js";
import { formatDocumentToDsl } from "../format-dsl.js";
import { normalizeDslDocument } from "../normalize.js";
import { parseDslToDocument } from "../parse-dsl.js";

type RoleStep = AdapterRunNode | WorkerDispatchNode;

const REST: Record<RoleStep["type"], Record<string, unknown>> = {
  "worker.dispatch": {
    id: "step",
    dispatchId: "job",
    instructions: "Run",
    outputKey: "result",
  },
  "adapter.run": { id: "step", instructions: "Run", output: "result" },
};
const TYPES = Object.keys(REST) as RoleStep["type"][];

function normalized(type: RoleStep["type"], fields: Record<string, unknown>) {
  const { document, partialDocument, diagnostics } = normalizeDslDocument({
    dsl: "dzupflow/v1",
    id: "role-flow",
    version: 1,
    steps: [{ [type]: { ...REST[type], ...fields } }],
  });
  return {
    // with a diagnostic the document is only a partial one
    node: (document ?? partialDocument)?.root.nodes[0] as RoleStep | undefined,
    found: diagnostics.map((d) => [d.code, d.path]),
    messages: diagnostics.map((d) => d.message),
  };
}

function documentOf(node: FlowNode): FlowDocumentV1 {
  return {
    dsl: "dzupflow/v1",
    id: "role-flow",
    version: 1,
    root: { type: "sequence", id: "root", nodes: [node] },
  };
}

/** The step of a text that has to parse. */
function stepOf(text: string): RoleStep {
  const parsed = parseDslToDocument(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
  return parsed.document.root.nodes[0] as RoleStep;
}

describe.each(TYPES)("role on %s in flow text", (type) => {
  it("is kept without a provider, and no preset provider is put on", () => {
    const { node, found } = normalized(type, { role: "reviewer" });
    expect(found).toEqual([]);
    expect(node?.role).toBe("reviewer");
    expect(Object.keys(node ?? {})).not.toContain("provider");
  });

  it("is kept beside a provider", () => {
    const { node, found } = normalized(type, {
      role: "reviewer",
      provider: "codex",
    });
    expect(found).toEqual([]);
    expect(node).toMatchObject({ role: "reviewer", provider: "codex" });
  });

  it("adds no key to a step without a role", () => {
    const { node, found } = normalized(type, { provider: "codex" });
    expect(found).toEqual([]);
    expect(Object.keys(node ?? {})).not.toContain("role");
    expect(Object.keys(node ?? {})).not.toContain("reasoningEffort");
  });

  it.each([
    ["an empty string", ""],
    ["a number", 7],
    ["a boolean", true],
    ["null", null],
  ])("reports %s at the role itself", (_name, role) => {
    for (const more of [{}, { provider: "codex" }]) {
      const { node, found } = normalized(type, { ...more, role });
      expect(node?.type).toBe(type);
      expect(found).toHaveLength(1);
      expect(found[0]?.[0]).toBe("INVALID_NODE_SHAPE");
      expect(found[0]?.[1]).toMatch(/\.role$/);
      expect(node?.provider).toBe("provider" in more ? "codex" : undefined);
    }
  });

  it("still checks a provider that stands beside a role", () => {
    const { found } = normalized(type, {
      role: "reviewer",
      provider: "Not An Id",
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.[0]).toBe("INVALID_ENUM_VALUE");
    expect(found[0]?.[1]).toMatch(/\.provider$/);
  });

  it("reports a step with nothing to choose an agent by, as before", () => {
    const { found, messages } = normalized(type, {});
    expect(found).toHaveLength(1);
    expect(found[0]?.[0]).toBe("MISSING_REQUIRED_FIELD");
    expect(found[0]?.[1]).toMatch(/\.provider$/);
    expect(messages[0]).toContain("provider");
  });

  it("names the role as a way out in that message", () => {
    expect(normalized(type, {}).messages[0]).toContain("role");
  });

  it.each(["reviewer", "code reviewer", "true", "7", "null", "a: b # c"])(
    "goes from text to document to text to document as %j",
    (role) => {
      const node = {
        ...normalized(type, { role }).node,
      } as RoleStep;
      const text = formatDocumentToDsl(documentOf(node));
      expect(text).not.toMatch(/^\s*provider:/m);
      const again = stepOf(text);
      expect(again.role).toBe(role);
      expect(again).toEqual(node);
      const canonical = canonicalizeDsl(text);
      if (!canonical.ok) throw new Error(JSON.stringify(canonical.diagnostics));
      expect(formatDocumentToDsl(canonical.document)).toBe(text);
    }
  );

  it("prints a provider that is there beside the role", () => {
    const { node } = normalized(type, { role: "reviewer", provider: "codex" });
    const text = formatDocumentToDsl(documentOf(node as RoleStep));
    expect(text).toMatch(/^\s*provider: codex$/m);
    expect(stepOf(text)).toEqual(node);
  });
});

describe("reasoningEffort of worker.dispatch in flow text", () => {
  it.each(["low", "medium", "high"])("keeps %s through a round trip", (e) => {
    const { node, found } = normalized("worker.dispatch", {
      provider: "codex",
      reasoningEffort: e,
    });
    expect(found).toEqual([]);
    expect((node as WorkerDispatchNode).reasoningEffort).toBe(e);
    const text = formatDocumentToDsl(documentOf(node as RoleStep));
    expect(text).toContain(`reasoningEffort: ${e}`);
    expect(stepOf(text)).toEqual(node);
  });

  it.each([["another word", "max"], ["a number", 3], ["null", null]])(
    "reports %s at the field itself",
    (_name, reasoningEffort) => {
      const { found } = normalized("worker.dispatch", {
        provider: "codex",
        reasoningEffort,
      });
      expect(found).toHaveLength(1);
      expect(found[0]?.[0]).toBe("INVALID_ENUM_VALUE");
      expect(found[0]?.[1]).toMatch(/\.reasoningEffort$/);
    }
  );
});

describe("role on adapter.run@1 in dzupflow/v2 text", () => {
  it("reaches the canonical document", () => {
    const step = stepOf(`dsl: dzupflow/v2
id: role-v2
version: 2.0.0
steps:
  - id: review
    use: adapter.run@1
    with:
      role: reviewer
      instructions: Review the change.
    save:
      result: state.review
`);
    expect(step).toMatchObject({ type: "adapter.run", role: "reviewer" });
    expect(Object.keys(step)).not.toContain("provider");
  });
});

describe("graph label of adapter.run", () => {
  const label = (fields: Partial<AdapterRunNode>): string | undefined =>
    documentToGraph(
      documentOf({
        type: "adapter.run",
        id: "step",
        instructions: "Run",
        output: "result",
        ...fields,
      })
    ).nodes[0]?.label;

  it("names the role when there is nothing else", () => {
    expect(label({ role: "reviewer" })).toBe("adapter.run:role=reviewer");
  });

  it("stays as it was for a step with a provider or tags", () => {
    expect(label({ provider: "codex" })).toBe("adapter.run:codex");
    expect(label({ provider: "codex", role: "r" })).toBe("adapter.run:codex");
    expect(label({ tags: ["fast", "cheap"] })).toBe("adapter.run:fast,cheap");
  });
});
