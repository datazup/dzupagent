import { isAbsolute } from "node:path";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  RequestError,
  client,
  type ClientConnection,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { isAborted, onAbort } from "./abort.js";
import { AcpError } from "./errors.js";
import { assertProtocolVersion, connectionEnd, nativeSessionId, promptFailure, readStopReason, setupFailure } from "./error-mapping.js";
import { isRequestFor } from "./session-wire.js";
import { readNotification } from "./update-check.js";
import { OwnedChild } from "./owned-child.js";
import { deferResolved, flushResolved, type ActiveTurn } from "./session-turn.js";
import { applyConfigOptions, applySessionMode, checkOffers, pinnedDeparture, type AcpConfigOptions } from "./session-mode.js";
import { ConstructionFailure, snapshotSession, type AcpSessionOptions, type SessionSnapshot } from "./session-snapshot.js";

export type { AcpSessionOptions };
import {
  AcpUpdateMapper,
  AcpPermissionBroker,
  type AcpExecutionEvent,
  type AcpTerminalEvent,
} from "./event-mapping.js";
import { boundedMs, resolveLimits, type AcpLimits, type AcpSessionSpec } from "./launcher.js";

/** `reviewer` refuses every permission request. `interactive` hands it to a person through the host. */
export type AcpRole = "reviewer" | "interactive";

/** Measured real agents answer `initialize` in 2 s to 63 s, so the ceiling is well above that. */
export const MAX_SETUP_TIMEOUT_MS = 300_000;
export const DEFAULT_SETUP_TIMEOUT_MS = 60_000;

export interface AcpTurn {
  prompt: string;
  correlationId?: string | undefined;
  signal?: AbortSignal | undefined;
}

/** After the agent process exits, how long its stdout may stay open before the session destroys it. */
export const EXIT_DRAIN_MS = 1_000;
/** The longest `closed` waits for the process `close` event after the session was terminated. */
export const CLOSE_BOUND_MS = 3_000;
const STDERR_DRAIN_MS = 250;

/**
 * One live ACP v1 session over stdio. It offers no file and no terminal
 * capability and no MCP server, never loads or resumes an agent session, and
 * never sends a prompt again after the process is lost.
 */
export class AcpSession {
  readonly closed: Promise<void>;
  readonly sessionId: string;
  readonly role: AcpRole;
  readonly #owned: OwnedChild;
  readonly #connection: ClientConnection;
  readonly #limits: AcpLimits;
  readonly #promptTimeoutMs: number;
  readonly #cancellationGraceMs: number;
  readonly #ttlMs: number;
  #offLifetime: () => void = () => undefined;
  readonly #permissions: AcpPermissionBroker;
  #nativeId?: string;
  #resolveClosed?: () => void;
  #requiredMode?: string | undefined;
  #requiredConfig?: AcpConfigOptions | undefined;
  #ttl?: ReturnType<typeof setTimeout>;
  #closeTimer?: ReturnType<typeof setTimeout>;
  #closeError?: AcpError;
  #turn?: ActiveTurn;
  #prompted = false;

