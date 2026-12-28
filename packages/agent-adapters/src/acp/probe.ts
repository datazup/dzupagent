import {
  AGENT_METHODS,
  PROTOCOL_VERSION,
  RequestError,
  client,
} from "@agentclientprotocol/sdk";
import { isAborted, onAbort } from "./abort.js";
import { AcpError, type AcpErrorCode } from "./errors.js";
import { assertProtocolVersion, connectionEnd, nativeSessionId, setupFailure } from "./error-mapping.js";
import { clipLabel, isShallow, MAX_RAW_DEPTH } from "./clip.js";
import { optArr, optBool, optRec, optStr, presence, records, reqId, reqInt, reqRec } from "./agent-read.js";
import { checkOffers } from "./session-mode.js";
import { OwnedChild } from "./owned-child.js";
import {
  acpInstanceDigest,
  parseAcpInstanceRecord,
  resolveInstanceEnv,
  AcpInstanceRefusal,
  assertExecutableUnchanged,
  verifyAcpInstance,
} from "./instance.js";
import type { AcpInstanceSelection } from "./acp-adapter.js";
import { boundedMs, resolveLimits, type AcpLauncher } from "./launcher.js";
import { EXIT_DRAIN_MS, MAX_SETUP_TIMEOUT_MS } from "./session.js";

const PROBE_CLOSE_BOUND_MS = 3_000;
/** Used only when the record does not parse (the check then refuses at once). */
const DEFAULT_SETUP_TIMEOUT_MS = 30_000;

const INCOMPATIBLE: AcpErrorCode = "ACP_INCOMPATIBLE";

export const ACP_PROBE_SCHEMA = "datazup/acp-probe/v1" as const;

const SESSION_CAPABILITIES = [
  "list",
  "resume",
  "fork",
  "delete",
  "close",
] as const;
const MCP_TRANSPORTS = ["http", "sse"] as const;
const MAX_METHODS = 16;
/** The raw `agentCapabilities` object is copied into the output only up to this many BYTES of JSON (UTF-8), measured as the probe record is written: indented with two spaces. */
const MAX_RAW_CAPABILITIES_BYTES = 64 * 1024;

/** The capability set a plan cares about, read from an `initialize` answer. */
export interface AcpCapabilitySummary {
  /** `agentCapabilities.loadSession` is true. */
  readonly load: boolean;
  /** Session methods the agent lists under `sessionCapabilities`, in a fixed order. */
  readonly session: readonly (typeof SESSION_CAPABILITIES)[number][];
  /** MCP transports the agent accepts, in a fixed order. */
  readonly mcp: readonly (typeof MCP_TRANSPORTS)[number][];
}

export interface AcpInitializeSummary {
  readonly protocolVersion: number;
  readonly agent: {
    readonly name?: string;
    readonly title?: string;
    readonly version?: string;
  };
  readonly capabilities: AcpCapabilitySummary;
  /** The raw `agentCapabilities` object as the agent sent it. */
  readonly agentCapabilities: Record<string, unknown>;
  readonly signIn: readonly { readonly id: string; readonly name: string }[];
}

export interface AcpProbeRecord extends AcpInitializeSummary {
  readonly schema: typeof ACP_PROBE_SCHEMA;
  /** Supplied by the caller. */
  readonly at: string;
  readonly instanceId: string;
  /** `sha256:` digest of the instance record. */
  readonly instanceDigest: string;
  /** Milliseconds from the process start to the `initialize` answer. */
  readonly startupMs: number;
  /** Present only when a session was asked for (step Q3). */
  readonly session?: {
    readonly ok: boolean;
    readonly code?: AcpErrorCode;
    readonly modes?: readonly string[];
  };
}

function text(value: string | undefined, max = 256): string | undefined {
  return value !== undefined && value !== "" ? value.slice(0, max) : undefined;
}

