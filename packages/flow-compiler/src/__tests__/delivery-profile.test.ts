/**
 * The opt-in delivery profile (DSL-02-DELIVERY-USER1-20261228-R1) through `createFlowCompiler(opts).compileDelivery`.
 * CHAIN and INVALID are copies of the frozen contract's fixtures (Scripts 9796f9b1, workspace/delivery-dsl/fixtures,
 * interface sha256 622d8331…); each definition is written as a profile by `asProfile`, its paths by `asProfilePath`.
 */
import { createHash } from "node:crypto";

import type { FlowNode, ResolvedTool, ToolResolver } from "@dzupagent/flow-ast";
import { describe, expect, it } from "vitest";

import { createFlowCompiler } from "../index.js";
import type { ProfileRegistry, RoleResolution } from "../profile-registry.js";

type Doc = Record<string, unknown>; type Pair = [string, string];

const CHAIN: Doc = JSON.parse(String.raw`{"schema":"datazup/delivery-definition/v1","id":"golden-chain","title":"Golden case: P1 landed, then P2, then P3, with a fork and a join","repositories":[{"id":"scripts"},{"id":"docs"}],"steps":[{"id":"P1","title":"Contract and golden case","owner":"owner-a","repository":"scripts","paths":["workspace/example/contract.mjs","workspace/example/contract.test.mjs"],"state":"landed","evidence":[{"kind":"commit","ref":"1111111111111111111111111111111111111111"},{"kind":"review","ref":"evidence/p1/review.md"}],"profile":"impl_opus","checks":["node --test workspace/example/contract.test.mjs"]},{"id":"P2","title":"Authoring on the contract","owner":"owner-a","repository":"scripts","paths":["workspace/example/author.mjs","workspace/example/author.test.mjs"],"dependsOn":["P1"],"state":"planned","profile":"impl_opus","checks":["node --test workspace/example/author.test.mjs"]},{"id":"P3","title":"Preparation on the authoring step","owner":"owner-a","repository":"scripts","paths":["workspace/example/prepare.mjs","workspace/example/prepare.test.mjs"],"dependsOn":["P2"],"state":"planned","profile":"impl_opus","checks":["node --test workspace/example/prepare.test.mjs"]},{"id":"F1","title":"Fork: an adapter beside P3 on the same input","owner":"owner-b","repository":"scripts","paths":["workspace/example/adapter.mjs","workspace/example/adapter.test.mjs"],"dependsOn":["P2"],"state":"planned","profile":"impl_astra63","checks":["node --test workspace/example/adapter.test.mjs"]},{"id":"J1","title":"Join: integration after P3 and F1","owner":"owner-a","repository":"docs","paths":["planning/example/RESULT.md"],"dependsOn":["P3","F1"],"state":"planned","profile":"impl_opus","checks":["node --test workspace/example/prepare.test.mjs","node --test workspace/example/adapter.test.mjs"]}]}`);
const INVALID: { n: string; i: unknown; e: Pair[] }[] = JSON.parse(String.raw`[
{"n":"root is not an object","i":[],"e":[["DD_INPUT_NOT_OBJECT",""]]},
{"n":"schema missing","i":{"id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_SCHEMA_UNKNOWN","/schema"]]},
{"n":"unknown schema","i":{"schema":"datazup/ncs-nav-campaign/v2","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_SCHEMA_UNKNOWN","/schema"]]},
{"n":"unknown version string in the family","i":{"schema":"datazup/delivery-definition/latest","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_SCHEMA_UNKNOWN","/schema"]]},
{"n":"incompatible major version","i":{"schema":"datazup/delivery-definition/v2","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_SCHEMA_INCOMPATIBLE","/schema"]]},
{"n":"major version zero","i":{"schema":"datazup/delivery-definition/v0","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_SCHEMA_INCOMPATIBLE","/schema"]]},
{"n":"unknown root field","i":{"schema":"datazup/delivery-definition/v1","id":"x","owner":"o","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_FIELD_UNKNOWN","/owner"]]},
{"n":"unknown step field","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned","gates":["x"]}]},"e":[["DD_FIELD_UNKNOWN","/steps/0/gates"]]},
{"n":"unknown repository field","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r","base":"main"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_FIELD_UNKNOWN","/repositories/0/base"]]},
{"n":"unknown evidence field","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"landed","evidence":[{"kind":"commit","ref":"1111111111111111111111111111111111111111","verified":true}]}]},"e":[["DD_FIELD_UNKNOWN","/steps/0/evidence/0/verified"]]},
{"n":"required step field missing","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_FIELD_REQUIRED","/steps/0/owner"]]},
{"n":"required root field missing","i":{"schema":"datazup/delivery-definition/v1","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_FIELD_REQUIRED","/id"]]},
{"n":"paths is not a list","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":"a.txt","state":"planned"}]},"e":[["DD_FIELD_TYPE","/steps/0/paths"]]},
{"n":"no steps","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[]},"e":[["DD_FIELD_TYPE","/steps"]]},
{"n":"a check is not a string","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned","checks":[7]}]},"e":[["DD_FIELD_TYPE","/steps/0/checks/0"]]},
{"n":"step title spans two lines","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","title":"first\nsecond","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_TEXT_INVALID","/steps/0/title"]]},
{"n":"root title with a line separator","i":{"schema":"datazup/delivery-definition/v1","id":"x","title":"one\u2028two","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_TEXT_INVALID","/title"]]},
{"n":"empty step title","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","title":"","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_TEXT_INVALID","/steps/0/title"]]},
{"n":"a check with a control character","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned","checks":["node --test a.test.mjs","echo \u0007"]}]},"e":[["DD_TEXT_INVALID","/steps/0/checks/1"]]},
{"n":"a check with a paragraph separator","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned","checks":["node --test\u2029a.test.mjs"]}]},"e":[["DD_TEXT_INVALID","/steps/0/checks/0"]]},
{"n":"a step names two repositories","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"},{"id":"q"}],"steps":[{"id":"A","owner":"o","repository":["r","q"],"paths":["a.txt"],"state":"planned"}]},"e":[["DD_FIELD_TYPE","/steps/0/repository"]]},
{"n":"step id breaks the id rule","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"a b","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_ID_INVALID","/steps/0/id"]]},
{"n":"duplicate step id","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"},{"id":"A","owner":"o","repository":"r","paths":["b.txt"],"state":"planned"}]},"e":[["DD_ID_DUPLICATE","/steps/1/id"]]},
{"n":"duplicate repository id","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"},{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"}]},"e":[["DD_ID_DUPLICATE","/repositories/1/id"]]},
{"n":"duplicate path","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt","a.txt"],"state":"planned"}]},"e":[["DD_LIST_DUPLICATE","/steps/0/paths/1"]]},
{"n":"duplicate dependency","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"},{"id":"B","owner":"o","repository":"r","paths":["b.txt"],"dependsOn":["A","A"],"state":"planned"}]},"e":[["DD_LIST_DUPLICATE","/steps/1/dependsOn/1"]]},
{"n":"path leaves the repository","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["lib/../../a.txt"],"state":"planned"}]},"e":[["DD_PATH_INVALID","/steps/0/paths/0"]]},
{"n":"unknown repository","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"q","paths":["a.txt"],"state":"planned"}]},"e":[["DD_REPOSITORY_UNKNOWN","/steps/0/repository"]]},
{"n":"missing dependency","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"dependsOn":["Z"],"state":"planned"}]},"e":[["DD_DEPENDENCY_MISSING","/steps/0/dependsOn/0"]]},
{"n":"self dependency is a cycle","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"dependsOn":["A"],"state":"planned"}]},"e":[["DD_CYCLE","/steps/0/dependsOn"]]},
{"n":"cycle of three steps, with a step outside it","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"dependsOn":["C"],"state":"planned"},{"id":"B","owner":"o","repository":"r","paths":["b.txt"],"dependsOn":["A"],"state":"planned"},{"id":"C","owner":"o","repository":"r","paths":["c.txt"],"dependsOn":["B"],"state":"planned"},{"id":"D","owner":"o","repository":"r","paths":["d.txt"],"dependsOn":["C"],"state":"planned"}]},"e":[["DD_CYCLE","/steps/0/dependsOn"],["DD_CYCLE","/steps/1/dependsOn"],["DD_CYCLE","/steps/2/dependsOn"]]},
{"n":"state outside the contract","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"running"}]},"e":[["DD_STATE_INVALID","/steps/0/state"]]},
{"n":"landed step without evidence","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"landed"}]},"e":[["DD_LANDED_EVIDENCE_MISSING","/steps/0/evidence"]]},
{"n":"landed step with a review but no commit","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"landed","evidence":[{"kind":"review","ref":"evidence/a/review.md"}]}]},"e":[["DD_LANDED_EVIDENCE_MISSING","/steps/0/evidence"]]},
{"n":"commit evidence that is not a full SHA","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"landed","evidence":[{"kind":"commit","ref":"1111111"}]}]},"e":[["DD_EVIDENCE_INVALID","/steps/0/evidence/0/ref"],["DD_LANDED_EVIDENCE_MISSING","/steps/0/evidence"]]},
{"n":"unknown evidence kind","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"landed","evidence":[{"kind":"commit","ref":"1111111111111111111111111111111111111111"},{"kind":"screenshot","ref":"a.png"}]}]},"e":[["DD_EVIDENCE_INVALID","/steps/0/evidence/1/kind"]]},
{"n":"planned step with evidence","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned","evidence":[{"kind":"commit","ref":"1111111111111111111111111111111111111111"}]}]},"e":[["DD_EVIDENCE_UNEXPECTED","/steps/0/evidence"]]},
{"n":"landed step on an open dependency","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"},{"id":"B","owner":"o","repository":"r","paths":["b.txt"],"dependsOn":["A"],"state":"landed","evidence":[{"kind":"commit","ref":"2222222222222222222222222222222222222222"}]}]},"e":[["DD_LANDED_DEPENDENCY_OPEN","/steps/1/dependsOn/0"]]},
{"n":"a later step with a duplicate id still gets its dependency findings","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"},{"id":"B","owner":"o","repository":"r","paths":["b.txt"],"dependsOn":["A"],"state":"planned"},{"id":"B","owner":"o","repository":"r","paths":["c.txt"],"dependsOn":["missing"],"state":"planned"}]},"e":[["DD_ID_DUPLICATE","/steps/2/id"],["DD_DEPENDENCY_MISSING","/steps/2/dependsOn/0"]]},
{"n":"a later landed step with a duplicate id on an open dependency","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned"},{"id":"B","owner":"o","repository":"r","paths":["b.txt"],"state":"landed","evidence":[{"kind":"commit","ref":"2222222222222222222222222222222222222222"}]},{"id":"B","owner":"o","repository":"r","paths":["c.txt"],"dependsOn":["A"],"state":"landed","evidence":[{"kind":"commit","ref":"3333333333333333333333333333333333333333"}]}]},"e":[["DD_ID_DUPLICATE","/steps/2/id"],["DD_LANDED_DEPENDENCY_OPEN","/steps/2/dependsOn/0"]]},
{"n":"the cycle search uses the first step of each id: a later duplicate neither hides nor makes a cycle","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"dependsOn":["B"],"state":"planned"},{"id":"B","owner":"o","repository":"r","paths":["b.txt"],"dependsOn":["A"],"state":"planned"},{"id":"A","owner":"o","repository":"r","paths":["c.txt"],"state":"planned"},{"id":"C","owner":"o","repository":"r","paths":["d.txt"],"state":"planned"},{"id":"D","owner":"o","repository":"r","paths":["e.txt"],"dependsOn":["C"],"state":"planned"},{"id":"C","owner":"o","repository":"r","paths":["f.txt"],"dependsOn":["D"],"state":"planned"}]},"e":[["DD_CYCLE","/steps/0/dependsOn"],["DD_CYCLE","/steps/1/dependsOn"],["DD_ID_DUPLICATE","/steps/2/id"],["DD_ID_DUPLICATE","/steps/5/id"]]},
{"n":"paths with a control character, DEL, U+2028 or U+2029","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["ok.txt","a\u0001b.txt","c\nd.txt","e\u007ff.txt","g\u0085h.txt","i\u2028j.txt","k\u2029l.txt","m\tn.txt"],"state":"planned"}]},"e":[["DD_PATH_INVALID","/steps/0/paths/1"],["DD_PATH_INVALID","/steps/0/paths/2"],["DD_PATH_INVALID","/steps/0/paths/3"],["DD_PATH_INVALID","/steps/0/paths/4"],["DD_PATH_INVALID","/steps/0/paths/5"],["DD_PATH_INVALID","/steps/0/paths/6"],["DD_PATH_INVALID","/steps/0/paths/7"]]},
{"n":"a path is literal: wildcards are refused","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["src/*.mjs","src/a?.mjs","pages/[id].vue"],"state":"planned"}]},"e":[["DD_PATH_INVALID","/steps/0/paths/0"],["DD_PATH_INVALID","/steps/0/paths/1"]]},
{"n":"a path with a drive prefix","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["C:work.txt","z:docs/a.md","docs/c:a.md"],"state":"planned"}]},"e":[["DD_PATH_INVALID","/steps/0/paths/0"],["DD_PATH_INVALID","/steps/0/paths/1"]]},
{"n":"path-like evidence refs with a control character, U+2028, a wildcard or a drive prefix","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"landed","evidence":[{"kind":"commit","ref":"1111111111111111111111111111111111111111"},{"kind":"review","ref":"evidence/a\u0007.md"},{"kind":"receipt","ref":"evidence/b\u2028.json"},{"kind":"review","ref":"evidence/*.md"},{"kind":"receipt","ref":"D:receipt.json"},{"kind":"review","ref":"evidence/[round-1].md"}]}]},"e":[["DD_EVIDENCE_INVALID","/steps/0/evidence/1/ref"],["DD_EVIDENCE_INVALID","/steps/0/evidence/2/ref"],["DD_EVIDENCE_INVALID","/steps/0/evidence/3/ref"],["DD_EVIDENCE_INVALID","/steps/0/evidence/4/ref"]]},
{"n":"two equal evidence entries","i":{"schema":"datazup/delivery-definition/v1","id":"x","repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"landed","evidence":[{"kind":"commit","ref":"1111111111111111111111111111111111111111"},{"kind":"review","ref":"evidence/a.md"},{"kind":"receipt","ref":"evidence/a.md"},{"ref":"1111111111111111111111111111111111111111","kind":"commit"}]}]},"e":[["DD_LIST_DUPLICATE","/steps/0/evidence/3"]]},
{"n":"an own __proto__ field is an unknown field, never a prototype","i":{"schema":"datazup/delivery-definition/v1","id":"x","__proto__":{"title":"inherited"},"repositories":[{"id":"r"}],"steps":[{"id":"A","owner":"o","repository":"r","paths":["a.txt"],"state":"planned","__proto__":{"evidence":[{"kind":"commit","ref":"1111111111111111111111111111111111111111"}]}}]},"e":[["DD_FIELD_UNKNOWN","/__proto__"],["DD_FIELD_UNKNOWN","/steps/0/__proto__"]]}
]`);

