/**
 * Stage 3 role resolution on `adapter.run` and `worker.dispatch`, called
 * directly: every row of the decision table, the check of the answer, what is
 * filled, and how often the resolver is asked.
 */
import { runInNewContext } from "node:vm";

import type {
  AdapterRunNode,
  FlowNode,
  ResolvedTool,
  SequenceNode,
  ToolResolver,
  WorkerDispatchNode,
} from "@dzupagent/flow-ast";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProfileRegistry } from "../profile-registry.js";
import { semanticResolve } from "../stages/semantic.js";

type RoleStep = AdapterRunNode | WorkerDispatchNode;
type Resolver = NonNullable<ProfileRegistry["resolveRole"]>;

const toolResolver: ToolResolver = {
  resolve: (): ResolvedTool | null => null,
  listAvailable: () => [],
};

const REST = {
  "worker.dispatch": {
    type: "worker.dispatch",
    dispatchId: "job",
    instructions: "Run",
    outputKey: "result",
  },
  "adapter.run": { type: "adapter.run", instructions: "Run", output: "result" },
} as const;
const TYPES = Object.keys(REST) as RoleStep["type"][];

/** Any fields, also wrong ones: stage 3 can be called without the parser. */
function step(
  type: RoleStep["type"],
  fields: Record<string, unknown>
): RoleStep {
  return { ...REST[type], ...fields } as unknown as RoleStep;
}

const effortOf = (node: RoleStep): string | undefined =>
  node.type === "adapter.run" ? node.reasoning : node.reasoningEffort;

type Registry = ProfileRegistry | boolean;

async function resolve(
  node: RoleStep,
  resolveRole?: unknown,
  registry: Registry = true
) {
  const ast: SequenceNode = { type: "sequence", nodes: [node as FlowNode] };
  const asked = resolveRole === undefined ? {} : { resolveRole };
  const host = { lookup: () => undefined, ...asked } as ProfileRegistry;
  const profileRegistry = registry === true ? host : registry;
  const result = await semanticResolve(ast, {
    toolResolver,
    ...(profileRegistry === false ? {} : { profileRegistry }),
  });
  const own = (list: typeof result.errors) =>
    list.filter((d) => /ROLE/.test(d.code));
  return {
    errors: result.errors,
    roleErrors: own(result.errors),
    roleWarnings: own(result.warnings),
  };
}

/** The one refusal of a step, with its message. */
async function refusal(
  node: RoleStep,
  resolveRole?: unknown,
  registry: Registry = true
) {
  const { roleErrors, roleWarnings } = await resolve(
    node,
    resolveRole,
    registry
  );
  expect(roleWarnings).toEqual([]);
  expect(roleErrors).toHaveLength(1);
  expect(roleErrors[0]).toMatchObject({
    nodeType: node.type,
    code: "UNRESOLVED_ROLE_REF",
    category: "registry",
  });
  expect(roleErrors[0]?.nodePath).toMatch(/^root\.nodes\[0\]/);
  return roleErrors[0]?.message ?? "";
}

const ANSWER = { status: "resolved", provider: "codex" } as const;

const again = (): never => {
  throw new Error("again");
};
const late = (): Promise<never> => Promise.reject(new Error("late"));
/** Its constructor throws. When that is fixed as well, nothing can wait for it. */
const locked = (p: Promise<unknown> = late(), configurable = true) =>
  Object.defineProperty(p, "constructor", { get: again, configurable });
class NoSpecies extends Promise<unknown> {
  static override get [Symbol.species](): PromiseConstructor {
    return again();
  }
}

