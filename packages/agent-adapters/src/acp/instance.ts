import { hashRegularFile, plainSnapshot, sha256OfExecutable } from "./instance-files.js";

export { MAX_HASHED_FILE_BYTES, assertExecutableUnchanged, sha256OfExecutable } from "./instance-files.js";
import { canonicalDigestPrefixed } from "@dzupagent/canonical-json";
import { FORBIDDEN_NAMES, parseEnv, type AcpInstanceEnv } from "./instance-env.js";

export { resolveInstanceEnv, type AcpInstanceEnv } from "./instance-env.js";

/** Schema tag of the agent instance record. */
export const ACP_INSTANCE_SCHEMA = "datazup/acp-agent-instance/v1" as const;

export type AcpBilling = "subscription" | "metered" | "local";
/** Lowest to highest. A role may not exceed the ceiling of the instance it runs on. */
export type AcpRoleCeiling = "interactive" | "reviewer" | "implementer";
export const ACP_ROLE_ORDER: readonly AcpRoleCeiling[] = [
  "interactive",
  "reviewer",
  "implementer",
];

/** A refusal names at most this many problems, and echoes a key name of the record up to this many characters. */
const MAX_ISSUES = 16;
const MAX_KEY_ECHO = 64;
const keyText = (key: string): string => (key.length > MAX_KEY_ECHO ? `${key.slice(0, MAX_KEY_ECHO)}...` : key);

const MIN_INSTANCE_SETUP_TIMEOUT_MS = 1;
const MAX_INSTANCE_SETUP_TIMEOUT_MS = 300_000;


/** A file whose SHA-256 the record binds besides the executable (an interpreter's script, for example). */
export interface AcpBoundFile {
  /** Absolute path, same character set as `executablePath`. */
  readonly path: string;
  /** Lowercase hex SHA-256, checked before every start. */
  readonly sha256: string;
}

/** Limits that change how a run behaves. They are part of the record, so the digest binds them. */
export interface AcpInstanceLimits {
  readonly maxPromptBytes?: number;
  readonly maxFrameBytes?: number;
  readonly maxSessionWireBytes?: number;
  readonly maxTurnTextBytes?: number;
  readonly maxSessionFrames?: number;
}

export interface AcpAgentInstanceRecord {
  readonly schema: typeof ACP_INSTANCE_SCHEMA;
  readonly id: string;
  readonly agent: string;
  readonly version: string;
  /** Absolute path, conservative characters only. No shell, no `npx`. */
  readonly executablePath: string;
  /** Fixed arguments, passed one by one. */
  readonly argv: readonly string[];
  /** Lowercase hex SHA-256 of the executable, checked before every start. */
  readonly binarySha256: string;
  readonly setupTimeoutMs: number;
  readonly billing: AcpBilling;
  /** Required for `metered`, forbidden otherwise. */
  readonly meterRoute?: string;
  readonly egressProfile?: string;
  /** Dedicated home directory of the agent. It becomes `HOME`. */
  readonly agentHome: string;
  readonly roleCeiling: AcpRoleCeiling;
  /** Session mode set right after `session/new`; the run ends before any prompt if the agent does not offer or refuses it. */
  readonly sessionMode?: string;
  /** Config options set after `session/new` (after `sessionMode`): option id to a string or boolean value. At most 16. */
  readonly configOptions?: Readonly<Record<string, string | boolean>>;
  readonly env?: AcpInstanceEnv;
  /**
   * Further files to hash before every start, for an executable that is not one
   * native binary (an interpreter and its script). Part of the digest. At most 32.
   */
  readonly boundFiles?: readonly AcpBoundFile[];
  /** Run limits; each is part of the digest. A limit the record does not name keeps the host's value. */
  readonly limits?: AcpInstanceLimits;
  /** References to the evidence records that justify the ceiling. */
  readonly qualification: readonly string[];
}

export type AcpInstanceParse =
  | { readonly ok: true; readonly record: AcpAgentInstanceRecord }
  | { readonly ok: false; readonly issues: readonly string[] };

