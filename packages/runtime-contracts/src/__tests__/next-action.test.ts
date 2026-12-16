// Restates, for the ported functions, the cases of Scripts `workspace/lane-steward/next-action.test.mjs` at
// a29cfaf874a647b87f920b346c9be826d7092ee8 (DZA-PROMPT-ASSEMBLY-CONTRACT-USER1-20261212-R2). The digest, binding and
// file-reader tests are not restated: those functions are not ported.
import { describe, expect, it } from "vitest";

import {
  NEXT_ACTION_PACKET_ID,
  NEXT_ACTION_SCHEMA,
  NEXT_ACTION_SUMMARY_REFUSED,
  SECRET_OR_URL,
  nextActionSummary,
  nextActionSummaryAdmitted,
  safeNextActionSummary,
  scopeRemaining,
  validateNextAction,
} from "../next-action.js";

const record = (more: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: NEXT_ACTION_SCHEMA, packet: "COORD-NEXT-ACTION-CONTRACT-20261107-R1", continuation: "same_task_slice",
  action: "Implement the Stop hook line and its tests", outcome: "Stop names the remaining scope", planRef: "ADMISSION.md Outcome",
  repository: "scripts", paths: ["workspace/claude-hooks/claude-hook-dispatch.mjs"],
  acceptanceChecks: [{ id: "AC1", text: "Steward partial handoff", state: "met", evidence: "core.test.mjs" },
    { id: "AC2", text: "Stop line", state: "unmet" }],
  dependency: null, grants: { candidateCommit: "yes", integration: "conditional", push: "conditional", cleanup: "no" },
  deferred: ["conductor relaunch"], authorityNeeded: [], safeToAutoRun: false, at: "2026-11-07T17:00:00Z", ...more,
});
const errorsOf = (value: unknown): readonly string[] => validateNextAction(value).errors;
const allMet = [{ id: "AC1", text: "done", state: "met" }];

