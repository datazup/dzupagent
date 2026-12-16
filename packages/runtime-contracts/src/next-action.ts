/**
 * Typed port of the `datazup/next-action/v1` record (DZA-PROMPT-ASSEMBLY-CONTRACT-USER1-20261212-R2).
 *
 * Source of truth: Scripts `workspace/lib/next-action-record.mjs` at a29cfaf874a647b87f920b346c9be826d7092ee8
 * (COORD-NEXT-ACTION-CONTRACT-20261107-R1). This module restates its schema, field set, rules and error codes so that
 * DzupAgent consumers can validate and type the record without importing Scripts. Scripts stays the writer and the
 * authority; a record that validates here grants nothing.
 *
 * Pure: no `node:` import. Not ported (they need `node:crypto` or `node:fs`): `nextActionDigest`,
 * `nextActionBinding`, `nextActionPathAdmitted` and `readNextAction`. The relative-path rule restates the POSIX
 * behaviour of `path.isAbsolute` (a leading `/`).
 */

export const NEXT_ACTION_SCHEMA = "datazup/next-action/v1" as const;
export const NEXT_ACTION_MAX_BYTES = 65536;
export const NEXT_ACTION_SUMMARY_MAX = 240;
export const NEXT_ACTION_CONTINUATIONS = Object.freeze(["same_task_slice", "new_packet", "none"] as const);
export const NEXT_ACTION_CHECK_STATES = Object.freeze(["met", "unmet", "blocked"] as const);
export const NEXT_ACTION_GRANT_VALUES = Object.freeze(["yes", "no", "conditional"] as const);

export type NextActionContinuation = (typeof NEXT_ACTION_CONTINUATIONS)[number];
export type NextActionCheckState = (typeof NEXT_ACTION_CHECK_STATES)[number];
export type NextActionGrantValue = (typeof NEXT_ACTION_GRANT_VALUES)[number];

export interface NextActionAcceptanceCheck {
  readonly id: string;
  readonly text: string;
  readonly state: NextActionCheckState;
  readonly evidence?: string;
}

export interface NextActionGrants {
  readonly candidateCommit: NextActionGrantValue;
  readonly integration: NextActionGrantValue;
  readonly push: NextActionGrantValue;
  readonly cleanup: NextActionGrantValue;
}

export interface NextActionRecordV1 {
  readonly schema: typeof NEXT_ACTION_SCHEMA;
  readonly packet: string;
  readonly continuation: NextActionContinuation;
  readonly action: string;
  readonly outcome: string;
  readonly planRef: string;
  readonly repository: string;
  readonly paths: readonly string[];
  readonly acceptanceChecks: readonly NextActionAcceptanceCheck[];
  readonly dependency: string | null;
  readonly grants: NextActionGrants;
  readonly deferred: readonly string[];
  readonly authorityNeeded: readonly string[];
  readonly safeToAutoRun: boolean;
  readonly at: string;
  readonly head?: string;
  readonly tree?: string;
}

export interface NextActionValidation {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export interface NextActionScopeRemaining {
  readonly unmet: readonly string[];
  readonly blocked: readonly string[];
}

const GRANT_KEYS = Object.freeze(["candidateCommit", "integration", "push", "cleanup"] as const);
const REQUIRED = Object.freeze([
  "schema", "packet", "continuation", "action", "outcome", "planRef", "repository", "paths",
  "acceptanceChecks", "dependency", "grants", "deferred", "authorityNeeded", "safeToAutoRun", "at",
] as const);
const KEYS: readonly string[] = Object.freeze([...REQUIRED, "head", "tree"]);
const CHECK_KEYS: readonly string[] = Object.freeze(["id", "text", "state", "evidence"]);

/** The Steward packet id grammar (Scripts `core.mjs` PACKET_ID). */
// eslint-disable-next-line security/detect-unsafe-regex -- restated from Scripts; source must stay identical, input length is bounded by the lookahead
export const NEXT_ACTION_PACKET_ID = /^(?=.{3,120}$)[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d{8}(?:-R\d+)?$/;
// A packet id named in prose is always a whole ASCII alphanumeric-and-hyphen token (the Scripts boundaries exclude
// exactly those characters), so the text is split into maximal tokens and each token is checked segment by segment.
const TEXT_TOKEN = /[A-Za-z0-9-]+/g;
const namesPacket = (text: string): boolean => (text.match(TEXT_TOKEN) ?? []).some((token) => {
  const segments = token.split("-");
  if (/^R\d+$/.test(segments[segments.length - 1] ?? "")) segments.pop();
  const date = segments.pop() ?? "";
  return /^\d{8}$/.test(date) && /^[A-Z]/.test(segments[0] ?? "") && segments.every((part) => /^[A-Z0-9]+$/.test(part));
});
const PATH_PART = /^[A-Za-z0-9@._+-]+$/;
const CHECK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SHA1 = /^[0-9a-f]{40}$/;
// The optional fraction is captured up to the zone designator and checked on its own, so no quantifier is nested.
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})([^Z+-]*)(?:Z|[+-](\d{2}):(\d{2}))$/;
const FRACTION = /^\.\d{1,9}$/;

