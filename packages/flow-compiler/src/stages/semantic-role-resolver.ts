import { types } from "node:util";

import { canonicalDigestPrefixed } from "@dzupagent/canonical-json";
import { isProviderId } from "@dzupagent/flow-ast";
import type { AdapterRunNode, WorkerDispatchNode } from "@dzupagent/flow-ast";

import type { RoleResolution } from "../profile-registry.js";
import type { WalkContext } from "./semantic-context.js";

type RoleStep = AdapterRunNode | WorkerDispatchNode;

/** The checked values of a `resolved` answer; an absent field has no key. */
type RoleValues = Omit<
  Extract<RoleResolution, { status: "resolved" }>,
  "status"
>;

type Answer = { ok: true; values: RoleValues } | { ok: false; why: string };

/**
 * Stage 3 sub-pass — the `role` of an `adapter.run` or `worker.dispatch` step.
 *
 * The host's `profileRegistry.resolveRole` says which provider, model, effort
 * and persona a role means. The values fill the empty fields of the step and
 * the role is removed, so everything after this stage (semantic hash, lowering,
 * runtime) sees an ordinary step. An explicit field always wins.
 *
 * Unlike a profile, a role that cannot be resolved is an error: a step that
 * names only a role has no agent to run on. The one exception is a step with an
 * explicit provider in a compiler that knows no roles; it compiles without the
 * role, with a warning.
 */
export function resolveStepRole(
  node: RoleStep,
  path: string,
  ctx: WalkContext
): void {
  const role: unknown = node.role;
  // A role of another type was reported by the schema check of this stage.
  if (typeof role !== "string" || role.length === 0) return;

  const report = (list: "errors" | "warnings", why: string): void => {
    ctx[list].push({
      nodeType: node.type,
      nodePath: `${path}.role`,
      code: "UNRESOLVED_ROLE_REF",
      category: "registry",
      message: `Unresolved role reference: "${role}" on ${node.type}: ${why}.`,
    });
  };

  if (hasTemplate(role)) {
    report("errors", "a role is a plain name and cannot hold a template");
    return;
  }
  if (node.type === "adapter.run" && node.tags !== undefined) {
    report("errors", "a step cannot have both a role and tags");
    return;
  }

  const registry = ctx.profileRegistry;
  let ask: unknown;
  try {
    ask = registry?.resolveRole;
  } catch (err) {
    report("errors", failure(err));
    return;
  }
  if (typeof ask !== "function") {
    dropPromise(ask);
    const why = "the compiler was given no profileRegistry with resolveRole";
    if (isEmpty(node.provider)) {
      report("errors", `${why}, and the step names no provider`);
      return;
    }
    report("warnings", `${why}; the role is ignored`);
    delete node.role;
    return;
  }

  const resolver = ask;
  const answer = readAnswer((): unknown =>
    Reflect.apply(resolver, registry, [role, { nodeType: node.type }])
  );
  if (!answer.ok) {
    report("errors", answer.why);
    return;
  }
  const { values } = answer;
  if (node.type === "worker.dispatch" && values.persona !== undefined) {
    report("errors", "the answer has a persona, and this step type has none");
    return;
  }

  const filled = fillStep(node, values);
  delete node.role;
  ctx.warnings.push({
    nodeType: node.type,
    nodePath: `${path}.role`,
    code: "ROLE_RESOLVED",
    category: "registry",
    message:
      `Role "${role}" resolved to provider ${show(values.provider)}, ` +
      `model ${show(values.model)}, reasoning ${show(values.reasoning)}, ` +
      `persona ${show(values.persona)}; ` +
      `filled: ${filled.length > 0 ? filled.join(", ") : "none"}; ` +
      `answer ${canonicalDigestPrefixed(values, "compile-evidence-v1")}`,
  });
}

/**
 * Ask the host and check the answer. Everything that touches the answer is in
 * here, because reading a field of a foreign object can throw as well.
 */
