/**
 * A role on `adapter.run` and `worker.dispatch` through the whole compiler:
 * the lowered step holds plain values and no role, the values are part of the
 * semantic hash, and a compiled flow never depends on the resolver again.
 */
import type { FlowDocumentV1, FlowNode, ToolResolver } from "@dzupagent/flow-ast";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFlowCompiler } from "../index.js";
import type { ProfileRegistry } from "../profile-registry.js";
import type { CompileSuccess, CompilerOptions } from "../types.js";

type Resolver = NonNullable<ProfileRegistry["resolveRole"]>;
type Answer = Extract<ReturnType<Resolver>, { status: "resolved" }>;

const toolResolver: ToolResolver = {
  resolve: () => null,
  listAvailable: () => [],
};

const FULL: Answer = {
  status: "resolved",
  provider: "codex",
  model: "model-a",
  reasoning: "high",
};

function registry(resolveRole?: Resolver): ProfileRegistry {
  return {
    lookup: () => undefined,
    ...(resolveRole === undefined ? {} : { resolveRole }),
  };
}

function compiler(
  resolveRole?: Resolver,
  options: Partial<CompilerOptions> = {}
) {
  return createFlowCompiler({
    toolResolver,
    profileRegistry: registry(resolveRole),
    ...options,
  });
}

type Result = Awaited<ReturnType<ReturnType<typeof compiler>["compile"]>>;

function success(result: Result): CompileSuccess {
  if ("errors" in result) throw new Error(JSON.stringify(result.errors));
  return result;
}

/** `arguments` of every lowered step of the two types, in order. */
function lowered(result: Result): Record<string, unknown>[] {
  const { nodes } = success(result).artifact as {
    nodes: { toolName?: string; arguments?: Record<string, unknown> }[];
  };
  return nodes
    .filter((n) =>
      /^dzup\.runtime\.(adapter\.run|worker\.dispatch)$/.test(n.toolName ?? "")
    )
    .map((n) => n.arguments ?? {});
}

function codes(result: Result): [string, number | undefined][] {
  return "errors" in result ? result.errors.map((e) => [e.code, e.stage]) : [];
}

const traces = (result: Result) =>
  success(result).warnings.filter((w) => w.code === "ROLE_RESOLVED");
const digestOf = (result: Result): string | undefined =>
  /sha256:[0-9a-f]{64}/.exec(traces(result)[0]?.message ?? "")?.[0];

const flow = (...nodes: unknown[]) =>
  ({ type: "sequence", id: "root", nodes }) as unknown as FlowNode;
const worker = (fields: Record<string, unknown>) => ({
  type: "worker.dispatch",
  id: "work",
  dispatchId: "job",
  instructions: "Do it.",
  outputKey: "workOut",
  ...fields,
});
const adapter = (fields: Record<string, unknown>) => ({
  type: "adapter.run",
  id: "run",
  instructions: "Do it.",
  output: "runOut",
  ...fields,
});

const WORKER_TEXT = `dsl: dzupflow/v1
id: role-text
version: 1
steps:
  - worker.dispatch:
      id: work
      dispatchId: job
      role: reviewer
      instructions: Do it.
      outputKey: workOut
`;
const ADAPTER_TEXT = `dsl: dzupflow/v1
id: role-text
version: 1
steps:
  - adapter.run:
      id: run
      role: reviewer
      instructions: Do it.
      output: runOut
`;
const ADAPTER_V2_TEXT = `dsl: dzupflow/v2
id: role-text
version: 2.0.0
steps:
  - id: run
    use: adapter.run@1
    with:
      role: reviewer
      instructions: Do it.
    save:
      result: state.runOut
`;