const GOLDEN = "sha256:3e4c09f19a6f92af8572b5be83c6037d0e6d5a48c5987f7397e685d78fb41ddd";
const SHA = "a".repeat(64);
const toolResolver: ToolResolver = { resolve: () => null, listAvailable: () => [] };

/** A definition of the contract written as a profile: id and title go to goal, steps become packets. */
function asProfile(definition: unknown): unknown {
  if (definition === null || typeof definition !== "object" || Array.isArray(definition)) return definition;
  const goal: Doc = {};
  const rest: [string, unknown][] = [];
  for (const [key, value] of Object.entries(definition)) {
    if (key === "id" || key === "title") goal[key] = value;
    else if (key === "steps") rest.push(["packets", value]);
    else if (key === "schema" && typeof value === "string") rest.push([key, value.replace("delivery-definition/", "delivery-profile/")]);
    else rest.push([key, value]);
  }
  return Object.fromEntries([...rest, ["goal", goal]]);
}
const asProfilePath = (path: string) => path.replace(/^\/steps(?=\/|$)/, "/packets").replace(/^\/(id|title)$/, "/goal/$1");
const asProfileCode = (code: string) => code.replace(/^DD_SCHEMA_/, "DP_SCHEMA_");

const calls: string[] = [];
function registry(provider = "codex", resolveRole = true): ProfileRegistry {
  const answer = (role: string): RoleResolution | undefined => {
    calls.push(role);
    if (role === "implementer" || role === "reviewer") return { status: "resolved", provider, model: `${provider}-model` };
    if (role === "persona") return { status: "resolved", provider, persona: "careful" }; // worker.dispatch has no persona
    if (role === "held") return { status: "held", reason: "paused" };
    if (role === "boom") throw new Error("registry down");
    if (role === "later") return Promise.resolve({ status: "resolved", provider }) as unknown as RoleResolution;
    if (role === "rejects") return Promise.reject(new Error("no")) as unknown as RoleResolution;
    return undefined;
  };
  return { lookup: () => undefined, ...(resolveRole ? { resolveRole: answer } : {}) };
}
const compiler = (profileRegistry: ProfileRegistry | undefined = registry()) =>
  createFlowCompiler({ toolResolver, ...(profileRegistry ? { profileRegistry } : {}) });
