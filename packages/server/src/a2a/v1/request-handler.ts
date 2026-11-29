import { randomUUID } from "node:crypto";
import { Task, TaskState, taskStateToJSON } from "@a2a-js/sdk";
import type { AgentCard, CancelTaskRequest, GetTaskRequest, SendMessageRequest } from "@a2a-js/sdk";
import { JsonRpcTaskNotCancelableError } from "@a2a-js/sdk/errors";
import {
  DefaultExecutionEventBusManager,
  DefaultRequestHandler,
  InMemoryTaskStore,
  JsonRpcTransportHandler,
  AgentEvent,
  RequestContext,
  ServerCallContext as SdkServerCallContext,
} from "@a2a-js/sdk/server";
import type { AgentExecutionEvent, AgentExecutor, ExecutionEventBus, ExecutionEventBusManager, ServerCallContext, TaskStore } from "@a2a-js/sdk/server";
import type { Context } from "hono";
import { logRouteError } from "../../routes/route-error.js";
import { cancelScope, isCancelInFlight, withCancelKeyInFlight } from "./cancel-scope.js";
import { dzupOwnerResolver } from "./identity.js";
import type { A2AV1ExecutionHandle, A2AV1Recovery, OperationRow } from "./operation-store.js";
import {
  BEGUN_OPERATION_KEY_STATE, CANCEL_REFUSED_TEXT, OperationRefusedError, RECOVERY_REQUIRED_TEXT, cancelGuardRefuses, isDispatchOutstanding, shouldProjectRecovery,
} from "./recovery-port.js";
import { requestStopSafely, resolveClaimedOperation } from "./recovery-scanner.js";

export type { AgentExecutor, TaskStore } from "@a2a-js/sdk/server";

export interface A2AV1Config {
  executor: AgentExecutor;
  taskStore?: TaskStore;
  /** M3a: one instance per process boot (see createA2AV1Recovery). Absent = M2 behaviour, unchanged. */
  recovery?: A2AV1Recovery;
}

export interface A2AV1HandlerConfig extends A2AV1Config {
  agentCard: AgentCard;
}

export interface A2AV1Handler {
  handler: JsonRpcTransportHandler;
  card: AgentCard;
}

/** Set by the safe executor per call; the executor reads its own operation key here. */
const OPERATION_KEY_STATE = "dzup.a2a.operationKey";
/** Fence mode: the executor's per-call copy carries the one-shot handle for `releaseExecution` (DES 3.1). */
const EXECUTION_STATE = "dzup.a2a.execution";
/** Fence mode: set on the cancel request's context once its claim committed; it addresses the cancel to that operation (O17C L3). */
const CANCEL_BINDING_STATE = "dzup.a2a.cancelBinding";

class DzupRequestHandler extends DefaultRequestHandler {
  recovery?: A2AV1Recovery;

  /**
   * A retry of a messageId whose operation already has a recovery state is refused before the SDK runs: an executor rejection would
   * make the SDK persist a synthetic FAILED over a task whose Worker effect is attached or unproven.
   */
  private async refuseRetryUnderRecovery(params: SendMessageRequest, context: ServerCallContext): Promise<void> {
    const recovery = this.recovery;
    const message = params.message;
    if (!recovery || !message?.taskId || !message.messageId) return;
    let refused: boolean;
    try {
      refused = await recovery.retryUnderRecovery(context, message.taskId, message.messageId);
    } catch (error) {
      throw logAndSanitize(context, "a2a.v1.recovery", error);
    }
    if (refused) throw new Error(GENERIC_ERROR);
  }

  override async sendMessage(params: SendMessageRequest, context: ServerCallContext) {
    await this.refuseRetryUnderRecovery(params, context);
    return super.sendMessage(params, context);
  }

  override async *sendMessageStream(params: SendMessageRequest, context: ServerCallContext) {
    await this.refuseRetryUnderRecovery(params, context);
    yield* super.sendMessageStream(params, context);
  }