/** Sign-in methods: ids byte for byte (an invalid or repeated id is incompatible); only the display name is cut. */
function signInMethods(methods: readonly unknown[]): { id: string; name: string }[] {
  const seen = new Set<string>();
  return records(methods, INCOMPATIBLE).map((method) => {
    const id = reqId(method["id"], INCOMPATIBLE);
    if (seen.has(id)) throw new AcpError(INCOMPATIBLE);
    seen.add(id);
    const name = optStr(method["name"], INCOMPATIBLE);
    // The display name falls back to the id first and is cut afterwards; the id itself is never cut.
    return { id, name: clipLabel(name !== undefined && name !== "" ? name : id) };
  });
}

/**
 * The raw `agentCapabilities` as published: the object itself when it is at most MAX_RAW_DEPTH levels deep and 64 KiB
 * (65536 bytes of UTF-8) of JSON, else `{}`. Never throws. The bytes are those the value takes in the written probe
 * record (`JSON.stringify(record, null, 2)`, the value one level inside the record), not those of the compact form: a
 * nested list of short values is many times larger indented than compact.
 */
function publishableCapabilities(caps: Record<string, unknown>): Record<string, unknown> {
  if (!isShallow(caps, MAX_RAW_DEPTH)) return {};
  try {
    // The indented form is never smaller than the compact one: a value over the limit compact is not indented at all.
    if (Buffer.byteLength(JSON.stringify(caps), "utf8") > MAX_RAW_CAPABILITIES_BYTES) return {};
    // `[caps]` indented is "[\n  ", the value as it stands one level inside a record, and "\n]": six bytes around it.
    return Buffer.byteLength(JSON.stringify([caps], null, 2), "utf8") - 6 <= MAX_RAW_CAPABILITIES_BYTES ? caps : {};
  } catch {
    return {}; // a value that cannot be measured is too large
  }
}

/**
 * Reads the result of an ACP `initialize` request. Pure: used by the probe and by
 * the replay of recorded handshakes. Throws `ACP_INCOMPATIBLE` for an answer that
 * is not an object or carries no numeric protocol version.
 */
export function summarizeInitialize(answer: unknown): AcpInitializeSummary {
  const record = reqRec(answer, INCOMPATIBLE);
  const protocolVersion = reqInt(record["protocolVersion"], INCOMPATIBLE);
  // A container or a flag of the wrong type is malformed (never read as empty, absent or false).
  const caps = optRec(record["agentCapabilities"], INCOMPATIBLE) ?? {};
  const sessionCaps = optRec(caps["sessionCapabilities"], INCOMPATIBLE) ?? {};
  const mcpCaps = optRec(caps["mcpCapabilities"], INCOMPATIBLE) ?? {};
  const info = optRec(record["agentInfo"], INCOMPATIBLE) ?? {};
  const methods = optArr(record["authMethods"], INCOMPATIBLE) ?? [];
  if (methods.length > MAX_METHODS) throw new AcpError("ACP_OUTPUT_LIMIT"); // never a silent cut
  const name = text(optStr(info["name"], INCOMPATIBLE));
  const title = text(optStr(info["title"], INCOMPATIBLE));
  const version = text(optStr(info["version"], INCOMPATIBLE));
  const load = optBool(caps["loadSession"], INCOMPATIBLE) === true;
  const session = SESSION_CAPABILITIES.filter((key) => presence(sessionCaps[key], INCOMPATIBLE));
  const mcp = MCP_TRANSPORTS.filter((key) => optBool(mcpCaps[key], INCOMPATIBLE) === true);
  const signIn = signInMethods(methods);
  return {
    protocolVersion,
    agent: {
      ...(name === undefined ? {} : { name }),
      ...(title === undefined ? {} : { title }),
      ...(version === undefined ? {} : { version }),
    },
    capabilities: { load, session, mcp },
    agentCapabilities: publishableCapabilities(caps),
    signIn,
  };
}