const KEYS = new Set([
  "schema",
  "id",
  "agent",
  "version",
  "executablePath",
  "argv",
  "binarySha256",
  "setupTimeoutMs",
  "billing",
  "meterRoute",
  "egressProfile",
  "agentHome",
  "roleCeiling",
  "qualification",
  "sessionMode",
  "configOptions",
  "env",
  "boundFiles",
  "limits",
]);
const MAX_BOUND_FILES = 32;
/** Upper bounds a record may ask for; the lower bound is 1. */
const LIMIT_CEILINGS = {
  maxPromptBytes: 16 * 1024 * 1024,
  maxFrameBytes: 16 * 1024 * 1024,
  maxSessionWireBytes: 256 * 1024 * 1024,
  maxTurnTextBytes: 16 * 1024 * 1024,
  maxSessionFrames: 1_000_000,
} as const;
const MAX_ARGV = 64;
const MAX_ARG_BYTES = 4096;
const MAX_QUALIFICATION = 32;
const MAX_PATH_BYTES = 1024;
/** Letters, digits and `. _ - + @ % = : ,` between slashes. Space, quotes, `$`, backtick, `;`, `|`, `&`, `*`, `?`, `\`, `~`, newline: none. */
const PATH_PATTERN = /^\/[A-Za-z0-9._\-+@%=:,/]*$/u;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const LABEL_PATTERN = /^[\x20-\x7e]{1,128}$/u;
const REF_PATTERN = /^[\x21-\x7e]{1,256}$/u;
const MODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

function pathIssue(field: string, value: unknown): string | undefined {
  if (typeof value !== "string" || value === "")
    return `${field}: must be a non-empty string`;
  if (Buffer.byteLength(value) > MAX_PATH_BYTES) return `${field}: too long`;
  if (!value.startsWith("/")) return `${field}: must be an absolute path`;
  if (!PATH_PATTERN.test(value))
    return `${field}: contains a character outside the allowed set`;
  if (value.split("/").some((part) => part === "." || part === ".."))
    return `${field}: no dot segments`;
  if (value.includes("//")) return `${field}: no empty segments`;
  return undefined;
}


