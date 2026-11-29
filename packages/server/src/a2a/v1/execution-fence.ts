import { and, eq, notInArray, sql, type SQL } from 'drizzle-orm'
import { a2aV1Tasks } from '../../persistence/drizzle-schema.js'
import type { DrizzleStoreDatabase } from '../../persistence/drizzle-store-types.js'
import {
  ExecutionFenceError, OperationRefusedError, TASK_LOCK_SEED, TERMINAL_TASK_STATES, executionHeldHere, executionLock, executionUnlock, fenceSessionIdle, liveTask,
  taskLockKey,
} from './recovery-port.js'

/**
 * The fence half of the operation store (A2A-CARRIER-FENCE-CI-FOLLOWUP-USER1-20261129-R1, moved unchanged from operation-store.ts):
 * the fence session, the execution lock, acquisition, reconciliation, confirmed release and retirement. Each function takes the
 * owning A2AV1Recovery instance itself as its explicit context; that instance keeps every piece of fence state.
 */

/** A drizzle handle over the host's pinned fence session, valid for one `exclusive` turn only. */
export type A2AV1FenceSession = DrizzleStoreDatabase & { transaction<R>(fn: (tx: DrizzleStoreDatabase) => Promise<R>): Promise<R> }

/**
 * The opt-in carrier execution fence (A2A-CARRIER-FENCE-CODE-USER1-20261128-R1, DES 3.1). The host supplies its fence session: one
 * database session per host boot whose loss ends that host's executions. It must never be pooled or reset (DES O13).
 */
export interface A2AV1ExecutionFence {
  /**
   * R-TURN (DES 1.5): the ONLY way anything, carrier or host, uses the fence session. A FIFO turn: `fn` gets a handle over the pinned
   * session, opens its own transaction on it and may issue a statement after that transaction ended. `fn` must not call `exclusive`,
   * a task store or the recovery instance.
   */
  exclusive<T>(fn: (session: A2AV1FenceSession) => Promise<T>): Promise<T>
  /** Bound for the per-task lock wait inside `begin` (default 3000 ms). */
  lockTimeoutMs?: number
  /**
   * Fixed codes only, never ids or driver text: 'A2A_FENCE_BEGIN_TIMEOUT' (a lock wait of begin exceeded lockTimeoutMs),
   * 'A2A_FENCE_BEGIN_FAILED' (any other begin failure; a COMMIT that took effect may have left a committed row for recovery),
   * 'A2A_FENCE_RELEASE_FAILED' (an unlock did not take effect; retry releaseExecution with the same handle) and
   * 'A2A_FENCE_SESSION_RETIRED' (an effect on the session could not be confirmed; drop the fence session and replace the instance).
   */
  onError?(code: string): void
}

/** Opaque one-shot capability for one granted execution lock, owned by the invocation whose `begin` acquired it (DES 2.7 (b)). */
export interface A2AV1ExecutionHandle { readonly kind: 'a2a.v1.execution' }

export interface A2AV1Begun { operationKey: string; generation: number; execution?: A2AV1ExecutionHandle }

/** The owning A2AV1Recovery instance, seen through the members the fence half reads and writes (operation-store.ts passes itself). */
export interface ExecutionFenceContext {
  readonly executions: WeakMap<object, { key: string; pending?: Promise<boolean> }>
  retired: boolean
  beginIn(tx: DrizzleStoreDatabase, scope: { tenantId: string; ownerKey: string }, taskId: string, messageId: string): Promise<{ operationKey: string; generation: number }>
}

const one = (): SQL => sql`(select 1) as "lk"`
/** `not_held`: the unlock ran and this session held no such lock. `held`: it did not take effect. `unknown`: it cannot be confirmed. */
type UnlockOutcome = 'released' | 'not_held' | 'held' | 'unknown'
/** A fenced begin's effects on the session, each recorded before the statement that may cause it. */
interface Attempt { key?: string }
const lockTimedOut = (error: unknown): boolean => {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | undefined
  return e?.code === '55P03' || e?.cause?.code === '55P03'
}

