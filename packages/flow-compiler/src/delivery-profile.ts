/**
 * The opt-in delivery profile `datazup/delivery-profile/v1` (DSL-02-DELIVERY-USER1-20261228-R1), behind
 * `compileDelivery`. A goal (the contract's root id and title), packets (its steps) and five typed fields per packet:
 * role, guards, retry, admission and review. They go to a companion document, never into the definition.
 *
 * SECOND IMPLEMENTATION of the rules of the frozen contract `datazup/delivery-definition/v1`: Scripts
 * `workspace/delivery-dsl/contract.mjs` at commit 9796f9b16000c0319b8979ca4fe9a56a0e8bc675, interface document sha256
 * 622d8331f8875ad96aa62c50841ed982be527178fbe6869cce4e7bb1989f80eb. DzupAgent cannot import from Scripts, so the
 * plain-data boundary, the checks, the normal form, the canonical JSON and the digest are written here once more. They
 * are kept in step by the contract's fixtures, copied as literals into `__tests__/delivery-profile.test.ts`, and by a
 * parity run against contract.mjs. A change of either side without the other is a bug.
 */
import { createHash } from "node:crypto";

import type { WorkerDispatchNode } from "@dzupagent/flow-ast";

import {
  DELIVERY_GUARD_KINDS as GUARD_KINDS, DELIVERY_PROFILE_FIELDS as FIELDS,
  type DeliveryDiagnosticCode, type DeliveryFieldTable as Fields, type DeliveryProfileDiagnostic, type DeliveryProfileResult,
} from "./delivery-profile-types.js";
import type { WalkContext } from "./stages/semantic-context.js";
import { resolveStepRole } from "./stages/semantic-role-resolver.js";
import type { CompilerOptions } from "./types.js";

export type { DeliveryProfileCompiler } from "./delivery-profile-types.js";
type Copy = Record<string, unknown>;
type Shape = null | { entry: Shape } | { fields: Fields; nested: Readonly<Record<string, Shape>>; kinds?: Readonly<Record<string, Fields>> };
interface Finding { code: DeliveryDiagnosticCode; path: string; message: string }
interface Findings { list: Finding[]; add(code: DeliveryDiagnosticCode, path: string, message: string): void }
/** What the packet checks leave for the checks that need every packet: guard targets and the roles to resolve. */
interface Pending { targets: { packet: string; path: string }[]; roles: Map<string, string[]> }

const SCHEMA_FAMILY = "datazup/delivery-profile";
const SCHEMA = `${SCHEMA_FAMILY}/v1`;
// The value rules of the contract, unchanged (lengths in UTF-16 code units), then those of this profile.
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const [COMMIT, SHA256] = [/^[0-9a-f]{40}$/, /^[0-9a-f]{64}$/];
const [STATES, EVIDENCE_KINDS, RETRY_REASONS] = [["planned", "landed"], ["commit", "receipt", "review"], ["transient"]];
const [MAX_PATH, MAX_TITLE, MAX_CHECK] = [512, 200, 1000];
const NOT_ONE_LINE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
const [WILDCARD, DRIVE] = [/[*?]/, /^[A-Za-z]:/];
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

const isObject = (value: unknown): value is Copy => value !== null && typeof value === "object" && !Array.isArray(value);
const has = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
const pointer = (base: string, key: string | number): string => `${base}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`;
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const quote = (value: unknown): string => JSON.stringify(String(value)).slice(0, 80);

