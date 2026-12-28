/** Environment part of the agent instance record: parsing, credential-name refusal and resolution. */

/**
 * The agent an execution may run: data, not code. The record is read from the
 * principal's runtime root; its digest binds a lane or an assignment.
 */
export interface AcpInstanceEnv {
  /** Literal settings for the agent. Plain values only: a name that looks like a credential carrier is refused. */
  readonly set?: Readonly<Record<string, string>>;
  /** Names read from the launching environment and passed on when present. Credential-looking names are refused. */
  readonly passThrough?: readonly string[];
}

/** Names that would be dropped or shadowed when used as a plain object key. */
export const FORBIDDEN_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const MAX_ENV_ENTRIES = 64;
const MAX_ENV_VALUE_BYTES = 16 * 1024;
/** Names that carry a credential: SECRET, TOKEN, PASSWORD, COOKIE, CREDENTIAL anywhere; KEY as a word or a suffix (`GOOSE_DISABLE_KEYRING` is a setting, not a key). */
const CREDENTIAL_NAME =
  /SECRET|TOKEN|PASSW(OR)?D|COOKIE|CREDENTIAL|(^|_)KEYS?(_|$)|[A-Z0-9]KEY$/iu;
/** Whole segments (split at `_`) that mark a credential carrier. `PATH` is not `PAT`. */
const CREDENTIAL_SEGMENTS = new Set([
  "AUTH",
  "AUTHORIZATION",
  "BEARER",
  "PASSPHRASE",
  "PAT",
  "DSN",
  "KEYFILE",
]);
/** Names the launcher or the dynamic loader own. */
const RESERVED_ENV_NAME = /^(HOME|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*)$/u;

function envNameIssue(field: string, name: string): string | undefined {
  if (!ENV_NAME.test(name) || FORBIDDEN_NAMES.has(name)) return `${field}: not an environment variable name`;
  if (RESERVED_ENV_NAME.test(name))
    return `${field}: ${name} is set by the launcher or the loader, not by a record`;
  if (
    CREDENTIAL_NAME.test(name) ||
    name.toUpperCase().split("_").some((segment) => CREDENTIAL_SEGMENTS.has(segment))
  )
    return `${field}: ${name} looks like a credential carrier; secrets never go into a record`;
  return undefined;
}

export function parseEnv(value: unknown, issues: string[]): AcpInstanceEnv | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    issues.push("env: must be an object");
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw))
    if (key !== "set" && key !== "passThrough") issues.push(`env.${key.length > 64 ? `${key.slice(0, 64)}...` : key}: unknown key`);
  let set: Record<string, string> | undefined;
  if (raw.set !== undefined) {
    if (
      typeof raw.set !== "object" ||
      raw.set === null ||
      Array.isArray(raw.set) ||
      Object.keys(raw.set).length > MAX_ENV_ENTRIES
    ) {
      issues.push(`env.set: an object of at most ${MAX_ENV_ENTRIES} entries`);
    } else {
      set = {};
      for (const [name, entry] of Object.entries(raw.set)) {
        const issue = envNameIssue("env.set", name);
        if (issue) issues.push(issue);
        else if (
          typeof entry !== "string" ||
          entry.includes("\0") ||
          Buffer.byteLength(entry) > MAX_ENV_VALUE_BYTES
        ) {
          issues.push(`env.set.${name}: a string without NUL, at most 16 KiB`);
        } else set[name] = entry;
      }
    }
  }
  let passThrough: string[] | undefined;
  if (raw.passThrough !== undefined) {
    if (!Array.isArray(raw.passThrough) || raw.passThrough.length > MAX_ENV_ENTRIES) {
      issues.push(`env.passThrough: an array of at most ${MAX_ENV_ENTRIES} names`);
    } else {
      passThrough = [];
      for (const name of raw.passThrough) {
        const issue =
          typeof name === "string"
            ? envNameIssue("env.passThrough", name)
            : "env.passThrough: names are strings";
        if (issue) issues.push(issue);
        else passThrough.push(name as string);
      }
      if (new Set(passThrough).size !== passThrough.length)
        issues.push("env.passThrough: duplicate name");
    }
  }
  if (set !== undefined && passThrough !== undefined && passThrough.some((name) => Object.hasOwn(set, name))) {
    issues.push("env: a name may be in set or in passThrough, not both");
  }
  return {
    ...(set === undefined ? {} : { set }),
    ...(passThrough === undefined ? {} : { passThrough }),
  };
}

/** The environment entries a record asks for: `passThrough` names present in `parentEnv`, then literal `set` values. */
export function resolveInstanceEnv(
  record: { readonly env?: AcpInstanceEnv | undefined },
  parentEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of record.env?.passThrough ?? []) {
    const value = parentEnv[name];
    if (typeof value === "string") out[name] = value;
  }
  return { ...out, ...record.env?.set };
}