  override async getTask(params: GetTaskRequest, context: ServerCallContext) {
    const task = await super.getTask(params, context);
    const recovery = this.recovery;
    if (!recovery) return task;
    // Projection happens here, never in store.load: the SDK re-saves a loaded task and a marker would be persisted.
    let operation;
    try {
      operation = await recovery.latest(context, task.id);
    } catch (error) {
      throw logAndSanitize(context, "a2a.v1.recovery", error);
    }
    if (!shouldProjectRecovery(operation, taskStateToJSON(task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED))) return task;
    const json = Task.toJSON(task) as Record<string, unknown>;
    json.status = {
      ...(json.status as Record<string, unknown>),
      message: { messageId: "dzup-recovery-required", role: "ROLE_AGENT", parts: [{ text: RECOVERY_REQUIRED_TEXT, mediaType: "text/plain" }] },
    };
    json.metadata = { ...((json.metadata as Record<string, unknown> | undefined) ?? {}), dzupRecovery: "required" };
    return Task.fromJSON(json);
  }

  override async cancelTask(params: CancelTaskRequest, context: ServerCallContext) {
    // M3b round 3: while a cancel is in flight every error reachable from it (task-store load and save wrappers, the SDK cancel, getTask's
    // projection read, redaction of persisted text, the event bus) is logged only as a fixed payload-free record. See cancelScope.
    return withCancelInFlight(context, params.id, () => cancelScope.run(true, () => this.cancelTaskScoped(params, context)));
  }

  private async cancelTaskScoped(params: CancelTaskRequest, context: ServerCallContext) {
    // The SDK makes repeat cancellation idempotent. M1 requires -32002 for
    // every terminal task, including one already canceled. getTask preserves
    // the SDK's owner/tenant check and not-found response before this check.
    const task = await super.getTask({ id: params.id, tenant: "" }, context);
    if (task.status?.state === TaskState.TASK_STATE_CANCELED) {
      throw new JsonRpcTaskNotCancelableError();
    }
    const recovery = this.recovery;
    if (recovery) {
      const taskState = taskStateToJSON(task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED);
      let operation;
      try {
        operation = await recovery.latest(context, task.id);
      } catch {
        throw logFixedAndSanitize(context, "a2a.v1.recovery.cancel");
      }
      if (recovery.port !== undefined && typeof recovery.claimCancel === "function") {
        // M3b: with a port the handler-owned cancel flow supersedes the guard, but only while a dispatch can still be outstanding.
        // INPUT_REQUIRED and AUTH_REQUIRED keep the M2 synthetic cancel (no Worker effect to stop), except behind a held-back cancel.
        if (operation && isDispatchOutstanding(taskState)) return this.cancelWithPropagation(params, context, task, recovery);
        if (operation?.state === "cancel_pending" && !isTerminalState(taskState)) throw new JsonRpcTaskNotCancelableError({ message: CANCEL_REFUSED_TEXT });
      } else if (cancelGuardRefuses(operation, taskState, recovery.bootId)) {
        throw new JsonRpcTaskNotCancelableError({ message: CANCEL_REFUSED_TEXT });
      }
    }
    return super.cancelTask(params, context);
  }

