/**
 * The one place that subscribes to an `AbortSignal`. It subscribes FIRST and reads `signal.aborted` AFTER, so a signal
 * that aborts at any moment before the call returns (also during the evaluation of the caller's own arguments, or
 * from inside a host getter) is never missed. `fn` runs at most once. The returned function removes the listener from
 * the same signal object that was subscribed to, whatever the caller's variables hold by then.
 *
 * `fn` must not throw: callers pass a function that has handled its own failures.
 */
export function onAbort(signal: AbortSignal | undefined, fn: () => void): () => void {
  if (signal === undefined || signal === null) return () => undefined;
  let called = false;
  const once = (): void => {
    if (called) return;
    called = true;
    fn();
  };
  const unsubscribe = (): void => {
    try {
      signal.removeEventListener("abort", once);
    } catch {
      // A signal that cannot unsubscribe has nothing left to deliver.
    }
  };
  // A signal that cannot be subscribed to or read is treated as aborted: the caller's normal cancellation path runs.
  try {
    signal.addEventListener("abort", once, { once: true });
  } catch {
    once();
    return () => undefined;
  }
  if (isAborted(signal)) {
    try {
      once();
    } catch (error) {
      unsubscribe();
      throw error;
    }
  }
  return unsubscribe;
}

/** `signal.aborted`, where a signal whose getter throws counts as aborted. */
export function isAborted(signal: AbortSignal | undefined): boolean {
  try {
    return signal?.aborted === true;
  } catch {
    return true;
  }
}
