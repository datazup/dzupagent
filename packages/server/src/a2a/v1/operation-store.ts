import { randomUUID } from 'node:crypto'
import type { ServerCallContext } from '@a2a-js/sdk/server'
import { and, desc, eq, isNull, notInArray, sql, type SQL } from 'drizzle-orm'
import { a2aV1Operations, a2aV1Tasks } from '../../persistence/drizzle-schema.js'
import type { DrizzleStoreDatabase } from '../../persistence/drizzle-store-types.js'
import { dzupOwnerResolver } from './identity.js'
import {
  ExecutionFenceError, OperationRefusedError, RECOVERY_DEFAULTS, TASK_LOCK_SEED, TERMINAL_TASK_STATES, executionHeldHere, executionLock, executionUnlock, fenceSessionIdle, liveTask,
  operationKeyFor, taskLockKey, type A2AExecutionPort, type OperationView,
} from './recovery-port.js'

/**
 * A2A-M3-RECOVERY-20261111-R1 (admission 972a4583): the operation ledger and the claim predicates.
 * Every predicate below is the one named in the admission (P_ORPHAN_DISPATCH, P_FINISH, P_CLAIM_SCAN, P_CLAIM_LATE,
 * P_RECORD_ONLY, P_TOKEN) and is a single SQL statement: the database surface has no transaction.
 */

const GENERIC = 'Internal server error'

export { OperationRefusedError }

export interface RecoveryLog {
  level: 'error' | 'warn'
  operation: string
}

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

export interface A2AV1RecoveryOptions {
  /** Fixed per process boot. Tests create a new instance per simulated restart. */
  bootId?: string
  /** Opt-in execution fence (requires `port`). Absent: every path is the base behaviour. */
  fence?: A2AV1ExecutionFence
  /** Server-side diagnostics only: operation names, never ids, scope, payloads or driver text. */
  logger?: (entry: RecoveryLog) => void
  /**
   * M3b: the read-only inspect port. With a port the handler-owned cancel flow is active and the scanner takes the port from here.
   * The handler and the scanner share these timings so they cannot disagree about the claim TTL or the inspect bound.
   */
  port?: A2AExecutionPort
  /** A claim older than this is expired and reclaimable (default 300 000). */
  claimTtlMs?: number
  /** Operations younger than this are not scanned (default 60 000). */
  minAgeMs?: number
  /** One bounded wait for an inspect or a stop request, clamped to at most claimTtlMs / 4 (default 10 000). */
  inspectTimeoutMs?: number
}

export interface ScanTimings {
  minAgeMs: number
  claimTtlMs: number
}

export interface OperationRow extends OperationView {
  tenantId: string
  ownerKey: string
  taskId: string
  messageId: string
  claimToken: string | null
  recoveryReceipt: string | null
}

const op = (column: string): SQL => sql.raw(`"a2a_v1_operations"."${column}"`)
const interval = (ms: number): SQL => sql`(${ms}::double precision / 1000.0) * interval '1 second'`
// Built lazily: modules that mock drizzle-orm must not fail at import time.
const terminalList = (): SQL => sql.join(TERMINAL_TASK_STATES.map((state) => sql`${state}`), sql`, `)

const latest = (): SQL => sql`${op('generation')} = (select max("o2"."generation") from "a2a_v1_operations" "o2"
  where "o2"."tenant_id" = ${op('tenant_id')} and "o2"."owner_key" = ${op('owner_key')} and "o2"."task_id" = ${op('task_id')})`
const taskState = (): SQL => sql`(select "tk"."state" from "a2a_v1_tasks" "tk" where "tk"."tenant_id" = ${op('tenant_id')}
  and "tk"."owner_key" = ${op('owner_key')} and "tk"."id" = ${op('task_id')})`

function pOrphanDispatch(boot: string, t: ScanTimings): SQL {
  return sql`(${latest()} and ${op('state')} = 'started'
    and (${op('boot_id')} <> ${boot} or (${op('recovery_state')} = 'recovering' and ${op('claim_kind')} = 'scan'
         and ${op('recovery_updated_at')} < now() - ${interval(t.claimTtlMs)}))
    and ${op('created_at')} < now() - ${interval(t.minAgeMs)}
    and (${taskState()} is null or ${taskState()} in ('TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING')))`
}

