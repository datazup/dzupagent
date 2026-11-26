/**
 * Registry of cancels in flight for the A2A v1 request handler. Split out of request-handler.ts.
 * It holds no owner resolution: the handler builds the key, so this module imports nothing from the handler's cycle.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Explicit scope of a cancel in flight (AsyncLocalStorage). Chosen over a flag threaded through the calls because the SDK owns frames
 * between our entry point and our wrappers (DefaultRequestHandler.cancelTask calls our sanitized task store and executor wrapper), and a
 * flag cannot be passed through them; the store follows the async chain of this one cancel call and nothing else, so concurrent requests
 * and every non-cancel path keep the generic logging byte for byte.
 */
export const cancelScope = new AsyncLocalStorage<true>();

/**
 * Cancels in flight, by key. The SDK's own event loop for a live task runs in the async chain of the original sendMessage, not of the cancel
 * call, and loads and saves the task while the cancel is in flight; the async scope cannot reach it, so the task-store wrappers also consult
 * this registry (the key is built from tenant, owner and task id by the handler).
 */
const cancelsInFlight = new Map<string, number>();

export function isCancelInFlight(key: string): boolean {
  return cancelsInFlight.has(key);
}

export async function withCancelKeyInFlight<T>(key: string | undefined, run: () => Promise<T>): Promise<T> {
  if (key !== undefined) cancelsInFlight.set(key, (cancelsInFlight.get(key) ?? 0) + 1);
  try {
    return await run();
  } finally {
    if (key !== undefined) {
      const left = (cancelsInFlight.get(key) ?? 1) - 1;
      if (left <= 0) cancelsInFlight.delete(key);
      else cancelsInFlight.set(key, left);
    }
  }
}