describe("a step with only a role", () => {
  const forWorker: Resolver = () => FULL;
  const forAdapter: Resolver = () => ({ ...FULL, persona: "critic" });

  it("worker.dispatch gets plain values from a JSON flow and from text", async () => {
    const c = compiler(forWorker);
    for (const result of [
      await c.compile(flow(worker({ role: "reviewer" }))),
      await c.compileDsl(WORKER_TEXT),
    ]) {
      const [args] = lowered(result);
      expect(args).toMatchObject({
        provider: "codex",
        model: "model-a",
        reasoningEffort: "high",
      });
      expect(args).not.toHaveProperty("role");
      expect(JSON.stringify(success(result).artifact)).not.toContain('"role"');
    }
  });

  it("adapter.run gets them from a JSON flow, dzupflow/v1 and dzupflow/v2", async () => {
    const c = compiler(forAdapter);
    for (const result of [
      await c.compile(flow(adapter({ role: "reviewer" }))),
      await c.compileDsl(ADAPTER_TEXT),
      await c.compileDsl(ADAPTER_V2_TEXT),
    ]) {
      const [args] = lowered(result);
      expect(args).toMatchObject({
        provider: "codex",
        model: "model-a",
        reasoning: "high",
        persona: "critic",
      });
      expect(args).not.toHaveProperty("role");
    }
  });

  it.each([
    ["no registry", undefined],
    ["a registry with only lookup", registry()],
  ])("does not compile with %s", async (_name, profileRegistry) => {
    const c = createFlowCompiler({
      toolResolver,
      ...(profileRegistry === undefined ? {} : { profileRegistry }),
    });
    for (const result of [
      await c.compile(flow(worker({ role: "reviewer" }))),
      await c.compileDsl(WORKER_TEXT),
      await c.compile(flow(adapter({ role: "reviewer" }))),
      await c.compileDsl(ADAPTER_TEXT),
      await c.compileDsl(ADAPTER_V2_TEXT),
    ]) {
      expect(codes(result)).toEqual([["UNRESOLVED_ROLE_REF", 3]]);
    }
  });

  it("does not compile when the resolver holds the role", async () => {
    const held: Resolver = () => ({ status: "held", reason: "quota used up" });
    const result = await compiler(held).compile(
      flow(worker({ role: "reviewer", provider: "claude" }))
    );
    expect(codes(result)).toEqual([["UNRESOLVED_ROLE_REF", 3]]);
    expect(JSON.stringify(result)).toContain("quota used up");
  });
});

describe("how often the resolver is asked", () => {
  it("once for each step with a role, nested ones included", async () => {
    const ask = vi.fn<Resolver>((_role, { nodeType }) =>
      nodeType === "adapter.run" ? { ...FULL, persona: "critic" } : FULL
    );
    const result = await compiler(ask).compile(
      flow(
        worker({ role: "a" }),
        {
          type: "branch",
          id: "choose",
          condition: "state.ok == true",
          then: [adapter({ role: "b" })],
          else: [adapter({ id: "other", output: "otherOut", provider: "codex" })],
        },
        worker({ id: "w2", dispatchId: "j2", outputKey: "o2", role: "a" })
      )
    );
    expect(ask.mock.calls).toEqual([
      ["a", { nodeType: "worker.dispatch" }],
      ["b", { nodeType: "adapter.run" }],
      ["a", { nodeType: "worker.dispatch" }],
    ]);
    expect(lowered(result).map((a) => a["provider"])).toEqual(
      Array<string>(4).fill("codex")
    );
    expect(JSON.stringify(success(result).artifact)).not.toContain('"role"');
  });
});

describe("an explicit provider with no resolver", () => {
  it("compiles with the warning, without role and with nothing filled", async () => {
    const result = await compiler().compile(
      flow(worker({ role: "reviewer", provider: "claude" }))
    );
    const warnings = success(result).warnings.filter(
      (w) => w.code === "UNRESOLVED_ROLE_REF"
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ stage: 3, category: "registry" });
    const plain = await compiler().compile(
      flow(worker({ provider: "claude" }))
    );
    expect(lowered(result)).toEqual(lowered(plain));
  });
});