function pFinish(t: ScanTimings): SQL {
  return sql`(${latest()} and ${op('state')} in ('started', 'cancel_pending') and ${op('recovery_state')} = 'recovering'
    and ${op('claim_kind')} in ('scan', 'cancel')
    and ${op('recovery_updated_at')} < now() - ${interval(t.claimTtlMs)} and ${taskState()} in (${terminalList()}))`
}

function pClaimScan(t: ScanTimings): SQL {
  return sql`(${op('recovery_state')} is null or (${op('recovery_state')} = 'recovering' and ${op('claim_kind')} in ('scan', 'cancel')
    and ${op('recovery_updated_at')} < now() - ${interval(t.claimTtlMs)}))`
}

function pClaimLate(key: string, t: ScanTimings): SQL {
  return sql`(${latest()} and ${op('operation_key')} = ${key}
    and (${op('recovery_state')} in ('attached', 'recovery_required')
      or (${op('recovery_state')} = 'recovering' and ${op('claim_kind')} = 'late' and ${op('recovery_updated_at')} < now() - ${interval(t.claimTtlMs)})))`
}

/** P_ORPHAN_CANCEL: only an EXPIRED claim of a cancel_pending row, in any boot; expiry plus the token CAS is the fence. */
function pOrphanCancel(t: ScanTimings): SQL {
  return sql`(${latest()} and ${op('state')} = 'cancel_pending' and ${op('recovery_state')} = 'recovering'
    and ${op('claim_kind')} in ('scan', 'cancel') and ${op('recovery_updated_at')} < now() - ${interval(t.claimTtlMs)}
    and (${taskState()} is null or ${taskState()} in ('TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING')))`
}

/** P_CLAIM_CANCEL: no boot and no age predicate; only an unexpired claim holds the row. */
function pClaimCancel(t: ScanTimings): SQL {
  return sql`(${latest()} and ${op('state')} in ('started', 'cancel_pending')
    and (${op('recovery_state')} is null or ${op('recovery_state')} <> 'recovering'
      or ${op('recovery_updated_at')} < now() - ${interval(t.claimTtlMs)}))`
}

/**
 * A2A-M3B-F1F2-FIX-20261112-R1 (amends M3b D2.7): a cancel in flight. The latest operation is cancel_pending under an UNEXPIRED
 * recovering claim; a follow-up must not open generation n+1 over it, or the latest-only hold-back would let a CANCELED with no
 * receipt land. An expired claim, recovery_required or any other recovery state keeps the M3b rule (the follow-up supersedes).
 */
function pCancelInFlight(claimTtlMs: number): SQL {
  return sql`(${op('state')} = 'cancel_pending' and ${op('recovery_state')} = 'recovering' and ${op('claim_kind')} in ('scan', 'cancel')
    and ${op('recovery_updated_at')} >= now() - ${interval(claimTtlMs)})`
}

const pToken = (token: string): SQL => sql`(${op('claim_token')} = ${token} and ${op('recovery_state')} = 'recovering')`

/** RECLAIMABLE (DES 1.4): no claim, a settled recovery state, or an expired claim of any kind (an expired `late` claim included). */
function reclaimable(t: ScanTimings): SQL {
  return sql`(${op('recovery_state')} is null or ${op('recovery_state')} in ('attached', 'recovery_required')
    or (${op('recovery_state')} = 'recovering' and ${op('recovery_updated_at')} < now() - ${interval(t.claimTtlMs)}))`
}