// ---- The one plain-data boundary (contract section 2a) ----
// The input is looked at once, here. Own keys and own property descriptors only: no getter, setter, toJSON, iterator,
// conversion or list method of the input runs and the prototype is never read; an inherited field is missing. Only the
// fields of the profile are copied and an unknown field is never entered, so the depth is bounded by the schema.
const VALUE: Shape = null; // a single value: copied when primitive, never entered
const LIST = (entry: Shape): Shape => ({ entry });
const OBJECT = (fields: Fields, nested: Record<string, Shape> = {}): Shape => ({ fields, nested });
const ROOT_SHAPE = OBJECT(FIELDS.root, {
  goal: OBJECT(FIELDS.goal),
  repositories: LIST(OBJECT(FIELDS.repository)),
  packets: LIST(OBJECT(FIELDS.packet, {
    paths: LIST(VALUE), dependsOn: LIST(VALUE), checks: LIST(VALUE), evidence: LIST(OBJECT(FIELDS.evidence)),
    guards: LIST({ fields: FIELDS.guard, nested: {}, kinds: GUARD_KINDS }), retry: OBJECT(FIELDS.retry, { on: LIST(VALUE) }),
    admission: OBJECT(FIELDS.admission), review: OBJECT(FIELDS.review),
  })),
});
const REFUSED = Symbol("refused"); // reported at the boundary as DD_FIELD_TYPE; the checks after it skip it
const OPAQUE = Symbol("opaque"); // an unknown field, or an object or function where no object or list belongs
const FAILED = Symbol("failed");
const FLAWED = new WeakSet<object>(); // copies whose own look produced a boundary finding (a guard of them is not compared)
const INDEX = /^(?:0|[1-9][0-9]*)$/;
/** One look into the input, which a Proxy trap can make throw. */
function attempt<T>(look: () => T): T | typeof FAILED {
  try { return look(); } catch { return FAILED; }
}
const refuse = (findings: Findings, path: string, why: string): typeof REFUSED => { findings.add("DD_FIELD_TYPE", path, why); return REFUSED; };
function copyValue(value: unknown, shape: Shape, path: string, findings: Findings): unknown {
  if (value === null || typeof value !== "object") return typeof value === "function" ? OPAQUE : value;
  if (shape === null) return OPAQUE;
  const list = attempt(() => Array.isArray(value));
  if (list === FAILED) return refuse(findings, path, "cannot be inspected");
  if (list !== ("entry" in shape)) return OPAQUE;
  const keys = attempt(() => Reflect.ownKeys(value));
  if (keys === FAILED) return refuse(findings, path, "cannot be inspected");
  const start = findings.list.length;
  if (keys.some((key) => typeof key === "symbol")) findings.add("DD_FIELD_TYPE", path, "a symbol key is not plain data");
  if ("entry" in shape) return copyList(value, keys, shape.entry, path, findings);
  const copy = Object.create(null) as Copy;
  // A guard: its kind first (a value like any other), then only the fields of that kind; without a known kind, no other.
  if (shape.kinds !== undefined && keys.includes("kind")) copy.kind = copyProperty(value, "kind", VALUE, pointer(path, "kind"), findings);
  const fields = shape.kinds !== undefined && typeof copy.kind === "string" && has(shape.kinds, copy.kind) ? shape.kinds[copy.kind] ?? shape.fields : shape.fields;
  for (const key of keys) {
    if (typeof key === "symbol" || has(copy, key)) continue;
    copy[key] = has(fields, key) ? copyProperty(value, key, shape.nested[key] ?? VALUE, pointer(path, key), findings) : OPAQUE;
  }
  if (findings.list.length !== start) FLAWED.add(copy);
  return copy;
}

function copyList(value: object, keys: (string | symbol)[], entry: Shape, path: string, findings: Findings): unknown {
  const descriptor = attempt(() => Reflect.getOwnPropertyDescriptor(value, "length"));
  if (descriptor === FAILED) return refuse(findings, path, "cannot be inspected");
  // The type comes first, so the length is never converted: no valueOf, toString or Symbol.toPrimitive runs.
  const length: unknown = descriptor !== undefined && has(descriptor, "value") ? descriptor.value : undefined;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return refuse(findings, path, "the length of a list must be a non-negative safe integer");
  const entries: number[] = [];
  for (const key of keys) {
    if (typeof key === "symbol" || key === "length") continue;
    if (INDEX.test(key) && Number(key) < length) entries.push(Number(key));
    else findings.add("DD_FIELD_TYPE", pointer(path, key), "a list holds its entries only");
  }
  if (entries.length !== length) return refuse(findings, path, "must be a list without holes");
  const copy = new Array<unknown>(length);
  for (const index of entries) copy[index] = copyProperty(value, String(index), entry, pointer(path, index), findings);
  return copy;
}

function copyProperty(holder: object, key: string, shape: Shape, path: string, findings: Findings): unknown {
  const descriptor = attempt(() => Reflect.getOwnPropertyDescriptor(holder, key));
  if (descriptor === FAILED || descriptor === undefined) return refuse(findings, path, "cannot be inspected");
  if (!has(descriptor, "value")) return refuse(findings, path, "an accessor is not plain data");
  if (descriptor.enumerable !== true) return refuse(findings, path, "a property that is not enumerable is not plain data");
  return copyValue(descriptor.value, shape, path, findings);
}