describe("a promise that the host leaves behind", () => {
  const unhandled = vi.fn();
  beforeEach(() => {
    unhandled.mockClear();
    process.on("unhandledRejection", unhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", unhandled);
  });

  const late = (): Promise<never> => Promise.reject(new Error("late"));
  const throwLate = (): never => {
    throw late();
  };
  /** The compile with this value as resolveRole, after everything has settled. */
  async function compiled(resolveRole: unknown, fields = {}): Promise<Result> {
    const result = await compiler(resolveRole as Resolver).compile(
      flow(adapter({ role: "reviewer", ...fields }))
    );
    await new Promise((done) => setImmediate(done));
    expect(unhandled).not.toHaveBeenCalled();
    return result;
  }

  it("in place of the resolver means that there is none", async () => {
    expect(codes(await compiled(late()))).toEqual([["UNRESOLVED_ROLE_REF", 3]]);
    const result = success(await compiled(late(), { provider: "claude" }));
    expect(lowered(result)[0]).not.toHaveProperty("role");
    expect(result.warnings.map((w) => w.code)).toContain("UNRESOLVED_ROLE_REF");
  });

  const answers: ReadonlyArray<readonly [string, () => unknown]> = [
    [
      "thrown while the message of an error is read",
      () => {
        throw Object.defineProperty(new Error("x"), "message", {
          get: throwLate,
        });
      },
    ],
    [
      "thrown while a value is made a text",
      () => {
        throw { toString: throwLate };
      },
    ],
    [
      "thrown by the constructor of a sealed promise",
      () =>
        Object.defineProperty(Promise.resolve(), "constructor", {
          get: throwLate,
        }),
    ],
    [
      "that succeeds with a value that can be read only once",
      () => {
        let reads = 0;
        return Promise.resolve({
          get then(): undefined {
            if (reads++ > 0) throw new Error("read again");
            return undefined;
          },
        });
      },
    ],
  ];
  it.each(answers)("%s is an error of the step only", async (_name, answer) => {
    expect(codes(await compiled(answer))).toEqual([["UNRESOLVED_ROLE_REF", 3]]);
  });
});

describe("the answer is frozen into the compiled flow", () => {
  it("has the hash and the arguments of the same values written by hand", async () => {
    const c = compiler((_role, { nodeType }) =>
      nodeType === "adapter.run" ? { ...FULL, persona: "critic" } : FULL
    );
    const byRole = await c.compile(
      flow(worker({ role: "reviewer" }), adapter({ role: "reviewer" }))
    );
    const byHand = await c.compile(
      flow(
        worker({ provider: "codex", model: "model-a", reasoningEffort: "high" }),
        adapter({
          provider: "codex",
          model: "model-a",
          reasoning: "high",
          persona: "critic",
        })
      )
    );
    expect(lowered(byRole)).toEqual(lowered(byHand));
    expect(success(byRole).evidence.semanticHash).toBe(
      success(byHand).evidence.semanticHash
    );
    expect(success(byRole).evidence.sourceHash).not.toBe(
      success(byHand).evidence.sourceHash
    );
  });

  it("does not change when the resolver's answer changes later", async () => {
    let answer = { ...FULL };
    const ask = vi.fn<Resolver>(() => answer);
    const c = compiler(ask);
    const first = success(await c.compileDsl(WORKER_TEXT));
    const before = structuredClone(first);

    answer.model = "model-b";
    expect(first).toEqual(before);
    answer = { ...answer };
    const second = success(await c.compileDsl(WORKER_TEXT));

    expect(first).toEqual(before);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(lowered(second)[0]).toMatchObject({ model: "model-b" });
    expect(second.evidence.sourceHash).toBe(first.evidence.sourceHash);
    expect(second.evidence.semanticHash).not.toBe(first.evidence.semanticHash);
  });

  it("leaves the caller's flow as it was written", async () => {
    const authored = flow(worker({ role: "reviewer" }));
    const before = structuredClone(authored);
    success(await compiler(() => FULL).compile(authored));
    expect(authored).toEqual(before);
  });
});

describe("a role inside a subflow", () => {
  it("is resolved, and the host's document still holds it", async () => {
    const child = {
      dsl: "dzupflow/v1",
      id: "child",
      version: 1,
      root: flow(worker({ role: "reviewer" }), adapter({ role: "reviewer" })),
    } as FlowDocumentV1;
    const before = structuredClone(child);
    const result = await compiler(() => FULL, {
      flowDocumentResolver: { resolve: () => child },
    }).compile(flow({ type: "subflow", id: "call", flowRef: "child" }));
    const steps = lowered(result);
    expect(steps).toHaveLength(2);
    for (const args of steps) {
      expect(args).toMatchObject({ provider: "codex", model: "model-a" });
      expect(args).not.toHaveProperty("role");
    }
    expect(child).toEqual(before);
  });
});

describe("the trace ROLE_RESOLVED", () => {
  const compileWith = (answer: Answer, fields: Record<string, unknown> = {}) =>
    compiler(() => answer).compile(
      flow(adapter({ role: "reviewer", ...fields }))
    );

  it("names the role, the answer, the filled fields and a digest", async () => {
    const result = await compileWith({ ...FULL, persona: "critic" });
    const [trace, ...more] = traces(result);
    expect(more).toEqual([]);
    expect(trace).toMatchObject({ stage: 3, category: "registry" });
    for (const part of ["reviewer", "codex", "model-a", "high", "critic"]) {
      expect(trace?.message).toContain(`"${part}"`);
    }
    expect(trace?.message).toContain(
      "filled: provider, model, reasoning, persona;"
    );
    expect(digestOf(result)).toMatch(/^sha256:/);
  });

  it("names only the fields that it filled", async () => {
    const result = await compileWith(FULL, { provider: "codex", model: "mine" });
    expect(traces(result)[0]?.message).toContain("filled: reasoning;");
    const none = await compileWith(FULL, {
      provider: "codex",
      model: "mine",
      reasoning: "low",
    });
    expect(traces(none)[0]?.message).toContain("filled: none;");
    const other = await compiler(() => FULL).compile(
      flow(worker({ role: "reviewer" }))
    );
    expect(traces(other)[0]?.message).toContain(
      "filled: provider, model, reasoningEffort;"
    );
  });

  it("gives one answer one digest and another answer another one", async () => {
    const digest = digestOf(await compileWith(FULL));
    expect(digest).toBeDefined();
    expect(digestOf(await compileWith({ ...FULL }))).toBe(digest);
    const extra = { ...FULL, note: "from table 7" } as Answer;
    expect(digestOf(await compileWith(extra))).toBe(digest);
    const absent = { ...FULL, persona: undefined } as unknown as Answer;
    expect(digestOf(await compileWith(absent))).toBe(digest);
    // the digest is that of the answer, not of what was filled
    expect(digestOf(await compileWith(FULL, { model: "mine" }))).toBe(digest);
    for (const other of [
      { ...FULL, provider: "claude" },
      { ...FULL, model: "model-b" },
      { ...FULL, reasoning: "low" as const },
      { ...FULL, persona: "critic" },
    ]) {
      expect(digestOf(await compileWith(other))).not.toBe(digest);
    }
  });
});

describe("reasoningEffort of worker.dispatch", () => {
  it("reaches the lowered step from JSON and from text", async () => {
    const c = compiler();
    const json = await c.compile(
      flow(worker({ provider: "codex", reasoningEffort: "high" }))
    );
    const text = await c.compileDsl(
      WORKER_TEXT.replace(
        "role: reviewer",
        "provider: codex\n      reasoningEffort: high"
      )
    );
    expect(lowered(json)[0]).toMatchObject({ reasoningEffort: "high" });
    expect(lowered(text)[0]).toMatchObject({ reasoningEffort: "high" });
  });
});

describe("what stays as it was", () => {
  it("a step with neither provider, tags nor role is refused at stage 1", async () => {
    const c = compiler(() => FULL);
    for (const step of [worker({}), adapter({})]) {
      // EMPTY_BODY follows because the refused step is left out
      expect(codes(await c.compile(flow(step)))).toEqual([
        ["WRONG_FIELD_TYPE", 1],
        ["EMPTY_BODY", 2],
      ]);
    }
  });

  it("an agent step with a profile and no registry still only warns", async () => {
    const result = success(
      await createFlowCompiler({ toolResolver }).compile(
        flow({
          type: "agent",
          id: "plan",
          agentId: "planner",
          profile: "fast",
          instructions: "Plan.",
          output: { key: "plan", schemaRef: "plan.v1" },
        })
      )
    );
    expect(result.warnings.map((w) => w.code)).toContain(
      "MISSING_PROFILE_REGISTRY"
    );
  });
});
