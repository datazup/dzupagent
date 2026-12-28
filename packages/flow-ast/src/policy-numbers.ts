/**
 * Shared numeric policy guards (DZUPAGENT-CODE-M-06), and the shape check of a
 * provider id ({@link isProviderId}), shared for the same reason.
 *
 * Neutral module consumed by BOTH the parser (`parse/agent.ts`) and the
 * validator (`validate/agent.ts`) so they cannot drift on what counts as a
 * valid agent budget/policy number. Previously parse and validate disagreed on
 * `0` for `stop.maxToolCalls` and `policy.maxToolCalls` in opposite directions.
 *
 * This file deliberately imports nothing from `parse/` or `validate/` to keep
 * those two sibling layers decoupled.
 */

/**
 * True when `value` is a strictly positive, finite integer — the rule for
 * agent budget/policy numbers like `stop.maxToolCalls` and
 * `policy.maxToolCalls`. Rejects `0`, negatives, non-finite (NaN/Infinity),
 * non-integers, and non-numbers uniformly.
 */
export function isPositiveFinitePolicyNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value > 0
  );
}

/**
 * Normalising form of {@link isPositiveFinitePolicyNumber}. Returns the value
 * when valid, otherwise `{ ok: false }` so callers can raise their own
 * diagnostic in their native error shape.
 */
export function normalizePositiveFinitePolicyNumber(
  value: unknown,
): { ok: true; value: number } | { ok: false } {
  return isPositiveFinitePolicyNumber(value)
    ? { ok: true, value }
    : { ok: false };
}

/**
 * True when `value` is a non-negative number (`>= 0`) — the rule for retry /
 * attempt counters like `onInvalidOutput.retry`, `retry.*.attempts`, and
 * `validation.repair.maxAttempts`. Shared so parse and validate cannot drift.
 * (`0` is allowed: "no retries".)
 */
export function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && value >= 0;
}

/**
 * True when `value` is a strictly positive, finite number (`> 0`, not
 * necessarily an integer) — the rule for `policy.timeoutMs` / `policy.budgetCents`
 * style durations. Shared so parse and validate cannot drift.
 */
export function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * True when `value` has the shape of a provider id: lower-case letters, digits
 * and hyphens, first a letter, at most 64 characters. The rule for the
 * `provider` / `providers` of `worker.dispatch`, `adapter.run`, `adapter.race`
 * and `adapter.parallel`. It does not say that such a provider exists: that is
 * decided by the host that runs the flow.
 */
export function isProviderId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value);
}