  /**
   * Handler-owned cancel: a durable cancel intent (the claim), the hold-back of the SDK's own CANCELED save, the SDK's cancel path (a live
   * task's executor is called by the SDK; an orphan has no bus and is not), one optional stop request, then ONE inspect. CANCELED is
   * written only on a receipted `stopped` or `not_applied`; anything uncertain leaves `recovery_required` and the stored task is returned.
   */
  private async cancelWithPropagation(params: CancelTaskRequest, context: ServerCallContext, task: Task, recovery: A2AV1Recovery) {
    let claimed: OperationRow | undefined;
    const token = randomUUID();
    try {
      claimed = await recovery.claimCancel(context, task.id, token);
      if (!claimed) {
        // Nothing claimable: a resolved operation of a still non-terminal task is the M2 path; an unexpired claim by another actor, a
        // superseded generation or anything else is -32002 (the wire text is the M1 fixed one).
        const current = await recovery.latest(context, task.id);
        if (current?.state === "resolved") return super.cancelTask(params, context);
      }
    } catch {
      throw logFixedAndSanitize(context, "a2a.v1.recovery.cancel");
    }
    if (!claimed) throw new JsonRpcTaskNotCancelableError({ message: CANCEL_REFUSED_TEXT });
    // O17C L3: the claimed row's key, never the route read above; no lane begun after this claim can carry it.
    if (recovery.fenced) context.state.set(CANCEL_BINDING_STATE, claimed.operationKey);
    try {
      await super.cancelTask(params, context);
    } catch (error) {
      // The SDK saves CANCELED itself; the hold-back drops that save and the SDK then raises TaskNotCancelableError (recognised by name or
      // reason, never instanceof: the server bundle and @a2a-js/sdk/errors each define their own class). Any error other than a missing
      // task, including a generic one from a rejecting executor, leaves the claim held and the flow continues to the inspect.
      if (isTaskNotFound(error)) {
        // A2A-M3B-F1F2-FIX-20261112-R1 F2: the task vanished after the claim. Flag the row as below (best effort, token-fenced) and keep
        // the SDK's fixed not-found answer (-32001), which carries no stored or driver text.
        try {
          await recovery.finish(claimed, token, { recoveryState: "recovery_required" });
        } catch { /* the claim expires */ }
        throw error;
      }
    }
    try {
      const now = await super.getTask({ id: task.id, tenant: "" }, context);
      if (!isTerminalState(taskStateToJSON(now.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED))) {
        await requestStopSafely(recovery, recovery.port, claimed, recovery.inspectTimeoutMs);
      }
      await resolveClaimedOperation(recovery, claimed, token, recovery.port, recovery.inspectTimeoutMs);
    } catch {
      // A2A-M3B-F1F2-FIX-20261112-R1 F2: as the scanner does, a failure after the claim leaves a visible, re-cancellable and
      // late-result-capable row (recovery_required). Only if that token-fenced write fails too does the claim expire.
      try {
        await recovery.finish(claimed, token, { recoveryState: "recovery_required" });
      } catch { /* the claim expires */ }
      throw logFixedAndSanitize(context, "a2a.v1.recovery.cancel");
    }
    // The stored task is the truth (never the SDK's object): CANCELED only on a receipted stop; a task that finished first is -32002.
    const stored = await this.getTask({ id: task.id, tenant: "" }, context);
    const storedState = stored.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED;
    if (storedState === TaskState.TASK_STATE_CANCELED) return stored;
    if (isTerminalState(taskStateToJSON(storedState))) throw new JsonRpcTaskNotCancelableError({ message: CANCEL_REFUSED_TEXT });
    return stored;
  }
}

const TERMINAL_NAMES = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"]);
const isTerminalState = (state: string): boolean => TERMINAL_NAMES.has(state);

/** By name or reason: the SDK's error classes are defined twice (server bundle and @a2a-js/sdk/errors), so instanceof is unreliable. */
function isTaskNotFound(error: unknown): boolean {
  try {
    const e = error as { name?: unknown; toErrorInfo?: () => { reason?: unknown } };
    const reason = typeof e?.toErrorInfo === "function" ? e.toErrorInfo().reason : undefined;
    return e?.name === "TaskNotFoundError" || reason === "TASK_NOT_FOUND";
  } catch {
    return false;
  }
}

const GENERIC_ERROR = "Internal server error";

/**
 * M3b: the cancel path logs only a fixed, payload-free record (the label), never the original error: no message, stack, id or scope reaches
 * the logger. Total like logAndSanitize.
 */
function logFixedAndSanitize(context: ServerCallContext | undefined, label: string): Error {
  try {
    const route = context?.state.get("dzup.a2a.route") as Context | undefined;
    const requestInfo = route ?? { req: { method: "POST", path: "/a2a" } as Context["req"] };
    const fixed = new Error(`${label} failed`);
    fixed.stack = `${fixed.name}: ${fixed.message}`;
    logRouteError(requestInfo, label, fixed);
    return new Error(GENERIC_ERROR);
  } catch {
    return new Error(GENERIC_ERROR);
  }
}

function cancelKey(context: ServerCallContext, taskId: string): string {
  return JSON.stringify([context.tenant, dzupOwnerResolver(context), taskId]);
}
function cancelScoped(context: ServerCallContext | undefined, taskId: string | undefined): boolean {
  if (cancelScope.getStore() === true) return true;
  if (!context || taskId === undefined) return false;
  try {
    return isCancelInFlight(cancelKey(context, taskId));
  } catch {
    return false;
  }
}
async function withCancelInFlight<T>(context: ServerCallContext, taskId: string, run: () => Promise<T>): Promise<T> {
  let key: string | undefined;
  try {
    key = cancelKey(context, taskId);
  } catch {
    key = undefined;
  }
  return withCancelKeyInFlight(key, run);
}