/** P_ORPHAN_DISPATCH_F or P_ORPHAN_CANCEL_F (DES 1.4): no boot predicate; a free execution lock of every generation is the test. */
function pOrphanFenced(t: ScanTimings): SQL {
  return sql`(${latest()} and ${reclaimable(t)}
    and (${taskState()} is null or ${taskState()} in ('TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING'))
    and ((${op('state')} = 'started' and ${op('created_at')} < now() - ${interval(t.minAgeMs)}) or ${op('state')} = 'cancel_pending')
    and not ${liveTask(op('tenant_id'), op('owner_key'), op('task_id'))})`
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

function toRow(raw: unknown): OperationRow | undefined {
  const row = raw as Record<string, unknown> | undefined
  if (!row || typeof row.operationKey !== 'string' || typeof row.tenantId !== 'string') return undefined
  return {
    tenantId: row.tenantId as string, ownerKey: row.ownerKey as string, taskId: row.taskId as string,
    generation: row.generation as number, operationKey: row.operationKey, messageId: row.messageId as string,
    bootId: row.bootId as string, state: row.state as string,
    recoveryState: (row.recoveryState as string | null) ?? null, claimKind: (row.claimKind as string | null) ?? null,
    claimToken: (row.claimToken as string | null) ?? null, recoveryReceipt: (row.recoveryReceipt as string | null) ?? null,
  }
}

/** Internal, row-scoped interface used by the scanner. It is not part of the SDK TaskStore and no route exposes it. */
export interface A2AV1RecoveryStore {
  readonly bootId: string
  readonly db: DrizzleStoreDatabase
  /**
   * M3b members are optional so any test-local store still compiles (a store without them has no cancel support and every call
   * takes the scanner's own defaults). `explicit` names the timings the host configured, which a per-call value must not contradict.
   */
  readonly port?: A2AExecutionPort
  readonly claimTtlMs?: number
  readonly minAgeMs?: number
  readonly inspectTimeoutMs?: number
  readonly explicit?: { claimTtlMs?: true; minAgeMs?: true; inspectTimeoutMs?: true }
  /** Fence mode (DES 1.3): the recovery terminal writes read LIVE(task) inside their transaction. */
  readonly fenced?: boolean
  claimCancel?(context: ServerCallContext, taskId: string, token: string): Promise<OperationRow | undefined>
  /**
   * Runs `fn` in one transaction after taking the per-task advisory lock. Every writer of a task's recovery state (begin, claims,
   * finish, record, and the recovery task write together with its operation write) goes through it, so a writer's predicates are
   * evaluated by statements that start after the lock is held and no claim replacement or generation advance can commit in between.
   */
  atomic<T>(scope: { tenantId: string; ownerKey: string; taskId: string }, fn: (tx: DrizzleStoreDatabase) => Promise<T>): Promise<T>
  candidates(timings: ScanTimings, limit: number): Promise<OperationRow[]>
  claimScan(row: OperationRow, token: string, timings: ScanTimings): Promise<OperationRow | undefined>
  /** Compare-and-set under P_TOKEN. Returns whether the row was updated. */
  finish(row: OperationRow, token: string, set: { recoveryState?: string | null; receipt?: string | null; resolve?: boolean }, tx?: DrizzleStoreDatabase): Promise<boolean>
  /** Inside an `atomic` callback pass its `tx`: a second transaction would wait for the per-task lock its caller holds. */
  release(row: OperationRow, token: string, tx?: DrizzleStoreDatabase): Promise<void>
  byKey(operationKey: string): Promise<OperationRow | undefined>
  isLatest(row: OperationRow): Promise<boolean>
  claimLate(row: OperationRow, token: string, timings: ScanTimings): Promise<OperationRow | undefined>
  recordOnly(row: OperationRow, receipt: string): Promise<boolean>
  log(entry: RecoveryLog): void
}

type TransactionalDatabase = DrizzleStoreDatabase & {
  transaction<T>(fn: (tx: DrizzleStoreDatabase) => Promise<T>): Promise<T>
}

export class A2AV1Recovery implements A2AV1RecoveryStore {
  readonly bootId: string
  readonly port: A2AExecutionPort | undefined
  readonly claimTtlMs: number
  readonly minAgeMs: number
  readonly inspectTimeoutMs: number
  readonly explicit: { claimTtlMs?: true; minAgeMs?: true; inspectTimeoutMs?: true }
  readonly fenced: boolean
  private readonly lockTimeoutMs: number
  /** Live handles of this instance's grants: a handle is spent once its release is confirmed (DES 2.7 (b)). */
  private readonly executions = new WeakMap<object, { key: string; pending?: Promise<boolean> }>()
  /** Set once an unlock on the fence session could not be confirmed: the host must drop that session; nothing more runs on it. */
  private retired = false

  /** `db` must support `transaction` (a drizzle database over a connection pool); a single shared client would interleave statements. */
  constructor(readonly db: DrizzleStoreDatabase, private readonly opts: A2AV1RecoveryOptions = {}) {
    if (typeof (db as Partial<TransactionalDatabase>).transaction !== 'function') {
      throw new Error('A2A v1 recovery requires a database with transaction support')
    }
    // A single shared client has `transaction` too, but concurrent transactions would interleave on one connection and advisory
    // locks are re-entrant within a session: the per-task lock would silently exclude nobody. node-postgres exposes the client as
    // `$client`; a Pool has `totalCount`, a plain Client does not.
    const client = (db as { $client?: { totalCount?: unknown } }).$client
    if (client !== undefined && typeof client.totalCount !== 'number') {
      throw new Error('A2A v1 recovery requires a connection pool, not a single shared client')
    }
    this.bootId = opts.bootId ?? randomUUID()
    this.port = opts.port
    for (const name of ['claimTtlMs', 'minAgeMs', 'inspectTimeoutMs'] as const) {
      const value = opts[name]
      if (value !== undefined && (!Number.isFinite(value) || value < (name === 'minAgeMs' ? 0 : 1))) throw new Error(`A2A v1 recovery option ${name} is invalid`)
    }
    this.claimTtlMs = opts.claimTtlMs ?? RECOVERY_DEFAULTS.claimTtlMs
    this.minAgeMs = opts.minAgeMs ?? RECOVERY_DEFAULTS.minAgeMs
    // The cancel flow waits twice in sequence (a stop request, then an inspect) inside one claim.
    this.inspectTimeoutMs = Math.max(1, Math.min(opts.inspectTimeoutMs ?? RECOVERY_DEFAULTS.inspectTimeoutMs, Math.floor(this.claimTtlMs / 4)))
    this.explicit = {
      ...(opts.claimTtlMs !== undefined ? { claimTtlMs: true as const } : {}),
      ...(opts.minAgeMs !== undefined ? { minAgeMs: true as const } : {}),
      ...(opts.inspectTimeoutMs !== undefined ? { inspectTimeoutMs: true as const } : {}),
    }
    this.fenced = opts.fence !== undefined
    // A fenced hold-back drops every SDK CANCELED of an outstanding dispatch; without a port no receipted route could write it (DES 3.1).
    if (opts.fence && !opts.port) throw new Error('A2A v1 execution fence requires a port')
    const timeout = opts.fence?.lockTimeoutMs
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1)) throw new Error('A2A v1 recovery option lockTimeoutMs is invalid')
    this.lockTimeoutMs = timeout ?? 3000
  }

  async atomic<T>(scope: { tenantId: string; ownerKey: string; taskId: string }, fn: (tx: DrizzleStoreDatabase) => Promise<T>): Promise<T> {
    const key = taskLockKey(scope)
    return (this.db as TransactionalDatabase).transaction(async (tx) => {
      // A select without a FROM clause is only a builder and never runs: give it a source so the lock is actually taken.
      await tx.select({ locked: sql`pg_advisory_xact_lock(hashtextextended(${key}, ${TASK_LOCK_SEED}))` }).from(sql`(select 1) as "lk"`)
      return fn(tx)
    })
  }

  log(entry: RecoveryLog): void {
    try {
      if (this.opts.logger) this.opts.logger(entry)
      else console.error(JSON.stringify(entry))
    } catch { /* diagnostics must not change recovery semantics */ }
  }

  private scope(context: ServerCallContext): { tenantId: string; ownerKey: string } {
    const ownerKey = dzupOwnerResolver(context)
    if (!context.tenant) throw new Error(GENERIC)
    return { tenantId: context.tenant, ownerKey }
  }

  /**
   * Called from `safeExecutor.execute` before every executor invocation. A new messageId gets generation = previous + 1;
   * a repeated messageId is one atomic UPDATE that re-stamps this boot and returns the same key. Zero rows from that UPDATE
   * with an existing row means the row has a recovery state, or is an older generation than the task's latest: the call is
   * refused and the executor is not invoked. A new messageId is also refused while the latest operation is a cancel in flight
   * (pCancelInFlight); under the per-task lock the claim and this check serialize.
   */
  async begin(context: ServerCallContext, taskId: string, messageId: string): Promise<A2AV1Begun> {
    const scope = this.scope(context)
    if (this.opts.fence) return this.beginFenced(this.opts.fence, scope, taskId, messageId)
    // Under the per-task lock no other writer of this task runs, so a plain read-then-insert cannot collide.
    return this.atomic({ ...scope, taskId }, async (tx) => this.beginIn(tx, scope, taskId, messageId))
  }

  private async beginIn(tx: DrizzleStoreDatabase, scope: { tenantId: string; ownerKey: string }, taskId: string, messageId: string): Promise<{ operationKey: string; generation: number }> {
    const where = and(
      eq(a2aV1Operations.tenantId, scope.tenantId), eq(a2aV1Operations.ownerKey, scope.ownerKey),
      eq(a2aV1Operations.taskId, taskId), eq(a2aV1Operations.messageId, messageId),
    )
    const repeated = await tx.update(a2aV1Operations).set({ bootId: this.bootId })
      .where(and(where, isNull(a2aV1Operations.recoveryState), latest())).returning()
    const kept = toRow(repeated[0])
    if (kept) return { operationKey: kept.operationKey, generation: kept.generation }
    const existing = await tx.select().from(a2aV1Operations).where(where).limit(1)
    if (existing.length > 0) throw new OperationRefusedError()
    const inFlight = await tx.select({ key: a2aV1Operations.operationKey }).from(a2aV1Operations).where(and(
      eq(a2aV1Operations.tenantId, scope.tenantId), eq(a2aV1Operations.ownerKey, scope.ownerKey), eq(a2aV1Operations.taskId, taskId),
      latest(), pCancelInFlight(this.claimTtlMs),
    )).limit(1)
    if (inFlight.length > 0) throw new OperationRefusedError()
    const top = await tx.select({ value: sql`coalesce(max(${a2aV1Operations.generation}), 0)` }).from(a2aV1Operations).where(and(
      eq(a2aV1Operations.tenantId, scope.tenantId), eq(a2aV1Operations.ownerKey, scope.ownerKey), eq(a2aV1Operations.taskId, taskId),
    ))
    const generation = Number((top[0] as { value?: unknown } | undefined)?.value ?? 0) + 1
    const operationKey = operationKeyFor(scope.tenantId, scope.ownerKey, taskId, generation)
    await tx.insert(a2aV1Operations).values({ ...scope, taskId, generation, operationKey, messageId, bootId: this.bootId, state: 'started' }).returning()
    return { operationKey, generation }
  }

  /**
   * DES 1.3 `begin` row: one fence turn, one transaction on the fence session. Under the per-task lock: the stand-down read, R-ONE,
   * the row, the dispatch mark and the execution lock commit together, so no recovery or cancel terminal can commit between them
   * and no orphan predicate can see the row without its lock.
   */
  private async beginFenced(fence: A2AV1ExecutionFence, scope: { tenantId: string; ownerKey: string }, taskId: string, messageId: string): Promise<A2AV1Begun> {
    const lockKey = taskLockKey({ ...scope, taskId })
    const task = and(eq(a2aV1Tasks.tenantId, scope.tenantId), eq(a2aV1Tasks.ownerKey, scope.ownerKey), eq(a2aV1Tasks.id, taskId))
    if (this.retired) throw new ExecutionFenceError('A2A_FENCE_BEGIN_FAILED')
    let begun: { operationKey: string; generation: number }
    try {
      begun = await fence.exclusive(async (session) => {
        // Checked again inside the turn: a turn queued before this one may have retired the session.
        if (this.retired) throw new ExecutionFenceError('A2A_FENCE_BEGIN_FAILED')
        // What this attempt does to the session, recorded BEFORE each statement whose effect outlives an error (CFD-07).
        const attempt: Attempt = {}
        try {
          return await session.transaction(async (tx) => {
            await tx.select({ set: sql`set_config('lock_timeout', ${`${this.lockTimeoutMs}ms`}, true)` }).from(one())
            await tx.select({ locked: sql`pg_advisory_xact_lock(hashtextextended(${lockKey}, ${TASK_LOCK_SEED}))` }).from(one())
            // I2 stand-down. FOR UPDATE: an unlocked terminal save cannot commit between this read and the mark.
            const stored = await (tx.select({ state: a2aV1Tasks.state }).from(a2aV1Tasks).where(task) as unknown as { for(strength: 'update'): Promise<Array<{ state: string }>> }).for('update')
            if (stored[0] && (TERMINAL_TASK_STATES as readonly string[]).includes(stored[0].state)) throw new OperationRefusedError()
            // R-ONE: at most one live execution per task, any generation, this session included (a duplicate messageId too).
            const live = await tx.select({ live: liveTask(sql`${scope.tenantId}`, sql`${scope.ownerKey}`, sql`${taskId}`) }).from(one())
            if ((live[0] as { live?: unknown } | undefined)?.live === true) throw new OperationRefusedError()
            const result = await this.beginIn(tx, scope, taskId, messageId)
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
          if (!(error instanceof OperationRefusedError)) await this.reconcileAttempt(fence, session, attempt)
          throw error
        }
      })
    } catch (error) {
      if (error instanceof OperationRefusedError) throw error
      const code = lockTimedOut(error) ? 'A2A_FENCE_BEGIN_TIMEOUT' : 'A2A_FENCE_BEGIN_FAILED'
      this.report(fence, code)
      throw new ExecutionFenceError(code)
    }
    const execution: A2AV1ExecutionHandle = Object.freeze({ kind: 'a2a.v1.execution' as const })
    this.executions.set(execution, { key: begun.operationKey })
    return { ...begun, execution }
  }

  /**
   * Host-called once the execution's last save settled (DES 3.1): one unlock on the fence session for a live handle of this instance.
   * A spent, foreign or unknown handle unlocks nothing and returns false. Never takes a bare operation key. Concurrent calls with one
   * handle share one unlock. The handle is spent only once the unlock is confirmed: an unlock that did not take effect throws
   * `A2A_FENCE_RELEASE_FAILED` and the handle stays usable for a retry; an outcome that cannot be confirmed retires the session
   * (`A2A_FENCE_SESSION_RETIRED`, reported through `onError`): the host must drop it, which releases every lock it holds.
   */
  async releaseExecution(execution: A2AV1ExecutionHandle): Promise<boolean> {
    const fence = this.opts.fence
    const entry = fence && typeof execution === 'object' && execution !== null ? this.executions.get(execution) : undefined
    if (!fence || entry === undefined || this.retired) return false
    entry.pending ??= this.releaseOnce(fence, execution, entry)
    return entry.pending
  }

  private async releaseOnce(fence: A2AV1ExecutionFence, execution: object, entry: { key: string; pending?: Promise<boolean> }): Promise<boolean> {
    let outcome: UnlockOutcome | 'retired'
    try {
      outcome = await fence.exclusive(async (session) => {
        if (this.retired) return 'retired' as const
        const result = await this.unlockConfirmed(session, entry.key)
        // Recorded before this turn ends, so no turn queued behind it uses a session whose grants are unknown.
        if (result === 'unknown') this.retire(fence)
        return result
      })
    } catch {
      // The turn itself failed: nothing confirms what the session holds.
      outcome = 'unknown'
      this.retire(fence)
    }
    if (outcome === 'retired') {
      this.executions.delete(execution)
      return false
    }
    if (outcome === 'held') {
      entry.pending = undefined
      this.report(fence, 'A2A_FENCE_RELEASE_FAILED')
      throw new ExecutionFenceError('A2A_FENCE_RELEASE_FAILED')
    }
    this.executions.delete(execution)
    if (outcome === 'unknown') throw new ExecutionFenceError('A2A_FENCE_SESSION_RETIRED')
    return outcome === 'released'
  }

  /**
   * After a failed fenced transaction (CF-CODE-R2-02): the session must be outside any transaction, and an execution lock this
   * attempt may have added must be gone, established from the session's own pg_locks in this same turn. Whatever cannot be
   * established retires the session (the host drops it, which releases every session lock).
   */
  private async reconcileAttempt(fence: A2AV1ExecutionFence, session: A2AV1FenceSession, attempt: Attempt): Promise<void> {
    if (!(await fenceSessionIdle(session))) return this.retire(fence)
    const key = attempt.key
    if (key === undefined) return
    // The tag was not held before the lock statement (a held tag is refused), so a grant seen now is this attempt's own.
    let held = await this.heldHere(session, key)
    for (let unlocks = 0; held === 'held' && unlocks < 2; unlocks++) {
      await this.unlockConfirmed(session, key)
      held = await this.heldHere(session, key)
    }
    if (held !== 'free') this.retire(fence)
  }

  private async heldHere(session: A2AV1FenceSession, key: string): Promise<'held' | 'free' | 'unknown'> {
    try {
      const rows = await session.select({ held: executionHeldHere(key) }).from(one())
      return (rows[0] as { held?: unknown } | undefined)?.held === true ? 'held' : 'free'
    } catch {
      return 'unknown'
    }
  }

  /**
   * Fence mode: a store that found its fence-session transaction in an unknown state retires the session through this instance, so
   * nothing more begins on it. Internal to the carrier (the fenced task store); the host reacts to `onError`.
   */
  retireFenceSession(): void {
    if (this.opts.fence) this.retire(this.opts.fence)
  }

  /**
   * One unlock inside the caller's fence turn. If the statement reports an error, the session's own pg_locks decides whether the
   * grant is still held (no other turn can run in between); if that check fails too, the outcome is unknown. The check is exact only
   * because a session never holds one execution tag twice (beginFenced refuses a held tag): a grant it sees is this key's only one.
   */
  private async unlockConfirmed(session: A2AV1FenceSession, key: string): Promise<UnlockOutcome> {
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

  private retire(fence: A2AV1ExecutionFence): void {
    if (this.retired) return
    this.retired = true
    this.report(fence, 'A2A_FENCE_SESSION_RETIRED')
  }

  private report(fence: A2AV1ExecutionFence, code: string): void {
    try { fence.onError?.(code) } catch { /* diagnostics must not change the outcome */ }
  }

  /** True when this messageId already has an operation with a recovery state: a retry of it must be refused before the SDK runs. */
  async retryUnderRecovery(context: ServerCallContext, taskId: string, messageId: string): Promise<boolean> {
    const scope = this.scope(context)
    const rows = await this.db.select().from(a2aV1Operations).where(and(
      eq(a2aV1Operations.tenantId, scope.tenantId), eq(a2aV1Operations.ownerKey, scope.ownerKey),
      eq(a2aV1Operations.taskId, taskId), eq(a2aV1Operations.messageId, messageId),
    )).limit(1)
    const row = toRow(rows[0])
    return row !== undefined && row.recoveryState !== null
  }

  /** The latest operation of a task in the caller's scope, for projection and the cancel guard. */
  async latest(context: ServerCallContext, taskId: string): Promise<OperationView | undefined> {
    const scope = this.scope(context)
    const rows = await this.db.select().from(a2aV1Operations).where(and(
      eq(a2aV1Operations.tenantId, scope.tenantId), eq(a2aV1Operations.ownerKey, scope.ownerKey), eq(a2aV1Operations.taskId, taskId),
    )).orderBy(desc(a2aV1Operations.generation)).limit(1)
    return toRow(rows[0])
  }

  /** The scanner's candidate and claim predicate. Fence mode replaces the boot heuristic with the free-lock test (DES 1.4). */
  private scanPredicate(t: ScanTimings): SQL {
    if (this.fenced) return sql`(${pOrphanFenced(t)} or (${pFinish(t)} and ${pClaimScan(t)}))`
    return sql`((${pOrphanDispatch(this.bootId, t)} or ${pOrphanCancel(t)} or ${pFinish(t)}) and ${pClaimScan(t)})`
  }

  async candidates(t: ScanTimings, limit: number): Promise<OperationRow[]> {
    const rows = await this.db.select().from(a2aV1Operations)
      .where(this.scanPredicate(t))
      .orderBy(a2aV1Operations.createdAt).limit(limit)
    return rows.flatMap((row) => { const view = toRow(row); return view ? [view] : [] })
  }

  async claimScan(row: OperationRow, token: string, t: ScanTimings): Promise<OperationRow | undefined> {
    return this.atomic(row, async (tx) => this.claimScanIn(tx, row, token, t))
  }

  private async claimScanIn(tx: DrizzleStoreDatabase, row: OperationRow, token: string, t: ScanTimings): Promise<OperationRow | undefined> {
    const rows = await tx.update(a2aV1Operations).set({
      recoveryState: 'recovering', claimKind: 'scan', claimToken: token, bootId: this.bootId, recoveryUpdatedAt: sql`now()`,
    }).where(and(
      eq(a2aV1Operations.tenantId, row.tenantId), eq(a2aV1Operations.ownerKey, row.ownerKey),
      eq(a2aV1Operations.taskId, row.taskId), eq(a2aV1Operations.generation, row.generation),
      this.scanPredicate(t),
    )).returning()
    return toRow(rows[0])
  }

  /**
   * P_CLAIM_CANCEL: one statement inside the per-task lock. Stamps the current boot and a fresh token and moves the latest operation to
   * `cancel_pending`/`recovering`/`cancel`; from here the task store holds back any CANCELED save of the task. Undefined when no row
   * is claimable (an unexpired claim by anyone, a resolved operation, no operation).
   */
  async claimCancel(context: ServerCallContext, taskId: string, token: string): Promise<OperationRow | undefined> {
    const scope = this.scope(context)
    const t = { minAgeMs: this.minAgeMs, claimTtlMs: this.claimTtlMs }
    return this.atomic({ ...scope, taskId }, async (tx) => {
      const rows = await tx.update(a2aV1Operations).set({
        state: 'cancel_pending', recoveryState: 'recovering', claimKind: 'cancel', claimToken: token, bootId: this.bootId, recoveryUpdatedAt: sql`now()`,
      }).where(and(
        eq(a2aV1Operations.tenantId, scope.tenantId), eq(a2aV1Operations.ownerKey, scope.ownerKey), eq(a2aV1Operations.taskId, taskId),
        pClaimCancel(t),
      )).returning()
      return toRow(rows[0])
    })
  }

  async finish(row: OperationRow, token: string, set: { recoveryState?: string | null; receipt?: string | null; resolve?: boolean }, tx?: DrizzleStoreDatabase): Promise<boolean> {
    if (!tx) return this.atomic(row, async (locked) => this.finish(row, token, set, locked))
    const values: Record<string, unknown> = { recoveryUpdatedAt: sql`now()` }
    if (set.resolve) values.state = 'resolved'
    if (set.recoveryState !== undefined) values.recoveryState = set.recoveryState
    if (set.receipt !== undefined) values.recoveryReceipt = set.receipt
    const rows = await tx.update(a2aV1Operations).set(values).where(and(
      eq(a2aV1Operations.tenantId, row.tenantId), eq(a2aV1Operations.ownerKey, row.ownerKey),
      eq(a2aV1Operations.taskId, row.taskId), eq(a2aV1Operations.generation, row.generation), pToken(token),
    )).returning({ taskId: a2aV1Operations.taskId })
    return rows.length > 0
  }

  async release(row: OperationRow, token: string, tx?: DrizzleStoreDatabase): Promise<void> {
    const run = (db: DrizzleStoreDatabase) => db.update(a2aV1Operations).set({ recoveryState: null, claimKind: null, claimToken: null }).where(and(
      eq(a2aV1Operations.tenantId, row.tenantId), eq(a2aV1Operations.ownerKey, row.ownerKey),
      eq(a2aV1Operations.taskId, row.taskId), eq(a2aV1Operations.generation, row.generation), pToken(token),
    )).returning({ taskId: a2aV1Operations.taskId })
    if (tx) await run(tx)
    else await this.atomic(row, async (locked) => run(locked))
  }

  async byKey(operationKey: string): Promise<OperationRow | undefined> {
    const rows = await this.db.select().from(a2aV1Operations).where(eq(a2aV1Operations.operationKey, operationKey)).limit(1)
    return toRow(rows[0])
  }

  async isLatest(row: OperationRow): Promise<boolean> {
    const rows = await this.db.select({ value: sql`max(${a2aV1Operations.generation})` }).from(a2aV1Operations).where(and(
      eq(a2aV1Operations.tenantId, row.tenantId), eq(a2aV1Operations.ownerKey, row.ownerKey), eq(a2aV1Operations.taskId, row.taskId),
    ))
    return Number((rows[0] as { value?: unknown } | undefined)?.value) === row.generation
  }

  async claimLate(row: OperationRow, token: string, t: ScanTimings): Promise<OperationRow | undefined> {
    return this.atomic(row, async (tx) => {
      const rows = await tx.update(a2aV1Operations).set({
        recoveryState: 'recovering', claimKind: 'late', claimToken: token, bootId: this.bootId, recoveryUpdatedAt: sql`now()`,
      }).where(and(
        eq(a2aV1Operations.tenantId, row.tenantId), eq(a2aV1Operations.ownerKey, row.ownerKey),
        eq(a2aV1Operations.taskId, row.taskId), eq(a2aV1Operations.generation, row.generation), pClaimLate(row.operationKey, t),
      )).returning()
      return toRow(rows[0])
    })
  }

  /** P_RECORD_ONLY: first record wins; later calls are no-ops. */
  async recordOnly(row: OperationRow, receipt: string): Promise<boolean> {
    return this.atomic(row, async (tx) => {
      const rows = await tx.update(a2aV1Operations).set({ recoveryReceipt: receipt }).where(and(
        eq(a2aV1Operations.tenantId, row.tenantId), eq(a2aV1Operations.ownerKey, row.ownerKey),
        eq(a2aV1Operations.taskId, row.taskId), eq(a2aV1Operations.generation, row.generation),
        sql`(${latest()} and ${op('operation_key')} = ${row.operationKey} and ${op('recovery_receipt')} is null
          and (${op('recovery_state')} = 'not_applied' or ${op('state')} = 'resolved'))`,
      )).returning({ taskId: a2aV1Operations.taskId })
      return rows.length > 0
    })
  }
}

/** One instance per process boot: the host passes it to the handler (`recovery`) and to the scanner. */
export function createA2AV1Recovery(db: DrizzleStoreDatabase, opts: A2AV1RecoveryOptions = {}): A2AV1Recovery {
  return new A2AV1Recovery(db, opts)
}
