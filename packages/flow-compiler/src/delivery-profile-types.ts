/**
 * Types of the opt-in delivery profile, `datazup/delivery-profile/v1`
 * (DSL-02-DELIVERY-USER1-20261228-R1).
 *
 * A delivery profile is one plain-data document: a goal, its repositories and
 * its packets. `createFlowCompiler(opts).compileDelivery(input)` checks it and
 * returns two normalized documents:
 *
 *   - `definition`: the normal form of the frozen contract
 *     `datazup/delivery-definition/v1` (interface v1, Scripts
 *     `workspace/delivery-dsl/contract.mjs`), byte for byte what its
 *     `normalize` and `digest` give. Nothing of this file is added to it.
 *   - `companion`: `datazup/delivery-companion/v1`, the typed fields the
 *     contract leaves outside on purpose (role, guards, retry, admission
 *     reference, review), keyed by the definition digest and the step id.
 *
 * Nothing here changes `compile`, `compileDocument`, `compileDsl` or the
 * DzupFlow language, and a flow document is never read as a profile.
 */

/** The only schema string a profile carries. */
export type DeliveryProfileSchema = "datazup/delivery-profile/v1";

/** An evidence kind of the contract. */
export type DeliveryEvidenceKind = "commit" | "receipt" | "review";

/** `commit`: 40 lowercase hex; `receipt`, `review`: a portable path or an id. */
export interface DeliveryEvidence {
  kind: DeliveryEvidenceKind;
  ref: string;
}

/** A condition that must hold before a packet starts. */
export type DeliveryGuard =
  /** Not before this UTC instant, `YYYY-MM-DDTHH:MM:SSZ`, a real date. */
  | { kind: "not_before"; at: string }
  /** An operator approval, named by an id. */
  | { kind: "operator_approval"; ref: string }
  /** Another packet of the same profile has evidence of this kind. */
  | { kind: "packet_evidence"; packet: string; evidence: DeliveryEvidenceKind };

/** Retry of known transient failures only. */
export interface DeliveryRetry {
  /** Integer 1 to 4, the first attempt included. */
  maxAttempts: number;
  /** Exactly `["transient"]` in v1. */
  on: ["transient"];
}

/** The admission a packet runs under: a portable relative path and its digest. */
export interface DeliveryAdmissionRef {
  path: string;
  /** 64 lowercase hex. */
  sha256: string;
}

/** The independent review of a packet; its role differs from the packet's role. */
export interface DeliveryReview {
  role: string;
  /** Integer 1 to 3. */
  maxRounds: number;
}

/**
 * One packet. The contract's step fields keep their names and rules; `role`,
 * `guards`, `retry`, `admission` and `review` are the typed fields of this
 * profile. Unordered lists are sorted in the output; `checks` keeps its order.
 */
export interface DeliveryProfilePacket {
  id: string;
  title?: string;
  owner: string;
  repository: string;
  paths: string[];
  dependsOn?: string[];
  state: "planned" | "landed";
  evidence?: DeliveryEvidence[];
  /** A runtime profile key of the wave envelope (for example `impl_opus`). */
  profile?: string;
  checks?: string[];
  /** The implementer role, resolved by the compiler's `profileRegistry`. */
  role?: string;
  guards?: DeliveryGuard[];
  retry?: DeliveryRetry;
  admission?: DeliveryAdmissionRef;
  review?: DeliveryReview;
}

/** The input document. */
export interface DeliveryProfileDocument {
  schema: DeliveryProfileSchema;
  goal: { id: string; title?: string };
  repositories: { id: string }[];
  packets: DeliveryProfilePacket[];
}

/** A step of the normal form of `datazup/delivery-definition/v1`. */
export interface DeliveryDefinitionStep {
  id: string;
  title?: string;
  owner: string;
  repository: string;
  paths: string[];
  state: "planned" | "landed";
  dependsOn: string[];
  evidence: DeliveryEvidence[];
  profile?: string;
  checks: string[];
}

/** The normal form of the frozen contract, `datazup/delivery-definition/v1`. */
export interface DeliveryDefinition {
  schema: "datazup/delivery-definition/v1";
  id: string;
  title?: string;
  repositories: { id: string }[];
  steps: DeliveryDefinitionStep[];
}

/** A companion step: only packets with a typed field, guards always present. */
export interface DeliveryCompanionStep {
  id: string;
  role?: string;
  /** Sorted by canonical JSON; empty when the packet has none. */
  guards: DeliveryGuard[];
  retry?: DeliveryRetry;
  admission?: DeliveryAdmissionRef;
  review?: DeliveryReview;
}

