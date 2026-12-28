import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type {
  AdapterCapabilityProfile,
  AdapterConfig,
  AgentCLIAdapter,
  AgentEvent,
  AgentInput,
  HealthStatus,
} from "@dzupagent/adapter-types";
import { onAbort } from "./abort.js";
import { AcpError, type AcpErrorCode } from "./errors.js";
import { AcpUpdateMapper } from "./event-mapping.js";
import { resolveLimits, type AcpLauncher, type AcpLimits, type AcpSessionSpec } from "./launcher.js";
import { AcpInstanceRefusal, assertExecutableUnchanged, resolveInstanceEnv, verifyAcpInstance } from "./instance.js";
import { raceAbort } from "./regular-file.js";
import { AcpSession, type AcpRole, type AcpSessionOptions } from "./session.js";
import { ACP_INSTANCE_OPTION, ACP_KEEP_SESSION_OPTION, promptInvalid, snapshotRun } from "./adapter-snapshot.js";

export { ACP_INSTANCE_OPTION, ACP_KEEP_SESSION_OPTION };

/**
 * The value of `input.options.acpInstance`: the instance record, the digest
 * the caller bound to it, and the role of this execution. All three are
 * checked before any process starts (see `verifyAcpInstance`).
 */
export interface AcpInstanceSelection {
  /** The `datazup/acp-agent-instance/v1` record, untrusted. */
  readonly record: unknown;
  /** `sha256:` plus the digest of the canonical record that a lane plan or assignment bound. */
  readonly expectedDigest: string;
  readonly role: AcpRole;
}

export interface AcpAdapterOptions {
  /** Required. The adapter has no default launcher: the host decides how an agent process starts. */
  readonly launcher: AcpLauncher;
  readonly config?: AdapterConfig | undefined;
  readonly promptTimeoutMs?: number | undefined;
  readonly cancellationGraceMs?: number | undefined;
  readonly sessionTtlMs?: number | undefined;
  readonly limits?: Partial<AcpLimits> | undefined;
  /** Live sessions one adapter holds at most. Default 4. */
  readonly maxSessions?: number | undefined;
  /**
   * Close the session after the terminal event of `execute()`. Default true. Set
   * false, or pass `options.acpKeepSession: true` per execution, only when the
   * caller will follow up with `resumeSession` and then call `closeSession`.
   */
  readonly closeAfterTurn?: boolean | undefined;
}

export const DEFAULT_MAX_SESSIONS = 4;

class EventQueue {
  readonly #items: AgentEvent[] = [];
  #wake?: () => void;
  #done = false;

  push(event: AgentEvent): void {
    this.#items.push(event);
    this.#wake?.();
  }

  finish(): void {
    this.#done = true;
    this.#wake?.();
  }

  async *drain(): AsyncGenerator<AgentEvent, void, undefined> {
    for (;;) {
      while (this.#items.length > 0) yield this.#items.shift() as AgentEvent;
      if (this.#done) return;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
        if (this.#items.length > 0 || this.#done) resolve();
      });
    }
  }
}

/**
 * ACP v1 client as an `AgentCLIAdapter`. One execution opens one live session
 * with the agent instance named in `input.options.acpInstance`; follow-up turns
 * go to the same live session through `resumeSession`. Nothing is loaded or
 * resumed from the agent's own history, no MCP server is passed, and a prompt
 * is never sent again after the process is lost.
 */
export class AcpAdapter implements AgentCLIAdapter {
  readonly providerId = "acp" as const;
  readonly #launcher: AcpLauncher;
  readonly #options: AcpAdapterOptions;
  readonly #sessions = new Map<string, AcpSession>();
  readonly #maxSessions: number;
  #opening = 0;
  /** Executions that have started a process or are about to; `dispose` and `interrupt` reach them. */
  readonly #openings = new Set<{ abort: () => void; settled: Promise<void> }>();
  /** Raised by `dispose`: an execution created before it must not start a process or send a prompt. */
  #epoch = 0;
  /** Raised by `interrupt`: an execution created before it, and not yet running, is cancelled. */
  #interrupts = 0;
  #config: AdapterConfig;