const run = (input: unknown, profileRegistry?: ProfileRegistry) => compiler(profileRegistry).compileDelivery(input);
const pairs = (input: unknown, profileRegistry?: ProfileRegistry): Pair[] =>
  run(input, profileRegistry).diagnostics.map((d): Pair => [d.code, d.path]);
const sorted = (list: Pair[]) => [...list].sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

const base = (packet: Doc = {}): Doc => ({ schema: "datazup/delivery-profile/v1", goal: { id: "g" }, repositories: [{ id: "r" }], packets: [
  { id: "A", owner: "o", repository: "r", paths: ["a.txt"], state: "planned", ...packet },
  { id: "B", owner: "o", repository: "r", paths: ["b.txt"], state: "landed", evidence: [{ kind: "commit", ref: "1".repeat(40) }] }] });
const [G_NB, G_OP, G_PE] = [{ kind: "not_before", at: "2027-01-02T03:04:05Z" }, { kind: "operator_approval", ref: "op-1" }, { kind: "packet_evidence", packet: "P1", evidence: "commit" }] as const;

/** The golden case as a profile with every typed field on P2 and J1. */
function rich(): Doc {
  const doc = asProfile(structuredClone(CHAIN)) as { packets: Doc[] };
  Object.assign(doc.packets[1] as Doc, structuredClone({
    role: "implementer", review: { role: "reviewer", maxRounds: 2 }, retry: { maxAttempts: 3, on: ["transient"] },
    guards: [G_PE, G_NB, G_OP], admission: { path: "planning/p2/ADMISSION.md", sha256: SHA },
  }));
  Object.assign(doc.packets[4] as Doc, { guards: [{ kind: "packet_evidence", packet: "F1", evidence: "review" }] });
  return doc;
}

const UNORDERED = new Set(["repositories", "packets", "paths", "dependsOn", "evidence", "guards"]);
/** Every key in reverse order and every unordered list reversed; `checks` and `on` keep their order. */
function reordered(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return UNORDERED.has(key) ? value.map((entry) => reordered(entry)).reverse() : value.map((entry) => reordered(entry));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reordered(v, k)]));
}

const canonical = (value: unknown): string => (Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value !== null && typeof value === "object"
    ? `{${Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((k) => `${JSON.stringify(k)}:${canonical((value as Doc)[k])}`).join(",")}}`
    : JSON.stringify(value));
const digestOf = (value: unknown) => `sha256:${createHash("sha256").update(`${canonical(value)}\n`, "utf8").digest("hex")}`;