describe("validateNextAction (datazup/next-action/v1 port)", () => {
  it("a well-formed record validates, and the result and its errors are frozen", () => {
    const result = validateNextAction(record());
    expect({ ...result, errors: [...result.errors] }).toEqual({ ok: true, errors: [] });
    expect(Object.isFrozen(result) && Object.isFrozen(result.errors)).toBe(true);
    const bad = validateNextAction({});
    expect(bad.ok).toBe(false);
    expect(Object.isFrozen(bad) && Object.isFrozen(bad.errors)).toBe(true);
    expect(errorsOf(record({ head: "a".repeat(40), tree: "b".repeat(40), dependency: "ninel-nac-prep-20261107-p1" }))).toEqual([]);
    expect(errorsOf(record({ paths: Array.from({ length: 128 }, (_, i) => `workspace/f${i}.mjs`) }))).toEqual([]);
    expect(errorsOf(record({ action: "x".repeat(400), outcome: "y".repeat(400), planRef: "z".repeat(200) }))).toEqual([]);
  });

  it("non-objects, unknown keys and every missing required field refuse without throwing", () => {
    for (const value of [null, undefined, 7, "x", [], [record()]]) expect(validateNextAction(value).ok).toBe(false);
    expect(errorsOf(record({ extra: 1 }))).toContain("unknown:extra");
    expect(errorsOf(record({ grants: { candidateCommit: "yes", integration: "no", push: "no", cleanup: "no", production: "no" } })))
      .toContain("grants");
    expect(errorsOf(record({ acceptanceChecks: [{ id: "AC1", text: "t", state: "unmet", note: "x" }] }))).toContain("acceptanceChecks");
    for (const key of ["schema", "packet", "continuation", "action", "outcome", "planRef", "repository", "paths", "acceptanceChecks",
      "dependency", "grants", "deferred", "authorityNeeded", "safeToAutoRun", "at"]) {
      const value = record();
      delete value[key];
      expect(validateNextAction(value).ok).toBe(false);
      expect(errorsOf(value).some((error) => error === key || error.startsWith(`${key}:`))).toBe(true);
    }
    expect(errorsOf(record({ schema: "datazup/next-action/v2" }))).toContain("schema");
  });

  it("the packet uses the Steward packet id grammar", () => {
    expect(NEXT_ACTION_PACKET_ID.source).toBe("^(?=.{3,120}$)[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\\d{8}(?:-R\\d+)?$");
    for (const packet of ["COORD-X-20261107", "COORD-X-20261107-R12"]) expect(errorsOf(record({ packet }))).toEqual([]);
    for (const packet of ["coord-x-20261107-r1", "COORD-X", "COORD-X-2026110-R1", "COORD X-20261107-R1", 7, null]) {
      expect(errorsOf(record({ packet }))).toContain("packet");
    }
  });

  it("text fields are bounded and must carry text", () => {
    for (const [key, max] of [["action", 400], ["outcome", 400], ["planRef", 200]] as const) {
      for (const bad of ["", "   ", "x".repeat(max + 1), 7, null]) expect(errorsOf(record({ [key]: bad }))).toContain(key);
    }
    for (const bad of ["", 7, null]) expect(errorsOf(record({ repository: bad }))).toContain("repository");
    for (const bad of ["", 7, ["x"]]) expect(errorsOf(record({ dependency: bad }))).toContain("dependency");
    for (const key of ["deferred", "authorityNeeded"]) {
      for (const bad of ["x", [""], [7], null]) expect(errorsOf(record({ [key]: bad }))).toContain(key);
    }
    expect(errorsOf(record({ deferred: [] }))).toEqual([]);
  });

  it("paths reuse the implementation-goal relative-path grammar: 1..128 unique relative paths", () => {
    for (const paths of [[], ["/abs/file.mjs"], ["a/../b.mjs"], ["./a.mjs"], ["a//b.mjs"], ["a/b c.mjs"], ["a.mjs", "a.mjs"],
      Array.from({ length: 129 }, (_, i) => `f${i}.mjs`), "a.mjs", [7]]) {
      expect(errorsOf(record({ paths }))).toContain("paths");
    }
    expect(errorsOf(record({ paths: ["workspace/@scope/x_y+z-1.mjs", "README.md"] }))).toEqual([]);
  });

  it("acceptance checks: 1..64 entries, unique ids, met|unmet|blocked, optional evidence text", () => {
    const check = (id: string, state = "met", more: Record<string, unknown> = {}) => ({ id, text: `check ${id}`, state, ...more });
    for (const acceptanceChecks of [[], [check("A"), check("A")], [check("A", "done")], [check("")], [check("A", "met", { evidence: "" })],
      [{ id: "A", state: "met" }], Array.from({ length: 65 }, (_, i) => check(`A${i}`)), "A"]) {
      expect(errorsOf(record({ continuation: "none", acceptanceChecks })).some((e) => e.startsWith("acceptanceChecks"))).toBe(true);
    }
    expect(errorsOf(record({ continuation: "none", acceptanceChecks: Array.from({ length: 64 }, (_, i) => check(`A${i}`)) }))).toEqual([]);
  });

  it("grants, safeToAutoRun, head, tree and at keep their shapes", () => {
    for (const value of ["maybe", null, undefined]) {
      expect(errorsOf(record({ grants: { candidateCommit: value, integration: "no", push: "no", cleanup: "no" } }))).toContain("grants");
    }
    expect(errorsOf(record({ safeToAutoRun: "false" }))).toContain("safeToAutoRun");
    for (const key of ["head", "tree"]) for (const bad of ["a".repeat(39), "A".repeat(40), null, 7]) expect(errorsOf(record({ [key]: bad }))).toContain(key);
    for (const at of ["2026-11-07", "yesterday", "2026-13-07T17:00:00Z", 7, null]) expect(errorsOf(record({ at }))).toContain("at");
    expect(errorsOf(record({ at: "2026-11-07T17:00:00.123+01:00" }))).toEqual([]);
  });

  it("at refuses impossible calendar components and honours leap years", () => {
    for (const at of ["2026-02-30T17:00:00Z", "2026-02-29T00:00:00Z", "2100-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "2026-11-31T00:00:00Z",
      "2026-00-07T17:00:00Z", "2026-11-00T17:00:00Z", "2026-11-07T24:00:00Z", "2026-11-07T17:60:00Z", "2026-11-07T17:00:60Z",
      "2026-11-07T17:00:00+24:00", "2026-11-07T17:00:00+01:60"]) {
      expect(errorsOf(record({ at }))).toContain("at");
    }
    for (const at of ["2024-02-29T00:00:00Z", "2000-02-29T23:59:59.999Z", "2026-02-28T23:59:59Z", "2026-12-31T23:59:59-12:00",
      "2026-01-31T00:00:00+14:00", "2026-04-30T12:00:00.5Z"]) {
      expect(errorsOf(record({ at }))).toEqual([]);
    }
  });

  it("continuation rules: none, same_task_slice and new_packet against the check states; safeToAutoRun needs no authority", () => {
    const states = (...list: string[]) => list.map((state, i) => ({ id: `C${i}`, text: `check ${i}`, state }));
    expect(errorsOf(record({ continuation: "later" }))).toContain("continuation");
    expect(errorsOf(record({ continuation: "none", acceptanceChecks: allMet }))).toEqual([]);
    expect(errorsOf(record({ continuation: "none", acceptanceChecks: states("met", "unmet") }))).toContain("rule:none_requires_every_check_met");
    expect(errorsOf(record({ continuation: "none", acceptanceChecks: states("met", "blocked") }))).toContain("rule:none_requires_every_check_met");
    expect(errorsOf(record({ continuation: "same_task_slice", acceptanceChecks: states("met", "blocked") })))
      .toContain("rule:same_task_slice_requires_unmet");
    expect(errorsOf(record({ continuation: "same_task_slice", acceptanceChecks: states("unmet", "blocked") }))).toEqual([]);
    const next = "Admit COORD-NEXT-ACTION-RELAUNCH-20261108-R1 for the conductor relaunch";
    expect(errorsOf(record({ continuation: "new_packet", action: next, acceptanceChecks: states("met", "blocked") }))).toEqual([]);
    expect(errorsOf(record({ continuation: "new_packet", action: next, acceptanceChecks: states("met", "unmet") })))
      .toContain("rule:new_packet_requires_no_unmet");
    expect(errorsOf(record({ continuation: "new_packet", action: "Admit the conductor relaunch", acceptanceChecks: allMet })))
      .toContain("rule:new_packet_action_names_packet");
    expect(errorsOf(record({ safeToAutoRun: true, authorityNeeded: ["push"] }))).toContain("rule:safe_to_auto_run_requires_no_authority");
    expect(errorsOf(record({ safeToAutoRun: true, authorityNeeded: [] }))).toEqual([]);
  });
});