/**
 * DES 1.3 `begin` row: one fence turn, one transaction on the fence session. Under the per-task lock: the stand-down read, R-ONE,
 * the row, the dispatch mark and the execution lock commit together, so no recovery or cancel terminal can commit between them
 * and no orphan predicate can see the row without its lock.
 */
export async function beginFenced(ctx: ExecutionFenceContext, fence: A2AV1ExecutionFence, lockTimeoutMs: number, scope: { tenantId: string; ownerKey: string }, taskId: string, messageId: string): Promise<A2AV1Begun> {
  const lockKey = taskLockKey({ ...scope, taskId })
  const task = and(eq(a2aV1Tasks.tenantId, scope.tenantId), eq(a2aV1Tasks.ownerKey, scope.ownerKey), eq(a2aV1Tasks.id, taskId))
  if (ctx.retired) throw new ExecutionFenceError('A2A_FENCE_BEGIN_FAILED')
  let begun: { operationKey: string; generation: number }
  try {
    begun = await fence.exclusive(async (session) => {
      // Checked again inside the turn: a turn queued before this one may have retired the session.
      if (ctx.retired) throw new ExecutionFenceError('A2A_FENCE_BEGIN_FAILED')
      // What this attempt does to the session, recorded BEFORE each statement whose effect outlives an error (CFD-07).
      const attempt: Attempt = {}
      try {
        return await session.transaction(async (tx) => {
          await tx.select({ set: sql`set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)` }).from(one())
          await tx.select({ locked: sql`pg_advisory_xact_lock(hashtextextended(${lockKey}, ${TASK_LOCK_SEED}))` }).from(one())
          // I2 stand-down. FOR UPDATE: an unlocked terminal save cannot commit between this read and the mark.
          const stored = await (tx.select({ state: a2aV1Tasks.state }).from(a2aV1Tasks).where(task) as unknown as { for(strength: 'update'): Promise<Array<{ state: string }>> }).for('update')
          if (stored[0] && (TERMINAL_TASK_STATES as readonly string[]).includes(stored[0].state)) throw new OperationRefusedError()
          // R-ONE: at most one live execution per task, any generation, this session included (a duplicate messageId too).
          const live = await tx.select({ live: liveTask(sql`${scope.tenantId}`, sql`${scope.ownerKey}`, sql`${taskId}`) }).from(one())
          if ((live[0] as { live?: unknown } | undefined)?.live === true) throw new OperationRefusedError()
          const result = await ctx.beginIn(tx, scope, taskId, messageId)
          // The dispatch mark (DES 2.6): an interrupted or unspecified state becomes WORKING with the row and the lock.
          const now = new Date()
          await tx.update(a2aV1Tasks).set({
            state: 'TASK_STATE_WORKING', statusTimestamp: now, updatedAt: now,
            task: sql`jsonb_set(${a2aV1Tasks.task}, '{status}', jsonb_build_object('state', 'TASK_STATE_WORKING', 'timestamp', ${now.toISOString()}::text))`,
          }).where(and(task, notInArray(a2aV1Tasks.state, [...TERMINAL_TASK_STATES, 'TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING'])))
          // One grant per execution tag per session (CF-CODE-R3-01): a key whose tag this session already holds (a 32-bit collision with
          // another live execution here) is refused before any acquisition, like R-ONE. With at most one grant per tag, this session's
          // own pg_locks decides exactly whether a grant exists, so no later check can mistake another execution's grant for this one.
          const before = await tx.select({ held: executionHeldHere(result.operationKey) }).from(one())
          if ((before[0] as { held?: unknown } | undefined)?.held === true) throw new OperationRefusedError()
          attempt.key = result.operationKey
          await tx.select({ locked: executionLock(result.operationKey) }).from(one())
          return result
        })
      } catch (error) {
        // drizzle re-throws a refusal only after its ROLLBACK succeeded; any other error is reconciled from the session itself.
        if (!(error instanceof OperationRefusedError)) await reconcileAttempt(ctx, fence, session, attempt)
        throw error
      }
    })
  } catch (error) {
    if (error instanceof OperationRefusedError) throw error
    const code = lockTimedOut(error) ? 'A2A_FENCE_BEGIN_TIMEOUT' : 'A2A_FENCE_BEGIN_FAILED'
    report(fence, code)
    throw new ExecutionFenceError(code)
  }
  const execution: A2AV1ExecutionHandle = Object.freeze({ kind: 'a2a.v1.execution' as const })
  ctx.executions.set(execution, { key: begun.operationKey })
  return { ...begun, execution }
}

