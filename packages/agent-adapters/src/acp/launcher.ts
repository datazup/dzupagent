import { isWellFormedUpdate } from "./update-check.js";
import { isWellFormedRequest } from "./permission-broker.js";
import { spawn } from 'node:child_process'
import { AcpError } from './errors.js'
import { AcpInstanceRefusal } from './instance.js'
import { FORBIDDEN_NAMES } from './instance-env.js'
import type { Readable, Writable } from 'node:stream'

/** What the session asks a launcher to start. The session never builds a command line. */
export interface AcpLaunchRequest {
  /** Absolute path of the agent executable. */
  readonly executablePath: string
  /** Fixed arguments. They are passed one by one; no shell reads them. */
  readonly argv: readonly string[]
  /** Working directory of the process, when the launcher honours one. */
  readonly cwd?: string | undefined
  /** Dedicated home directory of the agent; the plain launcher sets `HOME` to it. */
  readonly agentHome?: string | undefined
  /** Entries the instance record asks for (literal settings and resolved pass-through names). */
  readonly env?: Readonly<Record<string, string>> | undefined
}

/** The part of a started agent process that the session uses. */
export interface AcpProcess {
  readonly stdin: Writable
  readonly stdout: Readable
  /** Present when standard error is piped (a `StderrTail` was given). */
  readonly stderr?: Readable | null
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  kill(signal?: NodeJS.Signals): boolean
  once(event: 'close' | 'exit', listener: () => void): unknown
  on(event: 'error', listener: () => void): unknown
}

/**
 * The port between the session and the start of an agent process.
 *
 * The adapter has no default launcher: the host decides how and where an agent
 * runs (for example inside a contained lane) and passes the launcher in.
 */
export interface AcpLauncher {
  start(request: AcpLaunchRequest): AcpProcess
}


/** Bytes of the agent's standard error that a `StderrTail` keeps. */
export const STDERR_TAIL_BYTES = 8 * 1024

/** The last `STDERR_TAIL_BYTES` bytes of what an agent wrote to standard error, in memory only. */
export class StderrTail {
  #bytes: Buffer = Buffer.alloc(0)

