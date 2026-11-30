import { TaskState } from "@a2a-js/sdk";
import type { AgentExecutionEvent, ExecutionEventBus, ExecutionEventBusManager, ServerCallContext } from "@a2a-js/sdk/server";
import { cancelScope } from "./cancel-scope.js";
import { dzupOwnerResolver } from "./identity.js";
import { BEGUN_OPERATION_KEY_STATE } from "./recovery-port.js";

/**
 * The event lanes of the request handler (A2A-CARRIER-FENCE-CI-FOLLOWUP-USER1-20261129-R1, moved unchanged from request-handler.ts):
 * the hub, the lanes, the cancel views and the cancel-origin rule. The handler passes in its fixed logging helper.
 */

/** Fence mode: set on the cancel request's context once its claim committed; it addresses the cancel to that operation (O17C L3). */
export const CANCEL_BINDING_STATE = "dzup.a2a.cancelBinding";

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
      try { call(entry.fn); } catch { this.hub.logFixedAndSanitize(undefined, "a2a.v1.bus-listener"); }
    }
  }
}

/** The task's shared hub in one process: the lanes of its send requests and the views of its cancel and resubscribe requests. */
class Hub {
  readonly lanes = new Set<Lane>();
  readonly views = new Set<View>();
  constructor(readonly logFixedAndSanitize: (context: ServerCallContext | undefined, label: string) => Error) {}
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
export class LaneEventBusManager implements ExecutionEventBusManager {
  private readonly hubs = new Map<string, Hub>();
  /** The request handler's fixed, payload-free logging helper, which every hub hands to its lanes and views. */
  constructor(private readonly logFixedAndSanitize: (context: ServerCallContext | undefined, label: string) => Error) {}

  private key(taskId: string, context: ServerCallContext | undefined): string {
    return JSON.stringify([context?.tenant ?? "", context ? dzupOwnerResolver(context) : "", taskId]);
  }

  createOrGetByTaskId(taskId: string, context?: ServerCallContext): ExecutionEventBus {
    const key = this.key(taskId, context);
    let hub = this.hubs.get(key);
    if (!hub) { hub = new Hub(this.logFixedAndSanitize); this.hubs.set(key, hub); }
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