export async function releaseOnce(ctx: ExecutionFenceContext, fence: A2AV1ExecutionFence, execution: object, entry: { key: string; pending?: Promise<boolean> }): Promise<boolean> {
  let outcome: UnlockOutcome | 'retired'
  try {
    outcome = await fence.exclusive(async (session) => {
      if (ctx.retired) return 'retired' as const
      const result = await unlockConfirmed(session, entry.key)
      // Recorded before this turn ends, so no turn queued behind it uses a session whose grants are unknown.
      if (result === 'unknown') retire(ctx, fence)
      return result
    })
  } catch {
    // The turn itself failed: nothing confirms what the session holds.
    outcome = 'unknown'
    retire(ctx, fence)
  }
  if (outcome === 'retired') {
    ctx.executions.delete(execution)
    return false
  }
  if (outcome === 'held') {
    entry.pending = undefined
    report(fence, 'A2A_FENCE_RELEASE_FAILED')
    throw new ExecutionFenceError('A2A_FENCE_RELEASE_FAILED')
  }
  ctx.executions.delete(execution)
  if (outcome === 'unknown') throw new ExecutionFenceError('A2A_FENCE_SESSION_RETIRED')
  return outcome === 'released'
}

/**
 * After a failed fenced transaction (CF-CODE-R2-02): the session must be outside any transaction, and an execution lock this
 * attempt may have added must be gone, established from the session's own pg_locks in this same turn. Whatever cannot be
 * established retires the session (the host drops it, which releases every session lock).
 */
async function reconcileAttempt(ctx: ExecutionFenceContext, fence: A2AV1ExecutionFence, session: A2AV1FenceSession, attempt: Attempt): Promise<void> {
  if (!(await fenceSessionIdle(session))) return retire(ctx, fence)
  const key = attempt.key
  if (key === undefined) return
  // The tag was not held before the lock statement (a held tag is refused), so a grant seen now is this attempt's own.
  let held = await heldHere(session, key)
  for (let unlocks = 0; held === 'held' && unlocks < 2; unlocks++) {
    await unlockConfirmed(session, key)
    held = await heldHere(session, key)
  }
  if (held !== 'free') retire(ctx, fence)
}

async function heldHere(session: A2AV1FenceSession, key: string): Promise<'held' | 'free' | 'unknown'> {
  try {
    const rows = await session.select({ held: executionHeldHere(key) }).from(one())
    return (rows[0] as { held?: unknown } | undefined)?.held === true ? 'held' : 'free'
  } catch {
    return 'unknown'
  }
}

/**
 * One unlock inside the caller's fence turn. If the statement reports an error, the session's own pg_locks decides whether the
 * grant is still held (no other turn can run in between); if that check fails too, the outcome is unknown. The check is exact only
 * because a session never holds one execution tag twice (beginFenced refuses a held tag): a grant it sees is this key's only one.
 */
async function unlockConfirmed(session: A2AV1FenceSession, key: string): Promise<UnlockOutcome> {
  try {
    const rows = await session.select({ released: executionUnlock(key) }).from(one())
    return (rows[0] as { released?: unknown } | undefined)?.released === true ? 'released' : 'not_held'
  } catch {
    try {
      const rows = await session.select({ held: executionHeldHere(key) }).from(one())
      return (rows[0] as { held?: unknown } | undefined)?.held === true ? 'held' : 'released'
    } catch {
      return 'unknown'
    }
  }
}

export function retire(ctx: ExecutionFenceContext, fence: A2AV1ExecutionFence): void {
  if (ctx.retired) return
  ctx.retired = true
  report(fence, 'A2A_FENCE_SESSION_RETIRED')
}

function report(fence: A2AV1ExecutionFence, code: string): void {
  try { fence.onError?.(code) } catch { /* diagnostics must not change the outcome */ }
}