describe("scopeRemaining and summaries (datazup/next-action/v1 port)", () => {
  it("reads properties of arrays and functions as the Scripts original does", () => {
    const arrayRecord = Object.assign([], { acceptanceChecks: [{ id: "A", state: "unmet" }], action: "from an array" });
    const fnRecord = Object.assign(() => undefined, { acceptanceChecks: [{ id: "B", state: "blocked" }], action: "from a function" });
    const checkArray = Object.assign([], { id: "C", state: "unmet" });
    expect(JSON.parse(JSON.stringify(scopeRemaining(arrayRecord)))).toEqual({ unmet: ["A"], blocked: [] });
    expect(JSON.parse(JSON.stringify(scopeRemaining(fnRecord)))).toEqual({ unmet: [], blocked: ["B"] });
    expect(JSON.parse(JSON.stringify(scopeRemaining({ acceptanceChecks: [checkArray] })))).toEqual({ unmet: ["C"], blocked: [] });
    expect(nextActionSummary(arrayRecord)).toBe("from an array");
    expect(nextActionSummary(fnRecord)).toBe("from a function");
  });

  it("scopeRemaining lists the unmet and blocked check ids", () => {
    const value = record({ acceptanceChecks: [{ id: "A", text: "a", state: "unmet" }, { id: "B", text: "b", state: "met" },
      { id: "C", text: "c", state: "blocked" }, { id: "D", text: "d", state: "unmet" }] });
    expect(JSON.parse(JSON.stringify(scopeRemaining(value)))).toEqual({ unmet: ["A", "D"], blocked: ["C"] });
    expect(JSON.parse(JSON.stringify(scopeRemaining(null)))).toEqual({ unmet: [], blocked: [] });
  });

  it("nextActionSummary is one line of at most 240 characters and refuses the Steward secret/URL pattern", () => {
    expect(nextActionSummary(record({ action: "  Write\nthe   Stop\tline  " }))).toBe("Write the Stop line");
    const long = nextActionSummary(record({ action: "word ".repeat(80).trim() }));
    expect(long.length).toBe(240);
    expect(long.endsWith("…")).toBe(true);
    expect(/[\r\n]/u.test(long)).toBe(false);
    for (const action of ["Read https://example.invalid/x first", "Rotate with token=abcdefghijklmnop", "set api_key: 0123456789abcdef",
      "PASSWORD = hunter2hunter2"]) {
      expect(nextActionSummary(record({ action }))).toBe(NEXT_ACTION_SUMMARY_REFUSED);
      expect(SECRET_OR_URL.test(action)).toBe(true);
    }
    expect(NEXT_ACTION_SUMMARY_REFUSED.length <= 240 && !SECRET_OR_URL.test(NEXT_ACTION_SUMMARY_REFUSED)).toBe(true);
    expect(nextActionSummary(null)).toBe("");
  });

  it("nextActionSummary withholds a secret or URL that control characters split or hide", () => {
    for (const action of ["token=abcd\u0000efgh", "Rotate api_key=abcd\u0007efgh1 later", "password:\u001bFAKEFAKE then retry",
      "Read ht\u0000tps://example.invalid/x first", "Read https:/\u0007/example.invalid/x first", "secret=FAKE\u2028FAKE1234"]) {
      expect(nextActionSummary(record({ action }))).toBe(NEXT_ACTION_SUMMARY_REFUSED);
      expect(safeNextActionSummary(action)).toBe(NEXT_ACTION_SUMMARY_REFUSED);
      expect(nextActionSummaryAdmitted(action)).toBe(false);
    }
    expect(nextActionSummary(record({ action: "Write\u0000the\u0007Stop line" }))).toBe("Write the Stop line");
    expect(nextActionSummary(record({ action: "Rotate the token=short key" }))).toBe("Rotate the token=short key");
  });

  it("nextActionSummaryAdmitted accepts only an unchanged one-line summary", () => {
    expect(nextActionSummaryAdmitted("Write the Stop line")).toBe(true);
    expect(nextActionSummaryAdmitted(NEXT_ACTION_SUMMARY_REFUSED)).toBe(true);
    for (const summary of ["", " padded ", "two\nlines", "x".repeat(241), 7, null]) expect(nextActionSummaryAdmitted(summary)).toBe(false);
  });
});