/** Inside a cancel (its async scope, or a store call for a task with a cancel in flight): fixed record only. Outside: unchanged. */
function logTaskScoped(context: ServerCallContext | undefined, taskId: string | undefined, label: string, error: unknown): Error {
  return cancelScoped(context, taskId) ? logFixedAndSanitize(context, label) : logAndSanitizeGeneric(context, label, error);
}

/** Inside a cancel: fixed record only. Outside: the original generic logging, unchanged. */
function logAndSanitize(context: ServerCallContext | undefined, label: string, error: unknown): Error {
  if (cancelScope.getStore() === true) return logFixedAndSanitize(context, label);
  return logAndSanitizeGeneric(context, label, error);
}

/** Total: a hostile error object (throwing getters, toJSON) must never escape or leak. */
function logAndSanitizeGeneric(context: ServerCallContext | undefined, label: string, error: unknown): Error {
  try {
    const route = context?.state.get("dzup.a2a.route") as Context | undefined;
    const requestInfo = route ?? { req: { method: "POST", path: "/a2a" } as Context["req"] };
    logRouteError(requestInfo, label, error);
    return new Error(GENERIC_ERROR);
  } catch {
    return new Error(GENERIC_ERROR);
  }
}

const EVENT_KINDS = new Set(["task", "message", "statusUpdate", "artifactUpdate"]);
const SDK_FAILURE_PREFIXES = ["Event processing loop failed:", "Agent execution error:"];

/**
 * Single choke point: the SDK persists "Event processing loop failed: <message>"
 * into FAILED status and history. Whatever raised the message, a persisted copy
 * only ever carries the generic safe text; the original is logged first.
 * Mutates in place so the SDK's in-memory current task matches what is stored.
 */
function redactSdkFailureText(task: Task, context: ServerCallContext): void {
  const messages = [task.status?.message, ...(task.history ?? [])];
  for (const message of messages) {
    for (const part of message?.parts ?? []) {
      const content = part.content;
      if (content?.$case !== "text") continue;
      const prefix = SDK_FAILURE_PREFIXES.find((p) => content.value.startsWith(p));
      if (prefix !== undefined) {
        const error = logTaskScoped(context, task.id, "a2a.v1.persisted-failure", new Error(content.value));
        content.value = `${prefix} ${error.message}`;
      }
    }
  }
}

type PartCarrier = { parts?: Array<{ content?: { $case?: string } }> } | undefined;

/** The admitted surface is text only: every part an executor publishes must be a text part. */
function assertTextOnlyEvent(kind: string, data: Record<string, unknown>): void {
  const carriers: PartCarrier[] = [];
  const status = data.status as { message?: PartCarrier } | undefined;
  if (kind === "message") carriers.push(data as PartCarrier);
  if (status?.message) carriers.push(status.message);
  for (const message of (data.history as PartCarrier[] | undefined) ?? []) carriers.push(message);
  const artifacts = [...((data.artifacts as PartCarrier[] | undefined) ?? [])];
  if (data.artifact) artifacts.push(data.artifact as PartCarrier);
  carriers.push(...artifacts);
  for (const carrier of carriers) {
    // A2A 1.0: parts are required, at least one. The store rejects empty parts, so reject them here too.
    if (!carrier?.parts?.length) throw new Error("A2A v1 requires at least one part")
    for (const part of carrier.parts) {
      if (part?.content?.$case !== "text") throw new Error("A2A v1 only serves text parts");
    }
  }
}

/** Copies the host-visible request context so the executor cannot mutate state the SDK reads later. */
function copyRequestContext(request: RequestContext, operationKey?: string, execution?: A2AV1ExecutionHandle): RequestContext {
  let context = request.context;
  if (operationKey !== undefined) {
    // Per-call copy with its own state Map: an executor that replaces the entry changes only its own call.
    const state = new Map(request.context.state);
    state.set(OPERATION_KEY_STATE, operationKey);
    if (execution !== undefined) state.set(EXECUTION_STATE, execution);
    context = new SdkServerCallContext({
      requestedExtensions: request.context.requestedExtensions, user: request.context.user, tenant: request.context.tenant,
      requestedVersion: request.context.requestedVersion, state,
    });
  }
  return new RequestContext(
    structuredClone(request.request),
    request.taskId,
    request.contextId,
    context,
    request.task ? structuredClone(request.task) : undefined,
    request.referenceTasks ? structuredClone(request.referenceTasks) : undefined
  );
}

