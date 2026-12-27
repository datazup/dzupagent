/**
 * `isProviderId` and its use by the parser and the validator of the four step
 * types that name an agent: `worker.dispatch`, `adapter.run`, `adapter.race`
 * and `adapter.parallel`. A provider is an id with a fixed shape, not a member
 * of a list; whether an adapter is registered under it is decided at run time.
 */
import { describe, expect, it } from "vitest";

import { flowNodeSchema, isProviderId, parseFlow } from "../index.js";
import type {
  AdapterParallelNode,
  AdapterRaceNode,
  AdapterRunNode,
  FlowNode,
  WorkerDispatchNode,
} from "../index.js";

/** The names the four step types accepted when each kept its own list. */
const FORMERLY_LISTED = [
  "claude",
  "codex",
  "gemini",
  "openai",
  "openrouter",
  "openrouter-crush",
  "qwen",
  "goose",
  "crush",
];

/** No list ever held these; `my-own-agent` exists nowhere else in the source. */
const NEVER_LISTED = ["pi", "opencode", "cline", "ollama", "my-own-agent"];

const WRONG_SHAPES: ReadonlyArray<readonly [string, unknown]> = [
  ["an empty string", ""],
  ["65 characters", "a".repeat(65)],
  ["an upper-case letter", "Claude"],
  ["a leading digit", "1agent"],
  ["a leading hyphen", "-pi"],
  ["an underscore", "my_agent"],
  ["a dot", "my.agent"],
  ["a slash", "my/agent"],
  ["a space", "my agent"],
  ["a template", "{{ state.agent }}"],
  ["a trailing line break", "pi\n"],
  ["a letter outside a to z", "cl\u0430ude"],
  ["the boolean true", true],
  ["null", null],
  ["the number 7", 7],
];

type AgentStep =
  | WorkerDispatchNode
  | AdapterRunNode
  | AdapterRaceNode
  | AdapterParallelNode;

interface StepCase {
  readonly field: "provider" | "providers";
  /** A typed step literal: a new id needs no cast. */
  readonly step: (id: string) => AgentStep;
  /** The same step with any value in the place of the id. */
  readonly raw: (value: unknown) => Record<string, unknown>;
}

const STEPS: Record<AgentStep["type"], StepCase> = {
  "worker.dispatch": {
    field: "provider",
    step: (id) => ({
      type: "worker.dispatch",
      dispatchId: "d1",
      provider: id,
      instructions: "Run",
      outputKey: "result",
    }),
    raw: (value) => ({
      type: "worker.dispatch",
      dispatchId: "d1",
      provider: value,
      instructions: "Run",
      outputKey: "result",
    }),
  },
  "adapter.run": {
    field: "provider",
    step: (id) => ({
      type: "adapter.run",
      provider: id,
      instructions: "Run",
      output: "result",
    }),
    raw: (value) => ({
      type: "adapter.run",
      provider: value,
      instructions: "Run",
      output: "result",
    }),
  },
  "adapter.race": {
    field: "providers",
    step: (id) => ({
      type: "adapter.race",
      providers: ["claude", id],
      instructions: "Run",
      output: "result",
    }),
    raw: (value) => ({
      type: "adapter.race",
      providers: ["claude", value],
      instructions: "Run",
      output: "result",
    }),
  },
  "adapter.parallel": {
    field: "providers",
    step: (id) => ({
      type: "adapter.parallel",
      providers: ["claude", id],
      instructions: "Run",
      output: "result",
    }),
    raw: (value) => ({
      type: "adapter.parallel",
      providers: ["claude", value],
      instructions: "Run",
      output: "result",
    }),
  },
};

const NO_IDS: typeof WRONG_SHAPES = [
  ...WRONG_SHAPES,
  ["nothing", undefined],
  ["a list", ["pi"]],
];

describe("isProviderId", () => {
  it.each([...FORMERLY_LISTED, ...NEVER_LISTED])("accepts %s", (id) => {
    expect(isProviderId(id)).toBe(true);
  });

  it.each([
    ["one letter", "a"],
    ["64 characters", "a".repeat(64)],
    ["digits after the first letter", "gpt5"],
    ["a trailing hyphen", "pi-"],
    ["a double hyphen", "my--agent"],
    ["the text auto", "auto"],
    ["the text true", "true"],
    ["the text null", "null"],
  ])("accepts %s: the check is about the shape only", (_name, id) => {
    expect(isProviderId(id)).toBe(true);
  });

  it.each(NO_IDS)("refuses %s", (_name, value) => {
    expect(isProviderId(value)).toBe(false);
  });
});

describe.each(Object.entries(STEPS))("%s names an agent by its id", (_type, c) => {
  it.each(NEVER_LISTED)("parses and validates %s", (id) => {
    const step: FlowNode = c.step(id);
    expect(parseFlow(step)).toEqual({ ast: step, errors: [] });
    expect(flowNodeSchema.safeParse(step)).toEqual({
      success: true,
      data: step,
    });
  });

  it.each(WRONG_SHAPES)("refuses %s in the parser", (_name, value) => {
    const result = parseFlow(c.raw(value));
    expect(result.ast).toBeNull();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({
      code: "WRONG_FIELD_TYPE",
      pointer: `/${c.field}`,
      message: expect.stringContaining("provider id"),
    });
  });

  it.each(WRONG_SHAPES)("refuses %s in the validator", (_name, value) => {
    const result = flowNodeSchema.safeParse(c.raw(value));
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues).toHaveLength(1);
    expect(result.error.issues[0]).toMatchObject({
      code: "MISSING_REQUIRED_FIELD",
      path: `root.${c.field}`,
      message: expect.stringContaining("provider id"),
    });
  });
});

describe("a list of providers still needs two of them", () => {
  it.each(["adapter.race", "adapter.parallel"] as const)("%s", (type) => {
    const step = { ...STEPS[type].raw("pi"), providers: ["pi"] };
    expect(parseFlow(step).errors).toMatchObject([
      { code: "WRONG_FIELD_TYPE", pointer: "/providers" },
    ]);
    const result = flowNodeSchema.safeParse(step);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues).toMatchObject([
      { code: "MISSING_REQUIRED_FIELD", path: "root.providers" },
    ]);
  });
});

describe("adapter.run selects by provider, by tags or by both", () => {
  const base = { type: "adapter.run", instructions: "Run", output: "result" };

  it.each([
    ["a provider only", { provider: "claude" }],
    ["tags only", { tags: ["reasoning"] }],
    ["both", { provider: "claude", tags: ["reasoning"] }],
  ])("keeps %s", (_name, selection) => {
    const step = { ...base, ...selection };
    expect(parseFlow(step)).toEqual({ ast: step, errors: [] });
    expect(flowNodeSchema.safeParse(step)).toEqual({
      success: true,
      data: step,
    });
  });

  it("refuses neither", () => {
    expect(parseFlow(base)).toMatchObject({
      ast: null,
      errors: [{ code: "WRONG_FIELD_TYPE", pointer: "/provider" }],
    });
    const result = flowNodeSchema.safeParse(base);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues).toMatchObject([
      { code: "MISSING_REQUIRED_FIELD", path: "root.provider" },
    ]);
  });
});