describe("compileDelivery: the golden case", () => {
  it("compiles twice to equal results; the definition digest is the contract's", () => {
    const [first, second] = [run(asProfile(CHAIN)), run(asProfile(CHAIN))];
    expect(first).toEqual(second);
    if (!first.ok) throw new Error(JSON.stringify(first.diagnostics));
    expect(first.definitionDigest).toBe(GOLDEN);
    expect(first.definitionDigest).toBe(digestOf(first.definition));
    expect(first.companion).toEqual({ schema: "datazup/delivery-companion/v1", definitionDigest: GOLDEN, steps: [] });
    expect(first.companionDigest).toBe(digestOf(first.companion));
    expect(first.diagnostics).toEqual([]);
  });

  it("keeps the contract's normal form: goal becomes id and title, packets become steps, no new field", () => {
    const result = run(rich());
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    expect(result.definitionDigest).toBe(GOLDEN);
    expect(Object.keys(result.definition)).toEqual(["schema", "id", "title", "repositories", "steps"]);
    expect(result.definition.steps.map((s) => s.id)).toEqual(["F1", "J1", "P1", "P2", "P3"]);
    expect(result.definition.steps[3]).toEqual({
      id: "P2", title: "Authoring on the contract", owner: "owner-a", repository: "scripts",
      paths: ["workspace/example/author.mjs", "workspace/example/author.test.mjs"], state: "planned", dependsOn: ["P1"],
      evidence: [], profile: "impl_opus", checks: ["node --test workspace/example/author.test.mjs"],
    });
  });

  it("puts the typed fields into the companion, sorted, with its own digest", () => {
    const result = run(rich());
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    expect(result.companion).toEqual({
      schema: "datazup/delivery-companion/v1", definitionDigest: GOLDEN,
      steps: [
        { id: "J1", guards: [{ kind: "packet_evidence", packet: "F1", evidence: "review" }] },
        {
          id: "P2", role: "implementer", guards: [G_NB, G_PE, G_OP], retry: { maxAttempts: 3, on: ["transient"] },
          admission: { path: "planning/p2/ADMISSION.md", sha256: SHA }, review: { role: "reviewer", maxRounds: 2 },
        },
      ],
    });
    expect(result.companionDigest).toBe(digestOf(result.companion));
    expect(result.companionDigest).not.toBe(result.definitionDigest);
  });

  it("gives the same results with every key and every unordered list in another order", () => {
    const plain = run(rich());
    const other = run(reordered(rich()));
    expect(other).toEqual(plain);
    expect(JSON.stringify(other)).not.toBe(JSON.stringify(run(asProfile(CHAIN))));
  });

  it.each([
    ["non-ASCII text", "Größe – ü", "naïve café", "echo é", "sha256:37d8e3005c326f39af088259f57cc898c39a86e5fc6359cf6dfd47970601a971"],
    ["astral characters", "rocket \u{1F680}", "x\u{1D11E}y", "echo \u{1F600}", "sha256:36407bba177b0f37f0a9860a7d800f470d39fa66494b387fe5861f26aa8628e0"],
    ["lone surrogates", "lone \uD800 high", "lone \uDC00 low", "echo \uDBFF", "sha256:9976c8167686d867656eb7be9684b3f73a38681c039a4ca140eb97a6e18a5b79"],
  ])("gives the contract's digest for %s (bytes with the trailing newline)", (_name, title, stepTitle, check, expected) => {
    const doc = { schema: "datazup/delivery-profile/v1", goal: { id: "u", title }, repositories: [{ id: "r" }],
      packets: [{ id: "A", title: stepTitle, owner: "o", repository: "r", paths: ["é.txt", "a.txt", "Z.txt"], state: "planned", checks: [check] }] };
    const result = run(doc);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    expect(result.definitionDigest).toBe(expected);
    expect(result.definition.steps[0]?.paths).toEqual(["Z.txt", "a.txt", "é.txt"]);
  });
});

describe("compileDelivery: every case of the contract's invalid fixtures, as a profile", () => {
  it.each(INVALID.map((c) => [c.n, c] as const))("%s", (_name, c) => {
    const result = run(asProfile(c.i));
    expect(result.ok).toBe(false);
    expect(sorted(result.diagnostics.map((d): Pair => [d.code, d.path]))).toEqual(sorted(c.e.map(([code, path]): Pair => [asProfileCode(code), asProfilePath(path)])));
    expect(result.diagnostics.every((d) => d.severity === "error" && d.message.length > 0)).toBe(result.diagnostics.length > 0);
    expect("definition" in result).toBe(false);
  });

  it("sorts diagnostics by path, then code", () => {
    const list = run(base({ paths: ["../x", "a b/../c"], dependsOn: ["Z"], state: "running", role: 1 })).diagnostics;
    expect(list.map((d) => [d.code, d.path])).toEqual(sorted(list.map((d): Pair => [d.code, d.path])));
    expect(list).toHaveLength(5);
    const cycle = base({ dependsOn: Object.assign(["A"], { [Symbol("s")]: 1 }) });
    expect(pairs(cycle)).toEqual([["DD_CYCLE", "/packets/0/dependsOn"], ["DD_FIELD_TYPE", "/packets/0/dependsOn"]]);
  });
});