/** The Steward secret/URL refusal (Scripts `core.mjs` SECRET_OR_URL). */
export const SECRET_OR_URL = /(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S{8,}|https?:\/\//i;
export const NEXT_ACTION_SUMMARY_REFUSED = "(next action withheld: it matches the secret or URL pattern)";

/** A calendar-valid ISO-8601 instant with an explicit offset (Date.parse alone rolls 2026-02-30 over). */
function isNextActionInstant(value: unknown): boolean {
  const m = typeof value === "string" ? INSTANT.exec(value) : null;
  if (!m) return false;
  const [, yyyy, mm, dd, hh, mi, ss, fraction, zoneHour, zoneMinute] = m;
  if (fraction && !FRACTION.test(fraction)) return false;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = [yyyy, mm, dd, hh, mi, ss, zoneHour, zoneMinute]
    .map((part) => Number(part ?? 0)) as [number, number, number, number, number, number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return Boolean(days) && day >= 1 && day <= (days as number) && hour <= 23 && minute <= 59 && second <= 59
    && offsetHour <= 23 && offsetMinute <= 59 && Number.isFinite(Date.parse(value as string));
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** Property read with the optional-chaining semantics of the Scripts original (arrays and functions are read too). */
const prop = (value: unknown, key: string): unknown =>
  value === null || value === undefined ? undefined : (value as Record<string, unknown>)[key];
const text = (value: unknown, max: number): boolean =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
const texts = (value: unknown, max: number, limit = 64): boolean =>
  Array.isArray(value) && value.length <= limit && value.every((item) => text(item, max));
const relativePath = (file: unknown): boolean =>
  typeof file === "string" && file.split("/").every((part) => PATH_PART.test(part))
  && !file.startsWith("/") && !file.split("/").some((part) => [".", "..", ""].includes(part));
const frozen = (ok: boolean, errors: string[]): NextActionValidation =>
  Object.freeze({ ok, errors: Object.freeze(errors) });
const includes = (list: readonly string[], value: unknown): boolean =>
  typeof value === "string" && list.includes(value);

function checkValid(check: unknown): boolean {
  return isRecord(check)
    && Object.keys(check).every((key) => CHECK_KEYS.includes(key))
    && typeof check.id === "string" && CHECK_ID.test(check.id)
    && text(check.text, 400) && includes(NEXT_ACTION_CHECK_STATES, check.state)
    && (!Object.hasOwn(check, "evidence") || text(check.evidence, 400));
}

/** Shape and continuation rules. Returns a frozen `{ ok, errors }`; never throws. */
export function validateNextAction(value: unknown): NextActionValidation {
  if (!isRecord(value)) return frozen(false, ["record"]);
  const errors: string[] = [];
  for (const key of Object.keys(value)) if (!KEYS.includes(key)) errors.push(`unknown:${key}`);
  for (const key of REQUIRED) if (!Object.hasOwn(value, key)) errors.push(`${key}:missing`);
  const has = (key: string): boolean => Object.hasOwn(value, key);
  if (has("schema") && value.schema !== NEXT_ACTION_SCHEMA) errors.push("schema");
  if (has("packet") && !(typeof value.packet === "string" && NEXT_ACTION_PACKET_ID.test(value.packet))) errors.push("packet");
  if (has("continuation") && !includes(NEXT_ACTION_CONTINUATIONS, value.continuation)) errors.push("continuation");
  for (const [key, max] of [["action", 400], ["outcome", 400], ["planRef", 200], ["repository", 200]] as const) {
    if (has(key) && !text(value[key], max)) errors.push(key);
  }
  if (has("paths")) {
    const paths = value.paths;
    if (!(Array.isArray(paths) && paths.length >= 1 && paths.length <= 128 && paths.every(relativePath)
      && new Set(paths).size === paths.length)) errors.push("paths");
  }
  const checks = Array.isArray(value.acceptanceChecks) ? (value.acceptanceChecks as unknown[]) : null;
  if (has("acceptanceChecks")) {
    if (!checks || checks.length < 1 || checks.length > 64 || !checks.every(checkValid)) errors.push("acceptanceChecks");
    else if (new Set(checks.map((check) => (check as NextActionAcceptanceCheck).id)).size !== checks.length) {
      errors.push("acceptanceChecks:duplicate_id");
    }
  }
  if (has("dependency") && value.dependency !== null && !text(value.dependency, 400)) errors.push("dependency");
  if (has("grants")) {
    const grants = value.grants;
    if (!(isRecord(grants) && Object.keys(grants).length === GRANT_KEYS.length
      && GRANT_KEYS.every((key) => includes(NEXT_ACTION_GRANT_VALUES, grants[key])))) errors.push("grants");
  }
  for (const key of ["deferred", "authorityNeeded"] as const) if (has(key) && !texts(value[key], 400)) errors.push(key);
  if (has("safeToAutoRun") && typeof value.safeToAutoRun !== "boolean") errors.push("safeToAutoRun");
  for (const key of ["head", "tree"] as const) {
    if (has(key) && !(typeof value[key] === "string" && SHA1.test(value[key] as string))) errors.push(key);
  }
  if (has("at") && !isNextActionInstant(value.at)) errors.push("at");
  // The continuation rules read the checks only once the record is well formed.
  if (!errors.length) {
    const record = value as unknown as NextActionRecordV1;
    const { unmet, blocked } = scopeRemaining(record);
    if (record.continuation === "none" && (unmet.length || blocked.length)) errors.push("rule:none_requires_every_check_met");
    if (record.continuation === "same_task_slice" && !unmet.length) errors.push("rule:same_task_slice_requires_unmet");
    if (record.continuation === "new_packet" && unmet.length) errors.push("rule:new_packet_requires_no_unmet");
    if (record.continuation === "new_packet" && !namesPacket(String(record.action))) {
      errors.push("rule:new_packet_action_names_packet");
    }
    if (record.safeToAutoRun === true && record.authorityNeeded.length) {
      errors.push("rule:safe_to_auto_run_requires_no_authority");
    }
  }
  return frozen(errors.length === 0, errors);
}

/** The ids of the checks still open: `{ unmet, blocked }`. */
export function scopeRemaining(record: unknown): NextActionScopeRemaining {
  const checks = prop(record, "acceptanceChecks");
  const raw = Array.isArray(checks) ? (checks as unknown[]) : [];
  const ids = (state: NextActionCheckState): readonly string[] =>
    Object.freeze(raw.filter((check) => prop(check, "state") === state).map((check) => prop(check, "id") as string));
  return Object.freeze({ unmet: ids("unmet"), blocked: ids("blocked") });
}

const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

/** One line of at most 240 characters naming the next slice; text matching the secret/URL pattern is withheld. */
export function nextActionSummary(record: unknown): string {
  const action = prop(record, "action");
  const original = String(typeof action === "string" ? action : "");
  const line = original.replace(LINE_BREAKING, " ").replace(/\s+/gu, " ").trim();
  if (!line) return "";
  if ([original, line, original.replace(LINE_BREAKING, "")].some((form) => SECRET_OR_URL.test(form))) {
    return NEXT_ACTION_SUMMARY_REFUSED;
  }
  return line.length > NEXT_ACTION_SUMMARY_MAX ? `${line.slice(0, NEXT_ACTION_SUMMARY_MAX - 1)}…` : line;
}

/** A stored binding summary as a consumer may print it: the same one-line sanitising, whatever wrote the binding. */
export const safeNextActionSummary = (summary: unknown): string => nextActionSummary({ action: summary });

/** True only for a summary `nextActionSummary` would store unchanged (the withheld marker itself passes). */
export const nextActionSummaryAdmitted = (summary: unknown): boolean =>
  typeof summary === "string" && summary.length > 0 && summary === safeNextActionSummary(summary);