/**
 * Events are detached (structured-cloned) at the bus boundary so a hostile
 * getter or unclonable value fails here, inside the executor call, where the
 * failure is logged and replaced by the generic message, not later inside the
 * SDK's background loop.
 */
function sanitizeEventBus(bus: ExecutionEventBus, context: ServerCallContext | undefined, label: string, fixedLogs = false, taskId?: string): ExecutionEventBus {
  // taskId: the execute bus runs in the sendMessage chain, outside a later cancel's async scope, so it also consults the in-flight registry.
  const failure = (error: unknown): Error => (fixedLogs ? logFixedAndSanitize(context, label) : taskId !== undefined ? logTaskScoped(context, taskId, label, error) : logAndSanitize(context, label, error));
  // Host listeners get a detached copy of each event and cannot throw into the SDK's dispatch.
  const guarded = new WeakMap<object, (...args: unknown[]) => void>();
  const guard = (listener: unknown): never => {
    const fn = listener as (...args: unknown[]) => void;
    let safe = guarded.get(fn);
    if (!safe) {
      safe = (...args: unknown[]) => {
        try {
          fn(...args.map((arg) => (typeof arg === "object" && arg !== null ? structuredClone(arg) : arg)));
        } catch (error) {
          failure(error);
        }
      };
      guarded.set(fn, safe);
    }
    return safe as never;
  };
  const wrapped: ExecutionEventBus = {
    publish(event) {
      let detached: typeof event;
      try {
        // Read each field once and publish a fresh object: no getter, accessor or
        // unknown kind from the host ever reaches the SDK's listeners or switch.
        const { kind, data } = event as { kind: unknown; data: unknown };
        if (!EVENT_KINDS.has(kind as string) || typeof data !== "object" || data === null || Array.isArray(data)) {
          throw new Error("invalid A2A v1 executor event");
        }
        const cloned = structuredClone(data);
        assertTextOnlyEvent(kind as string, cloned as Record<string, unknown>);
        // A first returnImmediately response is the detached event itself, not the stored copy.
        if (kind === "task" && context) redactSdkFailureText(cloned as Task, context);
        detached = { kind, data: cloned } as typeof event;
      } catch (error) {
        throw failure(error);
      }
      bus.publish(detached);
    },
    on(eventName: never, listener: never) { bus.on(eventName, guard(listener)); return wrapped; },
    off(eventName: never, listener: never) { bus.off(eventName, guard(listener)); return wrapped; },
    once(eventName: never, listener: never) { bus.once(eventName, guard(listener)); return wrapped; },
    removeAllListeners(eventName) { bus.removeAllListeners(eventName); return wrapped; },
    finished() { bus.finished(); },
  };
  return wrapped;
}

const TERMINAL_EVENT_STATES = new Set([TaskState.TASK_STATE_COMPLETED, TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_CANCELED, TaskState.TASK_STATE_REJECTED]);
const KEPT_STATES = new Set([TaskState.TASK_STATE_INPUT_REQUIRED, TaskState.TASK_STATE_AUTH_REQUIRED]);
const eventState = (event: AgentExecutionEvent): TaskState | undefined =>
  event.kind === "statusUpdate" || event.kind === "task" ? event.data.status?.state : undefined;
const isTerminalEvent = (event: AgentExecutionEvent): boolean => {
  const state = eventState(event);
  return state !== undefined && TERMINAL_EVENT_STATES.has(state);
};

type Entry<F> = { fn: F; once: boolean };