  constructor(options: AcpAdapterOptions) {
    // The launcher, `maxSessions` and `config` are read once, here. The options object is kept: its other fields are
    // read once per execution, into the snapshot of `#run`.
    const launcher = (options as Partial<AcpAdapterOptions> | undefined)?.launcher;
    if (typeof launcher?.start !== "function") {
      throw new AcpError("ACP_LAUNCHER_REQUIRED");
    }
    const max = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    if (!Number.isSafeInteger(max) || max < 1) throw new AcpError("ACP_OPTION_INVALID");
    const config = options.config;
    this.#maxSessions = max;
    this.#launcher = launcher;
    this.#options = options;
    this.#config = { ...config };
  }

  execute(input: AgentInput): AsyncGenerator<AgentEvent, void, undefined> {
    // The generator body runs at the first read; the epochs are taken here, when the execution is created.
    return this.#run(input, undefined, this.#epoch, this.#interrupts);
  }

  /** A follow-up turn on a live session of this adapter. There is no session load or resume. */
  resumeSession(
    sessionId: string,
    input: AgentInput,
  ): AsyncGenerator<AgentEvent, void, undefined> {
    return this.#run(input, sessionId, this.#epoch, this.#interrupts);
  }

  respondInteraction(interactionId: string, answer: string): boolean {
    for (const session of this.#sessions.values()) {
      if (session.respondPermission(interactionId, answer)) return true;
    }
    return false;
  }

  /** Refuses a pending permission request. Unlike `respondInteraction`, no agent-offered option id can match it. */
  refuseInteraction(interactionId: string): boolean {
    for (const session of this.#sessions.values()) {
      if (session.refusePermission(interactionId)) return true;
    }
    return false;
  }