describe.each(TYPES)("stage 3 role resolution of %s", (type) => {
  it("row 1: a step without a role is left alone and nobody is asked", async () => {
    const ask = vi.fn<Resolver>(() => ANSWER);
    const node = step(type, { provider: "claude" });
    const before = structuredClone(node);
    expect(await resolve(node, ask)).toEqual({
      errors: [],
      roleErrors: [],
      roleWarnings: [],
    });
    expect(node).toEqual(before);
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty string", ""],
    ["a number", 7],
    ["null", null],
    ["an object", { name: "reviewer" }],
  ])("row 1: a role that is %s gives the schema error only", async (_n, role) => {
    const ask = vi.fn<Resolver>(() => ANSWER);
    const { errors, roleErrors, roleWarnings } = await resolve(
      step(type, { role, provider: "claude" }),
      ask
    );
    // EMPTY_BODY follows because the refused step is left out
    expect(errors.map((e) => [e.code, e.category])).toEqual([
      ["MISSING_REQUIRED_FIELD", "shape"],
      ["EMPTY_BODY", "shape"],
    ]);
    expect(errors[0]?.nodePath).toMatch(/\.role$/);
    expect([...roleErrors, ...roleWarnings]).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
  });

  it.each(["{{ state.role }}", "a {{", "}} b"])(
    "row 2: a template in the role is refused: %s",
    async (role) => {
      const ask = vi.fn<Resolver>(() => ANSWER);
      for (const more of [{}, { provider: "claude" }]) {
        const message = await refusal(step(type, { role, ...more }), ask);
        expect(message).toContain(role);
        expect(message).toContain("template");
      }
      expect(ask).not.toHaveBeenCalled();
    }
  );

  it("row 4: nobody to ask and no provider is refused", async () => {
    const onlyRole = (): RoleStep => step(type, { role: "reviewer" });
    expect(await refusal(onlyRole(), undefined, false)).toContain("reviewer");
    expect(await refusal(onlyRole(), undefined, true)).toContain("reviewer");
    expect(
      await refusal(step(type, { role: "reviewer", provider: "" }))
    ).toContain("reviewer");
  });

  it.each([
    ["no registry", false],
    ["a registry with only lookup", true],
  ])("row 5: %s and an explicit provider warns", async (_name, registry) => {
    const node = step(type, { role: "reviewer", provider: "claude" });
    const { errors, roleWarnings } = await resolve(node, undefined, registry);
    expect(errors).toEqual([]);
    expect(roleWarnings).toHaveLength(1);
    expect(roleWarnings[0]).toMatchObject({
      nodeType: type,
      code: "UNRESOLVED_ROLE_REF",
      category: "registry",
    });
    expect(roleWarnings[0]?.message).toContain("reviewer");
    expect(node).toEqual(step(type, { provider: "claude" }));
    expect(Object.keys(node)).not.toContain("role");
  });

  const NO_TEXT = /resolver failed: .*no readable message/;
  const broken: ReadonlyArray<readonly [string, () => unknown, RegExp]> = [
    ["throws", () => { throw new Error("table offline"); }, /table offline/],
    ["throws a text", () => { throw "plain text"; }, /plain text/],
    ["knows no such role", () => undefined, /unknown/i],
    ["holds the role", () => ({ status: "held", reason: "quota is used up" }), /used up/],
    ["holds it without a reason", () => ({ status: "held" }), /reason/],
    ["holds it with an empty reason", () => ({ status: "held", reason: "" }), /reason/],
    ["returns a promise", () => Promise.resolve(ANSWER), /promise|synchronous/i],
    ["returns a promise that fails", late, /promise|synchronous/i],
    ["returns null", () => null, /not an object/],
    ["returns a text", () => "codex", /not an object/],
    ["returns another status", () => ({ status: "ok", provider: "codex" }), /status/],
    ["returns no status", () => ({ provider: "codex" }), /status/],
    ["names no provider", () => ({ status: "resolved" }), /provider/],
    ["names an empty provider", () => ({ ...ANSWER, provider: "" }), /provider/],
    ["names a wrong provider", () => ({ ...ANSWER, provider: "Codex CLI" }), /provider/],
    ["names an unknown effort", () => ({ ...ANSWER, reasoning: "max" }), /reasoning/],
    ["names an empty model", () => ({ ...ANSWER, model: "" }), /model/],
    ["names a model that is no text", () => ({ ...ANSWER, model: 5 }), /model/],
    ["names a null model", () => ({ ...ANSWER, model: null }), /model/],
    ["opens a template in the model", () => ({ ...ANSWER, model: "{{ x" }), /model/],
    ["closes a template in the model", () => ({ ...ANSWER, model: "x }}" }), /model/],
    ["names an empty persona", () => ({ ...ANSWER, persona: "" }), /persona/],
    ["opens a template in the persona", () => ({ ...ANSWER, persona: "{{ x" }), /persona/],
    ["closes a template in the persona", () => ({ ...ANSWER, persona: "x }}" }), /persona/],
    [
      "gives an answer that throws when read",
      () => ({
        status: "resolved",
        get provider(): string {
          throw new Error("unreadable");
        },
      }),
      /unreadable/,
    ],
    ["throws a value that has no text", () => { throw Object.create(null); }, NO_TEXT],
    ...([
      ["cannot be read", () => ({ get: again })],
      ["is no text", () => ({ value: Symbol("x") })],
      ["is a promise that fails", () => ({ value: late() })],
    ] as const).map(
      ([how, message]) =>
        [
          `throws an error whose message ${how}`,
          () => { throw Object.defineProperty(new Error("x"), "message", message()); },
          NO_TEXT,
        ] as const
    ),
    [
      "gives an answer that throws a value without a text",
      () => ({ get status(): string { throw Object.create(null); } }),
      NO_TEXT,
    ],
    [
      "returns a promise of another realm that fails",
      () => runInNewContext('Promise.reject(new Error("late"))'),
      /promise/,
    ],
    [
      "returns a promise that fails and has no catch",
      () => Object.assign(late(), { catch: null }),
      /promise/,
    ],
    ["returns a promise with a broken constructor", locked, /promise/],
    ["returns a promise with a broken species", () => NoSpecies.reject(1), /promise/],
    ["returns a sealed one", () => locked(Promise.resolve(), false), /a promise/],
    ["throws a sealed one", () => { throw locked(Promise.resolve(), false); }, /failed/],
    ["gives such a promise as the model", () => ({ ...ANSWER, model: locked() }), /model/],
    ["throws a promise that fails", () => { throw late(); }, /resolver failed/],
    ["throws such a promise", () => { throw locked(); }, /resolver failed/],
    ...["status", "reason", "provider", "model", "reasoning", "persona"].map(
      (field) =>
        [
          `gives a promise that fails as the ${field}`,
          () => ({
            ...(field === "reason" ? { status: "held" } : ANSWER),
            [field]: late(),
          }),
          new RegExp(`${field} of the answer|gives no ${field}`),
        ] as const
    ),
    [
      "gives a promise that fails before a field that throws",
      () => ({
        status: "resolved",
        provider: late(),
        get model(): string {
          throw new Error("unreadable");
        },
      }),
      /unreadable/,
    ],
  ];

  describe.each(broken)("row 6: the resolver %s", (_name, answer, says) => {
    const unhandled = vi.fn();
    beforeEach(() => {
      unhandled.mockClear();
      process.on("unhandledRejection", unhandled);
    });
    afterEach(() => {
      process.off("unhandledRejection", unhandled);
    });

    it("is refused, also with an explicit provider", async () => {
      for (const more of [{}, { provider: "claude" }]) {
        // no vi.fn: it handles a returned promise and would hide its failure
        let asked = 0;
        const message = await refusal(
          step(type, { role: "reviewer", ...more }),
          () => {
            asked += 1;
            return answer();
          }
        );
        expect(message).toContain('"reviewer"');
        expect(message).toMatch(says);
        expect(asked).toBe(1);
      }
      await new Promise((done) => setImmediate(done));
      expect(unhandled).not.toHaveBeenCalled();
    });
  });

  it("row 6: a resolver that cannot be read is refused", async () => {
    const registry = { lookup: () => undefined, get resolveRole() { return again(); } };
    for (const more of [{}, { provider: "claude" }]) {
      const node = step(type, { role: "reviewer", ...more });
      expect(await refusal(node, undefined, registry)).toMatch(/failed: again/);
    }
  });

  it("row 6: a refused promise is left as it was", async () => {
    const own = Object.assign(Promise.resolve(), { constructor: Object });
    for (const promise of [Promise.resolve(), own]) {
      const before = Object.getOwnPropertyDescriptors(promise);
      await refusal(step(type, { role: "reviewer" }), () => promise);
      expect(Object.getOwnPropertyDescriptors(promise)).toEqual(before);
    }
  });

  it("row 6: an object with a then is refused and not started", async () => {
    const then = vi.fn();
    const node = step(type, { role: "reviewer" });
    expect(await refusal(node, () => ({ then }))).toMatch(/status/);
    expect(then).not.toHaveBeenCalled();
  });

  it("row 8: fills a step with only a role and removes the role", async () => {
    const ask = vi.fn<Resolver>(() => ({
      status: "resolved",
      provider: "codex",
      model: "model-a",
      reasoning: "high",
    }));
    const node = step(type, { role: "reviewer" });
    const { errors, roleWarnings } = await resolve(node, ask);
    expect(errors).toEqual([]);
    expect(node).toEqual(
      step(type, {
        provider: "codex",
        model: "model-a",
        [type === "adapter.run" ? "reasoning" : "reasoningEffort"]: "high",
      })
    );
    expect(Object.keys(node)).not.toContain("role");
    expect(ask.mock.calls).toEqual([["reviewer", { nodeType: type }]]);
    expect(roleWarnings.map((w) => [w.code, w.category])).toEqual([
      ["ROLE_RESOLVED", "registry"],
    ]);
  });

  it("calls the resolver as a method of its registry", async () => {
    const registry = {
      table: { reviewer: "codex" } as Record<string, string>,
      lookup: () => undefined,
      resolveRole(role: string) {
        return { status: "resolved" as const, provider: this.table[role]! };
      },
    };
    const node = step(type, { role: "reviewer" });
    const result = await semanticResolve(
      { type: "sequence", nodes: [node] },
      { toolResolver, profileRegistry: registry }
    );
    expect(result.errors).toEqual([]);
    expect(node.provider).toBe("codex");
  });

  it("writes no key for a field the role does not give", async () => {
    const node = step(type, { role: "reviewer" });
    await resolve(node, () => ({
      ...ANSWER,
      model: undefined,
      reasoning: undefined,
      persona: undefined,
    }));
    expect(Object.keys(node).sort()).toEqual(
      [...Object.keys(REST[type]), "provider"].sort()
    );
  });

  it("lets every explicit field win", async () => {
    const effort = type === "adapter.run" ? "reasoning" : "reasoningEffort";
    const explicit = {
      provider: "codex",
      model: "my-model",
      [effort]: "low",
      ...(type === "adapter.run" ? { persona: "mine" } : {}),
    };
    const node = step(type, { role: "reviewer", ...explicit });
    await resolve(node, () => ({
      ...ANSWER,
      model: "model-a",
      reasoning: "high",
      ...(type === "adapter.run" ? { persona: "theirs" } : {}),
    }));
    expect(node).toEqual(step(type, explicit));
  });

  it("fills an empty model", async () => {
    const node = step(type, { role: "reviewer", model: "" });
    await resolve(node, () => ({ ...ANSWER, model: "model-a" }));
    expect(node.model).toBe("model-a");
  });

  it("puts the role's model on the same explicit provider", async () => {
    const node = step(type, { role: "reviewer", provider: "codex" });
    await resolve(node, () => ({ ...ANSWER, model: "model-a" }));
    expect(node).toMatchObject({ provider: "codex", model: "model-a" });
  });

  it("never puts the role's model on another provider", async () => {
    const node = step(type, { role: "reviewer", provider: "claude" });
    const { roleWarnings } = await resolve(node, () => ({
      ...ANSWER,
      model: "model-a",
      reasoning: "high",
    }));
    expect(node.provider).toBe("claude");
    expect(Object.keys(node)).not.toContain("model");
    expect(effortOf(node)).toBe("high");
    expect(roleWarnings[0]?.message).not.toMatch(/filled:[^;]*model/);
  });

  it("gives the author's model to the role's provider", async () => {
    const node = step(type, { role: "reviewer", model: "my-model" });
    await resolve(node, () => ({ ...ANSWER, model: "model-a" }));
    expect(node).toMatchObject({ provider: "codex", model: "my-model" });
  });

  it("reads each field of the answer once", async () => {
    const reads: string[] = [];
    const answer = new Proxy(
      { ...ANSWER, model: "model-a", reasoning: "high" },
      {
        get(target, key, receiver) {
          reads.push(String(key));
          return Reflect.get(target, key, receiver) as unknown;
        },
      }
    );
    await resolve(step(type, { role: "reviewer" }), () => answer);
    for (const field of ["provider", "model", "reasoning", "persona"]) {
      expect(reads.filter((r) => r === field)).toHaveLength(1);
    }
  });
});