/** Own listeners of one lane or view. Each listener is called separately and its error is caught with a fixed record (O17C L4). */
abstract class Endpoint implements ExecutionEventBus {
  private events: Array<Entry<(event: AgentExecutionEvent) => void>> = [];
  private finishes: Array<Entry<() => void>> = [];
  constructor(readonly hub: Hub) {}
  abstract publish(event: AgentExecutionEvent): void;
  on(name: "event" | "finished", fn: never): this { (name === "event" ? this.events : this.finishes).push({ fn, once: false } as never); return this; }
  once(name: "event" | "finished", fn: never): this { (name === "event" ? this.events : this.finishes).push({ fn, once: true } as never); return this; }
  off(name: "event" | "finished", fn: never): this {
    const list: Array<Entry<unknown>> = name === "event" ? this.events : this.finishes;
    for (let i = list.length - 1; i >= 0; i--) if (list[i]!.fn === fn) { list.splice(i, 1); break; }
    return this;
  }
  removeAllListeners(name?: "event" | "finished"): this {
    if (name === undefined || name === "event") this.events = [];
    if (name === undefined || name === "finished") this.finishes = [];
    return this;
  }
  /** Own delivery only. */
  deliver(event: AgentExecutionEvent): void { this.run(this.events, (fn) => fn(event)); }
  finished(): void { this.run(this.finishes, (fn) => fn()); }
  private run<F>(list: Array<Entry<F>>, call: (fn: F) => void): void {
    for (const entry of [...list]) {
      if (entry.once) list.splice(list.indexOf(entry), 1);
      try { call(entry.fn); } catch { logFixedAndSanitize(undefined, "a2a.v1.bus-listener"); }
    }
  }
}

/** The task's shared hub in one process: the lanes of its send requests and the views of its cancel and resubscribe requests. */
class Hub {
  readonly lanes = new Set<Lane>();
  readonly views = new Set<View>();
}

/** L1: one lane per send request. L2: its events reach its own listeners, and, once its request has begun, the resubscribers and cancel views bound to its key. */
/**
 * The cancel-origin rule (fence mode, one helper for every publication point). A publication is cancel-origin when it is made on a
 * cancel view, or on any lane from inside a cancel's async scope: the host's cancelTask and port calls, everything they call
 * synchronously or after an await, the listeners they trigger, and the timers and continuations they create, even ones that run
 * after the cancel request ended. A
 * cancel-origin CANCELED follows the fenced CANCELED path (its own queue; from a view also the claimed lane; the store decides it
 * under the task lock). Any other cancel-origin terminal is delivered nowhere (a view also ends its own drain), and a cancel-origin
 * non-terminal event reaches a view's own queue only (saved without a key, so R-STATE refuses a state change), never a lane.
 * Boundary: a continuation of a promise the lock holder created before the cancel runs in the holder's own context; what it
 * publishes is the holder's own outcome, which the store accepts only from the latest operation's request while its lock is granted.
 */
function cancelOriginVerdict(event: AgentExecutionEvent, onLane: boolean): "deliver" | "drop" | "drop-and-end" {
  if (eventState(event) === TaskState.TASK_STATE_CANCELED) return "deliver";
  if (isTerminalEvent(event)) return onLane ? "drop" : "drop-and-end";
  return onLane ? "drop" : "deliver";
}

class Lane extends Endpoint {
  /** The executor returned and L4 kept the lane on an interrupted state. */
  kept = false;
  constructor(hub: Hub, private readonly context: ServerCallContext | undefined) { super(hub); }
  begunKey(): string | undefined {
    const key = this.context?.state.get(BEGUN_OPERATION_KEY_STATE);
    return typeof key === "string" ? key : undefined;
  }
  /**
   * Inside a cancel's async scope (CF-CODE-R2-01), decided at publication whichever bus object was used. Not narrowed to a cancel
   * still in flight: a timer or continuation the cancel created keeps its scope after the cancel request ended, and is still
   * cancel-origin. The cost: an execution whose work a cancel callback drives (even of another task) is not heard on its lane;
   * the receipted inspect or recovery decides it.
   */
  private cancelOrigin(): boolean {
    return cancelScope.getStore() === true;
  }
  publish(event: AgentExecutionEvent): void {
    if (this.cancelOrigin() && cancelOriginVerdict(event, true) !== "deliver") return;
    const key = this.begunKey();
    this.deliver(event);
    if (key === undefined) return;
    for (const view of [...this.hub.views]) if (view.resubscribe || view.binding === key) view.deliver(event);
  }
}