function parseBoundFiles(value: unknown, issues: string[]): AcpBoundFile[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_BOUND_FILES) {
    issues.push(`boundFiles: an array of at most ${MAX_BOUND_FILES} entries`);
    return undefined;
  }
  const out: AcpBoundFile[] = [];
  const seen = new Set<string>();
  value.forEach((entry: unknown, index) => {
    const field = `boundFiles[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      issues.push(`${field}: must be an object`);
      return;
    }
    const raw = entry as Record<string, unknown>;
    for (const key of Object.keys(raw))
      if (key !== "path" && key !== "sha256") issues.push(`${field}.${keyText(key)}: unknown key`);
    const issue = pathIssue(`${field}.path`, raw.path);
    if (issue) issues.push(issue);
    if (typeof raw.sha256 !== "string" || !SHA256_HEX.test(raw.sha256))
      issues.push(`${field}.sha256: 64 lowercase hex characters`);
    if (issue || typeof raw.sha256 !== "string" || !SHA256_HEX.test(raw.sha256)) return;
    if (seen.has(raw.path as string)) issues.push(`${field}.path: duplicate path`);
    seen.add(raw.path as string);
    out.push({ path: raw.path as string, sha256: raw.sha256 });
  });
  return out;
}

const CONFIG_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const CONFIG_VALUE = /^[\x20-\x7e]{1,256}$/u;
const MAX_CONFIG_OPTIONS = 16;

function parseConfigOptions(value: unknown, issues: string[]): Record<string, string | boolean> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    issues.push("configOptions: must be an object");
    return undefined;
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_CONFIG_OPTIONS) {
    issues.push(`configOptions: at most ${MAX_CONFIG_OPTIONS} entries`);
    return undefined;
  }
  const out: Record<string, string | boolean> = {};
  for (const [id, entry] of entries) {
    if (!CONFIG_ID.test(id) || FORBIDDEN_NAMES.has(id)) issues.push("configOptions: an option id of letters, digits and . _ : -");
    else if (typeof entry === "boolean" || (typeof entry === "string" && CONFIG_VALUE.test(entry))) out[id] = entry;
    else issues.push(`configOptions.${id}: a printable string or a boolean`);
  }
  return out;
}

function parseLimits(value: unknown, issues: string[]): AcpInstanceLimits | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    issues.push("limits: must be an object");
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const [key, entry] of Object.entries(raw)) {
    const ceiling = Object.hasOwn(LIMIT_CEILINGS, key) ? (LIMIT_CEILINGS as Record<string, number>)[key] : undefined;
    if (ceiling === undefined) issues.push(`limits.${keyText(key)}: unknown key`);
    else if (!Number.isSafeInteger(entry) || (entry as number) < 1 || (entry as number) > ceiling)
      issues.push(`limits.${key}: an integer from 1 to ${ceiling}`);
    else out[key] = entry as number;
  }
  return out;
}

/** Strict parse of untrusted input. Never throws; issues name fields, never echo values. */
export function parseAcpInstanceRecord(value: unknown): AcpInstanceParse {
  // The input is read exactly once, here, into plain data; the validation below and the record that is built work on
  // the snapshot only, so what was validated is what is returned (an object whose getters change between two reads
  // gets one answer).
  let snapshot: unknown;
  try {
    snapshot = plainSnapshot(value);
  } catch {
    return { ok: false, issues: ["record: not plain data of bounded depth and size"] };
  }
  if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) {
    return { ok: false, issues: ["record: must be an object"] };
  }
  const raw = snapshot as Record<string, unknown>;
  const issues: string[] = [];
  for (const key of Object.keys(raw))
    if (!KEYS.has(key)) issues.push(`${keyText(key)}: unknown key`);

  if (raw.schema !== ACP_INSTANCE_SCHEMA)
    issues.push("schema: must be datazup/acp-agent-instance/v1");
  if (typeof raw.id !== "string" || !NAME_PATTERN.test(raw.id))
    issues.push("id: letters, digits, . _ - only, up to 128");
  if (typeof raw.agent !== "string" || !LABEL_PATTERN.test(raw.agent))
    issues.push("agent: printable text, 1 to 128 characters");
  if (typeof raw.version !== "string" || !LABEL_PATTERN.test(raw.version))
    issues.push("version: printable text, 1 to 128 characters");
  const exe = pathIssue("executablePath", raw.executablePath);
  if (exe) issues.push(exe);
  const home = pathIssue("agentHome", raw.agentHome);
  if (home) issues.push(home);

  if (!Array.isArray(raw.argv) || raw.argv.length > MAX_ARGV)
    issues.push(`argv: an array of at most ${MAX_ARGV} strings`);
  else if (
    !raw.argv.every(
      (arg) =>
        typeof arg === "string" &&
        !arg.includes("\0") &&
        Buffer.byteLength(arg) <= MAX_ARG_BYTES,
    )
  ) {
    issues.push("argv: strings without NUL, each at most 4096 bytes");
  }
  if (
    typeof raw.binarySha256 !== "string" ||
    !SHA256_HEX.test(raw.binarySha256)
  )
    issues.push("binarySha256: 64 lowercase hex characters");
  if (
    typeof raw.setupTimeoutMs !== "number" ||
    !Number.isSafeInteger(raw.setupTimeoutMs) ||
    raw.setupTimeoutMs < MIN_INSTANCE_SETUP_TIMEOUT_MS ||
    raw.setupTimeoutMs > MAX_INSTANCE_SETUP_TIMEOUT_MS
  )
    issues.push(
      `setupTimeoutMs: an integer from ${MIN_INSTANCE_SETUP_TIMEOUT_MS} to ${MAX_INSTANCE_SETUP_TIMEOUT_MS}`,
    );

  if (
    raw.billing !== "subscription" &&
    raw.billing !== "metered" &&
    raw.billing !== "local"
  ) {
    issues.push("billing: subscription, metered or local");
  }
  if (
    raw.meterRoute !== undefined &&
    (typeof raw.meterRoute !== "string" || !NAME_PATTERN.test(raw.meterRoute))
  ) {
    issues.push("meterRoute: a profile name");
  }
  if (raw.billing === "metered" && raw.meterRoute === undefined)
    issues.push("meterRoute: required when billing is metered");
  if (raw.billing !== "metered" && raw.meterRoute !== undefined)
    issues.push("meterRoute: only for billing metered");
  if (
    raw.egressProfile !== undefined &&
    (typeof raw.egressProfile !== "string" ||
      !NAME_PATTERN.test(raw.egressProfile))
  ) {
    issues.push("egressProfile: a profile name");
  }
  if (!ACP_ROLE_ORDER.includes(raw.roleCeiling as AcpRoleCeiling))
    issues.push("roleCeiling: interactive, reviewer or implementer");
  if (
    !Array.isArray(raw.qualification) ||
    raw.qualification.length > MAX_QUALIFICATION ||
    !raw.qualification.every(
      (ref) => typeof ref === "string" && REF_PATTERN.test(ref),
    )
  )
    issues.push(
      `qualification: an array of at most ${MAX_QUALIFICATION} references, no spaces`,
    );

  if (
    raw.sessionMode !== undefined &&
    (typeof raw.sessionMode !== "string" || !MODE_PATTERN.test(raw.sessionMode))
  ) {
    issues.push("sessionMode: a mode id of letters, digits and . _ : -");
  }
  const configOptions =
    raw.configOptions === undefined ? undefined : parseConfigOptions(raw.configOptions, issues);
  const env = raw.env === undefined ? undefined : parseEnv(raw.env, issues);
  const boundFiles =
    raw.boundFiles === undefined ? undefined : parseBoundFiles(raw.boundFiles, issues);
  const limits = raw.limits === undefined ? undefined : parseLimits(raw.limits, issues);

  if (issues.length > 0) return { ok: false, issues: issues.slice(0, MAX_ISSUES) };
  const record: AcpAgentInstanceRecord = {
    schema: ACP_INSTANCE_SCHEMA,
    id: raw.id as string,
    agent: raw.agent as string,
    version: raw.version as string,
    executablePath: raw.executablePath as string,
    argv: [...(raw.argv as string[])],
    binarySha256: raw.binarySha256 as string,
    setupTimeoutMs: raw.setupTimeoutMs as number,
    billing: raw.billing as AcpBilling,
    ...(raw.meterRoute === undefined
      ? {}
      : { meterRoute: raw.meterRoute as string }),
    ...(raw.egressProfile === undefined
      ? {}
      : { egressProfile: raw.egressProfile as string }),
    agentHome: raw.agentHome as string,
    roleCeiling: raw.roleCeiling as AcpRoleCeiling,
    qualification: [...(raw.qualification as string[])],
    ...(raw.sessionMode === undefined ? {} : { sessionMode: raw.sessionMode as string }),
    ...(configOptions === undefined ? {} : { configOptions }),
    ...(env === undefined ? {} : { env }),
    ...(boundFiles === undefined ? {} : { boundFiles }),
    ...(limits === undefined ? {} : { limits }),
  };
  return { ok: true, record };
}

/** `sha256:` plus the hex digest of the canonical form of the record. */
export function acpInstanceDigest(record: AcpAgentInstanceRecord): string {
  return canonicalDigestPrefixed(record, "adapter-digest-v1");
}

/** Accepts `sha256:<hex>` or bare hex, in either case; returns the prefixed lowercase form. */
export function normalizeSha256(text: string): string | undefined {
  const hex = text.startsWith("sha256:") ? text.slice(7) : text;
  return /^[0-9a-fA-F]{64}$/u.test(hex)
    ? `sha256:${hex.toLowerCase()}`
    : undefined;
}

export type AcpRefusalReason =
  | "record_invalid"
  | "digest_mismatch"
  | "binary_mismatch"
  | "binary_unreadable"
  | "bound_file_mismatch"
  | "bound_file_unreadable"
  | "launcher_refused"
  | "role_exceeds_ceiling"
  | "role_unsupported";

/** An execution refused before any process was started. The message names no path and no digest. */
export class AcpInstanceRefusal extends Error {
  constructor(
    readonly reason: AcpRefusalReason,
    readonly issues: readonly string[] = [],
  ) {
    super(`ACP instance refused before start: ${reason}`);
    this.name = "AcpInstanceRefusal";
  }
}

export function roleWithinCeiling(
  role: AcpRoleCeiling,
  ceiling: AcpRoleCeiling,
): boolean {
  return ACP_ROLE_ORDER.indexOf(role) <= ACP_ROLE_ORDER.indexOf(ceiling);
}

export interface AcpInstanceRequest {
  /** The record, untrusted: a parsed file or a caller's object. */
  readonly record: unknown;
  /** The digest the caller (a lane plan, an assignment) bound. Required: no digest, no start. */
  readonly expectedDigest: string;
  /** The role this execution takes. */
  readonly role: AcpRoleCeiling;
  /** Ends the hashing of the bound files and of the executable (a cancelled or timed-out caller). */
  readonly signal?: AbortSignal | undefined;
}

export interface AcpVerifiedInstance {
  readonly record: AcpAgentInstanceRecord;
  /** Where `executablePath` resolved when its digest was checked; the start refuses if it resolves elsewhere. */
  readonly executableRealPath: string;
  readonly digest: string;
  readonly role: AcpRoleCeiling;
}

/**
 * Every check that must hold before a process is spawned, in order: the record
 * parses, its digest equals the caller's, the role is within the ceiling, the
 * files in `boundFiles` hash to their digests and, last, the executable's
 * SHA-256 equals `binarySha256`. The result names where the executable
 * resolved (`executableRealPath`); the start compares it again with
 * `assertExecutableUnchanged`. The check does not make the start atomic with
 * the read, so the executable's directory must be writable by no one but its
 * owner. What the executable loads and is
 * not listed there (a module tree, a data file) stays unbound.
 */
export async function verifyAcpInstance(
  request: AcpInstanceRequest,
): Promise<AcpVerifiedInstance> {
  // The host's request is read once, here; the checks, the awaits below and the result use these values only.
  const { record: hostRecord, expectedDigest: hostDigest, role, signal } = request;
  const parsed = parseAcpInstanceRecord(hostRecord);
  if (!parsed.ok) throw new AcpInstanceRefusal("record_invalid", parsed.issues);
  const digest = acpInstanceDigest(parsed.record);
  const expected = typeof hostDigest === "string" ? normalizeSha256(hostDigest) : undefined;
  if (expected === undefined || expected !== digest)
    throw new AcpInstanceRefusal("digest_mismatch");
  if (!ACP_ROLE_ORDER.includes(role) || !roleWithinCeiling(role, parsed.record.roleCeiling)) {
    throw new AcpInstanceRefusal("role_exceeds_ceiling");
  }
  // Every bound file is hashed before the start; one difference refuses the whole run. The executable is
  // hashed last, so the time between its hash and the start does not include the bound files (S10).
  for (const bound of parsed.record.boundFiles ?? []) {
    let hash: string;
    try {
      hash = await sha256OfExecutable(bound.path, signal);
    } catch {
      throw new AcpInstanceRefusal("bound_file_unreadable");
    }
    if (hash !== bound.sha256) throw new AcpInstanceRefusal("bound_file_mismatch");
  }
  const executable = await hashRegularFile(parsed.record.executablePath, signal);
  if (executable.hash !== parsed.record.binarySha256)
    throw new AcpInstanceRefusal("binary_mismatch");
  return { record: parsed.record, executableRealPath: executable.real, digest, role };
}
