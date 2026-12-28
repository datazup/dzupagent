/**
 * `role` on `adapter.run` and `worker.dispatch`, and `reasoningEffort` of
 * `worker.dispatch`, in the parser and in the validator. A role is a plain
 * non-empty string that may stand in place of a provider; which provider and
 * model it means is decided by the compiler's host, not here.
 */
import { describe, expect, it } from "vitest";

import { flowNodeSchema, parseFlow } from "../index.js";
import type {
  AdapterRunNode,
  FlowNode,
  ValidationErrorCode,
  WorkerDispatchNode,
} from "../index.js";

type RoleStep = AdapterRunNode | WorkerDispatchNode;

/** Typed literals: a step without a provider needs no cast. */
const ROLE_ONLY: Record<RoleStep["type"], RoleStep> = {
  "worker.dispatch": {
    type: "worker.dispatch",
    dispatchId: "d1",
    role: "reviewer",
    instructions: "Run",
    outputKey: "result",
  },
  "adapter.run": {
    type: "adapter.run",
    role: "reviewer",
    instructions: "Run",
    output: "result",
  },
};
const TYPES = Object.keys(ROLE_ONLY) as RoleStep["type"][];

function step(
  type: RoleStep["type"],
  fields: Record<string, unknown>
): Record<string, unknown> {
  const { role: _role, ...rest } = ROLE_ONLY[type];
  return { ...rest, ...fields };
}

/** Code and place of every parser error. */
function parsed(input: Record<string, unknown>) {
  const result = parseFlow(input);
  return {
    ast: result.ast,
    errors: result.errors.map((e) => [e.code, e.pointer]),
    messages: result.errors.map((e) => e.message),
  };
}

/** Code and place of every validator issue. */
function validated(input: Record<string, unknown>) {
  const result = flowNodeSchema.safeParse(input);
  return result.success
    ? { ast: result.data as FlowNode, issues: [], messages: [] }
    : {
        ast: null,
        issues: result.error.issues.map((i) => [i.code, i.path]),
        messages: result.error.issues.map((i) => i.message),
      };
}

const NOT_A_ROLE: ReadonlyArray<readonly [string, unknown]> = [
  ["an empty string", ""],
  ["a number", 7],
  ["a boolean", true],
  ["null", null],
  ["a list", ["reviewer"]],
  ["an object", { name: "reviewer" }],
];

describe.each(TYPES)("role on %s", (type) => {
  it("is kept without a provider, and no provider is made up", () => {
    const input = step(type, { role: "reviewer" });
    expect(parsed(input)).toEqual({
      ast: ROLE_ONLY[type],
      errors: [],
      messages: [],
    });
    expect(validated(input)).toEqual({
      ast: ROLE_ONLY[type],
      issues: [],
      messages: [],
    });
    for (const ast of [parsed(input).ast, validated(input).ast]) {
      expect(Object.keys(ast ?? {})).not.toContain("provider");
    }
  });

  it("is kept beside a provider", () => {
    const input = step(type, { role: "code reviewer", provider: "codex" });
    expect(parsed(input).ast).toEqual(input);
    expect(validated(input).ast).toEqual(input);
  });

  it("adds no key to a step without a role", () => {
    const input = step(type, { provider: "codex" });
    for (const ast of [parsed(input).ast, validated(input).ast]) {
      expect(ast).toEqual(input);
      expect(Object.keys(ast ?? {})).not.toContain("role");
      expect(Object.keys(ast ?? {})).not.toContain("reasoningEffort");
    }
  });

  it.each(NOT_A_ROLE)("refuses %s at the role itself", (_name, role) => {
    for (const more of [{}, { provider: "codex" }]) {
      const input = step(type, { ...more, role });
      expect(parsed(input).errors).toEqual([["WRONG_FIELD_TYPE", "/role"]]);
      expect(parsed(input).ast).toBeNull();
      expect(validated(input).issues).toEqual([
        ["MISSING_REQUIRED_FIELD", "root.role"],
      ]);
    }
  });

  it("still checks a provider that stands beside a role", () => {
    const input = step(type, { role: "reviewer", provider: "Not An Id" });
    expect(parsed(input).errors).toEqual([["WRONG_FIELD_TYPE", "/provider"]]);
    expect(validated(input).issues).toEqual([
      ["MISSING_REQUIRED_FIELD", "root.provider"],
    ]);
  });

  it("refuses a step with nothing to choose an agent by, as before", () => {
    const input = step(type, {});
    expect(parsed(input).errors).toEqual([["WRONG_FIELD_TYPE", "/provider"]]);
    expect(validated(input).issues).toEqual([
      ["MISSING_REQUIRED_FIELD", "root.provider"],
    ]);
  });

  it("names the role as a way out in that message", () => {
    const input = step(type, {});
    expect(parsed(input).messages[0]).toContain("role");
    expect(validated(input).messages[0]).toContain("role");
  });
});

describe("role beside tags on adapter.run", () => {
  it("passes the shape checks; the compiler refuses the pair", () => {
    const input = step("adapter.run", { role: "reviewer", tags: ["fast"] });
    expect(parsed(input).ast).toEqual(input);
    expect(validated(input).ast).toEqual(input);
  });
});

describe("reasoningEffort of worker.dispatch", () => {
  it.each(["low", "medium", "high"] as const)("keeps %s", (effort) => {
    const input = step("worker.dispatch", {
      provider: "codex",
      reasoningEffort: effort,
    });
    expect(parsed(input).ast).toEqual(input);
    expect(validated(input).ast).toEqual(input);
  });

  it.each([
    ["another word", "max"],
    ["an empty string", ""],
    ["a number", 3],
    ["null", null],
    ["a list", ["high"]],
  ])("refuses %s at the field itself", (_name, reasoningEffort) => {
    const input = step("worker.dispatch", {
      provider: "codex",
      reasoningEffort,
    });
    expect(parsed(input).errors).toEqual([
      ["WRONG_FIELD_TYPE", "/reasoningEffort"],
    ]);
    expect(parsed(input).ast).toBeNull();
    expect(validated(input).issues).toEqual([
      ["MISSING_REQUIRED_FIELD", "root.reasoningEffort"],
    ]);
  });
});

describe("the diagnostic codes of the role resolver", () => {
  it("are members of ValidationErrorCode (compile-time contract)", () => {
    const codes: ValidationErrorCode[] = [
      "UNRESOLVED_ROLE_REF",
      "ROLE_RESOLVED",
    ];
    expect(codes).toHaveLength(2);
  });
});