describe("rows that hold for one step type", () => {
  it("row 3: role with tags is refused, with and without a provider", async () => {
    const ask = vi.fn<Resolver>(() => ANSWER);
    for (const more of [{}, { provider: "codex" }]) {
      const message = await refusal(
        step("adapter.run", { role: "reviewer", tags: ["fast"], ...more }),
        ask
      );
      expect(message).toContain("tags");
    }
    // also without a resolver, where an explicit provider alone would warn
    expect(
      await refusal(
        step("adapter.run", { role: "r", tags: ["fast"], provider: "codex" })
      )
    ).toContain("tags");
    expect(ask).not.toHaveBeenCalled();
  });

  it("row 7: a persona for worker.dispatch is refused", async () => {
    const ask = vi.fn<Resolver>(() => ({ ...ANSWER, persona: "critic" }));
    for (const more of [{}, { provider: "codex" }]) {
      ask.mockClear();
      const message = await refusal(
        step("worker.dispatch", { role: "reviewer", ...more }),
        ask
      );
      expect(message).toContain("persona");
      expect(ask).toHaveBeenCalledTimes(1);
    }
  });

  it("fills an absent and an empty persona of adapter.run", async () => {
    for (const more of [{}, { persona: "" }]) {
      const node = step("adapter.run", { role: "reviewer", ...more });
      await resolve(node, () => ({ ...ANSWER, persona: "critic" }));
      expect(node).toEqual(
        step("adapter.run", { provider: "codex", persona: "critic" })
      );
    }
  });
});