function readAnswer(ask: () => unknown): Answer {
  try {
    const answer = ask();
    if (answer === undefined) return unusable("the role is unknown");
    if (typeof answer !== "object" || answer === null) {
      return unusable("the answer is not an object");
    }
    if (dropPromise(answer)) {
      return unusable("the answer is a promise; resolveRole is synchronous");
    }

    const read = (field: "status" | "reason" | keyof RoleValues): unknown => {
      const value = (answer as Record<string, unknown>)[field];
      dropPromise(value);
      return value;
    };

    const status = read("status");
    if (status === "held") {
      const reason = read("reason");
      return unusable(
        isText(reason)
          ? `the role is held: ${reason}`
          : "the role is held and the answer gives no reason"
      );
    }
    if (status !== "resolved") {
      return unusable('the status of the answer is not "resolved" or "held"');
    }

    const provider = read("provider");
    const model = read("model");
    const reasoning = read("reasoning");
    const persona = read("persona");
    if (!isProviderId(provider)) {
      return unusable("the provider of the answer is not a provider id");
    }
    const values: RoleValues = { provider };
    if (model !== undefined) {
      if (!isPlainText(model)) return unusable(notPlainText("model"));
      values.model = model;
    }
    if (reasoning !== undefined) {
      if (!isEffort(reasoning)) {
        return unusable(
          'the reasoning of the answer is not "low", "medium" or "high"'
        );
      }
      values.reasoning = reasoning;
    }
    if (persona !== undefined) {
      if (!isPlainText(persona)) return unusable(notPlainText("persona"));
      values.persona = persona;
    }
    return { ok: true, values };
  } catch (err) {
    return unusable(failure(err));
  }
}

/** Fill the empty fields of the step; returns their names. */
function fillStep(node: RoleStep, values: RoleValues): string[] {
  const filled: string[] = [];
  // The role's model belongs to the role's provider and goes to no other one.
  const takesModel =
    isEmpty(node.provider) || node.provider === values.provider;

  if (isEmpty(node.provider)) {
    node.provider = values.provider;
    filled.push("provider");
  }
  if (takesModel && isEmpty(node.model) && values.model !== undefined) {
    node.model = values.model;
    filled.push("model");
  }
  if (node.type === "worker.dispatch") {
    if (isEmpty(node.reasoningEffort) && values.reasoning !== undefined) {
      node.reasoningEffort = values.reasoning;
      filled.push("reasoningEffort");
    }
    return filled;
  }
  if (isEmpty(node.reasoning) && values.reasoning !== undefined) {
    node.reasoning = values.reasoning;
    filled.push("reasoning");
  }
  if (isEmpty(node.persona) && values.persona !== undefined) {
    node.persona = values.persona;
    filled.push("persona");
  }
  return filled;
}

/**
 * Whether the value is a promise, also one of another realm. Nobody waits for a
 * promise of the host, so its failure must not end the process. The `then` is
 * the one of the language, because the promise can have its own. It would ask
 * the promise for its constructor, which is code of the host, so that is hidden
 * for the call. What a promise with a fixed constructor throws can be one more
 * promise, which is taken once. This never throws.
 */
function dropPromise(value: unknown, last = false): boolean {
  if (!types.isPromise(value)) return false;
  const own = Reflect.getOwnPropertyDescriptor(value, "constructor");
  Reflect.defineProperty(value, "constructor", {
    value: undefined,
    configurable: true,
  });
  try {
    void Promise.prototype.then.call(value, ignore, ignore);
  } catch (err) {
    // Only a sealed promise with a broken constructor: nothing can wait for it.
    if (!last) dropPromise(err, true);
  }
  if (own) Reflect.defineProperty(value, "constructor", own);
  else Reflect.deleteProperty(value, "constructor");
  return true;
}

/** Both outcomes: a value passed on would be read again. */
const ignore = (): undefined => undefined;

function failure(err: unknown): string {
  dropPromise(err);
  return `the resolver failed: ${textOf(err)}`;
}

/** The text of a thrown value. It is foreign too: reading it can throw. */
function textOf(err: unknown): string {
  try {
    const text: unknown = err instanceof Error ? err.message : String(err);
    if (isText(text)) return text;
    dropPromise(text);
  } catch (second) {
    // The value has no text; the answer below says so.
    dropPromise(second);
  }
  return "it threw a value with no readable message";
}

function unusable(why: string): Answer {
  return { ok: false, why };
}

function notPlainText(field: string): string {
  return `the ${field} of the answer is not a non-empty string without a template`;
}

function show(value: string | undefined): string {
  return value === undefined ? "none" : JSON.stringify(value);
}

function isEmpty(value: string | undefined): boolean {
  return value === undefined || value === "";
}

function hasTemplate(value: string): boolean {
  return value.includes("{{") || value.includes("}}");
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPlainText(value: unknown): value is string {
  return isText(value) && !hasTemplate(value);
}

function isEffort(
  value: unknown
): value is NonNullable<RoleValues["reasoning"]> {
  return value === "low" || value === "medium" || value === "high";
}
