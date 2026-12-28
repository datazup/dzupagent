import { AcpError } from "./errors.js";
import { FORBIDDEN_NAMES } from "./instance-env.js";
import { snapshotLimits, type AcpLauncher, type AcpLimits, type AcpSessionSpec } from "./launcher.js";
import type { AcpConfigOptions } from "./session-mode.js";
import type { AcpRole } from "./session.js";

export interface AcpSessionOptions {
  role?: AcpRole | undefined;
  setupTimeoutMs?: number | undefined;
  promptTimeoutMs?: number | undefined;
  cancellationGraceMs?: number | undefined;
  /** Idle time after which a live session closes. */
  sessionTtlMs?: number | undefined;
  /** How long an `interactive` permission request waits for a person. */
  permissionTimeoutMs?: number | undefined;
  limits?: Partial<AcpLimits> | undefined;
  /** Mode id set right after `session/new`; set-up fails with `ACP_MODE_UNAVAILABLE` when the agent does not offer or refuses it. */
  sessionMode?: string | undefined;
  configOptions?: AcpConfigOptions | undefined;
  /** Cancels set-up and closes the process on shutdown or revocation. */
  signal?: AbortSignal | undefined;
  /** Cancels set-up only; once the session is open this signal has no effect on it. */
  setupSignal?: AbortSignal | undefined;
}

/**
 * Everything `open` takes from the host (the spec and the options), read once into own data properties before the
 * first cancellation check. After that point no code of the session reads the host objects again. The launcher's
 * `start` is a callback: it is called once, and the signals are looked at again right before and right after it.
 */
export interface SessionSnapshot {
  readonly launcher: AcpLauncher;
  readonly start: AcpLauncher["start"];
  readonly executablePath: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly sessionId: string;
  readonly role: AcpRole | undefined;
  readonly setupTimeoutMs: number | undefined;
  readonly promptTimeoutMs: number | undefined;
  readonly cancellationGraceMs: number | undefined;
  readonly sessionTtlMs: number | undefined;
  readonly permissionTimeoutMs: number | undefined;
  readonly limits: Partial<AcpLimits> | undefined;
  readonly sessionMode: string | undefined;
  readonly configOptions: AcpConfigOptions | undefined;
  readonly signal: AbortSignal | undefined;
  readonly setupSignal: AbortSignal | undefined;
}

/** A copy of the option map into an object with no prototype (an id such as `__proto__` stays an ordinary key); refuses what is not a string or a boolean. */
function snapshotConfig(options: AcpConfigOptions | undefined | null): AcpConfigOptions | undefined {
  if (options === undefined || options === null) return undefined;
  if (typeof options !== "object" || Array.isArray(options)) throw new AcpError("ACP_OPTION_INVALID");
  const copy: Record<string, string | boolean> = Object.create(null) as Record<string, string | boolean>;
  const entries = Object.entries(options);
  if (entries.length > 16) throw new AcpError("ACP_OPTION_INVALID");
  for (const [id, value] of entries) {
    if (FORBIDDEN_NAMES.has(id) || (typeof value !== "string" && typeof value !== "boolean")) throw new AcpError("ACP_OPTION_INVALID");
    copy[id] = value;
  }
  return copy;
}

export function snapshotSession(spec: AcpSessionSpec, options: AcpSessionOptions): SessionSnapshot {
  const launcher = spec.launcher;
  const argv = spec.argv;
  const sessionMode = options.sessionMode;
  if (sessionMode !== undefined && typeof sessionMode !== "string") throw new AcpError("ACP_OPTION_INVALID");
  const configOptions = snapshotConfig(options.configOptions);
  return {
    launcher,
    start: launcher?.start,
    executablePath: spec.executablePath,
    argv: Array.isArray(argv) ? [...argv] : argv,
    cwd: spec.cwd,
    sessionId: spec.sessionId,
    role: options.role,
    setupTimeoutMs: options.setupTimeoutMs,
    promptTimeoutMs: options.promptTimeoutMs,
    cancellationGraceMs: options.cancellationGraceMs,
    sessionTtlMs: options.sessionTtlMs,
    permissionTimeoutMs: options.permissionTimeoutMs,
    limits: snapshotLimits(options.limits),
    sessionMode,
    configOptions,
    signal: options.signal,
    setupSignal: options.setupSignal,
  };
}

/** Thrown by the constructor when it fails after the process started: the child is already released, `reaped` is the bounded wait for its close. */
export class ConstructionFailure {
  constructor(
    readonly original: unknown,
    readonly reaped: Promise<void>,
  ) {}
}