const createFindings = (list: Finding[] = []): Findings => ({ list, add(code, path, message) { list.push({ code, path, message }); } });
function portablePath(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATH || value.startsWith("/") || value.endsWith("/")) return false;
  if (value.includes("\\") || NOT_ONE_LINE.test(value) || WILDCARD.test(value) || DRIVE.test(value)) return false;
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** A real UTC instant `YYYY-MM-DDTHH:MM:SSZ`: year 0001 to 9999, no leap second. */
function realInstant(value: string): boolean {
  const match = INSTANT.exec(value);
  if (match === null) return false;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [number, number, number, number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return year >= 1 && days !== undefined && day >= 1 && day <= days && hour <= 23 && minute <= 59 && second <= 59;
}

// ---- The checks: they see only the private copy; a value refused at the boundary was reported there ----
function checkFields(value: unknown, path: string, fields: Fields, findings: Findings): value is Copy {
  if (value === REFUSED) return false;
  if (!isObject(value)) { findings.add("DD_FIELD_TYPE", path, "must be an object"); return false; }
  for (const key of Object.keys(value)) {
    if (!has(fields, key)) findings.add("DD_FIELD_UNKNOWN", pointer(path, key), `field ${quote(key)} is not part of ${SCHEMA}`);
  }
  for (const [key, required] of Object.entries(fields)) {
    if (required && !has(value, key)) findings.add("DD_FIELD_REQUIRED", pointer(path, key), `field ${quote(key)} is required`);
  }
  return true;
}

/** A string, then its rule; true when both hold, else false with one finding (none for a refused value). */
function checkString(value: unknown, path: string, findings: Findings, valid: (text: string) => boolean, code: DeliveryDiagnosticCode, why: string): value is string {
  if (value === REFUSED) return false;
  if (typeof value !== "string") findings.add("DD_FIELD_TYPE", path, "must be a string");
  else if (!valid(value)) findings.add(code, path, `${quote(value)} ${why}`);
  else return true;
  return false;
}

const checkId = (value: unknown, path: string, findings: Findings): value is string =>
  checkString(value, path, findings, (text) => ID.test(text), "DD_ID_INVALID", "breaks the id rule");
function checkText(value: unknown, path: string, findings: Findings, max: number): void {
  if (value === REFUSED) return;
  if (typeof value !== "string") findings.add("DD_FIELD_TYPE", path, "must be a string");
  else if (value.length === 0 || value.length > max) findings.add("DD_TEXT_INVALID", path, `must be 1 to ${max} characters`);
  else if (NOT_ONE_LINE.test(value)) findings.add("DD_TEXT_INVALID", path, "must be one line without control characters");
}

function checkList(value: unknown, path: string, findings: Findings, nonEmpty: boolean): value is unknown[] {
  if (value === REFUSED) return false;
  if (Array.isArray(value) && (!nonEmpty || value.length > 0)) return true;
  findings.add("DD_FIELD_TYPE", path, nonEmpty ? "must be a list with at least one entry" : "must be a list");
  return false;
}

function checkCount(value: unknown, path: string, findings: Findings, max: number): void {
  if (value === REFUSED) return;
  if (typeof value !== "number") findings.add("DD_FIELD_TYPE", path, "must be a number");
  else if (!Number.isInteger(value) || value < 1 || value > max) findings.add("DP_VALUE_INVALID", path, `must be an integer from 1 to ${max}`);
}

function checkUniqueStrings(list: unknown[], path: string, findings: Findings, check: (value: unknown, at: string) => boolean): void {
  const seen = new Set<unknown>();
  list.forEach((value, index) => {
    const at = pointer(path, index);
    if (value === REFUSED || !check(value, at)) return;
    if (seen.has(value)) findings.add("DD_LIST_DUPLICATE", at, `${quote(value)} repeats`);
    seen.add(value);
  });
}

// Only an own, enumerable data property counts: a missing, inherited or refused schema is an unknown schema.
function checkSchema(input: Copy, findings: Findings): boolean {
  const value = has(input, "schema") ? input.schema : undefined;
  const version = typeof value === "string" && value.startsWith(`${SCHEMA_FAMILY}/`) ? value.slice(SCHEMA_FAMILY.length + 1) : null;
  if (version === "v1") return true;
  if (version === null) findings.add("DP_SCHEMA_UNKNOWN", "/schema", `schema must be ${SCHEMA}`);
  else if (/^v(?:0|[1-9][0-9]*)$/.test(version)) findings.add("DP_SCHEMA_INCOMPATIBLE", "/schema", `${quote(value)} is incompatible with ${SCHEMA}`);
  else findings.add("DP_SCHEMA_UNKNOWN", "/schema", `${quote(value)} is not a known version of ${SCHEMA_FAMILY}`);
  return false;
}

function checkRepositories(input: Copy, findings: Findings): Set<string> | null {
  const known = new Set<string>();
  if (!has(input, "repositories") || !checkList(input.repositories, "/repositories", findings, true)) return null;
  input.repositories.forEach((repository, index) => {
    const path = pointer(pointer("/repositories", index), "id");
    if (!checkFields(repository, pointer("/repositories", index), FIELDS.repository, findings) || !has(repository, "id")) return;
    if (!checkId(repository.id, path, findings)) return;
    if (known.has(repository.id)) findings.add("DD_ID_DUPLICATE", path, `repository ${quote(repository.id)} is listed twice`);
    known.add(repository.id);
  });
  return known;
}

function checkEvidence(packet: Copy, path: string, findings: Findings): void {
  const evidencePath = pointer(path, "evidence");
  const list = has(packet, "evidence") ? packet.evidence : [];
  if (!checkList(list, evidencePath, findings, false)) return;
  let commit = false;
  const seen = new Set<string>();
  list.forEach((entry, index) => {
    const at = pointer(evidencePath, index);
    if (!checkFields(entry, at, FIELDS.evidence, findings)) return;
    const kind = has(entry, "kind") && checkString(entry.kind, pointer(at, "kind"), findings, (text) => EVIDENCE_KINDS.includes(text),
      "DD_EVIDENCE_INVALID", `is not an evidence kind: ${EVIDENCE_KINDS.join(", ")}`) ? entry.kind : null;
    if (!has(entry, "ref") || entry.ref === REFUSED) return;
    if (typeof entry.ref !== "string") return findings.add("DD_FIELD_TYPE", pointer(at, "ref"), "must be a string");
    if (kind === null) return;
    const valid = kind === "commit" ? COMMIT.test(entry.ref) : portablePath(entry.ref) || ID.test(entry.ref);
    if (!valid) return findings.add("DD_EVIDENCE_INVALID", pointer(at, "ref"), kind === "commit" ? "a commit ref is 40 lowercase hex" : "a ref is a portable relative path or an id");
    if (kind === "commit") commit = true;
    const same = JSON.stringify([kind, entry.ref]);
    if (seen.has(same)) findings.add("DD_LIST_DUPLICATE", at, `evidence ${kind} ${quote(entry.ref)} repeats`);
    seen.add(same);
  });
  if (packet.state === "landed" && !commit) findings.add("DD_LANDED_EVIDENCE_MISSING", evidencePath, "a landed packet needs commit evidence");
  if (packet.state === "planned" && list.length > 0) findings.add("DD_EVIDENCE_UNEXPECTED", evidencePath, "a planned packet carries no evidence");
}

function checkGuards(list: unknown[], path: string, pending: Pending, findings: Findings): void {
  const seen = new Set<string>();
  list.forEach((guard, index) => {
    const at = pointer(path, index);
    if (guard === REFUSED) return;
    if (!isObject(guard)) return findings.add("DD_FIELD_TYPE", at, "a guard must be an object");
    // A guard without a known kind is not entered further: its other fields have no meaning yet.
    if (!has(guard, "kind")) return findings.add("DD_FIELD_REQUIRED", pointer(at, "kind"), 'field "kind" is required');
    if (!checkString(guard.kind, pointer(at, "kind"), findings, (text) => has(GUARD_KINDS, text), "DP_CAPABILITY_UNSUPPORTED",
      `is not a guard kind: ${Object.keys(GUARD_KINDS).join(", ")}`)) return;
    const before = findings.list.length;
    checkFields(guard, at, GUARD_KINDS[guard.kind] ?? {}, findings);
    if (guard.kind === "not_before" && has(guard, "at")) {
      checkString(guard.at, pointer(at, "at"), findings, realInstant, "DP_VALUE_INVALID", "is not a real UTC instant YYYY-MM-DDTHH:MM:SSZ");
    } else if (guard.kind === "operator_approval" && has(guard, "ref")) {
      checkId(guard.ref, pointer(at, "ref"), findings);
    } else if (guard.kind === "packet_evidence") {
      if (has(guard, "packet") && checkId(guard.packet, pointer(at, "packet"), findings)) pending.targets.push({ packet: guard.packet, path: pointer(at, "packet") });
      if (has(guard, "evidence")) checkString(guard.evidence, pointer(at, "evidence"), findings, (text) => EVIDENCE_KINDS.includes(text), "DD_EVIDENCE_INVALID", `is not an evidence kind: ${EVIDENCE_KINDS.join(", ")}`);
    }
    if (findings.list.length !== before || FLAWED.has(guard)) return; // no finding of form, boundary included (a missing guard packet is found later)
    const same = canonical(guardOf(guard));
    if (seen.has(same)) findings.add("DD_LIST_DUPLICATE", at, `guard ${same.slice(0, 80)} repeats`);
    seen.add(same);
  });
}

function checkTypedFields(packet: Copy, path: string, pending: Pending, findings: Findings): void {
  const ask = (role: string, at: string): void => { const paths = pending.roles.get(role); if (paths) paths.push(at); else pending.roles.set(role, [at]); };
  const role = has(packet, "role") && checkId(packet.role, pointer(path, "role"), findings) ? packet.role : null;
  if (role !== null) ask(role, pointer(path, "role"));
  if (has(packet, "guards") && checkList(packet.guards, pointer(path, "guards"), findings, false)) checkGuards(packet.guards, pointer(path, "guards"), pending, findings);
  const [retryPath, admissionPath, reviewPath] = ["retry", "admission", "review"].map((key) => pointer(path, key)) as [string, string, string];
  if (has(packet, "retry") && checkFields(packet.retry, retryPath, FIELDS.retry, findings)) {
    const retry = packet.retry;
    if (has(retry, "maxAttempts")) checkCount(retry.maxAttempts, pointer(retryPath, "maxAttempts"), findings, 4);
    if (has(retry, "on") && checkList(retry.on, pointer(retryPath, "on"), findings, true)) {
      checkUniqueStrings(retry.on, pointer(retryPath, "on"), findings, (value, at) =>
        checkString(value, at, findings, (text) => RETRY_REASONS.includes(text), "DP_CAPABILITY_UNSUPPORTED", `is not a retry reason: ${RETRY_REASONS.join(", ")}`));
    }
  }
  if (has(packet, "admission") && checkFields(packet.admission, admissionPath, FIELDS.admission, findings)) {
    const admission = packet.admission;
    if (has(admission, "path")) checkString(admission.path, pointer(admissionPath, "path"), findings, portablePath, "DD_PATH_INVALID", "is not a portable relative path");
    if (has(admission, "sha256")) checkString(admission.sha256, pointer(admissionPath, "sha256"), findings, (text) => SHA256.test(text), "DP_VALUE_INVALID", "is not 64 lowercase hex");
  }
  if (has(packet, "review") && checkFields(packet.review, reviewPath, FIELDS.review, findings)) {
    const review = packet.review;
    if (has(review, "maxRounds")) checkCount(review.maxRounds, pointer(reviewPath, "maxRounds"), findings, 3);
    if (has(review, "role") && checkId(review.role, pointer(reviewPath, "role"), findings)) {
      if (review.role === role) findings.add("DP_REVIEW_ROLE_SAME", pointer(reviewPath, "role"), `the review role ${quote(role)} is the packet's own role`);
      ask(review.role, pointer(reviewPath, "role")); // also when the same: an unresolved role is reported at every path naming it
    }
  }
}

function checkPacket(packet: unknown, index: number, repositories: Set<string> | null, pending: Pending, findings: Findings): void {
  const path = pointer("/packets", index);
  const at = (key: string): string => pointer(path, key);
  if (!checkFields(packet, path, FIELDS.packet, findings)) return;
  if (has(packet, "id")) checkId(packet.id, at("id"), findings);
  if (has(packet, "title")) checkText(packet.title, at("title"), findings, MAX_TITLE);
  if (has(packet, "owner")) checkId(packet.owner, at("owner"), findings);
  if (has(packet, "profile")) checkId(packet.profile, at("profile"), findings);
  if (has(packet, "repository") && checkId(packet.repository, at("repository"), findings) && repositories !== null && !repositories.has(packet.repository)) {
    findings.add("DD_REPOSITORY_UNKNOWN", at("repository"), `repository ${quote(packet.repository)} is not listed`);
  }
  if (has(packet, "paths") && checkList(packet.paths, at("paths"), findings, true)) {
    checkUniqueStrings(packet.paths, at("paths"), findings, (value, item) => checkString(value, item, findings, portablePath, "DD_PATH_INVALID", "is not a portable relative path"));
  }
  if (has(packet, "dependsOn") && checkList(packet.dependsOn, at("dependsOn"), findings, false)) {
    checkUniqueStrings(packet.dependsOn, at("dependsOn"), findings, (value, item) => checkId(value, item, findings));
  }
  if (has(packet, "state")) checkString(packet.state, at("state"), findings, (text) => STATES.includes(text), "DD_STATE_INVALID", `is not a state: ${STATES.join(" or ")}`);
  checkEvidence(packet, path, findings);
  if (has(packet, "checks") && checkList(packet.checks, at("checks"), findings, false)) {
    packet.checks.forEach((command, item) => checkText(command, pointer(at("checks"), item), findings, MAX_CHECK));
  }
  checkTypedFields(packet, path, pending, findings);
}

// Tarjan's strongly connected components over the first packet of each id; iterative, so no chain exhausts the stack.
function cyclicPackets(nodes: Map<string, string[]>): Set<string> {
  const [indexOf, low] = [new Map<string, number>(), new Map<string, number>()];
  const [stack, onStack, cyclic] = [[] as string[], new Set<string>(), new Set<string>()];
  const enter = (id: string): { id: string; next: number } => {
    low.set(id, indexOf.size); indexOf.set(id, indexOf.size); stack.push(id); onStack.add(id);
    return { id, next: 0 };
  };
  for (const root of nodes.keys()) {
    if (indexOf.has(root)) continue;
    const work = [enter(root)];
    for (let frame = work.at(-1); frame !== undefined; frame = work.at(-1)) {
      const edges = nodes.get(frame.id) ?? [];
      const next = edges[frame.next];
      if (next !== undefined) {
        frame.next += 1;
        if (!indexOf.has(next)) work.push(enter(next));
        else if (onStack.has(next)) low.set(frame.id, Math.min(low.get(frame.id) ?? 0, indexOf.get(next) ?? 0));
        continue;
      }
      work.pop();
      const parent = work.at(-1);
      if (parent !== undefined) low.set(parent.id, Math.min(low.get(parent.id) ?? 0, low.get(frame.id) ?? 0));
      if (low.get(frame.id) !== indexOf.get(frame.id)) continue;
      const component = stack.splice(stack.lastIndexOf(frame.id));
      component.forEach((member) => onStack.delete(member));
      if (component.length > 1 || edges.includes(frame.id)) component.forEach((member) => cyclic.add(member));
    }
  }
  return cyclic;
}

// Dependency findings for every packet, also a later packet with a duplicate id. A dependency and a guard name the first
// packet with that id, and only the cycle search is limited to the first packet of each id.
function checkGraph(packets: unknown[], pending: Pending, findings: Findings): void {
  const first = new Map<string, number>();
  const idOf = (packet: unknown): string | null => (isObject(packet) && typeof packet.id === "string" && ID.test(packet.id) ? packet.id : null);
  packets.forEach((packet, index) => {
    const id = idOf(packet);
    if (id !== null && first.has(id)) findings.add("DD_ID_DUPLICATE", pointer(pointer("/packets", index), "id"), `packet ${quote(id)} is listed twice`);
    else if (id !== null) first.set(id, index);
  });
  const nodes = new Map<string, string[]>([...first.keys()].map((id) => [id, []]));
  packets.forEach((packet, index) => {
    if (!isObject(packet)) return;
    const id = idOf(packet);
    const name = id === null ? `at ${pointer("/packets", index)}` : quote(id);
    const edges: string[] = [];
    (Array.isArray(packet.dependsOn) ? packet.dependsOn : []).forEach((dependency: unknown, item: number) => {
      if (typeof dependency !== "string" || !ID.test(dependency)) return;
      const at = pointer(pointer(pointer("/packets", index), "dependsOn"), item);
      const target = first.get(dependency);
      if (target === undefined) return findings.add("DD_DEPENDENCY_MISSING", at, `packet ${name} depends on ${quote(dependency)}, which is not a packet`);
      edges.push(dependency);
      if (packet.state === "landed" && (packets[target] as Copy).state !== "landed") {
        findings.add("DD_LANDED_DEPENDENCY_OPEN", at, `landed packet ${name} depends on ${quote(dependency)}, which is not landed`);
      }
    });
    if (id !== null && first.get(id) === index) nodes.set(id, [...new Set(edges)]);
  });
  for (const id of cyclicPackets(nodes)) {
    findings.add("DD_CYCLE", pointer(pointer("/packets", first.get(id) ?? 0), "dependsOn"), `packet ${quote(id)} is part of a dependency cycle`);
  }
  for (const { packet, path } of pending.targets) {
    if (!first.has(packet)) findings.add("DP_REFERENCE_UNRESOLVED", path, `the guard names ${quote(packet)}, which is not a packet`);
  }
}

/** Each distinct role once, sorted, through the compiler's own role check on a private `worker.dispatch` step and context;
 * only whether it resolves is kept: provider, model and the ROLE_RESOLVED warning are dropped. */
function checkRoles(roles: Map<string, string[]>, opts: CompilerOptions, findings: Findings): void {
  for (const role of [...roles.keys()].sort(compare)) {
    const node: WorkerDispatchNode = { type: "worker.dispatch", id: "delivery-role", dispatchId: "delivery-role", instructions: "", outputKey: "deliveryRole", role };
    // resolveStepRole reads these three fields of a walk context and no other.
    const ctx: Pick<WalkContext, "errors" | "warnings" | "profileRegistry"> = { errors: [], warnings: [], profileRegistry: opts.profileRegistry };
    resolveStepRole(node, "delivery", ctx as WalkContext);
    const error = ctx.errors[0];
    if (error === undefined) continue;
    for (const path of roles.get(role) ?? []) findings.add("DP_REFERENCE_UNRESOLVED", path, `role ${quote(role)} is not resolved: ${error.message}`);
  }
}

// ---- Normal form, companion, canonical JSON, digest ----
const sortedStrings = (list: unknown): string[] => [...new Set(list as string[])].sort(compare);
const optional = (source: Copy, key: string): Copy => (has(source, key) ? { [key]: source[key] } : {});

/** The contract's normal form of a valid copy: goal → id and title, packets → steps; nothing of the profile is added. */
function buildDefinition(input: Copy): Copy {
  const goal = input.goal as Copy;
  return {
    schema: "datazup/delivery-definition/v1", id: goal.id, ...optional(goal, "title"),
    repositories: (input.repositories as Copy[]).map((repository) => ({ id: repository.id as string })).sort((a, b) => compare(a.id, b.id)),
    steps: (input.packets as Copy[]).map((packet) => ({
      id: packet.id as string, ...optional(packet, "title"), owner: packet.owner, repository: packet.repository,
      paths: sortedStrings(packet.paths), state: packet.state, dependsOn: sortedStrings(packet.dependsOn ?? []),
      evidence: ((packet.evidence ?? []) as Copy[]).map((entry) => ({ kind: entry.kind as string, ref: entry.ref as string }))
        .sort((a, b) => compare(a.kind, b.kind) || compare(a.ref, b.ref)),
      ...optional(packet, "profile"), checks: [...((packet.checks ?? []) as unknown[])],
    })).sort((a, b) => compare(a.id, b.id)),
  };
}

/** The fields of the guard's own kind, in the order of its table. */
const guardOf = (guard: Copy): Copy => Object.fromEntries(Object.keys(GUARD_KINDS[guard.kind as string] ?? {}).map((key) => [key, guard[key]]));
const pick = (source: unknown, keys: string[]): Copy => Object.fromEntries(keys.map((key) => [key, (source as Copy)[key]]));
/** Packets with a typed field, sorted by id; guards sorted by canonical JSON; an empty guard list is no guard. */
function buildCompanion(input: Copy, definitionDigest: string): Copy {
  const steps = (input.packets as Copy[]).flatMap((packet) => {
    const guards = ((packet.guards ?? []) as Copy[]).map(guardOf).sort((a, b) => compare(canonical(a), canonical(b)));
    if (!["role", "retry", "admission", "review"].some((key) => has(packet, key)) && guards.length === 0) return [];
    return [{
      id: packet.id as string, ...optional(packet, "role"), guards,
      ...(has(packet, "retry") ? { retry: { maxAttempts: (packet.retry as Copy).maxAttempts, on: [...((packet.retry as Copy).on as string[])] } } : {}),
      ...(has(packet, "admission") ? { admission: pick(packet.admission, ["path", "sha256"]) } : {}),
      ...(has(packet, "review") ? { review: pick(packet.review, ["role", "maxRounds"]) } : {}),
    }];
  }).sort((a, b) => compare(a.id, b.id));
  return { schema: "datazup/delivery-companion/v1", definitionDigest, steps };
}

/** Canonical JSON of the contract: strings by JSON.stringify, keys sorted by UTF-16 code unit (numbers: the companion). */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort(compare).map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
/** `sha256:` and the hex SHA-256 of the UTF-8 bytes of the canonical JSON and one `\n`, as the contract's digest. */
const digest = (value: unknown): string => `sha256:${createHash("sha256").update(`${canonical(value)}\n`, "utf8").digest("hex")}`;

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  for (const entry of Object.values(value)) deepFreeze(entry);
  return Object.freeze(value);
}