export interface AcpProbeOptions {
  readonly selection: Pick<AcpInstanceSelection, "record">;
  readonly launcher: AcpLauncher;
  /** Absolute working directory of the process and of `session/new`. */
  readonly cwd: string;
  /** Also open one session with `session/new` (step Q3). Never sends a prompt. */
  readonly withSession?: boolean | undefined;
  /** Timestamp for the record; the caller supplies it so a test is deterministic. */
  readonly at: string;
  /** Overrides the record's set-up timeout. */
  readonly timeoutMs?: number | undefined;
  /** Milliseconds clock, replaceable in tests. */
  readonly clock?: (() => number) | undefined;
  /** Where pass-through names are read from. Default: `process.env`. */
  readonly parentEnv?: Readonly<Record<string, string | undefined>> | undefined;
  /** The record digest the caller bound. Without it the record is compared with its own digest. */
  readonly expectedDigest?: string | undefined;
  /** Ends the probe with `EXECUTION_CANCELLED` and kills the agent process. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Step Q2 (and, when asked, Q3): starts the instance, sends `initialize` only,
 * optionally `session/new`, and returns what the agent said about itself. The
 * instance is verified first (record, executable digest); a refusal throws
 * `AcpInstanceRefusal` before any process starts. No prompt is ever sent.
 */
export async function probeAcpInstance(
  options: AcpProbeOptions,
): Promise<AcpProbeRecord> {
  // The only place the host's options are read: each field once, into plain values, before the first look at the
  // signal. Below, the host's objects are not touched again (the clock and the launcher's `start` are callbacks: the
  // signal is looked at again after the clock and right before `start`).
  const hostRecord = options.selection.record;
  const launcher = options.launcher;
  const launcherStart = launcher.start;
  const cwd = options.cwd;
  const withSession = options.withSession === true;
  const at = options.at;
  const hostClock = options.clock;
  // An environment source is a callback by design (it may be a proxy): it is called once, below, and the signal is looked at after it.
  const parentEnv = options.parentEnv;
  const hostExpectedDigest = options.expectedDigest;
  const hostTimeoutMs = options.timeoutMs;
  const signal = options.signal;
  if (isAborted(signal)) throw new AcpError("EXECUTION_CANCELLED");
  // The verification is ended by the signal and by the set-up timeout. The subscription comes BEFORE the host's record
  // is parsed (a getter may abort the signal meanwhile) and the state is looked at right after the parse and before
  // anything is verified: subscribe, then check.
  let resolveEnd: (end: "cancelled" | "timeout") => void = () => undefined;
  const interrupted = new Promise<"cancelled" | "timeout">((resolve) => {
    resolveEnd = resolve;
  });
  let cancelledNow = false;
  // Ends the hashing of the executable and the bound files when the probe is cancelled, times out or is over.
  const hashing = new AbortController();
  const offVerify = onAbort(signal, () => {
    cancelledNow = true;
    resolveEnd("cancelled");
    hashing.abort();
  });
  let verifyTimer: NodeJS.Timeout | undefined;
  /** `work` or the end of the set-up budget or the signal, whichever comes first. */
  const settle = async <T>(work: Promise<T>): Promise<T> => {
    work.catch(() => undefined);
    const first = await Promise.race([work, interrupted]);
    if (first === "cancelled") throw new AcpError("EXECUTION_CANCELLED");
    if (first === "timeout") throw new AcpError("ACP_SETUP_TIMEOUT");
    return first;
  };
  let verified;
  let startedAt: number;
  let limits;
  let env;
  let timeoutMs: number;
  const budgetStart = Date.now();
  const clock = hostClock ?? Date.now;
  try {
    const parsed = parseAcpInstanceRecord(hostRecord);
    if (cancelledNow) throw new AcpError("EXECUTION_CANCELLED");
    const instanceDigest = parsed.ok ? acpInstanceDigest(parsed.record) : "";
    // The same bounding function as the session's set-up timeout (an invalid value is ACP_OPTION_INVALID).
    timeoutMs = boundedMs(hostTimeoutMs ?? (parsed.ok ? parsed.record.setupTimeoutMs : undefined), DEFAULT_SETUP_TIMEOUT_MS, MAX_SETUP_TIMEOUT_MS);
    // The check reads the executable and every bound file. It ends on the signal and on the set-up timeout, so a
    // file that reads for ever (a very large file) cannot hold the probe; the timeout covers it and the start-up.
    verifyTimer = setTimeout(() => {
      resolveEnd("timeout");
      hashing.abort();
    }, timeoutMs);
    const check = verifyAcpInstance({
      // The parsed copy when the record parsed: the host's object is read once (above), not a second time here.
      record: parsed.ok ? parsed.record : hostRecord,
      expectedDigest: hostExpectedDigest ?? instanceDigest,
      role: "interactive",
      signal: hashing.signal,
    });
    check.catch(() => undefined);
    verified = await settle(check);
    // Everything a callback or the record supplies is prepared first. The executable is then looked at once more
    // (the last asynchronous step, under the signal and the set-up timeout) and nothing is awaited from there to
    // the start, which is preceded by one more look at the signal.
    startedAt = clock();
    // The record's own limits (its digest binds them); the documented defaults where it sets none.
    limits = resolveLimits(verified.record.limits);
    env = resolveInstanceEnv(verified.record, parentEnv);
    await settle(assertExecutableUnchanged(verified.record.executablePath, verified.executableRealPath));
  } catch (error) {
    // A callback of the host (the clock, the environment source) that throws is not a raw error of the library.
    if (error instanceof AcpError || error instanceof AcpInstanceRefusal) throw error;
    throw new AcpError("ACP_UNAVAILABLE");
  } finally {
    clearTimeout(verifyTimer);
    offVerify();
    hashing.abort(); // nothing keeps hashing once the verification is over, however it ended
  }
  const record = verified.record;
  if (isAborted(signal)) throw new AcpError("EXECUTION_CANCELLED");
  let started: unknown;
  try {
    started = launcherStart.call(launcher, {
      executablePath: record.executablePath,
      argv: record.argv,
      cwd,
      agentHome: record.agentHome,
      env,
    });
  } catch (error) {
    if (error instanceof AcpInstanceRefusal) throw error;
    throw new AcpError("ACP_UNAVAILABLE");
  }
  // The statement after `start`: from here the child has one owner (`owned`) and every call on it goes through the owner. A
  // registration that throws is recorded by the owner, the child is released, and `check` ends the probe as
  // unavailable. A spawn error (a missing directory, no permission) is emitted on the next tick: the `error`
  // listener is the first registration, so it finds one whatever throws after it.
  const owned = OwnedChild.adopt(started);
  let connection: ReturnType<ReturnType<typeof client>["connect"]> | undefined;
  /** Closes the connection; a connection that cannot be closed must not stop a kill or a cleanup. */
  const closeConnection = (error: AcpError): void => {
    try {
      connection?.close(error);
    } catch {
      // Nothing more to do for a connection that is already broken.
    }
  };
  owned.onError(() => closeConnection(new AcpError("ACP_UNAVAILABLE")));
  // As in the session: a child that exited has its pipes destroyed after the drain time, which ends the stream (a
  // grandchild that keeps stdout open cannot hold the probe until the set-up timeout).
  owned.destroyPipesAfterExit(EXIT_DRAIN_MS);
  // `close` follows the last byte of stdout: the connection ends when the agent is gone (as in a session).
  owned.onClose(() => closeConnection(new AcpError("ACP_UNAVAILABLE")));
  if (owned.failed) throw new AcpError("ACP_UNAVAILABLE"); // already released by the owner
  let overLimit = false;
  let invalidFrame = false;
  let timedOut = false;
  let cancelled = false;
  let timer: NodeJS.Timeout | undefined;
  let offAbort: () => void = () => undefined;
  /** The error of whichever end flag is set (a callback may have set it during an await), else `undefined`. */
  const ended = (): AcpError | undefined => {
    if (cancelled) return new AcpError("EXECUTION_CANCELLED");
    if (overLimit) return new AcpError("ACP_OUTPUT_LIMIT");
    if (invalidFrame) return new AcpError("ACP_FRAME_INVALID");
    if (timedOut) return new AcpError("ACP_SETUP_TIMEOUT");
    return undefined;
  };
  // Callbacks that run from the signal, a timer or the pipes: each of them ends in the owner's `kill` (which cannot
  // throw) and in `closeConnection` (which cannot throw), so a failure of the host's child cannot escape.
  const abort = (): void => {
    cancelled = true;
    closeConnection(new AcpError("EXECUTION_CANCELLED"));
    owned.kill();
  };
  try {
    owned.onStdinError(() => undefined);
    owned.check();
    connection = client({ name: "dzupagent-acp-probe" })
      .onRequest("*", () => {
        throw RequestError.methodNotFound("unsupported client callback");
      })
      .connect(
        owned.ndStream(limits, (error) => {
          // Over a byte or frame limit, or a line that is not a JSON object (or a response with a string id).
          if (error.code === "ACP_OUTPUT_LIMIT") overLimit = true;
          else invalidFrame = true;
          owned.kill();
        }),
      );
    const wire = connection;
    // A frame over the size cap closes the SDK connection with `MessageTooLargeError`: the same cause as in a session.
    onAbort(wire.signal, () => {
      if (connectionEnd(wire.signal.reason, () => new AcpError("ACP_UNAVAILABLE")).code === "ACP_OUTPUT_LIMIT") overLimit = true;
    });
    // Subscribe, then look: a signal aborted while the launcher started is handled at once.
    offAbort = onAbort(signal, abort);
    timer = setTimeout(() => {
      timedOut = true;
      closeConnection(new AcpError("ACP_SETUP_TIMEOUT"));
      owned.kill();
    }, Math.max(1, timeoutMs - (Date.now() - budgetStart)));
    const answer = await connection.agent.request(AGENT_METHODS.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "dzupagent-acp-probe", version: "1" },
    });
    const startupMs = Math.max(0, clock() - startedAt);
    // A callback (the clock above) may have ended the probe: `last` below looks at the flags before a record is returned.
    assertProtocolVersion(answer); // the session's rule: a missing, mistyped or other version
    const summary = summarizeInitialize(answer);
    let session: AcpProbeRecord["session"];
    if (withSession) {
      try {
        const created = await connection.agent.request(
          AGENT_METHODS.session_new,
          { cwd, mcpServers: [] },
        );
        // The session's rule for the agent's session id (a non-empty string of at most 4096 characters).
        const idOk = nativeSessionId(created) !== undefined;
        const offers = idOk ? checkOffers(created) : undefined; // the session's table: every offer is checked
        session = {
          ok: idOk,
          ...(idOk ? {} : { code: "ACP_INCOMPATIBLE" as const }),
          ...(offers?.modes === undefined ? {} : { modes: offers.modes }),
        };
      } catch (error) {
        // An end flag set meanwhile is thrown by the check before the record is returned, with the same error.
        session = { ok: false, code: setupFailure(error, "ACP_UNAVAILABLE").code };
      }
    }
    // The one check before a success record: a flag set by the clock callback or during any await above ends the probe.
    const last = ended();
    if (last !== undefined) throw last;
    return {
      schema: ACP_PROBE_SCHEMA,
      at,
      instanceId: record.id,
      instanceDigest: verified.digest,
      startupMs,
      ...summary,
      ...(session === undefined ? {} : { session }),
    };
  } catch (error) {
    const flagged = ended();
    if (flagged !== undefined) throw flagged;
    // The same mapping as the session's set-up: a frame over the cap is ACP_OUTPUT_LIMIT, an authentication error is
    // ACP_AUTH_REQUIRED; what is no protocol error at all (a stream that ended) is unavailable.
    throw setupFailure(error, "ACP_UNAVAILABLE");
  } finally {
    clearTimeout(timer);
    offAbort();
    closeConnection(new AcpError("ACP_UNAVAILABLE"));
    // Kill if alive, destroy each pipe that exists (a child without one is skipped), then a bounded wait: a
    // grandchild that keeps a pipe open must not hold the probe. None of it can throw.
    await owned.reap(PROBE_CLOSE_BOUND_MS);
  }
}