  private constructor(snap: SessionSnapshot) {
    this.sessionId = snap.sessionId;
    this.role = snap.role ?? "reviewer";
    this.#limits = resolveLimits(snap.limits);
    this.#promptTimeoutMs = boundedMs(
      snap.promptTimeoutMs,
      120_000,
      900_000,
    );
    this.#cancellationGraceMs = boundedMs(
      snap.cancellationGraceMs,
      1_500,
      10_000,
    );
    this.#ttlMs = boundedMs(snap.sessionTtlMs, 30 * 60_000, 8 * 60 * 60_000);
    this.#permissions = new AcpPermissionBroker({
      role: this.role,
      sessionId: this.sessionId,
      timeoutMs: boundedMs(snap.permissionTimeoutMs, 60_000, 15 * 60_000),
    });
    // Directly before the start, after every option was evaluated: nothing between this look and the call reads the host.
    if (isAborted(snap.signal)) throw new AcpError("ACP_UNAVAILABLE");
    if (isAborted(snap.setupSignal)) throw new AcpError("EXECUTION_CANCELLED");
    let started: unknown;
    try {
      started = snap.start.call(snap.launcher, {
        executablePath: snap.executablePath,
        argv: snap.argv,
        cwd: snap.cwd,
      });
    } catch {
      throw new AcpError("ACP_UNAVAILABLE");
    }
    // The statement after `start`: from here the child has one owner, and every call on it goes through the owner.
    const owned = OwnedChild.adopt(started);
    this.#owned = owned;
    try {
      // First: a spawn error (a missing directory, no permission) is emitted on the next tick and needs a listener even
      // when a later statement of this set-up throws (the catch below has marked the session closed by then).
      owned.onError(() => this.#terminate(this.#disconnectError()));
      this.closed = new Promise((resolve) => {
        this.#resolveClosed = resolve;
      });
      owned.onClose(() => {
        this.#terminate(this.#disconnectError());
        clearTimeout(this.#closeTimer); // the fallback has served its purpose once the child's `close` arrived
        this.#resolveClosed?.();
      });
      // `close` follows the last byte of stdout, so a reply written just before exit is still read. A grandchild
      // that keeps stdout open would hold `close` back: after `exit` the pipes are destroyed once the drain time is over.
      owned.destroyPipesAfterExit(EXIT_DRAIN_MS);
      owned.onStdinError(() => this.#terminate(this.#disconnectError()));
      owned.check(); // a registration that threw: the failure path below releases the child
      this.#connection = client({ name: "dzupagent-acp-client" })
        .onRequest(CLIENT_METHODS.session_request_permission, ({ params }) =>
          this.#permission(params),
        )
        // Every other callback is refused: no file, no terminal, no elicitation, no extension.
        .onRequest("*", () => {
          throw RequestError.methodNotFound("unsupported client callback");
        })
        .onNotification(CLIENT_METHODS.session_update, ({ params }) =>
          this.#update(params),
        )
        .connect(owned.ndStream(this.#limits, (error) => this.#terminate(error)));
      const connection = this.#connection;
      onAbort(connection.signal, () =>
        this.#terminate(connectionEnd(connection.signal.reason, () => this.#disconnectError())),
      );
      // Subscribe, then look: a signal aborted while the launcher started or the options were read still closes the session.
      this.#offLifetime = onAbort(snap.signal, this.#shutdown);
    } catch (error) {
      // Mark the session closed first so the handlers of the half-built session find nothing to do. The child is
      // then released by the one routine (kill, every pipe that exists, a bounded wait for `close`): `open` awaits it.
      this.#closeError = new AcpError("ACP_UNAVAILABLE");
      throw new ConstructionFailure(error, owned.reap(CLOSE_BOUND_MS));
    }
  }

  /** Starts the process, offers protocol version 1 and opens one agent session. */
  static async open(
    spec: AcpSessionSpec,
    options: AcpSessionOptions = {},
  ): Promise<AcpSession> {
    // The only place the host's spec and options are read; everything below uses the snapshot.
    const snap = snapshotSession(spec, options);
    if (isAborted(snap.signal)) throw new AcpError("ACP_UNAVAILABLE");
    if (isAborted(snap.setupSignal)) throw new AcpError("EXECUTION_CANCELLED");
    if (typeof snap.cwd !== "string" || !isAbsolute(snap.cwd)) throw new AcpError("ACP_CWD_REQUIRED");
    const setupMs = boundedMs(snap.setupTimeoutMs, DEFAULT_SETUP_TIMEOUT_MS, MAX_SETUP_TIMEOUT_MS);
    let session: AcpSession;
    try {
      session = new AcpSession(snap);
    } catch (error) {
      if (error instanceof ConstructionFailure) {
        await error.reaped;
        throw error.original;
      }
      throw error;
    }
    const timer = setTimeout(
      () => session.#terminate(new AcpError("ACP_SETUP_TIMEOUT")),
      setupMs,
    );
    const abortSetup = () => session.#terminate(new AcpError("EXECUTION_CANCELLED"));
    let offSetup = (): void => undefined;
    // Nothing is sent once the session is closed, whatever closed it: checked before every request of set-up.
    const guard = (): void => {
      if (session.#closeError) throw session.#closeError;
    };
    try {
      // Subscribe, then look: a signal aborted while the launcher started or the options were read is seen at once.
      offSetup = onAbort(snap.setupSignal, abortSetup);
      guard();
      const { agent } = session.#connection;
      const answer = await agent.request(AGENT_METHODS.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        // No file and no terminal capability: the agent uses its own tools.
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "dzupagent-acp-client", version: "1" },
      });
      assertProtocolVersion(answer);
      guard();
      const created = await agent.request(AGENT_METHODS.session_new, { cwd: snap.cwd, mcpServers: [] });
      const nativeId = nativeSessionId(created);
      if (nativeId === undefined) throw new AcpError("ACP_INCOMPATIBLE");
      checkOffers(created); // the same table as the probe: duplicate or invalid ids are incompatible, too many modes a limit
      session.#nativeId = nativeId;
      // Watching starts when a request is sent, so a reply and its follow-up update cannot race the arming.
      session.#requiredMode = snap.sessionMode;
      if (snap.sessionMode !== undefined) await applySessionMode(agent, nativeId, created, snap.sessionMode, guard);
      const pinned: Record<string, string | boolean> = Object.create(null) as Record<string, string | boolean>; // an id such as `__proto__` is an ordinary key
      session.#requiredConfig = pinned;
      if (snap.configOptions !== undefined)
        await applyConfigOptions(agent, nativeId, created, snap.configOptions, (id, value) => { pinned[id] = value; }, guard);
      // A short wait: an update that follows the last reply is handled before the check (later ones end the session in the turn).
      if (snap.sessionMode !== undefined || snap.configOptions !== undefined) await new Promise<void>((resolve) => setTimeout(resolve, 50));
      if (session.#closeError) throw session.#closeError;
      session.#armTtl();
      return session;
    } catch (error) {
      const failure = session.#closeError ?? setupFailure(error, "ACP_INCOMPATIBLE");
      session.#terminate(failure);
      session.#owned.release(STDERR_DRAIN_MS); // no-op when `#terminate` already released it
      await session.closed;
      throw failure;
    } finally {
      clearTimeout(timer);
      offSetup();
    }
  }

  get isClosed(): boolean {
    return this.#closeError !== undefined;
  }

  /**
   * Sends one prompt and resolves with the terminal event. Only a prompt
   * response that carries a stop reason ends a turn; an acknowledgement, a
   * first update or a quiet period never completes it. Overlapping prompts are
   * refused rather than queued behind a possibly lost turn.
   */
  async prompt(
    input: AcpTurn,
    emit: (event: AcpExecutionEvent) => void,
  ): Promise<AcpTerminalEvent> {
    // The only place the host's turn is read: each field once. Everything below (the size check, the send, the
    // cancellation subscription and its removal) uses these values, never `input` again.
    const { prompt: text, correlationId, signal } = input;
    const mapper = new AcpUpdateMapper({ sessionId: this.sessionId, correlationId });
    const nativeId = this.#nativeId;
    let terminal: AcpTerminalEvent;
    if (this.isClosed || nativeId === undefined)
      terminal = mapper.failed("ACP_SESSION_LOST");
    else if (this.#turn) terminal = mapper.failed("ACP_SESSION_BUSY");
    else if (isAborted(signal))
      terminal = mapper.failed("EXECUTION_CANCELLED");
    else if (
      typeof text !== "string" ||
      !text.trim() ||
      Buffer.byteLength(text) > this.#limits.maxPromptBytes
    ) {
      terminal = mapper.failed("ACP_PROMPT_INVALID");
    } else {
      const turn: ActiveTurn = { state: "submitted", mapper, emit, correlationId };
      this.#turn = turn;
      clearTimeout(this.#ttl);
      const startedAt = Date.now();
      const timer = setTimeout(
        () => this.#cancelTurn("ACP_PROMPT_TIMEOUT"),
        this.#promptTimeoutMs,
      );
      // Subscribe, then look. Before the request is sent an abort only marks the turn (nothing was sent that a cancel
      // could refer to); once it is sent an abort cancels the turn.
      let sent = false;
      let abortedBeforeSend = false;
      const offAbort = onAbort(signal, () => {
        if (sent) this.cancel();
        else abortedBeforeSend = true;
      });
      try {
        if (abortedBeforeSend) {
          terminal = mapper.failed("EXECUTION_CANCELLED"); // checked directly before the send: nothing is sent
        } else {
          const pending = this.#connection.agent.request(
            AGENT_METHODS.session_prompt,
            { sessionId: nativeId, prompt: [{ type: "text", text }] },
          );
          sent = true;
          // The request is already queued, so a cancel from the observer cannot overtake it.
          this.#emit(turn, mapper.started(this.#prompted, startedAt));
          this.#prompted = true;
          const result = await pending;
          if (this.#closeError) throw this.#closeError;
          // Anything but a valid stop reason (a result that is no object, or any other value) fails the prompt.
          const stopReason = readStopReason(result);
          turn.state = "ended"; // from here `cancel()` does nothing for this turn (`#cancelTurn`)
          // Resolution events still waiting are emitted now, before the outcome is computed: an observer that throws
          // ends the turn as failed (checked below), one that cancels changes nothing.
          flushResolved(turn, (t, event) => this.#emit(t, event));
          if (turn.cancelCode === "ACP_PROMPT_TIMEOUT")
            throw new AcpError("ACP_PROMPT_TIMEOUT");
          if (turn.cancelCode || stopReason === "cancelled")
            terminal = mapper.failed("EXECUTION_CANCELLED");
          else {
            const events = mapper.complete(stopReason, startedAt);
            for (const event of events.slice(0, -1)) this.#emit(turn, event);
            // An observer that threw ended the session (`#emit`): the turn then ends as failed, in the event, the return value and the result alike.
            if (this.#closeError) throw this.#closeError;
            terminal = events.at(-1) as AcpTerminalEvent;
          }
        }
      } catch (error) {
        // The first local decision wins: a cancel or timeout asked for earlier is not replaced by what the agent did next.
        const failure = this.#localDecision(turn) ?? this.#closeError ?? promptFailure(error);
        this.#terminate(failure);
        await this.closed;
        terminal = mapper.failed(failure.code);
      } finally {
        // Last events of a turn that ended some other way: first, while nothing can start a timer any more (`cancel()`
        // does nothing for an ended turn) and an observer's throw cannot change what was decided.
        turn.state = "ended";
        flushResolved(turn, (t, event) => { try { t.emit(event); } catch { /* the outcome is decided */ } });
        clearTimeout(timer);
        clearTimeout(turn.cancelTimer);
        offAbort();
        turn.sealed = true;
        this.#turn = undefined;
        this.#permissions.cancelAll("ended");
        if (!this.isClosed) this.#armTtl();
      }
    }
    try {
      emit(terminal);
    } catch {
      // An observer that throws cannot change how the turn ended.
    }
    return terminal;
  }

  /** Asks the agent to cancel the running turn; the process is killed if it ignores the request. */
  cancel(): void {
    this.#cancelTurn("EXECUTION_CANCELLED");
  }

  /** Answers a pending `interactive` permission request. Returns false when none matches. */
  respondPermission(interactionId: string, answer: string): boolean {
    return this.#permissions.respond(interactionId, answer);
  }

  /** Refuses a pending `interactive` permission request; no agent-supplied option id can turn it into an approval. */
  refusePermission(interactionId: string): boolean {
    return this.#permissions.refuse(interactionId);
  }

  /** Call on shutdown, expiry, change of revision, or revocation. Idempotent. */
  close(): Promise<void> {
    this.#shutdown();
    return this.closed;
  }

  #shutdown = (): void => this.#terminate(this.#disconnectError());

  #disconnectError(): AcpError {
    return new AcpError(
      this.#nativeId === undefined ? "ACP_UNAVAILABLE" : "ACP_SESSION_LOST",
    );
  }

  #armTtl(): void {
    clearTimeout(this.#ttl);
    this.#ttl = setTimeout(this.#shutdown, this.#ttlMs);
    this.#ttl.unref();
  }

  #localDecision(turn: ActiveTurn): AcpError | undefined {
    if (!turn.cancelCode) return undefined;
    return new AcpError(turn.cancelCode === "ACP_PROMPT_TIMEOUT" ? turn.cancelCode : "EXECUTION_CANCELLED");
  }

  #terminate(error: AcpError): void {
    if (this.#closeError) return;
    // A cancel or timeout already decided for the running turn is the cause, not the exit that followed it.
    this.#closeError = error = (this.#turn && this.#localDecision(this.#turn)) || error;
    clearTimeout(this.#ttl);
    this.#offLifetime();
    this.#permissions.cancelAll("closed");
    try {
      this.#connection.close(error);
    } catch {
      // A connection that cannot be closed must not keep the child alive.
    }
    // Kill if alive and destroy each pipe that exists; stderr after a short drain (bytes written just before a death).
    this.#owned.release(STDERR_DRAIN_MS);
    // `close` waits for every pipe; whatever holds one, `closed` ends after this bound.
    this.#closeTimer = setTimeout(() => this.#resolveClosed?.(), CLOSE_BOUND_MS);
    this.#closeTimer.unref();
  }

  #cancelTurn(code: NonNullable<ActiveTurn["cancelCode"]>): void {
    const turn = this.#turn;
    const nativeId = this.#nativeId;
    if (!turn || turn.cancelCode || !nativeId || this.isClosed || turn.state === "ended" || turn.sealed) return;
    turn.cancelCode = code;
    this.#permissions.cancelAll(code === "ACP_PROMPT_TIMEOUT" ? "timeout" : "cancelled");
    const failure = new AcpError(
      code === "ACP_PROMPT_TIMEOUT" ? code : "EXECUTION_CANCELLED",
    );
    turn.cancelTimer = setTimeout(
      () => this.#terminate(failure),
      this.#cancellationGraceMs,
    );
    const send = (): void => {
      try {
        void this.#connection.agent
          .notify(AGENT_METHODS.session_cancel, { sessionId: nativeId })
          .catch(() => {
            if (this.#turn === turn) this.#terminate(failure);
          });
      } catch {
        this.#terminate(failure); // a connection that cannot send the cancel: the session ends, the turn with it
      }
    };
    // Behind a selected answer that is on its way to the SDK: the answer, then the cancel (one macrotask, not a hop count).
    if (turn.answering) setImmediate(() => { if (!this.isClosed && this.#turn === turn && turn.state !== "ended" && !turn.sealed) send(); });
    else send();
  }

  #emit(turn: ActiveTurn, event: AcpExecutionEvent): void {
    if (turn.sealed) return;
    try {
      turn.emit(event);
    } catch {
      this.#terminate(new AcpError("ACP_PROMPT_FAILED"));
    }
  }

  #update(params: unknown): void {
    // The handler of a message the agent sent: whatever is wrong with the message, nothing leaves it. A message that
    // breaks the mapper ends the session with ACP_FRAME_INVALID (a limit the mapper enforces keeps its own code).
    try {
      // The envelope is checked before the session filter: params, a string session id and an object update (another session is ignored after that).
      const { sessionId, update } = readNotification(params);
      const departure = this.isClosed || sessionId !== this.#nativeId ? undefined : pinnedDeparture(update, this.#requiredMode, this.#requiredConfig);
      // The agent left the mode or an option the record pins: the turn fails and the session closes.
      if (departure) return this.#terminate(new AcpError(departure, `${departure === "ACP_MODE_UNAVAILABLE" ? "mode" : "option"} changed by the agent`));
      const turn = this.#turn;
      if (!turn || turn.cancelCode || this.isClosed || sessionId !== this.#nativeId) return;
      if (turn.state === "submitted") turn.state = "running";
      const events = turn.mapper.map(update as never);
      if (turn.mapper.textBytes > this.#limits.maxTurnTextBytes)
        return this.#terminate(new AcpError("ACP_OUTPUT_LIMIT"));
      for (const event of events) this.#emit(turn, event);
    } catch (error) {
      this.#terminate(error instanceof AcpError ? error : new AcpError("ACP_FRAME_INVALID"));
    }
  }

  async #permission(request: unknown): Promise<RequestPermissionResponse> {
    const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
    try {
      const turn = this.#turn;
      if (!turn || turn.cancelCode || this.isClosed || !isRequestFor(request, this.#nativeId)) return cancelled;
      if (turn.state === "submitted") turn.state = "running";
      // One order for an answer: `finalize` is the last turn-state check of what is written to the agent (nothing that
      // can run an observer stands between it and the return), the resolution event is built from that outcome and is
      // emitted only after the outcome was handed to the SDK (`deferResolved`), so a cancel from an observer follows the
      // answer on the wire and no resolution event follows the terminal event of its turn (`flushResolved` runs first).
      const { outcome, resolved } = await this.#permissions.decide(
        request,
        turn.correlationId,
        (event) => this.#emit(turn, event),
        (decided) => {
          if (this.#turn !== turn || turn.sealed) return { outcome: { outcome: "cancelled" }, cause: "ended" };
          if (this.isClosed) return { outcome: { outcome: "cancelled" }, cause: "closed" };
          if (turn.cancelCode) return { outcome: { outcome: "cancelled" }, cause: turn.cancelCode === "ACP_PROMPT_TIMEOUT" ? "timeout" : "cancelled" };
          return { outcome: decided };
        },
      );
      // A last synchronous look after the await: what is written is `cancelled` whenever the turn was cancelled or
      // ended while the broker was resolving, and the event says what is written.
      if (outcome.outcome === "selected" && (this.#turn !== turn || turn.sealed || this.isClosed || turn.cancelCode)) {
        if (resolved) deferResolved(turn, { ...resolved, answer: "cancelled", resolvedBy: "auto-deny" }, (t, event) => this.#emit(t, event));
        return cancelled;
      }
      if (resolved) deferResolved(turn, resolved, (t, event) => this.#emit(t, event));
      if (outcome.outcome === "selected") {
        // The SDK writes this answer in the microtasks that follow; a `session/cancel` of the same turn goes out after them.
        turn.answering = true;
        setImmediate(() => { turn.answering = false; });
      }
      return { outcome };
    } catch {
      return cancelled; // a request the broker cannot read is not approved
    }
  }
}
