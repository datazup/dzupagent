import { RequestError } from "@agentclientprotocol/sdk";
import type { AcpUpdateMapper, AcpExecutionEvent, AcpTurnState } from "./event-mapping.js";
import { errorCodeOf } from "./agent-read.js";
export interface ActiveTurn {
  state: AcpTurnState;
  readonly mapper: AcpUpdateMapper;
  readonly emit: (event: AcpExecutionEvent) => void;
  readonly correlationId?: string | undefined;
  cancelCode?: "EXECUTION_CANCELLED" | "ACP_PROMPT_TIMEOUT";
  cancelTimer?: ReturnType<typeof setTimeout>;
  /** Set once the turn is over: later events of this turn are dropped. */
  sealed?: boolean;
  /** Resolution events of permission requests, waiting to be emitted after their outcome was handed to the SDK. */
  resolved?: AcpExecutionEvent[];
  flush?: ReturnType<typeof setImmediate>;
  /** A selected answer was returned to the SDK and one macrotask has not passed: a `session/cancel` waits for it. */
  answering?: boolean;
}

/**
 * A permission resolution event is emitted AFTER the outcome was handed to the SDK, across a macrotask boundary
 * (`setImmediate`): by then the SDK has queued the response on the same ordered stream, so a `cancel()` or `close()`
 * called by an observer of this event follows the answer on the wire. The terminal path flushes what is left first.
 */
export function deferResolved(turn: ActiveTurn, event: AcpExecutionEvent, emit: (turn: ActiveTurn, event: AcpExecutionEvent) => void): void {
  (turn.resolved ??= []).push(event);
  turn.flush ??= setImmediate(() => flushResolved(turn, emit));
}

/** Emits the waiting resolution events in order and clears the timer. A sealed turn emits nothing (`emit` checks). */
export function flushResolved(turn: ActiveTurn, emit: (turn: ActiveTurn, event: AcpExecutionEvent) => void): void {
  clearImmediate(turn.flush);
  turn.flush = undefined;
  for (const event of turn.resolved?.splice(0) ?? []) emit(turn, event);
}

export function rpcCode(error: unknown, code: number): boolean {
  return error instanceof RequestError && errorCodeOf(error.code) === code;
}