  push(chunk: Uint8Array): void {
    const joined = Buffer.concat([this.#bytes, chunk])
    this.#bytes = joined.length > STDERR_TAIL_BYTES ? joined.subarray(joined.length - STDERR_TAIL_BYTES) : joined
  }

  get size(): number {
    return this.#bytes.length
  }

  /** A copy of the kept bytes. */
  bytes(): Buffer {
    return Buffer.from(this.#bytes)
  }
}

/** Why the plain launcher refuses to start an agent when the host Node runs with the permission model. */
export const PERMISSION_MODEL_REASON =
  'the host Node runs with the permission model; Node would add NODE_OPTIONS to the agent, which the instance record does not grant'

export interface PlainLauncherOptions {
  /** When given, the agent's standard error is read into it (last 8 KiB); otherwise it is discarded. */
  readonly stderrTail?: StderrTail | undefined
}

/**
 * Builds the child environment: exactly the record's entries (`env.set` and the
 * named `env.passThrough` values the caller resolved) and `HOME` from the
 * instance's `agentHome`. Nothing else: not the host, not the parent
 * environment, not even `PATH`, `LANG`, `LC_ALL` or `TMPDIR`. A record that
 * needs one sets it, so the digest binds it.
 */
export function buildPlainLauncherEnv(
  request: Pick<AcpLaunchRequest, 'agentHome' | 'env'>,
): Record<string, string | undefined> {
  // Each field of the (host-supplied) request is read once.
  const { agentHome, env: requested } = request
  const env: Record<string, string | undefined> = {}
  // Not `Object.assign`: a name such as `__proto__` would be a prototype assignment, not an entry.
  for (const [name, value] of Object.entries(requested ?? {})) {
    if (!FORBIDDEN_NAMES.has(name)) env[name] = value
  }
  if (agentHome !== undefined) env['HOME'] = agentHome
  // Node copies these parent variables into a child unless the env object has its own key of that name
  // (`NODE_V8_COVERAGE` always propagates). An own key set to undefined keeps the parent value out.
  for (const name of PARENT_PROPAGATED_BY_NODE) {
    if (!Object.prototype.hasOwnProperty.call(env, name)) env[name] = undefined
  }
  return env
}

/**
 * Variables that Node's `spawn` takes from the parent environment on its own. Checked by experiment on Node 24:
 * `NODE_V8_COVERAGE` is kept out by an own undefined key. `NODE_OPTIONS` under a parent started with
 * `--permission` is added by Node regardless of the env object; no key here can stop it (see the README).
 */
const PARENT_PROPAGATED_BY_NODE: readonly string[] = ['NODE_V8_COVERAGE']

/** One read of every field of a launch request into a plain object (own data properties only). */
export function snapshotLaunchRequest(request: AcpLaunchRequest): AcpLaunchRequest {
  const { executablePath, argv, cwd, agentHome, env } = request
  return {
    executablePath,
    argv: [...argv],
    cwd,
    agentHome,
    env: env === undefined ? undefined : { ...env },
  }
}

/**
 * Plain launcher: starts the executable with the given arguments, no shell,
 * an environment of exactly the record's entries (see `buildPlainLauncherEnv`),
 * standard error discarded or kept in a bounded tail. It brings no containment.
 * It is for tests and for a host that contains the whole program itself.
 */
export function createPlainAcpLauncher(options: PlainLauncherOptions = {}): AcpLauncher {
  const tail = options.stderrTail
  return {
    start: host => {
      // Every field of the request is read once, here; nothing below reads the caller's object again.
      const request = snapshotLaunchRequest(host)
      // Under Node's permission model Node adds `NODE_OPTIONS` (the host's permission flags) to every child,
      // whatever the env object says. The record does not grant that entry, so nothing is started.
      if ((process as { permission?: unknown }).permission !== undefined) {
        throw new AcpInstanceRefusal('launcher_refused', [PERMISSION_MODEL_REASON])
      }
      const child = spawn(request.executablePath, [...request.argv], {
        shell: false,
        env: buildPlainLauncherEnv(request),
        stdio: ['pipe', 'pipe', tail === undefined ? 'ignore' : 'pipe'],
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      })
      // Our own spawn, not a host-returned child: the one pipe this file listens on.
      const stderr = child.stderr
      if (tail !== undefined && stderr) {
        stderr.on('data', (chunk: Buffer) => tail.push(chunk))
        stderr.on('error', () => undefined)
      }
      // stdin and stdout are piped, so they are never null here.
      return child as unknown as AcpProcess
    },
  }
}

const LINE_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Checks that every complete line of the agent's output is one JSON object. */
export class FrameChecker {
  readonly #limit: number;
  #partial: Buffer[] = [];
  #partialBytes = 0;
  #overflow = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  /**
   * False when a complete line is not UTF-8 (decoded without repair), not a JSON object, or is a response frame (no
   * `method`) whose `id` is neither a number nor null: this client only ever sends numeric request ids, and the SDK
   * prints the id of a response it does not know to the console as it came. ONE rule for a line over the limit: its
   * length is the bytes already buffered plus the segment before the newline, whatever the chunk boundaries; such a line
   * is not checked here (the SDK's frame limit refuses it with ACP_OUTPUT_LIMIT), terminated or as the tail.
   */
  accept(chunk: Uint8Array): boolean {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 10) continue;
      const segment = chunk.subarray(start, i);
      const tooLong = this.#overflow || this.#partialBytes + segment.length > this.#limit;
      const line = tooLong ? undefined : Buffer.concat([...this.#partial, segment]);
      this.#partial = [];
      this.#partialBytes = 0;
      this.#overflow = false;
      start = i + 1;
      if (line !== undefined && !FrameChecker.isObject(line)) return false;
    }
    const rest = chunk.subarray(start);
    if (rest.length > 0 && !this.#overflow) {
      this.#partialBytes += rest.length;
      if (this.#partialBytes > this.#limit) {
        this.#overflow = true;
        this.#partial = [];
      } else this.#partial.push(Buffer.from(rest));
    }
    return true;
  }

  /** At the end of the agent's output: false when an unterminated last line is not a well-formed frame (it is checked like any line). */
  finish(): boolean {
    const tail = Buffer.concat(this.#partial);
    const overflow = this.#overflow;
    this.#partial = [];
    this.#partialBytes = 0;
    this.#overflow = false;
    return overflow || FrameChecker.isObject(tail);
  }

  static isObject(line: Buffer): boolean {
    let text: string;
    try {
      text = LINE_DECODER.decode(line); // malformed UTF-8 is a refusal, never replaced; a BOM is kept (it makes the line no JSON)
    } catch {
      return false;
    }
    if (text.charCodeAt(0) === 0xfeff) return false; // `trim` would drop it: a line that starts with a BOM is no JSON text
    text = text.trim();
    if (text === "") return true;
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const frame = value as Record<string, unknown>;
      // The two methods whose handlers read agent data: an envelope without an object as params is malformed. The SDK
      // would drop it (a notification) or answer it itself (a request) before any handler of ours runs.
      if ((frame["method"] === "session/update" || frame["method"] === "session/request_permission")
        && (typeof frame["params"] !== "object" || frame["params"] === null || Array.isArray(frame["params"]))) return false;
      if (!("method" in frame) && "id" in frame) {
        return frame["id"] === null || typeof frame["id"] === "number";
      }
      // An update the SDK would drop for its own schema would vanish without a word: it is refused here, with the same readers as the handler.
      if (frame["method"] === "session/update" && !isWellFormedUpdate(frame["params"])) return false;
      // The same for a permission request, with the broker's own reader: nothing is offered, selected or written for it.
      if (frame["method"] === "session/request_permission" && !isWellFormedRequest(frame["params"])) return false;
      return true;
    } catch {
      return false;
    }
  }
}

export interface AcpLimits {
  maxPromptBytes: number;
  /** One JSON-RPC frame. */
  maxFrameBytes: number;
  /** All stdout bytes of an agent in a session. */
  maxSessionWireBytes: number;
  /** Assistant text of one turn. */
  maxTurnTextBytes: number;
  maxSessionFrames: number;
}

export const DEFAULT_LIMITS: AcpLimits = {
  maxPromptBytes: 1024 * 1024,
  maxFrameBytes: 512 * 1024,
  maxSessionWireBytes: 16 * 1024 * 1024,
  maxTurnTextBytes: 1024 * 1024,
  maxSessionFrames: 16_384,
};

/** Overrides replace defaults; `undefined` keeps the default; zero, negative, fractional or NaN values are refused. */
export function resolveLimits(overrides: Partial<AcpLimits> | undefined): AcpLimits {
  const limits: AcpLimits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof AcpLimits)[]) {
    const value = overrides?.[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) throw new AcpError("ACP_OPTION_INVALID");
    limits[key] = value;
  }
  return limits;
}

/** One read of each limit the host named, into a plain object. Values are not validated here (`resolveLimits` does that). */
export function snapshotLimits(overrides: Partial<AcpLimits> | undefined): Partial<AcpLimits> | undefined {
  if (overrides === undefined || overrides === null) return undefined;
  const copy: Partial<AcpLimits> = {};
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof AcpLimits)[]) {
    const value = overrides[key];
    if (value !== undefined) copy[key] = value;
  }
  return copy;
}

/** A positive whole number of milliseconds within `limit`; `undefined` gives `fallback`. */
export function boundedMs(configured: number | undefined, fallback: number, limit: number): number {
  const value = configured ?? fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > limit) throw new AcpError("ACP_OPTION_INVALID");
  return value;
}

export interface AcpSessionSpec {
  /** Starts the agent process. There is no default: the host passes it. */
  readonly launcher: AcpLauncher;
  readonly executablePath: string;
  readonly argv: readonly string[];
  /** Absolute working directory the agent session is opened in. */
  readonly cwd: string;
  /** Local session id used in events. The agent's own id never leaves the session. */
  readonly sessionId: string;
}