const FIELD_CASES: [string, Doc, Pair[]][] = [
  ["role valid", { role: "implementer" }, []],
  ["role wrong type", { role: 7 }, [["DD_FIELD_TYPE", "/role"]]],
  ["role breaks the id rule", { role: "a b" }, [["DD_ID_INVALID", "/role"]]],
  ["guards valid, every kind", { guards: [{ ...G_PE, packet: "B" }, G_OP, G_NB] }, []],
  ["guards empty", { guards: [] }, []],
  ["guards on leap days", { guards: [{ kind: "not_before", at: "2028-02-29T23:59:59Z" }, { kind: "not_before", at: "2000-02-29T00:00:00Z" }] }, []],
  ["guards wrong type", { guards: "soon" }, [["DD_FIELD_TYPE", "/guards"]]],
  ["guard not an object", { guards: [5] }, [["DD_FIELD_TYPE", "/guards/0"]]],
  ["guard of an unknown kind", { guards: [{ kind: "weather", at: "x" }] }, [["DP_CAPABILITY_UNSUPPORTED", "/guards/0/kind"]]],
  ["guard kind wrong type", { guards: [{ kind: 1 }] }, [["DD_FIELD_TYPE", "/guards/0/kind"]]],
  ["guard without kind", { guards: [{ at: G_NB.at }] }, [["DD_FIELD_REQUIRED", "/guards/0/kind"]]],
  ["guard with an unknown sub-field", { guards: [{ ...G_NB, note: "x" }] }, [["DD_FIELD_UNKNOWN", "/guards/0/note"]]],
  ["guard with a field of another kind", { guards: [{ ...G_NB, ref: "op-1" }] }, [["DD_FIELD_UNKNOWN", "/guards/0/ref"]]],
  ["not_before without at", { guards: [{ kind: "not_before" }] }, [["DD_FIELD_REQUIRED", "/guards/0/at"]]],
  ["not_before at wrong type", { guards: [{ kind: "not_before", at: 5 }] }, [["DD_FIELD_TYPE", "/guards/0/at"]]],
  ...["2027-02-30T00:00:00Z", "2027-02-29T00:00:00Z", "2027-13-01T00:00:00Z", "2027-01-01T24:00:00Z", "2027-01-01T23:60:00Z",
    "2027-01-01T23:59:60Z", "2027-01-01T10:00:00+01:00", "2027-01-01T10:00:00.5Z", "2027-01-01 10:00:00Z", "2027-1-01T10:00:00Z",
    "0000-01-01T00:00:00Z", "2027-04-31T00:00:00Z", "2027-01-00T00:00:00Z", "2027-01-01T10:00:00z", "1900-02-29T00:00:00Z"].map(
    (at): [string, Doc, Pair[]] => [`not_before ${at}`, { guards: [{ kind: "not_before", at }] }, [["DP_VALUE_INVALID", "/guards/0/at"]]]),
  ["operator_approval ref breaks the id rule", { guards: [{ kind: "operator_approval", ref: "a b" }] }, [["DD_ID_INVALID", "/guards/0/ref"]]],
  ["packet_evidence to a missing packet", { guards: [{ ...G_PE, packet: "Z" }] }, [["DP_REFERENCE_UNRESOLVED", "/guards/0/packet"]]],
  ["packet_evidence of an unknown kind", { guards: [{ ...G_PE, packet: "B", evidence: "screenshot" }] }, [["DD_EVIDENCE_INVALID", "/guards/0/evidence"]]],
  ["packet_evidence without evidence", { guards: [{ kind: "packet_evidence", packet: "B" }] }, [["DD_FIELD_REQUIRED", "/guards/0/evidence"]]],
  ["two equal guards", { guards: [G_OP, { ref: "op-1", kind: "operator_approval" }] }, [["DD_LIST_DUPLICATE", "/guards/1"]]],
  ["two equal invalid guards", { guards: [{ kind: "not_before", at: "x" }, { kind: "not_before", at: "x" }] }, [["DP_VALUE_INVALID", "/guards/0/at"], ["DP_VALUE_INVALID", "/guards/1/at"]]],
  ["operator_approval without ref", { guards: [{ kind: "operator_approval" }] }, [["DD_FIELD_REQUIRED", "/guards/0/ref"]]],
  ["packet_evidence packet breaks the id rule", { guards: [{ ...G_PE, packet: "a b" }] }, [["DD_ID_INVALID", "/guards/0/packet"]]],
  ["retry without maxAttempts", { retry: { on: ["transient"] } }, [["DD_FIELD_REQUIRED", "/retry/maxAttempts"]]],
  ["review without maxRounds", { review: { role: "reviewer" } }, [["DD_FIELD_REQUIRED", "/review/maxRounds"]]],
  // The contract's rules that its invalid fixtures leave out (its own tests have them).
  ...[["/a", "leading slash"], ["a/", "trailing slash"], ["a\\b", "backslash"], ["a//b", "empty segment"], ["./a", "dot segment"], ["", "empty"], ["a".repeat(513), "513 long"]].map(
    ([p, why]): [string, Doc, Pair[]] => [`path: ${why}`, { paths: [p] }, [["DD_PATH_INVALID", "/paths/0"]]]),
  ["values at their limits", { paths: ["a".repeat(512)], owner: "o".repeat(128), title: "t".repeat(200), checks: ["c".repeat(1000)] }, []],
  ["values beyond their limits", { owner: "o".repeat(129), title: "t".repeat(201), checks: ["c".repeat(1001)] },
    [["DD_TEXT_INVALID", "/checks/0"], ["DD_ID_INVALID", "/owner"], ["DD_TEXT_INVALID", "/title"]]],
  ["owner, profile and a dependency break the id rule", { owner: "a b", profile: "a b", dependsOn: ["a b"] },
    [["DD_ID_INVALID", "/dependsOn/0"], ["DD_ID_INVALID", "/owner"], ["DD_ID_INVALID", "/profile"]]],
  ["paths empty", { paths: [] }, [["DD_FIELD_TYPE", "/paths"]]],
  ["commit evidence in uppercase hex", { state: "landed", evidence: [{ kind: "commit", ref: "A".repeat(40) }] }, [["DD_LANDED_EVIDENCE_MISSING", "/evidence"], ["DD_EVIDENCE_INVALID", "/evidence/0/ref"]]],
  ["evidence ref wrong type", { state: "landed", evidence: [{ kind: "commit", ref: 5 }] }, [["DD_LANDED_EVIDENCE_MISSING", "/evidence"], ["DD_FIELD_TYPE", "/evidence/0/ref"]]],
  ["retry valid", { retry: { maxAttempts: 4, on: ["transient"] } }, []],
  ["retry wrong type", { retry: 3 }, [["DD_FIELD_TYPE", "/retry"]]],
  ...[0, 5, 1.5, -1].map((maxAttempts): [string, Doc, Pair[]] =>
    [`retry maxAttempts ${maxAttempts}`, { retry: { maxAttempts, on: ["transient"] } }, [["DP_VALUE_INVALID", "/retry/maxAttempts"]]]),
  ["retry maxAttempts wrong type", { retry: { maxAttempts: "2", on: ["transient"] } }, [["DD_FIELD_TYPE", "/retry/maxAttempts"]]],
  ["retry on another reason", { retry: { maxAttempts: 2, on: ["timeout"] } }, [["DP_CAPABILITY_UNSUPPORTED", "/retry/on/0"]]],
  ["retry on empty", { retry: { maxAttempts: 2, on: [] } }, [["DD_FIELD_TYPE", "/retry/on"]]],
  ["retry on twice", { retry: { maxAttempts: 2, on: ["transient", "transient"] } }, [["DD_LIST_DUPLICATE", "/retry/on/1"]]],
  ["retry on entry wrong type", { retry: { maxAttempts: 2, on: [1] } }, [["DD_FIELD_TYPE", "/retry/on/0"]]],
  ["retry with an unknown sub-field", { retry: { maxAttempts: 2, on: ["transient"], backoff: 1 } }, [["DD_FIELD_UNKNOWN", "/retry/backoff"]]],
  ["retry without on", { retry: { maxAttempts: 2 } }, [["DD_FIELD_REQUIRED", "/retry/on"]]],
  ["admission valid", { admission: { path: "docs/[id]/ADMISSION.md", sha256: SHA } }, []],
  ["admission wrong type", { admission: "docs/ADMISSION.md" }, [["DD_FIELD_TYPE", "/admission"]]],
  ["admission path leaves the repository", { admission: { path: "../ADMISSION.md", sha256: SHA } }, [["DD_PATH_INVALID", "/admission/path"]]],
  ["admission path wrong type", { admission: { path: 1, sha256: SHA } }, [["DD_FIELD_TYPE", "/admission/path"]]],
  ...[SHA.toUpperCase(), "a".repeat(63), `sha256:${SHA}`, `${SHA} `].map((sha256): [string, Doc, Pair[]] =>
    [`admission digest ${JSON.stringify(sha256.slice(0, 12))}`, { admission: { path: "a.md", sha256 } }, [["DP_VALUE_INVALID", "/admission/sha256"]]]),
  ["admission digest wrong type", { admission: { path: "a.md", sha256: 7 } }, [["DD_FIELD_TYPE", "/admission/sha256"]]],
  ["admission with an unknown sub-field", { admission: { path: "a.md", sha256: SHA, commit: "x" } }, [["DD_FIELD_UNKNOWN", "/admission/commit"]]],
  ["admission without sha256", { admission: { path: "a.md" } }, [["DD_FIELD_REQUIRED", "/admission/sha256"]]],
  ["review valid", { role: "implementer", review: { role: "reviewer", maxRounds: 3 } }, []],
  ["review without a packet role", { review: { role: "reviewer", maxRounds: 1 } }, []],
  ...[0, 4, 2.5].map((maxRounds): [string, Doc, Pair[]] =>
    [`review maxRounds ${maxRounds}`, { review: { role: "reviewer", maxRounds } }, [["DP_VALUE_INVALID", "/review/maxRounds"]]]),
  ["review maxRounds wrong type", { review: { role: "reviewer", maxRounds: "1" } }, [["DD_FIELD_TYPE", "/review/maxRounds"]]],
  ["review role same as the packet role", { role: "implementer", review: { role: "implementer", maxRounds: 2 } }, [["DP_REVIEW_ROLE_SAME", "/review/role"]]],
  ["review role breaks the id rule", { review: { role: "a b", maxRounds: 1 } }, [["DD_ID_INVALID", "/review/role"]]],
  ["review wrong type", { review: [] }, [["DD_FIELD_TYPE", "/review"]]],
  ["review with an unknown sub-field", { review: { role: "reviewer", maxRounds: 1, model: "m" } }, [["DD_FIELD_UNKNOWN", "/review/model"]]],
  ["review without role", { review: { maxRounds: 1 } }, [["DD_FIELD_REQUIRED", "/review/role"]]],
];