/** What the contract leaves outside, keyed by the definition digest. */
export interface DeliveryCompanion {
  schema: "datazup/delivery-companion/v1";
  definitionDigest: string;
  /** Sorted by id. */
  steps: DeliveryCompanionStep[];
}

/**
 * The codes of the contract keep their meaning for its fields and for the same
 * structure in the new fields; the `DP_*` codes belong to this profile.
 */
export type DeliveryDiagnosticCode =
  | "DD_INPUT_NOT_OBJECT"
  | "DD_FIELD_UNKNOWN"
  | "DD_FIELD_REQUIRED"
  | "DD_FIELD_TYPE"
  | "DD_TEXT_INVALID"
  | "DD_ID_INVALID"
  | "DD_ID_DUPLICATE"
  | "DD_LIST_DUPLICATE"
  | "DD_PATH_INVALID"
  | "DD_REPOSITORY_UNKNOWN"
  | "DD_DEPENDENCY_MISSING"
  | "DD_CYCLE"
  | "DD_STATE_INVALID"
  | "DD_EVIDENCE_INVALID"
  | "DD_LANDED_EVIDENCE_MISSING"
  | "DD_EVIDENCE_UNEXPECTED"
  | "DD_LANDED_DEPENDENCY_OPEN"
  | "DP_SCHEMA_UNKNOWN"
  | "DP_SCHEMA_INCOMPATIBLE"
  | "DP_CAPABILITY_UNSUPPORTED"
  | "DP_REFERENCE_UNRESOLVED"
  | "DP_REVIEW_ROLE_SAME"
  | "DP_VALUE_INVALID";

/**
 * `path` is an RFC 6901 pointer into the input as given (`""` is the root).
 * Only `code`, `path` and `severity` are stable; `message` is English text.
 */
export interface DeliveryProfileDiagnostic {
  severity: "error" | "warning";
  code: DeliveryDiagnosticCode;
  path: string;
  message: string;
}

export interface DeliveryProfileSuccess {
  ok: true;
  definition: DeliveryDefinition;
  /** `sha256:` + hex SHA-256 of the canonical JSON of `definition` and `\n`. */
  definitionDigest: string;
  companion: DeliveryCompanion;
  /** Same rule as `definitionDigest`, over `companion`. */
  companionDigest: string;
  /** Sorted by path, code, message; no error. */
  diagnostics: DeliveryProfileDiagnostic[];
}

export interface DeliveryProfileFailure {
  ok: false;
  /** Sorted by path, code, message; at least one error. */
  diagnostics: DeliveryProfileDiagnostic[];
}

export type DeliveryProfileResult = DeliveryProfileSuccess | DeliveryProfileFailure;

/** What `createFlowCompiler` adds to `FlowCompiler`. */
export interface DeliveryProfileCompiler {
  /**
   * Check one `datazup/delivery-profile/v1` document. Synchronous, reads the
   * input once through a plain-data boundary, never runs code of the input and
   * never throws. Each distinct role is asked once through the compiler's
   * `profileRegistry.resolveRole`. A resolved answer (provider, model) never
   * reaches the output; the message of an unresolved role carries the
   * resolver's message, which may hold the registry's own text: do not store
   * or show it as data.
   */
  compileDelivery(input: unknown): DeliveryProfileResult;
}

/** A field table: field name → required. */
export type DeliveryFieldTable = Readonly<Record<string, boolean>>;

/**
 * The interfaces above as data, read by the plain-data boundary and the checks
 * of `delivery-profile.ts`; the contract's tables with goal and packets. The
 * boundary reads a guard's `kind` first (`guard`), then only the fields of that
 * kind's table in `DELIVERY_GUARD_KINDS`; a field of another kind is not entered.
 */
export const DELIVERY_PROFILE_FIELDS = {
  root: { schema: true, goal: true, repositories: true, packets: true },
  goal: { id: true, title: false },
  repository: { id: true },
  packet: {
    id: true, title: false, owner: true, repository: true, paths: true, dependsOn: false, state: true,
    evidence: false, profile: false, checks: false,
    role: false, guards: false, retry: false, admission: false, review: false,
  },
  evidence: { kind: true, ref: true },
  guard: { kind: true },
  retry: { maxAttempts: true, on: true },
  admission: { path: true, sha256: true },
  review: { role: true, maxRounds: true },
} as const satisfies Readonly<Record<string, DeliveryFieldTable>>;

/** The fields of each guard kind; a kind not listed is DP_CAPABILITY_UNSUPPORTED. */
export const DELIVERY_GUARD_KINDS: Readonly<Record<string, DeliveryFieldTable>> = {
  not_before: { kind: true, at: true },
  operator_approval: { kind: true, ref: true },
  packet_evidence: { kind: true, packet: true, evidence: true },
};