/** L3: a cancel view bound to a claimed key reaches, with a terminal event only, the lane begun under that key; others reach themselves. */
class View extends Endpoint {
  constructor(hub: Hub, readonly binding: string | undefined, readonly resubscribe: boolean) { super(hub); }
  publish(event: AgentExecutionEvent): void {
    // Every publication on a cancel view is cancel-origin: a terminal other than CANCELED goes nowhere and ends this view's drain.
    if (cancelOriginVerdict(event, false) === "drop-and-end") {
      this.finished();
      return;
    }
    this.deliver(event);
    if (this.binding === undefined || !isTerminalEvent(event)) return;
    for (const lane of [...this.hub.lanes]) if (lane.begunKey() === this.binding) lane.deliver(event);
  }
}

/**
 * R-LANE (O17C 3 (a)), fence mode only: replaces the SDK's one shared bus per task. A send request's `ResultManager` therefore receives
 * only its own execution's events, plus the terminal of a cancel claimed on its own operation key, so R-STATE's begun key identifies
 * the execution behind every non-terminal event it saves.
 */
class LaneEventBusManager implements ExecutionEventBusManager {
  private readonly hubs = new Map<string, Hub>();

  private key(taskId: string, context: ServerCallContext | undefined): string {
    return JSON.stringify([context?.tenant ?? "", context ? dzupOwnerResolver(context) : "", taskId]);
  }

  createOrGetByTaskId(taskId: string, context?: ServerCallContext): ExecutionEventBus {
    const key = this.key(taskId, context);
    let hub = this.hubs.get(key);
    if (!hub) { hub = new Hub(); this.hubs.set(key, hub); }
    const lane = new Lane(hub, context);
    hub.lanes.add(lane);
    return lane;
  }

  /** The SDK calls this only from cancelTask (inside the cancel scope) and resubscribe; no open lane means no bus. */
  getByTaskId(taskId: string, context?: ServerCallContext): ExecutionEventBus | undefined {
    const hub = this.hubs.get(this.key(taskId, context));
    if (!hub || hub.lanes.size === 0) return undefined;
    const cancel = cancelScope.getStore() === true;
    const binding = cancel ? context?.state.get(CANCEL_BINDING_STATE) : undefined;
    const view = new View(hub, typeof binding === "string" ? binding : undefined, !cancel);
    hub.views.add(view);
    return view;
  }

  cleanupByTaskId(taskId: string, context?: ServerCallContext): void {
    const key = this.key(taskId, context);
    const hub = this.hubs.get(key);
    if (!hub) return;
    for (const lane of [...hub.lanes]) this.close(hub, lane);
    this.drop(key, hub);
  }

  /**
   * L4: always owns the bus. An unbegun lane closes at its settle. A begun lane is kept on its own interrupted state; otherwise it closes
   * with the resubscribe views and the cancel views bound to its key, and, as the base's cleanup did, with the earlier lanes kept on an
   * interrupted state. The hub goes, with every view left, when no lane is open.
   */
  settleByTaskId(taskId: string, bus: ExecutionEventBus, lastState: TaskState | undefined, context: ServerCallContext): boolean {
    if (!(bus instanceof Lane)) return false;
    const hub = bus.hub;
    const key = bus.begunKey();
    if (key !== undefined && lastState !== undefined && KEPT_STATES.has(lastState)) {
      bus.kept = true;
      return true;
    }
    this.close(hub, bus);
    if (key !== undefined) {
      for (const view of [...hub.views]) if (view.resubscribe || view.binding === key) this.close(hub, view);
      for (const lane of [...hub.lanes]) if (lane.kept) this.close(hub, lane);
    }
    if (hub.lanes.size === 0) this.drop(this.key(taskId, context), hub);
    return true;
  }

  private close(hub: Hub, endpoint: Lane | View): void {
    if (endpoint instanceof Lane) hub.lanes.delete(endpoint);
    else hub.views.delete(endpoint);
    endpoint.finished();
  }

  private drop(key: string, hub: Hub): void {
    for (const view of [...hub.views]) this.close(hub, view);
    if (this.hubs.get(key) === hub) this.hubs.delete(key);
  }
}

/**
 * The SDK copies any error raised while it processes events in the background
 * (after a returnImmediately response) into a persisted FAILED task message.
 * Store failures are the only host-supplied source of such errors, so they are
 * logged and replaced by the generic safe message before the SDK sees them.
 */