describe("compileDelivery: the typed fields", () => {
  it.each(FIELD_CASES)("%s", (_name, packet, expected) => {
    expect(pairs(base(packet))).toEqual(expected.map(([code, path]): Pair => [code, `/packets/0${path}`]));
  });

  it("refuses an unknown root, goal or packet field and a definition or a flow document", () => {
    expect(pairs({ ...base(), id: "x", goal: { id: "g", owner: "o" } })).toEqual([["DD_FIELD_UNKNOWN", "/goal/owner"], ["DD_FIELD_UNKNOWN", "/id"]]);
    expect(pairs({ ...base(), goal: undefined })).toEqual([["DD_FIELD_TYPE", "/goal"]]);
    expect(pairs({ ...base(), goal: { id: "a b" }, repositories: [] })).toEqual([["DD_ID_INVALID", "/goal/id"], ["DD_FIELD_TYPE", "/repositories"]]);
    expect(pairs(CHAIN)).toEqual([["DP_SCHEMA_UNKNOWN", "/schema"]]);
    const flowDocument = { dsl: "dzupflow/v1", id: "f", version: 1, root: { type: "sequence", id: "root", nodes: [] } };
    expect(pairs(flowDocument)).toEqual([["DP_SCHEMA_UNKNOWN", "/schema"]]);
  });

  it("stops at an incompatible schema and reports nothing else", () => {
    expect(pairs({ ...base({ role: 7 }), schema: "datazup/delivery-profile/v2", extra: true })).toEqual([["DP_SCHEMA_INCOMPATIBLE", "/schema"]]);
    expect(pairs({ ...base(), schema: "datazup/delivery-profile/v01" })).toEqual([["DP_SCHEMA_UNKNOWN", "/schema"]]);
    expect(pairs({ ...base(), schema: "datazup/delivery-profile/v2", [Symbol("s")]: 1 })).toEqual([["DP_SCHEMA_INCOMPATIBLE", "/schema"]]);
  });

  it("fills the contract's defaults and leaves an empty guard list out of the companion", () => {
    const result = run(base({ guards: [] }));
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    expect(result.definition.steps[0]).toMatchObject({ dependsOn: [], evidence: [], checks: [] });
    expect(result.companion.steps).toEqual([]);
  });
});