  /** Cancels every running turn. A cooperative agent keeps its session. */
  interrupt(): void {
    this.#interrupts++;
    // Each one in its own try: a failure of one does not leave the others uncancelled.
    for (const opening of [...this.#openings]) try { opening.abort(); } catch { /* the others are still cancelled */ }
    for (const session of [...this.#sessions.values()]) try { session.cancel(); } catch { /* the others are still cancelled */ }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.#sessions.get(sessionId)?.close();
  }

  /** Closes every live session and its process. */
  async dispose(): Promise<void> {
    this.#epoch++;
    // Set-up that is still running is cancelled and awaited, so no process is left and no prompt follows.
    const opening = [...this.#openings];
    for (const entry of opening) entry.abort();
    await Promise.all(opening.map((entry) => entry.settled));
    await Promise.all(
      [...this.#sessions.values()].map((session) => session.close()),
    );
  }

  healthCheck(): Promise<HealthStatus> {
    // No agent is bound until an execution names an instance, so there is no binary to probe.
    return Promise.resolve({
      healthy: true,
      providerId: "acp",
      sdkInstalled: true,
      cliAvailable: false,
    });
  }

  configure(opts: Partial<AdapterConfig>): void {
    this.#config = { ...this.#config, ...opts };
  }

  getCapabilities(): AdapterCapabilityProfile {
    return {
      supportsResume: false,
      supportsFork: false,
      supportsToolCalls: true,
      emitsToolCalls: true,
      executesToolLoop: true,
      supportsStreaming: true,
      supportsCostUsage: false,
      nativeToolControls: { mode: false, allowlist: false, blocklist: false },
    };
  }

  /** Opens a session and registers it; a session that finishes opening after `dispose` is closed, never prompted. */
  async #openSession(
    spec: AcpSessionSpec,
    options: AcpSessionOptions,
    epoch: number,
  ): Promise<AcpSession> {
    const opened = await AcpSession.open(spec, options);
    if (epoch !== this.#epoch) {
      await opened.close();
      throw new AcpError("ACP_SESSION_LOST");
    }
    this.#sessions.set(spec.sessionId, opened);
    void opened.closed.then(() => {
      if (this.#sessions.get(spec.sessionId) === opened)
        this.#sessions.delete(spec.sessionId);
    });
    return opened;
  }

  async *#run(
    input: AgentInput,
    existingId: string | undefined,
    epoch: number,
    interrupts: number,
  ): AsyncGenerator<AgentEvent, void, undefined> {
    const sessionId = existingId ?? `acp-${randomUUID()}`;
    // The only place the input and the adapter's options are read. A getter that calls `interrupt()` or `dispose()`
    // from in here is seen by the epoch checks right below, before anything is registered or started.
    const snap = snapshotRun(input, this.#options, this.#config, this.#launcher);
    const refuse = (code: AcpErrorCode): AgentEvent =>
      new AcpUpdateMapper({ sessionId, correlationId: snap.correlationId }).failed(code);
    // An execution created before `dispose()` or `interrupt()` starts nothing, however late it is first read.
    if (epoch !== this.#epoch) {
      yield refuse("ACP_SESSION_LOST");
      return;
    }
    if (interrupts !== this.#interrupts) {
      yield refuse("EXECUTION_CANCELLED");
      return;
    }
    const unsupported = snap.unsupported;
    if (unsupported !== undefined) {
      // The first refusal names the field; resumeSessionId points at resumeSession.
      yield { ...refuse("ACP_INPUT_UNSUPPORTED"), error: unsupported === "resumeSessionId" ? "The ACP adapter does not support input field resumeSessionId; use resumeSession(sessionId, input)." : `The ACP adapter does not support input field ${unsupported}; compose the prompt text yourself.` } as AgentEvent;
      return;
    }
    // Every check on the caller's input runs here, before the instance is read, hashed or started.
    try {
      resolveLimits(snap.limits);
    } catch {
      yield refuse("ACP_OPTION_INVALID");
      return;
    }
    // The size is checked later against the limits that apply: the record's own win over the host's.
    if (promptInvalid(snap.prompt, Infinity)) {
      yield refuse("ACP_PROMPT_INVALID");
      return;
    }
    const cwd = snap.workingDirectory ?? snap.configWorkingDirectory;
    if (existingId === undefined && (typeof cwd !== "string" || !isAbsolute(cwd))) {
      yield refuse("ACP_CWD_REQUIRED");
      return;
    }
    let closeAfter = false;

    let session: AcpSession | undefined;
    if (existingId !== undefined) {
      session = this.#sessions.get(existingId);
      if (!session || session.isClosed) {
        this.#sessions.delete(existingId);
        yield refuse("ACP_SESSION_LOST");
        return;
      }
    } else {
      // Cancellation is tracked from here, before the first await: `interrupt` and `dispose` reach an
      // execution that is still verifying its instance, and it is checked again before anything starts. From the
      // epoch checks above to this registration nothing of the host is evaluated (all of it is in `snap`).
      const setup = new AbortController();
      const forward = (): void => setup.abort();
      // Subscribe, then look (the helper): an abort at any moment before this line is not lost.
      const offCaller = onAbort(snap.signal, forward);
      let settle: () => void = () => undefined;
      const entry = {
        abort: forward,
        settled: new Promise<void>((resolve) => {
          settle = resolve;
        }),
      };
      this.#openings.add(entry);
      let counted = false;
      let finished = false;
      const done = (): void => {
        if (finished) return;
        finished = true;
        if (counted) this.#opening--;
        this.#openings.delete(entry);
        offCaller();
        settle();
      };
      try {
        const selected = snap.selection;
        let verified;
        try {
          if (
            selected === undefined ||
            (selected.role !== "reviewer" && selected.role !== "interactive")
          ) {
            throw new AcpInstanceRefusal(
              selected?.role === undefined ? "record_invalid" : "role_unsupported",
            );
          }
          // A read that blocks (a FIFO named as a bound file) must not hold an interrupt or a dispose.
          const check = verifyAcpInstance({
            record: selected.record,
            expectedDigest: selected.expectedDigest as string,
            role: selected.role,
            signal: setup.signal,
          });
          check.catch(() => undefined);
          const cancelled = Symbol("cancelled");
          let offRace = (): void => undefined;
          const first = await Promise.race([
            check,
            new Promise<typeof cancelled>((resolve) => {
              offRace = onAbort(setup.signal, () => resolve(cancelled));
            }),
          ]).finally(() => offRace());
          if (first === cancelled) {
            done();
            yield refuse("EXECUTION_CANCELLED");
            return;
          }
          verified = first;
        } catch (error) {
          const reason =
            error instanceof AcpInstanceRefusal ? error.reason : "record_invalid";
          done();
          yield {
            ...refuse("ACP_INSTANCE_INVALID"),
            error: `The ACP agent instance was refused before start: ${reason}.`,
          } as AgentEvent;
          return;
        }
        if (epoch !== this.#epoch) {
          done();
          yield refuse("ACP_SESSION_LOST");
          return;
        }
        if (setup.signal.aborted) {
          done();
          yield refuse("EXECUTION_CANCELLED");
          return;
        }
        const instance = verified.record;
        // The record's own limits are bound by its digest; they win over the host's.
        const limits = { ...snap.limits, ...instance.limits };
        if (promptInvalid(snap.prompt, resolveLimits(limits).maxPromptBytes)) {
          done();
          yield refuse("ACP_PROMPT_INVALID");
          return;
        }
        const agentHome = instance.agentHome;
        const env = resolveInstanceEnv(instance);
        // A refusal of the launcher (for example under the permission model) is a refused start, not a crash.
        let startRefusal: AcpInstanceRefusal | undefined;
        const launcher: AcpLauncher = {
          start: (request) => {
            try {
              return snap.launcherStart.call(this.#launcher, { ...request, agentHome, env });
            } catch (error) {
              if (error instanceof AcpInstanceRefusal) startRefusal = error;
              throw error;
            }
          },
        };
        // The last asynchronous step before the start (it ends on cancellation); the start follows in one sync step.
        try {
          await raceAbort(assertExecutableUnchanged(instance.executablePath, verified.executableRealPath), setup.signal);
        } catch (error) {
          done();
          yield error instanceof AcpInstanceRefusal
            ? ({ ...refuse("ACP_INSTANCE_INVALID"), error: `The ACP agent instance was refused before start: ${error.reason}.` } as AgentEvent)
            : refuse("EXECUTION_CANCELLED");
          return;
        }
        if (epoch !== this.#epoch || setup.signal.aborted || interrupts !== this.#interrupts) {
          done();
          yield refuse(epoch !== this.#epoch ? "ACP_SESSION_LOST" : "EXECUTION_CANCELLED");
          return;
        }
        if (this.#sessions.size + this.#opening >= this.#maxSessions) {
          done();
          yield refuse("ACP_SESSION_LIMIT");
          return;
        }
        closeAfter = snap.keepSession ? false : snap.closeAfterTurn !== false;
        this.#opening++;
        counted = true;
        const starting = this.#openSession(
          {
            launcher,
            executablePath: instance.executablePath,
            argv: instance.argv,
            cwd: cwd as string,
            sessionId,
          },
          {
            role: verified.role as AcpRole,
            setupTimeoutMs: instance.setupTimeoutMs,
            sessionMode: instance.sessionMode,
            configOptions: instance.configOptions,
            promptTimeoutMs: snap.promptTimeoutMs,
            cancellationGraceMs: snap.cancellationGraceMs,
            sessionTtlMs: snap.sessionTtlMs,
            permissionTimeoutMs: snap.permissionTimeoutMs,
            limits,
            setupSignal: setup.signal,
          },
          epoch,
        );
        void starting.then(() => undefined, () => undefined).then(done);
        try {
          session = await starting;
        } catch (error) {
          if (startRefusal !== undefined) {
            yield {
              ...refuse("ACP_INSTANCE_INVALID"),
              error: `The ACP agent instance was refused before start: ${startRefusal.reason}${startRefusal.issues.length > 0 ? ` (${startRefusal.issues.join("; ")})` : ""}.`,
            } as AgentEvent;
            return;
          }
          const failed = refuse(error instanceof AcpError ? error.code : "ACP_UNAVAILABLE");
          const detail = error instanceof AcpError ? error.detail : undefined;
          yield (detail === undefined ? failed : { ...failed, error: `${(failed as { error: string }).error} Refused: ${detail}.` }) as AgentEvent;
          return;
        }
        // An `interrupt` or `dispose` that came while the process was starting, or in the turns of the event
        // loop since, is not lost: nothing is prompted.
        if (setup.signal.aborted || interrupts !== this.#interrupts || epoch !== this.#epoch) {
          await session.close();
          yield refuse(epoch !== this.#epoch ? "ACP_SESSION_LOST" : "EXECUTION_CANCELLED");
          return;
        }
      } finally {
        done();
      }
    }

    const queue = new EventQueue();
    // Only this execution's own turn can be cancelled by its cleanup: the session cancels the turn that
    // is running while this signal is listened to, and a refused (busy) or finished prompt has no listener.
    const own = new AbortController();
    const offOwn = onAbort(snap.signal, () => own.abort());
    const running = session
      .prompt(
        {
          prompt: snap.prompt as string,
          correlationId: snap.correlationId,
          signal: own.signal,
        },
        (event) => queue.push(event),
      )
      .finally(() => queue.finish());
    try {
      yield* queue.drain();
    } finally {
      // A consumer that stops early cancels the turn; the session stays for a follow-up.
      own.abort();
      await running;
      offOwn();
      if (closeAfter) await session.close();
    }
  }
}