const failure = (findings: Finding[]): DeliveryProfileResult => ({ ok: false, diagnostics: findings
  .sort((a, b) => compare(a.path, b.path) || compare(a.code, b.code) || compare(a.message, b.message))
  .map((finding): DeliveryProfileDiagnostic => ({ severity: "error", ...finding })) });

function compile(input: unknown, opts: CompilerOptions): DeliveryProfileResult {
  // One list from the boundary on, never merged by a spread (an unbounded spread throws); the schema has its own list,
  // so a schema stop reports no boundary finding.
  const [findings, schema] = [createFindings(), createFindings()];
  const copy = copyValue(input, ROOT_SHAPE, "", findings);
  if (!isObject(copy)) return failure([{ code: "DD_INPUT_NOT_OBJECT", path: "", message: "a delivery profile is a JSON object" }]);
  if (!checkSchema(copy, schema)) return failure(schema.list);
  const pending: Pending = { targets: [], roles: new Map() };
  checkFields(copy, "", FIELDS.root, findings);
  if (has(copy, "goal") && checkFields(copy.goal, "/goal", FIELDS.goal, findings)) {
    if (has(copy.goal, "id")) checkId(copy.goal.id, "/goal/id", findings);
    if (has(copy.goal, "title")) checkText(copy.goal.title, "/goal/title", findings, MAX_TITLE);
  }
  const repositories = checkRepositories(copy, findings);
  if (has(copy, "packets") && checkList(copy.packets, "/packets", findings, true)) {
    copy.packets.forEach((packet, index) => checkPacket(packet, index, repositories, pending, findings));
    checkGraph(copy.packets, pending, findings);
  }
  checkRoles(pending.roles, opts, findings);
  if (findings.list.length > 0) return failure(findings.list);
  const definition = buildDefinition(copy);
  const definitionDigest = digest(definition);
  const companion = buildCompanion(copy, definitionDigest);
  return { ok: true, definition, definitionDigest, companion, companionDigest: digest(companion), diagnostics: [] } as unknown as DeliveryProfileResult;
}

/** `compileDelivery` of `createFlowCompiler(opts)`: synchronous, a new frozen result, never throws. */
export function compileDeliveryProfile(input: unknown, opts: CompilerOptions): DeliveryProfileResult {
  try {
    return deepFreeze(compile(input, opts));
  } catch {
    // Not expected: the boundary and the role check catch what the input and the host can throw.
    return deepFreeze(failure([{ code: "DD_FIELD_TYPE", path: "", message: "the profile cannot be inspected" }]));
  }
}