describe("compileDelivery: inputs that try to run code", () => {
  const hooks: string[] = [];
  const hook = (name: string) => () => { hooks.push(name); return "x"; };
  const hidden = (guard: Doc, key: string): Doc => Object.defineProperty(guard, key, { value: "op-1", enumerable: false });

  it.each([
    ["a getter", (p: Doc) => Object.defineProperty(p, "title", { get: hook("get"), enumerable: true }), [["DD_FIELD_TYPE", "/packets/0/title"]]],
    ["a setter", (p: Doc) => Object.defineProperty(p, "owner", { set: hook("set"), enumerable: true }), [["DD_FIELD_TYPE", "/packets/0/owner"]]],
    ["a property that is not enumerable", (p: Doc) => Object.defineProperty(p, "owner", { value: "o", enumerable: false }), [["DD_FIELD_TYPE", "/packets/0/owner"]]],
    ["an own toJSON", (p: Doc) => Object.assign(p, { toJSON: hook("toJSON") }), [["DD_FIELD_UNKNOWN", "/packets/0/toJSON"]]],
    ["an inherited toJSON and field", (p: Doc) => Object.setPrototypeOf(p, { toJSON: hook("toJSON"), dependsOn: ["Z"], role: "boom" }), []],
    ["an own Symbol.iterator on a list", (p: Doc) => Object.assign(p.paths as object, { [Symbol.iterator]: hook("iterator") }), [["DD_FIELD_TYPE", "/packets/0/paths"]]],
    ["a function as a value", (p: Doc) => Object.assign(p, { title: hook("call") }), [["DD_FIELD_TYPE", "/packets/0/title"]]],
    ["a valueOf as a list length", (p: Doc) => Object.assign(p, { paths: new Proxy(["a.txt"], {
      getOwnPropertyDescriptor: (t, k) => (k === "length" ? { value: { valueOf: hook("valueOf") }, writable: true, enumerable: false, configurable: false } : Reflect.getOwnPropertyDescriptor(t, k)) }) }), [["DD_FIELD_TYPE", "/packets/0/paths"]]],
    ["a negative list length", (p: Doc) => Object.assign(p, { paths: new Proxy(["a.txt"], {
      getOwnPropertyDescriptor: (t, k) => (k === "length" ? { value: -1, writable: true, enumerable: false, configurable: false } : Reflect.getOwnPropertyDescriptor(t, k)) }) }), [["DD_FIELD_TYPE", "/packets/0/paths"]]],
    ["a length trap that throws", (p: Doc) => Object.assign(p, { paths: new Proxy(["a.txt"], {
      getOwnPropertyDescriptor: (t, k) => { if (k === "length") throw new Error("trap"); return Reflect.getOwnPropertyDescriptor(t, k); } }) }), [["DD_FIELD_TYPE", "/packets/0/paths"]]],
    ["a list entry that is not an index", (p: Doc) => Object.assign(p.paths as object, { extra: "b.txt" }), [["DD_FIELD_TYPE", "/packets/0/paths/extra"]]],
    ["a sparse list", (p: Doc) => Object.assign(p, { paths: ["a.txt", , "b.txt"] }), [["DD_FIELD_TYPE", "/packets/0/paths"]]],
    ["a huge sparse list", (p: Doc) => Object.assign(p, { dependsOn: new Array(2 ** 32 - 1) }), [["DD_FIELD_TYPE", "/packets/0/dependsOn"]]],
    ["a self reference", (p: Doc) => Object.assign(p, { self: p, paths: [p] }), [["DD_FIELD_TYPE", "/packets/0/paths/0"], ["DD_FIELD_UNKNOWN", "/packets/0/self"]]],
    ["a symbol key", (p: Doc) => Object.assign(p, { [Symbol("x")]: 1 }), [["DD_FIELD_TYPE", "/packets/0"]]],
    // A guard's kind is read first, then only the fields of that kind; a guard with a boundary finding is not compared.
    ["a non-enumerable field of another guard kind", (p: Doc) => Object.assign(p, { guards: [hidden({ ...G_NB }, "ref")] }), [["DD_FIELD_UNKNOWN", "/packets/0/guards/0/ref"]]],
    ...([["weather", "DP_CAPABILITY_UNSUPPORTED"], [1, "DD_FIELD_TYPE"], [undefined, "DD_FIELD_REQUIRED"], ["constructor", "DP_CAPABILITY_UNSUPPORTED"]] as const).map(([kind, code]) => [`a non-enumerable at and name beside the guard kind ${String(kind)}`,
      (p: Doc) => Object.assign(p, { guards: [hidden(hidden(kind === undefined ? {} : { kind }, "at"), "name")] }), [[code, "/packets/0/guards/0/kind"]]]),
    ["two equal guards refused at the boundary", (p: Doc) => Object.assign(p, { guards: [hidden({ kind: "operator_approval" }, "ref"), hidden({ kind: "operator_approval" }, "ref")] }),
      [["DD_FIELD_TYPE", "/packets/0/guards/0/ref"], ["DD_FIELD_TYPE", "/packets/0/guards/1/ref"]]],
    ["two equal guards with a symbol key", (p: Doc) => Object.assign(p, { guards: [{ ...G_OP, [Symbol("s")]: 1 }, { ...G_OP, [Symbol("s")]: 1 }] }),
      [["DD_FIELD_TYPE", "/packets/0/guards/0"], ["DD_FIELD_TYPE", "/packets/0/guards/1"]]],
    ["a guard of an unknown kind with a symbol key: the two findings only", (p: Doc) => Object.assign(p, { guards: [{ kind: "weather", at: "x", [Symbol("s")]: 1 }] }),
      [["DD_FIELD_TYPE", "/packets/0/guards/0"], ["DP_CAPABILITY_UNSUPPORTED", "/packets/0/guards/0/kind"]]],
  ] as [string, (p: Doc) => unknown, Pair[]][])("%s: refused without running it", (_name, change, expected) => {
    hooks.length = 0;
    const doc = base();
    change((doc.packets as Doc[])[0] as Doc);
    expect(pairs(doc)).toEqual(expected);
    expect(hooks).toEqual([]);
  });

  it("lets only the ownKeys and getOwnPropertyDescriptor traps of a Proxy run, and a throwing trap is a type error", () => {
    const traps: string[] = [];
    const spy = <T extends object>(target: T, fail?: string): T => new Proxy(target, Object.fromEntries(
      ["get", "set", "has", "ownKeys", "getOwnPropertyDescriptor", "getPrototypeOf", "defineProperty", "deleteProperty", "apply"].map((trap) => [trap,
        (...args: unknown[]) => { traps.push(trap); if (trap === fail) throw new Error(trap); return (Reflect as unknown as Record<string, (...a: unknown[]) => unknown>)[trap]?.(...args); }])) as ProxyHandler<T>);
    const doc = base({ review: { role: "reviewer", maxRounds: 1 } });
    const packets = doc.packets as Doc[];
    expect(run(spy({ ...doc, packets: [spy(packets[0] as Doc), packets[1]] })).ok).toBe(true);
    expect([...new Set(traps)].sort()).toEqual(["getOwnPropertyDescriptor", "ownKeys"]);
    expect(pairs({ ...doc, packets: [spy(packets[0] as Doc, "ownKeys"), packets[1]] })).toEqual([["DD_FIELD_TYPE", "/packets/0"]]);
    expect(pairs({ ...doc, packets: [spy(packets[0] as Doc, "getOwnPropertyDescriptor"), packets[1]] })).toEqual(
      ["id", "owner", "paths", "repository", "review", "state"].map((k): Pair => ["DD_FIELD_TYPE", `/packets/0/${k}`]));
  });

  it("reads the descriptor of a guard's kind once and of no field outside that kind", () => {
    const counted = (guard: Doc, reads: Record<string, number>) => new Proxy(guard, {
      getOwnPropertyDescriptor: (t, k) => { reads[String(k)] = (reads[String(k)] ?? 0) + 1; return Reflect.getOwnPropertyDescriptor(t, k); } });
    const [known, unknown]: [Record<string, number>, Record<string, number>] = [{}, {}];
    expect(pairs(base({ guards: [counted({ ...G_NB, ref: "op-1" }, known), counted({ kind: "weather", at: "x", ref: "y" }, unknown)] }))).toEqual(
      [["DD_FIELD_UNKNOWN", "/packets/0/guards/0/ref"], ["DP_CAPABILITY_UNSUPPORTED", "/packets/0/guards/1/kind"]]);
    expect([known, unknown]).toEqual([{ kind: 1, at: 1 }, { kind: 1 }]);
  });

  it("refuses inherited required fields and an inherited schema", () => {
    expect(pairs({ ...base(), packets: [Object.create({ id: "A", owner: "o", repository: "r", paths: ["a"], state: "planned" })] })).toEqual(
      ["id", "owner", "paths", "repository", "state"].map((k): Pair => ["DD_FIELD_REQUIRED", `/packets/0/${k}`]));
    const noSchema = base();
    delete noSchema.schema;
    expect(pairs(Object.setPrototypeOf(noSchema, { schema: "datazup/delivery-profile/v1" }))).toEqual([["DP_SCHEMA_UNKNOWN", "/schema"]]);
  });

  it.each([undefined, null, 1, "x", [], () => base(), Proxy.revocable({}, {})])("never throws for a root %#", (root) => {
    const input = root !== null && typeof root === "object" && "revoke" in root ? (root.revoke(), root.proxy) : root;
    expect(pairs(input)).toEqual([["DD_INPUT_NOT_OBJECT", ""]]);
  });

  it("compiles 5,000 packets in a chain and a list of 100,000 paths without a stack overflow", () => {
    const packets = Array.from({ length: 5000 }, (_, i) => ({ id: `P${i}`, owner: "o", repository: "r", paths: ["a"], state: "planned", dependsOn: i ? [`P${i - 1}`] : [] }));
    const doc = { ...base(), packets };
    const first = run(doc);
    expect(first.ok && first.definition.steps.length).toBe(5000);
    (packets[0] as Doc).dependsOn = ["P4999"];
    expect(pairs(doc)).toHaveLength(5000);
    const many = run(base({ paths: Array.from({ length: 100_000 }, (_, i) => `f/${i}.txt`) }));
    expect(many.ok && many.definition.steps[0]?.paths.length).toBe(100_000);
  });

  it("lists all of 200,000 boundary findings, as the contract does (no spread of an unbounded list)", () => {
    const paths: unknown[] = [];
    for (let i = 0; i < 200_000; i += 1) Object.defineProperty(paths, i, { value: `a${i}`, enumerable: false, configurable: true });
    const list = run(base({ paths })).diagnostics;
    expect([list.length, list.every((d) => d.code === "DD_FIELD_TYPE"), list[0]?.path]).toEqual([200_000, true, "/packets/0/paths/0"]);
  });

  it("returns new data: a change of the input after the compile changes nothing", () => {
    const doc = rich();
    const result = run(doc);
    if (!result.ok) throw new Error("invalid");
    const before = JSON.stringify(result);
    ((doc.packets as Doc[])[1] as { paths: string[] }).paths.push("z.txt");
    (((doc.packets as Doc[])[1] as { guards: Doc[] }).guards[0] as Doc).packet = "P3";
    expect(JSON.stringify(result)).toBe(before);
    expect(Object.isFrozen(result.definition.steps[0]?.paths) && Object.isFrozen(result.companion.steps[1]?.guards)).toBe(true);
  });
});