describe("linear restatements keep the Scripts boundaries", () => {
  const atRefused = (at: string) => validateNextAction(record({ at })).errors.includes("at");
  const named = (action: string) =>
    !validateNextAction(record({ continuation: "new_packet", action })).errors.includes("rule:new_packet_action_names_packet");

  it("accepts 1 to 9 fractional digits and refuses 0 or 10", () => {
    for (const fraction of ["", ".1", ".123456789"]) expect(atRefused(`2026-11-07T17:00:00${fraction}Z`)).toBe(false);
    for (const fraction of [".", ".1234567890", ".12a", ",1", ".1.2"]) {
      expect(atRefused(`2026-11-07T17:00:00${fraction}Z`)).toBe(true);
    }
  });

  it("refuses impossible dates and out-of-range offsets", () => {
    expect(atRefused("2026-02-29T00:00:00Z")).toBe(true);
    expect(atRefused("2028-02-29T00:00:00+23:59")).toBe(false);
    expect(atRefused("2026-11-07T00:00:00+24:00")).toBe(true);
    expect(atRefused("2026-11-07T00:00:00-00:60")).toBe(true);
    expect(atRefused("2026-11-07T00:00:00.5+01")).toBe(true);
  });

  it("finds a packet id only as a whole token", () => {
    for (const action of ["Admit A-20261107.", "(AB-C2-20261107-R12)", "x_A-20261107_y", `Admit ${"AB-".repeat(60)}20261107`]) {
      expect(named(action)).toBe(true);
    }
    for (const action of ["aA-20261107", "A-20261107-", "-A-20261107", "A--20261107", "A-2026110", "A-20261107-R", "A-20261107x", "20261107-R1"]) {
      expect(named(action)).toBe(false);
    }
  });
});