function sanitizeTaskStore(store: TaskStore): TaskStore {
  return {
    async load(taskId, context) {
      try {
        const raw = await store.load(taskId, context);
        if (!raw) return raw;
        // Detach so host-store objects (accessors, toJSON, shared references) never reach the SDK or serializer.
        const loaded = structuredClone(raw);
        redactSdkFailureText(loaded, context);
        return loaded;
      } catch (error) {
        throw logTaskScoped(context, taskId, "a2a.v1.task-store", error);
      }
    },
    async save(task, context) {
      try {
        redactSdkFailureText(task, context);
        return await store.save(task, context);
      } catch (error) {
        throw logTaskScoped(context, task.id, "a2a.v1.task-store", error);
      }
    },
    async list(params, context) {
      try {
        return await store.list(params, context);
      } catch (error) {
        throw logAndSanitize(context, "a2a.v1.task-store", error);
      }
    },
  };
}

export function createA2AV1Handler({
  agentCard,
  executor,
  taskStore = new InMemoryTaskStore(dzupOwnerResolver),
  recovery,
}: A2AV1HandlerConfig): A2AV1Handler {
  // M3b: cancel propagation needs the store to hold back the SDK's own CANCELED save; a store that cannot report it is refused.
  if (recovery?.port !== undefined && (taskStore as { cancelHoldBack?: unknown }).cancelHoldBack !== true) {
    throw new Error("A2A v1 cancel propagation requires a task store constructed with the cancel hold-back");
  }
  // Fence mode: R-STATE and the fenced hold-back live in the store, so it must serve this very recovery instance (DES 3.1).
  if (recovery?.fenced && (taskStore as { fence?: unknown }).fence !== recovery) {
    throw new Error("A2A v1 execution fence requires a task store bound to the same fence");
  }
  // The SDK turns executor rejections into FAILED task messages. Sanitize before
  // that conversion so a later GetTask cannot disclose the original exception.
  const safeStore = sanitizeTaskStore(taskStore);
  const safeExecutor: AgentExecutor = {
    async execute(request, bus) {
      try {
        // M3a: the operation row is committed before the executor runs, so a crash after the call always leaves a key to inspect.
        // A refused begin (a message already under recovery) never invokes the executor.
        let began: { operationKey: string; execution?: A2AV1ExecutionHandle } | undefined;
        if (recovery) {
          try {
            began = await recovery.begin(request.context, request.taskId, request.userMessage.messageId);
          } catch (error) {
            if (error instanceof OperationRefusedError) {
              // A claim landed after the retry pre-check. An executor rejection would make the SDK persist a synthetic FAILED over a
              // task whose effect is attached or unproven, so re-publish the stored task unchanged instead; the executor is not invoked.
              // Fence mode: also R-ONE, a stand-down and a fence failure; the bus is this request's own lane (O17C L2).
              const stored = await safeStore.load(request.taskId, request.context);
              if (stored) {
                bus.publish(AgentEvent.task(stored));
                return;
              }
            }
            throw error;
          }
          // Fence mode: this request's later saves carry the key (R-STATE), and its lane counts as begun (R-LANE); before the executor runs.
          if (recovery.fenced) request.context.state.set(BEGUN_OPERATION_KEY_STATE, began.operationKey);
        }
        await executor.execute(copyRequestContext(request, began?.operationKey, began?.execution), sanitizeEventBus(bus, request.context, "a2a.v1.execute", false, request.taskId));
      } catch (error) {
        throw logTaskScoped(request.context, request.taskId, "a2a.v1.execute", error);
      }
    },
    async cancelTask(taskId, bus) {
      try {
        await executor.cancelTask(taskId, sanitizeEventBus(bus, undefined, "a2a.v1.cancel", true));
      } catch {
        throw logFixedAndSanitize(undefined, "a2a.v1.cancel");
      }
    },
  };
  const requestHandler = new DzupRequestHandler(
    agentCard,
    safeStore,
    safeExecutor,
    recovery?.fenced ? new LaneEventBusManager() : new DefaultExecutionEventBusManager(dzupOwnerResolver),
    undefined,
    undefined,
    undefined,
    undefined,
    { validateInputModes: true }
  );
  requestHandler.recovery = recovery;
  return { handler: new JsonRpcTransportHandler(requestHandler), card: agentCard };
}