describe("compileDelivery: roles", () => {
  const at = { role: "/packets/0/role", review: "/packets/0/review/role" } as const;
  const doc = (where: keyof typeof at, role: string) => base(where === "role" ? { role } : { review: { role, maxRounds: 1 } });
  const sides = ["role", "review"] as const;
  it.each(sides)("%s: a resolved role compiles", (where) => expect(run(doc(where, "reviewer")).ok).toBe(true));
  it.each(sides.flatMap((where) => ["held", "unknown-role", "boom", "later", "rejects", "persona"].map((role) => [where, role] as const)))(
    "%s: %s is refused", (where, role) => {
      const result = run(doc(where, role));
      expect(result.diagnostics.map((d) => [d.code, d.path])).toEqual([["DP_REFERENCE_UNRESOLVED", at[where]]]);
      expect(result.diagnostics[0]?.message).toContain(role);
    });
  it.each(sides)("%s: refused without resolveRole or without a registry", (where) => {
    expect(pairs(doc(where, "reviewer"), registry("codex", false))).toEqual([["DP_REFERENCE_UNRESOLVED", at[where]]]);
    expect(createFlowCompiler({ toolResolver }).compileDelivery(doc(where, "reviewer")).diagnostics.map((d) => d.code)).toEqual(["DP_REFERENCE_UNRESOLVED"]);
  });
  it("reports an unknown role at every path that names it, also beside other findings", () => {
    const d = base({ role: "unknown-role", state: "running" });
    Object.assign((d.packets as Doc[])[1] as Doc, { review: { role: "unknown-role", maxRounds: 1 } });
    expect(pairs(d)).toEqual([["DP_REFERENCE_UNRESOLVED", at.role], ["DD_STATE_INVALID", "/packets/0/state"], ["DP_REFERENCE_UNRESOLVED", "/packets/1/review/role"]]);
  });
  it("needs no registry for a document without roles", () => expect(createFlowCompiler({ toolResolver }).compileDelivery(asProfile(CHAIN)).ok).toBe(true));
  // The input of review round 2, R5: the packet's role and its review role are one value.
  const twin = (role: string): Doc => ({ ...base(), packets: [{ id: "A", owner: "o", repository: "r", paths: ["a.txt"], state: "planned", role, review: { role, maxRounds: 1 } }] });
  it("reports an unresolved role that is also the review role at both paths, beside DP_REVIEW_ROLE_SAME, and asks it once", () => {
    const both: Pair[] = [["DP_REFERENCE_UNRESOLVED", at.review], ["DP_REVIEW_ROLE_SAME", at.review], ["DP_REFERENCE_UNRESOLVED", at.role]];
    expect([pairs(twin("unknown"), registry("codex", false)), createFlowCompiler({ toolResolver }).compileDelivery(twin("unknown")).diagnostics.map((d) => [d.code, d.path])]).toEqual([both, both]);
    calls.length = 0;
    expect([pairs(twin("unknown")), calls]).toEqual([both, ["unknown"]]);
    calls.length = 0;
    expect([pairs(twin("reviewer")), calls]).toEqual([[["DP_REVIEW_ROLE_SAME", at.review]], ["reviewer"]]);
  });
  it("gives two equal invalid ids DD_ID_INVALID at both paths, not DP_REVIEW_ROLE_SAME, and asks nothing", () => {
    calls.length = 0;
    expect([pairs(twin("a b")), calls]).toEqual([[["DD_ID_INVALID", at.review], ["DD_ID_INVALID", at.role]], []]);
  });
  it("asks each distinct role once per compile, in order, and only for a valid document shape", () => {
    const d = rich();
    Object.assign((d.packets as Doc[])[0] as Doc, { role: "reviewer", review: { role: "implementer", maxRounds: 1 } });
    Object.assign((d.packets as Doc[])[2] as Doc, { role: "implementer" });
    calls.length = 0;
    expect(run(d).ok).toBe(true);
    expect(calls).toEqual(["implementer", "reviewer"]);
    calls.length = 0;
    run({ ...d, schema: "datazup/delivery-profile/v9" });
    expect(calls).toEqual([]);
  });
  it("gives byte-equal results for registries that answer with different providers", () => {
    const [a, b] = [run(rich(), registry("codex")), run(rich(), registry("claude"))];
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(JSON.stringify(a)).not.toMatch(/codex|claude/);
  });
});

describe("compileDelivery: the compiler without a delivery profile", () => {
  it("keeps the old methods and compiles a flow to the same bytes before and after compileDelivery", async () => {
    const tool = (ref: string): ResolvedTool => ({ ref, kind: "skill", inputSchema: {}, handle: { skillId: ref } });
    const c = createFlowCompiler({ toolResolver: { resolve: tool, listAvailable: () => ["tool.a"] }, profileRegistry: registry() });
    expect(Object.keys(c)).toEqual(["compile", "compileDocument", "compileDsl", "analyzeStrictReferenceMigration", "compileDelivery"]);
    const flow = { type: "sequence", id: "root", nodes: [{ type: "action", id: "a1", toolRef: "tool.a", input: {} }] } as unknown as FlowNode;
    const bytes = async () => {
      const result = await c.compile(structuredClone(flow));
      // compileId is a new UUID per compile; everything else must stay byte-equal.
      return JSON.stringify("errors" in result ? result.errors : [result.artifact, result.warnings, result.target], (k, v: unknown) => (k === "compileId" ? "-" : v));
    };
    const before = await bytes();
    c.compileDelivery(rich());
    expect(await bytes()).toBe(before);
    expect(before).toContain("tool.a");
    expect("errors" in (await c.compile(structuredClone(flow)))).toBe(false);
    expect("errors" in (await c.compileDocument(rich()))).toBe(true);
  });
});
