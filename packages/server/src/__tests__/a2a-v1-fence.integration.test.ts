import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentCard, SendMessageRequest, Task, TaskArtifactUpdateEvent, TaskStatusUpdateEvent, taskStateToJSON } from '@a2a-js/sdk'
import {
  AgentEvent, DefaultExecutionEventBusManager, DefaultRequestHandler, InMemoryTaskStore, ServerCallContext,
  type AgentExecutionEvent, type AgentExecutor, type ExecutionEventBus, type RequestContext, type TaskStore,
} from '@a2a-js/sdk/server'
import { readFileSync } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Client as PgClient } from 'pg'
import type * as PgModule from 'pg'
import type * as TestcontainersModule from 'testcontainers'
import { createDrizzleA2AV1TaskStore, type DrizzleA2AV1TaskStore } from '../a2a/v1/drizzle-task-store.js'
import { VerifiedA2AUser, dzupOwnerResolver } from '../a2a/v1/identity.js'
import { createA2AV1Handler, type A2AV1Handler } from '../a2a/v1/request-handler.js'
import {
  createA2AV1Recovery, type A2AV1ExecutionFence, type A2AV1ExecutionHandle, type A2AV1FenceSession, type A2AV1Recovery,
} from '../a2a/v1/operation-store.js'
import { applyLateResult, recoverOrphanedA2AV1Tasks } from '../a2a/v1/recovery-scanner.js'
import { EXECUTION_LOCK_CLASS, OperationRefusedError, TASK_LOCK_SEED, executionLockKey, operationKeyFor, taskLockKey, type A2AExecutionPort, type InspectRequest } from '../a2a/v1/recovery-port.js'
import type { DrizzleStoreDatabase } from '../persistence/drizzle-store-types.js'
import { requireIntegration } from './helpers/require-integration.js'

/*
 * A2A-CARRIER-FENCE-CODE-USER1-20261128-R1 step 2 (wave A2A-WAVE6-USER1-20261128-R1): the opt-in carrier execution fence of
 * CARRIER-FENCE-DESIGN (DES) sections 1 to 3, as amended by O17-CLOSURE (O17C) part 5, on real PostgreSQL through testcontainers.
 *
 * Model: every host is one fence session (a dedicated pg.Client, used only through TestFence.exclusive, the R-TURN scheduler of
 * DES 1.5), one recovery instance over its own pool, one fenced task store and the real SDK 1.3.0 request handler built by
 * createA2AV1Handler. `pg_terminate_backend` of the fence session models a host death. Orderings are forced with hooks inside
 * this file only: JS gates in the scripted executor, the store wrapper, the port and the pool; advisory-lock waits inside
 * database triggers; statement holds on the fence client. No ordering relies on a sleep.
 *
 * An audit trigger installed before the first test records, for every recovery or cancel terminal (a CANCELED from any writer, or
 * a terminal whose status message comes from the recovery writer), the granted execution locks of every generation of the task.
 * The last test asserts that every recorded count is 0 over the whole run (DES 5, H5R-09).
 *
 * Liveness change documented here (O17-R3-03, O17C F5, N9): on the UNCLAIMED cancel route (an AUTH_REQUIRED or INPUT_REQUIRED
 * task, or a resolved latest operation) the cancel request gets an unbound view whose events reach only its own listeners (L3).
 * A target execution's own stream therefore receives no terminal from that cancel: if the host stops the target without
 * publishing on the target's own lane, the target's lane keeps its last interrupted state (L4 keeps AUTH_REQUIRED and
 * INPUT_REQUIRED lanes) and its stream stays open until a later execution of the task closes the hub or the hub is cleaned up.
 * At the base the shared bus delivered the cancel's CANCELED to it. The stored outcome is unaffected (F-lane (i) asserts both).
 */

let tc: typeof TestcontainersModule | undefined
let available = false
try { tc = await import('testcontainers') } catch { /* capability gate below */ }
try {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  await promisify(execFile)('docker', ['info'], { timeout: 5000 })
  available = true
} catch { /* capability gate below */ }
const gate = requireIntegration({
  name: 'A2A v1 carrier execution fence real Postgres',
  available: tc !== undefined && available,
  reason: tc === undefined ? 'testcontainers is not installed' : 'Docker is unavailable',
})

const noop = (): void => {}
const TENANT = 'tenant-fence'
const OWNER = 'alice-fence'
const ctx = (tenantId = TENANT, ownerId = OWNER) => new ServerCallContext({
  tenant: tenantId, user: new VerifiedA2AUser({ tenantId, ownerId }), requestedVersion: '1.0',
})
const ownerKey = dzupOwnerResolver(ctx())
const digest = (char = 'a') => `sha256:${char.repeat(64)}`
const card = AgentCard.fromJSON({
  name: 'fence-fixture', defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], capabilities: { streaming: true },
})
const BEGUN = 'dzup.a2a.begunOperationKey'
const EXECUTION = 'dzup.a2a.execution'
const OPERATION = 'dzup.a2a.operationKey'

interface Gate<T = void> { promise: Promise<T>; open: (value: T) => void }
function gateOf<T = void>(): Gate<T> {
  let open!: (value: T) => void
  const promise = new Promise<T>((resolve) => { open = resolve })
  return { promise, open }
}
/** An upper bound only (never an ordering): resolves `false` if the promise did not settle within `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false }> {
  return Promise.race([
    promise.then((value) => ({ ok: true as const, value })),
    new Promise<{ ok: false }>((resolve) => { AbortSignal.timeout(ms).addEventListener('abort', () => resolve({ ok: false })) }),
  ])
}
function tracked<T>(promise: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let done = false
  const settledPromise = promise.finally(() => { done = true })
  settledPromise.catch(noop)
  return { promise: settledPromise, settled: () => done }
}

const statusEvent = (taskId: string, contextId: string, state: string, text = state) => AgentEvent.statusUpdate(TaskStatusUpdateEvent.fromJSON({
  taskId, contextId,
  status: { state, timestamp: new Date().toISOString(), message: { messageId: `s-${randomUUID()}`, role: 'ROLE_AGENT', parts: [{ text, mediaType: 'text/plain' }] } },
}))
const taskEvent = (taskId: string, contextId: string, state: string, text = state) => AgentEvent.task(Task.fromJSON({
  id: taskId, contextId,
  status: { state, timestamp: new Date().toISOString(), message: { messageId: `t-${randomUUID()}`, role: 'ROLE_AGENT', parts: [{ text, mediaType: 'text/plain' }] } },
}))
const fixture = (id: string, state: string, contextId = `ctx-${id}`) => Task.fromJSON({
  id, contextId,
  status: { state, timestamp: '2026-11-28T10:11:12.345Z', message: { messageId: `status-${id}`, role: 'ROLE_AGENT', parts: [{ text: 'fixture', mediaType: 'text/plain' }] } },
  history: [{ messageId: `user-${id}`, role: 'ROLE_USER', taskId: id, contextId, parts: [{ text: 'first input', mediaType: 'text/plain' }] }],
})
const stateOfEvent = (event: AgentExecutionEvent): string | undefined => {
  const state = event.kind === 'statusUpdate' ? event.data.status?.state : event.kind === 'task' ? event.data.status?.state : undefined
  return state === undefined ? undefined : taskStateToJSON(state)
}
const textOfEvent = (event: AgentExecutionEvent): string | undefined => {
  const message = event.kind === 'statusUpdate' ? event.data.status?.message : event.kind === 'task' ? event.data.status?.message : undefined
  const content = message?.parts[0]?.content
  return content?.$case === 'text' ? content.value : undefined
}

/**
 * Origin tagging for the audit (CF-CODE-R2-01, R2-07): the harness runs every host cancelTask inside its own AsyncLocalStorage
 * scope, and every bus it hands out (the execution bus and the cancel view) tags a status published inside that scope with a
 * `cancel-` message id, whichever object carried it. The audit therefore sees cancel-origin terminals by origin, not by route.
 */
const hostCancelOrigin = new AsyncLocalStorage<true>()
const originTagged = (bus: ExecutionEventBus): ExecutionEventBus => new Proxy(bus, {
  get(target, prop) {
    if (prop === 'publish') {
      return (event: AgentExecutionEvent) => {
        const status = event.kind === 'statusUpdate' || event.kind === 'task' ? event.data.status : undefined
        if (hostCancelOrigin.getStore() !== true || !status?.message) return target.publish(event)
        const copy = structuredClone(event)
        const copied = copy.kind === 'statusUpdate' || copy.kind === 'task' ? copy.data.status : undefined
        copied!.message!.messageId = `cancel-${randomUUID()}`
        return target.publish(copy)
      }
    }
    const value = Reflect.get(target, prop) as unknown
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
  },
})

interface RpcResponse { result?: { task?: { status?: { state?: string } }; status?: { state?: string } }; error?: { code: number; message: string } }
const resultState = (response: RpcResponse | undefined): string | undefined => response?.result?.task?.status?.state ?? response?.result?.status?.state

/**
 * The host's R-TURN scheduler over one pinned client (DES 1.5): a FIFO of whole turns. `statementLevel` is the mutant of DES 5
 * ("statement-level fence queue"): turns are not exclusive and only the client's own per-statement queue orders them.
 */
class TestFence implements A2AV1ExecutionFence {
  readonly errors: string[] = []
  readonly log: string[] = []
  readonly db: A2AV1FenceSession
  statementLevel = false
  private tail: Promise<unknown> = Promise.resolve()
  private turnHolds: Array<{ reached: Gate; release: Gate }> = []
  private statementHolds: Array<{ test: (text: string) => boolean; reached: Gate; release: Gate }> = []
  private failures: Array<{ test: RegExp; mode: 'unsent' | 'after'; skip: number }> = []

  constructor(readonly client: PgClient, readonly lockTimeoutMs: number) {
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>
    ;(client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      const config = args[0] as string | { text?: string } | undefined
      const text = typeof config === 'string' ? config : config?.text ?? ''
      this.log.push(text)
      const failing = typeof args[args.length - 1] === 'function' ? -1 : this.failures.findIndex((failure) => failure.test.test(text))
      if (failing >= 0 && this.failures[failing]!.skip > 0) {
        this.failures[failing]!.skip--
      } else if (failing >= 0) {
        // Fault injection with a surviving backend: SQLSTATE 57014 either before the statement is sent or after it ran.
        const [failure] = this.failures.splice(failing, 1)
        const fault = () => Object.assign(new Error('canceling statement due to user request'), { code: '57014' })
        return failure!.mode === 'unsent' ? Promise.reject(fault()) : query(...args).then(() => { throw fault() })
      }
      const index = typeof args[args.length - 1] === 'function' ? -1 : this.statementHolds.findIndex((hold) => hold.test(text))
      if (index < 0) return query(...args)
      const [hold] = this.statementHolds.splice(index, 1)
      hold!.reached.open()
      return hold!.release.promise.then(() => query(...args))
    }
    this.db = drizzle(client) as unknown as A2AV1FenceSession
  }

  onError = (code: string): void => { this.errors.push(code) }

  exclusive<T>(fn: (session: A2AV1FenceSession) => Promise<T>): Promise<T> {
    if (this.statementLevel) return fn(this.db)
    const hold = this.turnHolds.shift()
    const start = hold ? (hold.reached.open(), hold.release.promise) : Promise.resolve()
    return start.then(() => {
      const run = this.tail.then(() => fn(this.db))
      this.tail = run.then(noop, noop)
      return run
    })
  }

  /** The next statement matching `test` (after `skip` matching ones) fails with SQLSTATE 57014; the backend stays alive. */
  failStatement(test: RegExp, mode: 'unsent' | 'after', skip = 0): void { this.failures.push({ test, mode, skip }) }

  /** The next turn waits before it is queued (other turns keep running). */
  holdNextTurn(): { reached: Promise<void>; release: () => void } {
    const hold = { reached: gateOf(), release: gateOf() }
    this.turnHolds.push(hold)
    return { reached: hold.reached.promise, release: () => hold.release.open() }
  }

  /** The next statement whose text matches waits before it is sent (inside its turn). */
  holdStatement(test: RegExp | ((text: string) => boolean)): { reached: Promise<void>; release: () => void } {
    const hold = { test: typeof test === 'function' ? test : (text: string) => test.test(text), reached: gateOf(), release: gateOf() }
    this.statementHolds.push(hold)
    return { reached: hold.reached.promise, release: () => hold.release.open() }
  }
}

type SaveRecord = { ctx: ServerCallContext; state: string; key?: string; text?: string; artifacts: string[]; done: boolean }
const isBarrier = (save: SaveRecord): boolean => save.artifacts.some((id) => id.startsWith('barrier-'))
type StoreHold = { match: (phase: 'load' | 'save', task: Task | undefined, context: ServerCallContext) => boolean; after: boolean; reached: Gate; release: Gate }

/** Wraps the fenced store (it forwards the markers createA2AV1Handler checks) with one-shot holds and a save log. */
class HookStore implements TaskStore {
  readonly cancelHoldBack = true
  readonly saves: SaveRecord[] = []
  inflight = 0
  private holds: StoreHold[] = []
  constructor(readonly inner: DrizzleA2AV1TaskStore, readonly fence: A2AV1Recovery) {}

  hold(match: StoreHold['match'], after = false): { reached: Promise<void>; release: () => void } {
    const hold = { match, after, reached: gateOf(), release: gateOf() }
    this.holds.push(hold)
    return { reached: hold.reached.promise, release: () => hold.release.open() }
  }

  private async point(phase: 'load' | 'save', after: boolean, task: Task | undefined, context: ServerCallContext): Promise<void> {
    const index = this.holds.findIndex((hold) => hold.after === after && hold.match(phase, task, context))
    if (index < 0) return
    const [hold] = this.holds.splice(index, 1)
    hold!.reached.open()
    await hold!.release.promise
  }

  async save(task: Task, context: ServerCallContext): Promise<void> {
    const content = task.status?.message?.parts[0]?.content
    const record: SaveRecord = {
      ctx: context, state: taskStateToJSON(task.status!.state), key: context.state.get(BEGUN) as string | undefined,
      text: content?.$case === 'text' ? content.value : undefined, artifacts: (task.artifacts ?? []).map((artifact) => artifact.artifactId), done: false,
    }
    this.saves.push(record)
    this.inflight++
    try {
      await this.point('save', false, task, context)
      await this.inner.save(task, context)
      record.done = true
      await this.point('save', true, task, context)
    } finally { this.inflight-- }
  }

  async load(taskId: string, context: ServerCallContext): Promise<Task | undefined> {
    this.inflight++
    try {
      await this.point('load', false, undefined, context)
      const task = await this.inner.load(taskId, context)
      await this.point('load', true, task, context)
      return task
    } finally { this.inflight-- }
  }

  list(params: Parameters<TaskStore['list']>[0], context: ServerCallContext) { return this.inner.list(params, context) }
}

interface Call { rc: RequestContext; bus: ExecutionEventBus; key?: string; handle?: A2AV1ExecutionHandle; events: AgentExecutionEvent[]; ctx: ServerCallContext }

/** Scripted executor: every test sets `run` (and `cancel`); every call records its key, its handle and its lane's deliveries. */
class Script implements AgentExecutor {
  readonly calls: Call[] = []
  readonly entered: Array<Gate<Call>> = [gateOf<Call>()]
  run: (call: Call) => Promise<void> = async (call) => {
    call.bus.publish(taskEvent(call.rc.taskId, call.rc.contextId, 'TASK_STATE_WORKING'))
    call.bus.publish(statusEvent(call.rc.taskId, call.rc.contextId, 'TASK_STATE_COMPLETED'))
  }
  cancel: (taskId: string, bus: ExecutionEventBus) => Promise<void> = async () => {}

  async execute(rc: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const call: Call = {
      rc, bus: originTagged(bus), events: [], ctx: rc.context,
      key: rc.context.state.get(OPERATION) as string | undefined, handle: rc.context.state.get(EXECUTION) as A2AV1ExecutionHandle | undefined,
    }
    bus.on('event', (event) => { call.events.push(event) })
    this.calls.push(call)
    this.entered[this.calls.length - 1]!.open(call)
    this.entered.push(gateOf<Call>())
    await this.run(call)
  }

  nth(index: number): Promise<Call> {
    while (this.entered.length <= index) this.entered.push(gateOf<Call>())
    return this.entered[index]!.promise
  }

  /** Every status the host publishes on a cancel view carries a `cancel-` message id, so the audit can see cancel-origin writes of any state. */
  async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> { await hostCancelOrigin.run(true, () => this.cancel(taskId, originTagged(bus))) }
}

describe.skipIf(gate.shouldSkip)('A2A v1 carrier execution fence on real Postgres (DES 1-3, O17C)', () => {
  let container: TestcontainersModule.StartedTestContainer | undefined
  let pg: typeof PgModule
  let primary: PgClient
  let hooks: PgClient
  let connection: { host: string; port: number; user: string; password: string; database: string }
  const clients: PgClient[] = []
  const pools: PgModule.Pool[] = []
  const hosts: Host[] = []

  const newClient = async () => { const client = new pg.Client(connection); client.on('error', noop); await client.connect(); clients.push(client); return client }

  /** A pg Pool whose next `connect` can be held (a hook between two carrier transactions; drizzle opens one connect per transaction). */
  let HookPool: new (config: PgModule.PoolConfig) => PgModule.Pool & { holdNextConnect(): { reached: Promise<void>; release: () => void } }

  interface Host {
    name: string
    client: PgClient
    pid: number
    fence: TestFence
    pool: InstanceType<typeof HookPool>
    db: DrizzleStoreDatabase
    recovery: A2AV1Recovery
    store: HookStore
    script: Script
    v1: A2AV1Handler
    inspect: (request: InspectRequest) => unknown
    stop: (request: { operationKey: string }) => unknown
    dead: boolean
  }

  interface HostOptions { lockTimeoutMs?: number; poolMax?: number; storeOnPool?: boolean; bootId?: string }
  const host = async (name: string, opts: HostOptions = {}): Promise<Host> => {
    const client = await newClient()
    const pid = (await client.query('select pg_backend_pid() as pid')).rows[0].pid as number
    const fence = new TestFence(client, opts.lockTimeoutMs ?? 1500)
    const pool = new HookPool({ ...connection, max: opts.poolMax ?? 8, connectionTimeoutMillis: 8000 })
    pool.on('error', noop)
    pools.push(pool)
    const db = drizzle(pool) as unknown as DrizzleStoreDatabase
    const h = { name, client, pid, fence, pool, db, dead: false } as Host
    h.inspect = () => ({ status: 'not_applied', receiptRef: digest('2') })
    h.stop = () => undefined
    const port: A2AExecutionPort = { inspect: (request) => h.inspect(request), requestStop: (request) => h.stop(request) }
    h.recovery = createA2AV1Recovery(db, { logger: noop, port, fence, ...(opts.bootId ? { bootId: opts.bootId } : {}) })
    const inner = createDrizzleA2AV1TaskStore(db, { logger: noop, cancelHoldBack: true, fence: h.recovery, ...(opts.storeOnPool ? {} : { fenceSession: fence }) })
    h.store = new HookStore(inner, h.recovery)
    h.script = new Script()
    h.v1 = createA2AV1Handler({ agentCard: card, executor: h.script, taskStore: h.store, recovery: h.recovery })
    hosts.push(h)
    return h
  }
  const kill = async (h: Host) => {
    h.dead = true
    await primary.query('select pg_terminate_backend($1)', [h.pid])
    await until(async () => (await primary.query('select 1 from pg_stat_activity where pid = $1', [h.pid])).rowCount === 0, 'backend exit')
  }
  /** Waits by database round trips (each one yields to the event loop), never by a JS timer. */
  const until = async (check: () => Promise<boolean> | boolean, what: string, ms = 15_000) => {
    const deadline = Date.now() + ms
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
      await primary.query('select pg_sleep(0.005)')
    }
  }
  /**
   * Queue-drain barrier (CF-CODE-04): publish an artifact marker on the request's own lane and wait until that request's
   * ResultManager saved it. The queue is FIFO and the ResultManager processes it sequentially, so every event delivered to the
   * lane before the marker has been processed. The marker carries no state, so it cannot mask a state assertion.
   */
  const drained = async (h: Host, call: Call, requestContext: ServerCallContext) => {
    const id = `barrier-${randomUUID()}`
    call.bus.publish(AgentEvent.artifactUpdate(TaskArtifactUpdateEvent.fromJSON({
      taskId: call.rc.taskId, contextId: call.rc.contextId, artifact: { artifactId: id, parts: [{ text: 'barrier', mediaType: 'text/plain' }] },
    })))
    await until(() => h.store.saves.some((save) => save.ctx === requestContext && save.done && save.artifacts.includes(id)), 'queue drained to the barrier')
  }

  const send = (h: Host, c: ServerCallContext, message: { messageId: string; taskId?: string; text?: string }, immediate = false) => h.v1.handler.handle({
    jsonrpc: '2.0', id: message.messageId, method: 'SendMessage',
    params: SendMessageRequest.toJSON(SendMessageRequest.fromJSON({
      message: { messageId: message.messageId, ...(message.taskId ? { taskId: message.taskId } : {}), role: 'ROLE_USER', parts: [{ text: message.text ?? 'go', mediaType: 'text/plain' }] },
      ...(immediate ? { configuration: { returnImmediately: true } } : {}),
    })),
  }, c) as Promise<RpcResponse>
  const stream = (h: Host, c: ServerCallContext, method: 'SendStreamingMessage' | 'SubscribeToTask', params: Record<string, unknown>) => {
    const frames: Array<{ state?: string; text?: string; kind: string }> = []
    const done = (async () => {
      const generator = await h.v1.handler.handle({ jsonrpc: '2.0', id: randomUUID(), method, params }, c) as unknown as AsyncGenerator<{ result?: Record<string, { status?: { state?: string; message?: { parts?: Array<{ text?: string }> } } }> }>
      if (typeof (generator as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== 'function') throw new Error(`no stream: ${JSON.stringify(generator)}`)
      for await (const frame of generator) {
        const [kind, value] = Object.entries(frame.result ?? {})[0] ?? ['none', undefined]
        frames.push({ kind, state: value?.status?.state, text: value?.status?.message?.parts?.[0]?.text })
      }
    })()
    return { frames, done: tracked(done) }
  }
  const cancel = (h: Host, c: ServerCallContext, id: string) => h.v1.handler.handle({ jsonrpc: '2.0', id: randomUUID(), method: 'CancelTask', params: { id } }, c) as Promise<RpcResponse>

  const stateOf = async (id: string) => (await primary.query('select state from a2a_v1_tasks where id = $1', [id])).rows[0]?.state as string | undefined
  const ops = async (id: string) => (await primary.query(
    `select generation, operation_key as key, message_id as "messageId", boot_id as "bootId", state, recovery_state as "recoveryState",
            claim_kind as "claimKind", claim_token as "claimToken" from a2a_v1_operations where task_id = $1 order by generation`, [id],
  )).rows as Array<{ generation: number; key: string; messageId: string; bootId: string; state: string; recoveryState: string | null; claimKind: string | null; claimToken: string | null }>
  /** Granted execution locks of every generation of the task, by an independent pg_locks query (pid included). */
  /** Execution-lock grants held by one backend, whatever their key (a leaked grant has no operation row through which LIVE finds it). */
  const sessionGrants = async (pid: number) => Number((await primary.query(
    `select count(*)::int as n from pg_locks where locktype = 'advisory' and granted and objsubid = 2 and classid = $2::int::oid and pid = $1`, [pid, EXECUTION_LOCK_CLASS],
  )).rows[0].n)
  /** Two task ids whose generation-1 operation keys share one execution lock tag (a real 32-bit hashtext collision). */
  const findCollision = async (stem: string) => {
    const prefix = JSON.stringify([TENANT, ownerKey, '']).slice(0, -2)
    const found = (await primary.query(`select min(i) as x, max(i) as y from (
        select i, hashtext('a2a:v1:exec:a2a:v1:' || substr(encode(sha256(convert_to($1 || $2 || i || '"]', 'UTF8')), 'hex'), 1, 32) || ':1') as h
        from generate_series(1, 300000) i) k group by h having count(*) > 1 limit 1`, [prefix, stem])).rows[0] as { x: number; y: number }
    return [`${stem}${found.x}`, `${stem}${found.y}`] as const
  }
  const holders = async (id: string) => (await primary.query(
    `select l.pid from a2a_v1_operations g join pg_locks l on l.locktype = 'advisory' and l.granted and l.objsubid = 2
       and l.database = (select oid from pg_database where datname = current_database()) and l.classid = $2::int::oid
       and l.objid = (hashtext('a2a:v1:exec:' || g.operation_key)::bigint & 4294967295)::oid
     where g.task_id = $1`, [id, EXECUTION_LOCK_CLASS],
  )).rows.map((row) => row.pid as number)
  const execLocks = async () => Number((await primary.query(`select count(*)::int as n from pg_locks where locktype = 'advisory' and objsubid = 2 and classid = $1::int::oid`, [EXECUTION_LOCK_CLASS])).rows[0].n)
  const advisoryWaiters = async (pid?: number) => Number((await primary.query(
    `select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and ($1::int is null or pid = $1)`, [pid ?? null],
  )).rows[0].n)
  const audit = async (id?: string) => (await primary.query(`select task_id as "taskId", state, holders from fence_audit where $1::text is null or task_id = $1 order by id`, [id ?? null])).rows as Array<{ taskId: string; state: string; holders: number }>
  const expireClaim = async (id: string) => { await primary.query(`update a2a_v1_operations set recovery_updated_at = now() - interval '1 hour' where task_id = $1 and recovery_state is not null`, [id]) }
  const scan = (recovery: A2AV1Recovery) => recoverOrphanedA2AV1Tasks(recovery, undefined, { minAgeMs: 0 })

  /** A task the host has executed and released: latest operation `started`, lock free, task in `state`. */
  const seedIdle = async (h: Host, id: string, state: string, messageId = `m0-${id}`) => {
    const c = ctx()
    const began = await h.recovery.begin(c, id, messageId)
    c.state.set(BEGUN, began.operationKey)
    await h.store.inner.save(fixture(id, state), c)
    expect(await h.recovery.releaseExecution(began.execution!)).toBe(true)
    return began.operationKey
  }
  /** A live execution begun directly on the host's fence session (lock granted, handle returned). */
  const seedLive = async (h: Host, id: string, state: string, messageId = `m0-${id}`) => {
    const c = ctx()
    const began = await h.recovery.begin(c, id, messageId)
    c.state.set(BEGUN, began.operationKey)
    await h.store.inner.save(fixture(id, state), c)
    return { ...began, ctx: c }
  }

  /** Database hooks: a row in fence_hooks makes the matching statement wait on an advisory lock that the hook client holds. */
  let hookSeq = 70_000
  const dbHook = async (point: 'task-insert' | 'task-update' | 'op-insert', taskId: string) => {
    const key = ++hookSeq
    await hooks.query('select pg_advisory_lock($1)', [key])
    await primary.query('insert into fence_hooks (point, task_id, lock_key) values ($1, $2, $3)', [point, taskId, key])
    return {
      reached: () => until(async () => (await primary.query(`select 1 from pg_locks where locktype = 'advisory' and not granted and objsubid = 1 and objid = $1::bigint::oid`, [key])).rowCount! > 0, `hook ${point}`),
      waiter: async () => (await primary.query(`select pid from pg_locks where locktype = 'advisory' and not granted and objsubid = 1 and objid = $1::bigint::oid`, [key])).rows[0]?.pid as number | undefined,
      release: async () => { await primary.query('delete from fence_hooks where lock_key = $1', [key]); await hooks.query('select pg_advisory_unlock($1)', [key]) },
    }
  }

  beforeAll(async () => {
    container = await new tc!.GenericContainer('postgres:18')
      .withExposedPorts(5432)
      .withEnvironment({ POSTGRES_USER: 'test', POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'testdb' })
      .withWaitStrategy(tc!.Wait.forAll([tc!.Wait.forListeningPorts(), tc!.Wait.forLogMessage(/database system is ready to accept connections/, 2)]))
      .start()
    connection = { host: container.getHost(), port: container.getMappedPort(5432), user: 'test', password: 'test', database: 'testdb' }
    pg = await import('pg')
    const listened = new WeakSet<object>()
    HookPool = class extends pg.Pool {
      private connectHolds: Array<{ reached: Gate; release: Gate }> = []
      holdNextConnect() {
        const hold = { reached: gateOf(), release: gateOf() }
        this.connectHolds.push(hold)
        return { reached: hold.reached.promise, release: () => hold.release.open() }
      }
      override connect(...args: unknown[]): never {
        if (typeof args[0] === 'function') return (super.connect as (...a: unknown[]) => never)(...args)
        // A checked-out client whose backend a test terminates must not raise an unhandled 'error' event: one listener per physical client.
        const listen = (client: PgModule.PoolClient) => {
          if (!listened.has(client)) { listened.add(client); client.on('error', noop) }
          return client
        }
        const hold = this.connectHolds.shift()
        if (!hold) return super.connect().then(listen) as never
        hold.reached.open()
        return hold.release.promise.then(() => super.connect()).then(listen) as never
      }
    } as never
    primary = await newClient()
    hooks = await newClient()
    for (const file of ['0021_a2a_v1_tasks.sql', '0022_a2a_v1_operations.sql']) {
      await primary.query(readFileSync(new URL(`../../drizzle/${file}`, import.meta.url), 'utf8'))
    }
    // The whole-run terminal-write audit (installed before the first test).
    await primary.query(`create table fence_audit (id serial primary key, task_id text not null, state text not null, holders int not null)`)
    await primary.query(`create function fence_audit_fn() returns trigger language plpgsql as $$
      begin
        if NEW.state in ('TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_COMPLETED', 'TASK_STATE_REJECTED')
           and (TG_OP = 'INSERT' or OLD.state is distinct from NEW.state)
           and (NEW.state = 'TASK_STATE_CANCELED' or coalesce(NEW.task #>> '{status,message,messageId}', '') like 'recovery-%'
                or coalesce(NEW.task #>> '{status,message,messageId}', '') like 'cancel-%') then
          insert into fence_audit (task_id, state, holders)
          select NEW.id, NEW.state, count(*)::int from a2a_v1_operations g join pg_locks l on l.locktype = 'advisory' and l.granted
            and l.objsubid = 2 and l.database = (select oid from pg_database where datname = current_database())
            and l.classid = ${EXECUTION_LOCK_CLASS}::oid and l.objid = (hashtext('a2a:v1:exec:' || g.operation_key)::bigint & 4294967295)::oid
          where g.tenant_id = NEW.tenant_id and g.owner_key = NEW.owner_key and g.task_id = NEW.id;
        end if;
        return NEW;
      end $$`)
    await primary.query('create trigger fence_audit after insert or update on a2a_v1_tasks for each row execute function fence_audit_fn()')
    // Ordering hooks (inert unless a fence_hooks row matches) and commit-time faults for begin.
    await primary.query('create table fence_hooks (point text not null, task_id text not null, lock_key bigint not null)')
    await primary.query(`create function fence_hook_task() returns trigger language plpgsql as $$
      declare k bigint;
      begin
        select lock_key into k from fence_hooks where point = TG_ARGV[0] and task_id = NEW.id limit 1;
        if k is not null then perform pg_advisory_lock(k); perform pg_advisory_unlock(k); end if;
        return NEW;
      end $$`)
    await primary.query(`create function fence_hook_op() returns trigger language plpgsql as $$
      declare k bigint;
      begin
        select lock_key into k from fence_hooks where point = TG_ARGV[0] and task_id = NEW.task_id limit 1;
        if k is not null then perform pg_advisory_lock(k); perform pg_advisory_unlock(k); end if;
        return NEW;
      end $$`)
    await primary.query(`create trigger fence_hook_task_insert before insert on a2a_v1_tasks for each row execute function fence_hook_task('task-insert')`)
    await primary.query(`create trigger fence_hook_task_update before update on a2a_v1_tasks for each row execute function fence_hook_task('task-update')`)
    await primary.query(`create trigger fence_hook_op_insert before insert on a2a_v1_operations for each row execute function fence_hook_op('op-insert')`)
    await primary.query('create table fence_commit_faults (task_id text primary key, mode text not null, lock_key bigint)')
    await primary.query(`create function fence_commit_fault() returns trigger language plpgsql as $$
      declare f record;
      begin
        select * into f from fence_commit_faults where task_id = NEW.task_id;
        if f.mode = 'raise' then raise exception 'fence-fixture-commit-fault' using errcode = '23514'; end if;
        if f.mode = 'wait' then perform pg_advisory_lock(f.lock_key); perform pg_advisory_unlock(f.lock_key); end if;
        return NEW;
      end $$`)
    await primary.query(`create constraint trigger fence_commit_fault after insert on a2a_v1_operations deferrable initially deferred
      for each row execute function fence_commit_fault()`)
  }, 120_000)

  afterAll(async () => {
    for (const pool of pools) await pool.end().catch(noop)
    for (const client of clients) await client.end().catch(noop)
    await container?.stop()
  }, 60_000)

  beforeEach(async () => {
    await primary.query('truncate a2a_v1_tasks, a2a_v1_operations, fence_hooks, fence_commit_faults')
    vi.spyOn(console, 'error').mockImplementation(noop)
    vi.spyOn(console, 'warn').mockImplementation(noop)
    vi.spyOn(console, 'info').mockImplementation(noop)
  })
  afterEach(async () => {
    await primary.query('delete from fence_hooks')
    await hooks.query('select pg_advisory_unlock_all()')
    for (const h of hosts.splice(0)) await primary.query('select pg_terminate_backend($1)', [h.pid]).catch(noop)
    // Each test's own pools and clients are closed with it, so the run never exhausts the server's connection slots.
    for (const pool of pools.splice(0)) await within(pool.end().catch(noop), 5000)
    for (const client of clients.splice(2)) await within(client.end().catch(noop), 5000)
    vi.restoreAllMocks()
  })

  describe('O1: PostgreSQL behaviour the fence relies on', () => {
    it('a two-int session lock shows objsubid 2, classid = class, objid = unsigned hashtext; the own session sees it; a rolled-back transaction keeps it', async () => {
      const a = await host('A')
      const live = await seedLive(a, 'o1-task', 'TASK_STATE_WORKING')
      const rows = (await primary.query(`select pid, classid::bigint as classid, objid::bigint as objid, objsubid, granted from pg_locks
        where locktype = 'advisory' and objsubid = 2 and classid = $1::int::oid`, [EXECUTION_LOCK_CLASS])).rows
      const hash = Number((await primary.query(`select hashtext($1) as h`, [executionLockKey(live.operationKey)])).rows[0].h)
      expect(rows).toEqual([{ pid: a.pid, classid: String(EXECUTION_LOCK_CLASS), objid: String(hash >>> 0), objsubid: 2, granted: true }])
      // Own-session visibility: the holder's own session sees its grant in pg_locks.
      const own = await a.fence.exclusive(async (session) => session.select({ n: sql`(select count(*)::int from pg_locks where pid = pg_backend_pid() and locktype = 'advisory' and objsubid = 2)` })
        .from(sql`(select 1) as "x"`))
      expect((own[0] as { n: number }).n).toBe(1)
      // A session lock taken inside a transaction that rolls back survives the rollback (why begin unlocks after a rollback).
      const probe = await newClient()
      await probe.query('begin'); await probe.query('select pg_advisory_lock(424242)'); await probe.query('rollback')
      expect((await primary.query(`select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = 424242 and granted`)).rows[0].n).toBe(1)
      await probe.query('select pg_advisory_unlock(424242)')
      // A transaction-level lock (the per-task lock) ends with its transaction, rolled back or not.
      await probe.query('begin'); await probe.query('select pg_advisory_xact_lock(424243)'); await probe.query('rollback')
      expect((await primary.query(`select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = 424243`)).rows[0].n).toBe(0)
      // A one-bigint lock with the same (classid, objid) pair does not conflict with the execution lock (disjoint domains, 1.2).
      const bigint = (BigInt(EXECUTION_LOCK_CLASS) << 32n) | BigInt(hash >>> 0)
      expect((await probe.query('select pg_try_advisory_lock($1::bigint) as ok', [bigint.toString()])).rows[0].ok).toBe(true)
      expect(await holders('o1-task')).toEqual([a.pid])
      await probe.query('select pg_advisory_unlock($1::bigint)', [bigint.toString()])
      expect(await a.recovery.releaseExecution(live.execution!)).toBe(true)
      expect(await execLocks()).toBe(0)
    })
  })

  describe('begin: stand-down, R-ONE, dispatch mark, lock before COMMIT, per-attempt cleanup', () => {
    it('F-02d the dispatch mark: INPUT_REQUIRED and AUTH_REQUIRED become WORKING with the row and the lock; every orphan of the 2.6 table is selected; an idle INPUT_REQUIRED task is never selected', async () => {
      const a = await host('A')
      const c = await host('C')
      const states = ['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING', 'TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED']
      for (const state of states) await seedIdle(a, `d-${state}`, state)
      await seedIdle(a, 'd-idle', 'TASK_STATE_INPUT_REQUIRED')
      const parked = gateOf()
      a.script.run = async () => { await parked.promise }
      const pending: Array<Promise<RpcResponse>> = []
      for (const [index, state] of states.entries()) {
        pending.push(send(a, ctx(), { messageId: `f-${state}`, taskId: `d-${state}` }).catch(() => ({})))
        await a.script.nth(index)
        // Right after begin, before any executor save: the row decodes; INPUT_REQUIRED and AUTH_REQUIRED are marked WORKING.
        const loaded = await a.store.inner.load(`d-${state}`, ctx())
        expect(loaded && taskStateToJSON(loaded.status!.state)).toBe(state === 'TASK_STATE_SUBMITTED' ? state : 'TASK_STATE_WORKING')
      }
      // The first message of a new task: no task row exists when begin commits (zero rows marked).
      pending.push(send(a, ctx(), { messageId: 'f-new' }).catch(() => ({})))
      const fresh = await a.script.nth(states.length)
      expect(await holders(fresh.rc.taskId)).toEqual([a.pid])
      await kill(a)
      parked.open()
      await Promise.all(pending)
      const results = await scan(c.recovery)
      for (const state of states) expect(await stateOf(`d-${state}`), state).toBe('TASK_STATE_FAILED')
      expect(await stateOf(fresh.rc.taskId)).toBeUndefined()
      expect((await ops(fresh.rc.taskId))[0]).toMatchObject({ state: 'resolved' })
      expect(await stateOf('d-idle')).toBe('TASK_STATE_INPUT_REQUIRED')
      expect(results.map((r) => r.operationKey)).not.toContain((await ops('d-idle'))[0]!.key)
      expect(await scan(c.recovery)).toEqual([])
      for (const state of states) expect((await audit(`d-${state}`)).map((row) => row.holders)).toEqual([0])
    })

    it('F-I2 a recovery FAILED that commits between the SDK load and begin makes begin stand down: the executor is not invoked', async () => {
      const a = await host('A')
      const c = await host('C')
      await seedIdle(a, 'i2', 'TASK_STATE_WORKING')
      const held = a.store.hold((phase, _task, context) => phase === 'save' && context.state.get(BEGUN) === undefined)
      const response = send(a, ctx(), { messageId: 'i2-follow', taskId: 'i2' })
      await held.reached
      expect(await scan(c.recovery)).toHaveLength(1)
      expect(await stateOf('i2')).toBe('TASK_STATE_FAILED')
      held.release()
      expect(resultState(await response)).toBe('TASK_STATE_FAILED')
      expect(a.script.calls).toHaveLength(0)
      expect(await ops('i2')).toHaveLength(1)
      expect(await execLocks()).toBe(0)
    })

    it('F-02b a fault after the lock grant (at COMMIT) and a fence-session death at the same point leave no row and no lock; a scan while the lock statement is held writes nothing', async () => {
      const a = await host('A')
      const c = await host('C')
      // (i) the commit fails on a surviving session: no row, and the post-rollback unlock released this attempt's own grant.
      await seedIdle(a, 'b1', 'TASK_STATE_WORKING')
      await primary.query(`insert into fence_commit_faults (task_id, mode) values ('b1', 'raise')`)
      await expect(a.recovery.begin(ctx(), 'b1', 'b1-follow')).rejects.toBeDefined()
      expect(await ops('b1')).toHaveLength(1)
      expect(await execLocks()).toBe(0)
      expect(a.fence.errors).toEqual(['A2A_FENCE_BEGIN_FAILED'])
      // (ii) the fence session dies while COMMIT runs (after the grant): the transaction aborts and the session lock dies with it.
      await seedIdle(a, 'b2', 'TASK_STATE_WORKING')
      await hooks.query('select pg_advisory_lock(70999)')
      await primary.query(`insert into fence_commit_faults (task_id, mode, lock_key) values ('b2', 'wait', 70999)`)
      const dying = a.recovery.begin(ctx(), 'b2', 'b2-follow').then(() => 'begun', () => 'failed')
      await until(async () => (await advisoryWaiters(a.pid)) > 0, 'commit wait')
      await kill(a)
      await hooks.query('select pg_advisory_unlock(70999)')
      expect(await dying).toBe('failed')
      expect(await ops('b2')).toHaveLength(1)
      expect(await execLocks()).toBe(0)
      // (iii) the lock statement is held inside begin's transaction; a scan meanwhile sees neither the new row nor the mark.
      const b = await host('B')
      await seedIdle(b, 'b3', 'TASK_STATE_INPUT_REQUIRED')
      const lockHeld = b.fence.holdStatement(/pg_advisory_lock\(/u)
      const begun = b.recovery.begin(ctx(), 'b3', 'b3-follow')
      await lockHeld.reached
      const b3Gen1 = (await ops('b3'))[0]!.key
      expect((await scan(c.recovery)).map((row) => row.operationKey)).not.toContain(b3Gen1)
      expect(await ops('b3')).toHaveLength(1)
      expect(await stateOf('b3')).toBe('TASK_STATE_INPUT_REQUIRED')
      lockHeld.release()
      const result = await begun
      expect(await holders('b3')).toEqual([b.pid])
      expect((await scan(c.recovery)).map((row) => row.operationKey)).not.toContain(result.operationKey)
      expect(await stateOf('b3')).toBe('TASK_STATE_WORKING')
      expect(await b.recovery.releaseExecution(result.execution!)).toBe(true)
    })

    it('F-10a begin behind a held per-task lock times out: no row, executor not invoked, the stored task re-published, no synthetic FAILED, onError code', async () => {
      const a = await host('A', { lockTimeoutMs: 300 })
      await seedIdle(a, 'ta', 'TASK_STATE_INPUT_REQUIRED')
      // The pre-begin history save takes the same per-task lock (R-STATE): take the blocking lock only after it.
      const c1 = ctx()
      const historyDone = a.store.hold((phase, _task, context) => phase === 'save' && context === c1, true)
      const response = send(a, c1, { messageId: 'ta-follow', taskId: 'ta' })
      await historyDone.reached
      const blocker = await newClient()
      await blocker.query('begin')
      await blocker.query('select pg_advisory_xact_lock(hashtextextended($1, $2))', [taskLockKey({ tenantId: TENANT, ownerKey, taskId: 'ta' }), TASK_LOCK_SEED])
      historyDone.release()
      await until(() => a.fence.errors.length > 0, 'begin timed out')
      await blocker.query('commit')
      const answer = await response
      expect(resultState(answer)).toBe('TASK_STATE_INPUT_REQUIRED')
      expect(a.script.calls).toHaveLength(0)
      expect(await ops('ta')).toHaveLength(1)
      expect(await stateOf('ta')).toBe('TASK_STATE_INPUT_REQUIRED')
      expect(a.fence.errors).toEqual(['A2A_FENCE_BEGIN_TIMEOUT'])
      expect(await execLocks()).toBe(0)
    })

    it('F-10b begin fails after the lock grant on a surviving session: its own grant is released, a pre-existing grant is kept', async () => {
      const a = await host('A')
      const live = await seedLive(a, 'tb-live', 'TASK_STATE_WORKING')
      await seedIdle(a, 'tb', 'TASK_STATE_WORKING')
      await primary.query(`insert into fence_commit_faults (task_id, mode) values ('tb', 'raise')`)
      await expect(a.recovery.begin(ctx(), 'tb', 'tb-follow')).rejects.toBeDefined()
      expect(await holders('tb')).toEqual([])
      expect(await holders('tb-live')).toEqual([a.pid])
      expect(await a.recovery.releaseExecution(live.execution!)).toBe(true)
      expect(await execLocks()).toBe(0)
    })

    it('F-dup a duplicate messageId is refused on the same and on another fence session, the grant is kept (count 1), handles are one-shot and owned', async () => {
      const a = await host('A')
      const b = await host('B')
      const c = await host('C')
      await seedIdle(a, 'dup', 'TASK_STATE_WORKING')
      const release = gateOf()
      a.script.run = async (call) => {
        await release.promise
        call.bus.publish(statusEvent(call.rc.taskId, call.rc.contextId, 'TASK_STATE_COMPLETED', 'original'))
      }
      const original = send(a, ctx(), { messageId: 'dup-m', taskId: 'dup' })
      const call = await a.script.nth(0)
      // (a) duplicate on A's own fence session: refused, answered with the stored task, nothing unlocked.
      const sameHost = await send(a, ctx(), { messageId: 'dup-m', taskId: 'dup' })
      expect(resultState(sameHost)).toBe('TASK_STATE_WORKING')
      // (b) duplicate on B's fence session.
      const otherHost = await send(b, ctx(), { messageId: 'dup-m', taskId: 'dup' })
      expect(resultState(otherHost)).toBe('TASK_STATE_WORKING')
      expect(a.script.calls).toHaveLength(1)
      expect(b.script.calls).toHaveLength(0)
      expect(await holders('dup')).toEqual([a.pid])
      expect(await scan(c.recovery)).toEqual([])
      // (c) a handle of another instance and a forged handle release nothing.
      const foreign = await seedLive(b, 'dup-other', 'TASK_STATE_WORKING')
      expect(await a.recovery.releaseExecution(foreign.execution!)).toBe(false)
      expect(await a.recovery.releaseExecution({ kind: 'a2a.v1.execution' } as unknown as A2AV1ExecutionHandle)).toBe(false)
      expect(await holders('dup')).toEqual([a.pid])
      release.open()
      expect(resultState(await original)).toBe('TASK_STATE_COMPLETED')
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      // One unlock emptied it: the grant count was exactly 1.
      expect(await holders('dup')).toEqual([])
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(false)
      expect(await b.recovery.releaseExecution(foreign.execution!)).toBe(true)
    })

    it('F-dup (c) a spent handle cannot release a later re-stamped grant of the same key on the same session', async () => {
      const a = await host('A')
      const first = await seedLive(a, 'spent', 'TASK_STATE_WORKING', 'spent-m')
      expect(await a.recovery.releaseExecution(first.execution!)).toBe(true)
      const again = await a.recovery.begin(ctx(), 'spent', 'spent-m')
      expect(again.operationKey).toBe(first.operationKey)
      expect(await a.recovery.releaseExecution(first.execution!)).toBe(false)
      expect(await holders('spent')).toEqual([a.pid])
      expect(await a.recovery.releaseExecution(again.execution!)).toBe(true)
    })

    it('F-dup (d) after the fence session dies and recovery commits FAILED, the resumed original invocation persists nothing', async () => {
      const a = await host('A')
      const c = await host('C')
      await seedIdle(a, 'dupd', 'TASK_STATE_WORKING')
      const resume = gateOf()
      a.script.run = async (call) => {
        await resume.promise
        call.bus.publish(statusEvent(call.rc.taskId, call.rc.contextId, 'TASK_STATE_COMPLETED', 'late'))
      }
      const original = send(a, ctx(), { messageId: 'dupd-m', taskId: 'dupd' }).catch(() => ({}))
      await a.script.nth(0)
      await kill(a)
      expect(await scan(c.recovery)).toHaveLength(1)
      expect(await stateOf('dupd')).toBe('TASK_STATE_FAILED')
      resume.open()
      // A blocking response settles only after its queue was drained and every event processed.
      await original
      expect(await stateOf('dupd')).toBe('TASK_STATE_FAILED')
      expect((await audit('dupd')).map((row) => row.holders)).toEqual([0])
    })

    it('F-key (a) two operation keys forced onto one execution lock give false liveness only: no write, recovery after the other holder ends, the colliding begin is refused', async () => {
      const prefix = JSON.stringify([TENANT, ownerKey, '']).slice(0, -2)
      // A birthday search over 32-bit hashtext values of real operation keys (about 10 expected pairs in 300 000 keys).
      const found = (await primary.query(`select min(i) as x, max(i) as y from (
          select i, hashtext('a2a:v1:exec:a2a:v1:' || substr(encode(sha256(convert_to($1 || 'col-' || i || '"]', 'UTF8')), 'hex'), 1, 32) || ':1') as h
          from generate_series(1, 300000) i) k group by h having count(*) > 1 limit 1`, [prefix])).rows[0] as { x: number; y: number }
      const [x, y] = [`col-${found.x}`, `col-${found.y}`]
      expect(operationKeyFor(TENANT, ownerKey, x, 1)).not.toBe(operationKeyFor(TENANT, ownerKey, y, 1))
      const a = await host('A')
      const b = await host('B', { lockTimeoutMs: 300 })
      const c = await host('C')
      // y has an orphaned generation 1 (begun and abandoned); x is live on A with the colliding key.
      await primary.query(`insert into a2a_v1_operations (tenant_id, owner_key, task_id, generation, operation_key, message_id, boot_id, state)
        values ($1, $2, $3, 1, $4, 'y-m', 'dead-boot', 'started')`, [TENANT, ownerKey, y, operationKeyFor(TENANT, ownerKey, y, 1)])
      await a.store.inner.save(fixture(y, 'TASK_STATE_WORKING'), ctx())
      const live = await seedLive(a, x, 'TASK_STATE_WORKING')
      expect(await holders(y)).toEqual([a.pid])
      expect(await scan(c.recovery)).toEqual([])
      expect(await stateOf(y)).toBe('TASK_STATE_WORKING')
      // A follow-up for y is refused like a refused begin (R-ONE sees the colliding grant).
      await expect(b.recovery.begin(ctx(), y, 'y-follow')).rejects.toBeDefined()
      expect(await ops(y)).toHaveLength(1)
      expect(await a.recovery.releaseExecution(live.execution!)).toBe(true)
      expect((await scan(c.recovery)).map((row) => row.operationKey)).toContain(operationKeyFor(TENANT, ownerKey, y, 1))
      expect(await stateOf(y)).toBe('TASK_STATE_FAILED')
      expect((await audit(y)).map((row) => row.holders)).toEqual([0])
    })

    it('F-key (b) a third session holding the task-lock bigint makes begin fail after lockTimeoutMs and the scanner wait; an execution lock never collides with a bigint lock', async () => {
      const a = await host('A', { lockTimeoutMs: 300 })
      const c = await host('C')
      await seedIdle(a, 'kb', 'TASK_STATE_WORKING')
      const third = await newClient()
      await third.query('select pg_advisory_lock(hashtextextended($1, $2))', [taskLockKey({ tenantId: TENANT, ownerKey, taskId: 'kb' }), TASK_LOCK_SEED])
      await expect(a.recovery.begin(ctx(), 'kb', 'kb-follow')).rejects.toBeDefined()
      expect(a.fence.errors).toEqual(['A2A_FENCE_BEGIN_TIMEOUT'])
      expect(await ops('kb')).toHaveLength(1)
      const scanning = tracked(scan(c.recovery))
      await until(async () => (await advisoryWaiters()) > 0, 'scanner waiting on the task lock')
      expect(scanning.settled()).toBe(false)
      await third.query('select pg_advisory_unlock_all()')
      expect(await scanning.promise).toHaveLength(1)
      expect(await stateOf('kb')).toBe('TASK_STATE_FAILED')
      // The bigint lock with the same (classid, objid) as the next execution lock does not block begin (two-int domain).
      await seedIdle(a, 'kb2', 'TASK_STATE_WORKING')
      const nextKey = operationKeyFor(TENANT, ownerKey, 'kb2', 2)
      const hash = Number((await primary.query('select hashtext($1) as h', [executionLockKey(nextKey)])).rows[0].h)
      await third.query('select pg_advisory_lock($1::bigint)', [((BigInt(EXECUTION_LOCK_CLASS) << 32n) | BigInt(hash >>> 0)).toString()])
      const began = await a.recovery.begin(ctx(), 'kb2', 'kb2-follow')
      expect(began.operationKey).toBe(nextKey)
      expect(await holders('kb2')).toEqual([a.pid])
      await third.query('select pg_advisory_unlock_all()')
      expect(await a.recovery.releaseExecution(began.execution!)).toBe(true)
    })
  })

  describe('fenced candidate selection and the fenced terminal writes', () => {
    it('F-10c an own-boot generation whose fence session died is recovered by a scan from the same boot', async () => {
      const a = await host('A', { bootId: 'boot-same' })
      await seedIdle(a, 'own', 'TASK_STATE_WORKING')
      const parked = gateOf()
      a.script.run = async () => { await parked.promise }
      const pending = send(a, ctx(), { messageId: 'own-2', taskId: 'own' }).catch(() => ({}))
      await a.script.nth(0)
      await kill(a)
      parked.open()
      await pending
      expect((await ops('own'))[1]).toMatchObject({ bootId: 'boot-same', state: 'started' })
      expect(await scan(a.recovery)).toHaveLength(1)
      expect(await stateOf('own')).toBe('TASK_STATE_FAILED')
    })

    it('F-01 an expired late claim whose claimant died before its write is reselected and resolved', async () => {
      const a = await host('A')
      const c = await host('C')
      const key = await seedIdle(a, 'late', 'TASK_STATE_WORKING')
      c.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      expect((await scan(c.recovery)).map((row) => row.outcome)).toEqual(['attached'])
      // The claimant commits its late claim and dies before the write transaction (its next connect fails).
      const claimant = await host('L', { poolMax: 1 })
      const claimHold = claimant.pool.holdNextConnect()
      const write = claimant.pool.holdNextConnect()
      const late = applyLateResult(claimant.recovery, key, { state: 'completed', parts: [{ text: 'late result' }] }).catch(() => 'died')
      await claimHold.reached
      claimHold.release()
      await write.reached
      expect((await ops('late'))[0]).toMatchObject({ recoveryState: 'recovering', claimKind: 'late' })
      await claimant.pool.end()
      write.release()
      expect(await late).toBe('died')
      await expireClaim('late')
      c.inspect = () => ({ status: 'terminal', receiptRef: digest('3'), terminal: { state: 'completed', parts: [{ text: 'worker result' }] } })
      expect((await scan(c.recovery)).map((row) => row.outcome)).toEqual(['terminal'])
      expect(await stateOf('late')).toBe('TASK_STATE_COMPLETED')
      expect((await audit('late')).map((row) => row.holders)).toEqual([0])
    })

    it('F-01b pools of one connection: a newer generation that begins between the claim and the write gives live (release on the same transaction) and busy (finish on it), within 2 x lockTimeoutMs', async () => {
      const b = await host('B', { lockTimeoutMs: 1000 })
      const s = await host('S', { poolMax: 1 })
      // Scanner: claim gen 1, hold it in the inspect, gen 2 begins and locks on B, then the write transaction.
      await seedIdle(b, 'ob', 'TASK_STATE_WORKING')
      const inspecting = gateOf()
      const proceed = gateOf()
      s.inspect = async () => { inspecting.open(); await proceed.promise; return { status: 'not_applied', receiptRef: digest('2') } }
      const scanning = scan(s.recovery)
      await inspecting.promise
      const gen2 = await b.recovery.begin(ctx(), 'ob', 'ob-2')
      proceed.open()
      const scanned = await within(scanning, 2000)
      expect(scanned.ok && scanned.value.map((row) => row.outcome)).toEqual(['live'])
      expect(await advisoryWaiters()).toBe(0)
      expect((await ops('ob'))[0]).toMatchObject({ state: 'started', recoveryState: null, claimKind: null, claimToken: null })
      expect(await stateOf('ob')).toBe('TASK_STATE_WORKING')
      await kill(b)
      const c = await host('C')
      expect((await scan(c.recovery)).map((row) => row.operationKey)).toEqual([gen2.operationKey])
      expect(await stateOf('ob')).toBe('TASK_STATE_FAILED')
      // Late result: an attached gen 1, claim it late, gen 2 begins before the write transaction.
      const b2 = await host('B2', { lockTimeoutMs: 1000 })
      const key = await seedIdle(b2, 'ol', 'TASK_STATE_WORKING')
      c.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      expect((await scan(c.recovery)).map((row) => row.outcome)).toEqual(['attached'])
      const l = await host('L', { poolMax: 1 })
      const claimed = l.pool.holdNextConnect()
      const second = l.pool.holdNextConnect()
      const applying = applyLateResult(l.recovery, key, { state: 'completed', parts: [{ text: 'late' }] })
      await claimed.reached
      claimed.release()
      await second.reached
      const gen2b = await b2.recovery.begin(ctx(), 'ol', 'ol-2')
      second.release()
      const applied = await within(applying, 2000)
      expect(applied.ok && applied.value).toBe('busy')
      expect((await ops('ol'))[0]).toMatchObject({ state: 'started', recoveryState: 'attached' })
      expect((await ops('ol'))[0]!.claimToken).not.toBeNull()
      expect(await stateOf('ol')).toBe('TASK_STATE_WORKING')
      expect(await b2.recovery.releaseExecution(gen2b.execution!)).toBe(true)
      expect((await audit()).filter((row) => row.holders > 0)).toEqual([])
    })

    it('F-02a defence in depth: LIVE covers every generation (an unfenced writer opened gen 2 while gen 1 is locked): no claim, the late write refuses and releases, then FAILED after the holder ends', async () => {
      const a = await host('A')
      const c = await host('C')
      const gen1 = await seedLive(a, 'fa', 'TASK_STATE_WORKING')
      // Arrangement restated for R-ONE (DES 9, CFD-11): a fenced begin of gen 2 is refused here, so an unfenced instance (a mixed
      // deployment, O13) opens it.
      const unfenced = createA2AV1Recovery(a.db, { logger: noop })
      const gen2 = await unfenced.begin(ctx(), 'fa', 'fa-2')
      expect(await scan(c.recovery)).toEqual([])
      await primary.query(`update a2a_v1_operations set recovery_state = 'recovery_required' where task_id = 'fa' and generation = 2`)
      expect(await applyLateResult(c.recovery, gen2.operationKey, { state: 'completed', parts: [{ text: 'x' }] })).toBe('busy')
      expect((await ops('fa'))[1]).toMatchObject({ state: 'started', recoveryState: 'recovery_required' })
      expect(await stateOf('fa')).toBe('TASK_STATE_WORKING')
      await kill(a)
      expect((await scan(c.recovery)).map((row) => row.operationKey)).toEqual([gen2.operationKey])
      expect(await stateOf('fa')).toBe('TASK_STATE_FAILED')
      expect((await audit('fa')).map((row) => row.holders)).toEqual([0])
      expect(gen1.operationKey).not.toBe(gen2.operationKey)
    })

    it('F-02c the scanner write transaction dies after its LIVE read: nothing commits and a waiting begin proceeds after the abort', async () => {
      const a = await host('A')
      const b = await host('B', { lockTimeoutMs: 5000 })
      const c = await host('C')
      await seedIdle(a, 'fc', 'TASK_STATE_WORKING')
      const hook = await dbHook('task-update', 'fc')
      const scanning = scan(c.recovery).catch(() => 'died')
      await hook.reached()
      const scannerPid = await hook.waiter()
      const begun = b.recovery.begin(ctx(), 'fc', 'fc-2')
      await until(async () => (await advisoryWaiters(b.pid)) > 0, 'begin waiting')
      await primary.query('select pg_terminate_backend($1)', [scannerPid])
      const result = await begun
      // The scanner either fails or flags the row recovery_required in a new transaction; it never writes a terminal.
      const outcome = await scanning
      expect(outcome === 'died' || (outcome as Array<{ outcome: string }>).every((row) => row.outcome === 'recovery_required')).toBe(true)
      await hook.release()
      expect(await stateOf('fc')).toBe('TASK_STATE_WORKING')
      expect(await holders('fc')).toEqual([b.pid])
      expect(await audit('fc')).toEqual([])
      expect(await b.recovery.releaseExecution(result.execution!)).toBe(true)
    })
  })

  describe('R-STATE: only the request that began the latest operation changes a non-terminal state, while its lock is granted', () => {
    it('F-02e two hosts: a stale pre-begin INPUT_REQUIRED save from B after A began (mark) and died is dropped; a third host writes FAILED', async () => {
      const a = await host('A')
      const b = await host('B')
      const c = await host('C')
      await seedIdle(a, 'se', 'TASK_STATE_INPUT_REQUIRED')
      const cb = ctx()
      const bHistory = b.store.hold((phase, _task, context) => phase === 'save' && context === cb)
      const bResponse = send(b, cb, { messageId: 'se-b', taskId: 'se' }).catch(() => ({}))
      await bHistory.reached
      const parked = gateOf()
      a.script.run = async () => { await parked.promise }
      const aResponse = send(a, ctx(), { messageId: 'se-a', taskId: 'se' }).catch(() => ({}))
      await a.script.nth(0)
      expect(await stateOf('se')).toBe('TASK_STATE_WORKING')
      await kill(a)
      parked.open()
      const bDone = b.store.hold((phase, _task, context) => phase === 'save' && context === cb, true)
      bHistory.release()
      await bDone.reached
      expect(await stateOf('se')).toBe('TASK_STATE_WORKING')
      await kill(b)
      bDone.release()
      await Promise.all([aResponse, bResponse])
      expect(b.script.calls).toHaveLength(0)
      expect(await scan(c.recovery)).toHaveLength(1)
      expect(await stateOf('se')).toBe('TASK_STATE_FAILED')
      expect((await audit('se')).map((row) => row.holders)).toEqual([0])
    })

    it('F-02f gen n releases early (N2): its INPUT_REQUIRED save after gen n+1 began is dropped; save first: INPUT_REQUIRED, then the mark, then FAILED', async () => {
      for (const order of ['begin-first', 'save-first'] as const) {
        const a = await host(`A-${order}`)
        const b = await host(`B-${order}`)
        const c = await host(`C-${order}`)
        const id = `sf-${order}`
        await seedIdle(a, id, 'TASK_STATE_WORKING')
        let nCall: Call | undefined
        const published = gateOf()
        a.script.run = async (call) => { nCall = call; call.bus.publish(statusEvent(id, call.rc.contextId, 'TASK_STATE_INPUT_REQUIRED')); published.open() }
        const nSave = a.store.hold((phase, task) => phase === 'save' && task !== undefined && taskStateToJSON(task.status!.state) === 'TASK_STATE_INPUT_REQUIRED')
        const nResponse = send(a, ctx(), { messageId: `${id}-n`, taskId: id }).catch(() => ({}))
        await published.promise
        await nSave.reached
        if (order === 'save-first') {
          nSave.release()
          await nResponse
          expect(await stateOf(id)).toBe('TASK_STATE_INPUT_REQUIRED')
        }
        expect(await a.recovery.releaseExecution(nCall!.handle!)).toBe(true)
        const parked = gateOf()
        b.script.run = async () => { await parked.promise }
        const bResponse = send(b, ctx(), { messageId: `${id}-n1`, taskId: id }).catch(() => ({}))
        await b.script.nth(0)
        expect(await stateOf(id)).toBe('TASK_STATE_WORKING')
        await kill(b)
        parked.open()
        if (order === 'begin-first') { nSave.release(); await nResponse }
        await bResponse
        expect(await stateOf(id), order).toBe('TASK_STATE_WORKING')
        expect(await scan(c.recovery)).toHaveLength(1)
        expect(await stateOf(id)).toBe('TASK_STATE_FAILED')
      }
    })

    it('F-02f (b) R-STATE under the per-task lock: a stale keyless save that started during the first begin of a task row with no operation yet is decided after that begin committed', async () => {
      // Under R-ONE every other stale-snapshot ordering of F-02f is excluded by the live pg_locks test; this one is not: an
      // unlocked statement would keep its pre-begin snapshot of "no operation row" after waiting on begin's row lock.
      const a = await host('A')
      const b = await host('B')
      const c = await host('C')
      await a.store.inner.save(fixture('sl', 'TASK_STATE_INPUT_REQUIRED'), ctx())
      expect(await ops('sl')).toEqual([])
      const held = a.fence.holdStatement(/pg_advisory_lock\(/u)
      const begun = a.recovery.begin(ctx(), 'sl', 'sl-1')
      await held.reached
      const stale = b.store.inner.save(fixture('sl', 'TASK_STATE_INPUT_REQUIRED'), ctx())
      await until(async () => (await primary.query('select 1 from pg_locks where not granted and pid = $1', [b.pid])).rowCount! > 0, 'stale save waiting')
      held.release()
      await begun
      await stale
      expect(await stateOf('sl')).toBe('TASK_STATE_WORKING')
      await kill(a)
      expect(await scan(c.recovery)).toHaveLength(1)
      expect(await stateOf('sl')).toBe('TASK_STATE_FAILED')
    })

    it('F-02g a stale WORKING history save after the execution ended INPUT_REQUIRED and released is dropped; the idle task is never selected', async () => {
      const a = await host('A')
      const b = await host('B')
      const c = await host('C')
      await seedIdle(a, 'sg', 'TASK_STATE_WORKING')
      const step = gateOf()
      a.script.run = async (call) => {
        call.bus.publish(taskEvent('sg', call.rc.contextId, 'TASK_STATE_WORKING'))
        await step.promise
        call.bus.publish(statusEvent('sg', call.rc.contextId, 'TASK_STATE_INPUT_REQUIRED'))
      }
      const aResponse = send(a, ctx(), { messageId: 'sg-a', taskId: 'sg' })
      const aCall = await a.script.nth(0)
      const cb = ctx()
      const bHistory = b.store.hold((phase, _task, context) => phase === 'save' && context === cb)
      const bResponse = send(b, cb, { messageId: 'sg-b', taskId: 'sg' }).catch(() => ({}))
      await bHistory.reached
      step.open()
      expect(resultState(await aResponse)).toBe('TASK_STATE_INPUT_REQUIRED')
      expect(await a.recovery.releaseExecution(aCall.handle!)).toBe(true)
      const bDone = b.store.hold((phase, _task, context) => phase === 'save' && context === cb, true)
      bHistory.release()
      await bDone.reached
      await kill(b)
      bDone.release()
      await bResponse
      expect(await stateOf('sg')).toBe('TASK_STATE_INPUT_REQUIRED')
      expect(await scan(c.recovery)).toEqual([])
      expect(await scan((await host('D')).recovery)).toEqual([])
      expect(await stateOf('sg')).toBe('TASK_STATE_INPUT_REQUIRED')
    })

    it('F-02h same host, two generations: the follow-up to a held task is refused (R-ONE); both kill points end idle INPUT_REQUIRED or FAILED, never stranded', async () => {
      for (const point of ['after-save', 'before-save'] as const) {
        const a = await host(`A-${point}`)
        const b = await host(`B-${point}`)
        const id = `h-${point}`
        await seedIdle(a, id, 'TASK_STATE_WORKING')
        const end = gateOf()
        a.script.run = async (call) => { await end.promise; call.bus.publish(statusEvent(id, call.rc.contextId, 'TASK_STATE_INPUT_REQUIRED')) }
        const nResponse = send(a, ctx(), { messageId: `${id}-n`, taskId: id }).catch(() => ({}))
        await a.script.nth(0)
        const refused = await send(a, ctx(), { messageId: `${id}-n1`, taskId: id })
        expect(resultState(refused)).toBe('TASK_STATE_WORKING')
        expect(await ops(id)).toHaveLength(2)
        expect(a.script.calls).toHaveLength(1)
        if (point === 'after-save') {
          end.open()
          expect(resultState(await nResponse as RpcResponse)).toBe('TASK_STATE_INPUT_REQUIRED')
          await kill(a)
          expect(await scan(b.recovery)).toEqual([])
          expect(await stateOf(id)).toBe('TASK_STATE_INPUT_REQUIRED')
        } else {
          const held = a.store.hold((phase, task) => phase === 'save' && task !== undefined && taskStateToJSON(task.status!.state) === 'TASK_STATE_INPUT_REQUIRED')
          end.open()
          await held.reached
          await kill(a)
          held.release()
          await nResponse
          expect(await scan(b.recovery)).toHaveLength(1)
          expect(await stateOf(id)).toBe('TASK_STATE_FAILED')
        }
      }
    })
  })

  describe('R-LANE: per-request event lanes (O17C 3 (a), L1 to L4)', () => {
    it('F-02i pending-begin republication (O17): the refused request\'s snapshot reaches only its own lane; after the kill the task is WORKING and is recovered', async () => {
      const a = await host('A', { storeOnPool: true, lockTimeoutMs: 400 })
      const c = await host('C')
      await seedIdle(a, 'oi', 'TASK_STATE_INPUT_REQUIRED')
      await seedIdle(a, 'oi-idle', 'TASK_STATE_INPUT_REQUIRED')
      const ca = ctx()
      const cb = ctx()
      // Hold both begins behind one fence turn.
      const turn = gateOf()
      const occupied = a.fence.exclusive(async () => { await turn.promise })
      let aLoads = 0
      const aReload = a.store.hold((phase, _task, context) => phase === 'load' && context === ca && ++aLoads === 2)
      const parked = gateOf()
      a.script.run = async () => { await parked.promise }
      const aResponse = send(a, ca, { messageId: 'oi-a', taskId: 'oi' })
      await until(() => a.store.saves.some((save) => save.ctx === ca), 'A history save')
      await until(() => a.store.inflight === 0, 'A at begin')
      const bResponse = send(a, cb, { messageId: 'oi-b', taskId: 'oi' }).catch(() => ({}))
      await until(() => a.store.saves.some((save) => save.ctx === cb), 'B history save')
      await until(() => a.store.inflight === 0, 'B at begin')
      // Hold the per-task lock so that A's begin times out while B waits; pause B before its lock statement (before COMMIT).
      const blocker = await newClient()
      await blocker.query('begin')
      await blocker.query('select pg_advisory_xact_lock(hashtextextended($1, $2))', [taskLockKey({ tenantId: TENANT, ownerKey, taskId: 'oi' }), TASK_LOCK_SEED])
      const bPaused = a.fence.holdStatement(/pg_advisory_lock\(/u)
      turn.open()
      await occupied
      await aReload.reached
      expect(a.fence.errors).toEqual(['A2A_FENCE_BEGIN_TIMEOUT'])
      await until(async () => (await advisoryWaiters(a.pid)) > 0, 'B begin waiting on the task lock')
      await blocker.query('commit')
      await bPaused.reached
      // A reloads INPUT_REQUIRED (B has not committed) and republishes it; its own save waits on B's task lock.
      aReload.release()
      await until(async () => (await advisoryWaiters()) > 0, 'A save waiting on the task lock')
      bPaused.release()
      expect(resultState(await aResponse)).toBe('TASK_STATE_INPUT_REQUIRED')
      const bCall = await a.script.nth(0)
      expect(bCall.rc.userMessage.messageId).toBe('oi-b')
      await drained(a, bCall, cb)
      // B's lane delivered nothing from A's lane (only B's own barrier), and no save under B's key carried A's snapshot.
      expect(bCall.events.filter((event) => event.kind !== 'artifactUpdate')).toEqual([])
      expect(a.store.saves.filter((save) => save.ctx === cb && save.key !== undefined && !isBarrier(save))).toEqual([])
      expect(await stateOf('oi')).toBe('TASK_STATE_WORKING')
      await kill(a)
      parked.open()
      await bResponse
      expect(await scan(c.recovery)).toHaveLength(1)
      expect(await stateOf('oi')).toBe('TASK_STATE_FAILED')
      expect(await stateOf('oi-idle')).toBe('TASK_STATE_INPUT_REQUIRED')
      expect((await audit('oi')).map((row) => row.holders)).toEqual([0])
    })

    it('F-lane (a) variant (ii): an earlier execution\'s INPUT_REQUIRED while B\'s begin is held never reaches B\'s lane; B\'s queue does not stop; WORKING then FAILED', async () => {
      const a = await host('A')
      const c = await host('C')
      await seedIdle(a, 'la', 'TASK_STATE_WORKING')
      const xEnd = gateOf()
      const bParked = gateOf()
      a.script.run = async (call) => {
        if (a.script.calls.length === 1) { await xEnd.promise; call.bus.publish(statusEvent('la', call.rc.contextId, 'TASK_STATE_INPUT_REQUIRED')); return }
        await bParked.promise
      }
      const xResponse = send(a, ctx(), { messageId: 'la-x', taskId: 'la' })
      const xCall = await a.script.nth(0)
      const cb = ctx()
      // B's saves after its history save are held until after B's begin committed (they would carry B's key).
      let bSaves = 0
      const bLater = a.store.hold((phase, _task, context) => phase === 'save' && context === cb && ++bSaves === 2)
      const historyDone = a.store.hold((phase, _task, context) => phase === 'save' && context === cb, true)
      const bResponse = tracked(send(a, cb, { messageId: 'la-b', taskId: 'la' }))
      await historyDone.reached
      const bBegin = a.fence.holdNextTurn()
      historyDone.release()
      await bBegin.reached
      xEnd.open()
      expect(resultState(await xResponse)).toBe('TASK_STATE_INPUT_REQUIRED')
      expect(await a.recovery.releaseExecution(xCall.handle!)).toBe(true)
      expect(bResponse.settled()).toBe(false)
      bBegin.release()
      const bCall = await a.script.nth(1)
      expect(await stateOf('la')).toBe('TASK_STATE_WORKING')
      bLater.release()
      await drained(a, bCall, cb)
      expect(bCall.events.filter((event) => event.kind !== 'artifactUpdate')).toEqual([])
      expect(bResponse.settled()).toBe(false)
      await kill(a)
      bParked.open()
      await bResponse.promise.catch(noop)
      expect(await scan(c.recovery)).toHaveLength(1)
      expect(await stateOf('la')).toBe('TASK_STATE_FAILED')
    })

    it('F-bus (a)(c) a follow-up refused by R-ONE answers its own snapshot at once, reaches no other lane, does not close the live lane, and does not revert the live state', async () => {
      const a = await host('A')
      await seedIdle(a, 'bus', 'TASK_STATE_WORKING')
      const auth = gateOf()
      const done = gateOf()
      a.script.run = async (call) => {
        call.bus.publish(statusEvent('bus', call.rc.contextId, 'TASK_STATE_WORKING', 'step-1'))
        await auth.promise
        call.bus.publish(statusEvent('bus', call.rc.contextId, 'TASK_STATE_AUTH_REQUIRED', 'auth'))
        await done.promise
        call.bus.publish(statusEvent('bus', call.rc.contextId, 'TASK_STATE_COMPLETED', 'done'))
      }
      const cl = ctx()
      const live = send(a, cl, { messageId: 'bus-n', taskId: 'bus' }, true)
      const call = await a.script.nth(0)
      await live
      await until(() => a.store.saves.some((save) => save.text === 'step-1' && save.done), 'live step-1 saved')
      const cr = ctx()
      // The refused request reloads WORKING step-1; the live execution then saves AUTH_REQUIRED before the republication.
      let loads = 0
      const reloaded = a.store.hold((phase, _task, context) => phase === 'load' && context === cr && ++loads === 2, true)
      const refused = tracked(send(a, cr, { messageId: 'bus-r', taskId: 'bus' }))
      await reloaded.reached
      auth.open()
      await until(async () => (await stateOf('bus')) === 'TASK_STATE_AUTH_REQUIRED', 'live AUTH_REQUIRED saved')
      reloaded.release()
      const answer = await within(refused.promise, 5000)
      expect(answer.ok && resultState(answer.value)).toBe('TASK_STATE_WORKING')
      // The refused response settled after its own queue drained; the live lane's queue drains to a barrier.
      await drained(a, call, cl)
      expect(await stateOf('bus')).toBe('TASK_STATE_AUTH_REQUIRED')
      expect(call.events.filter((event) => event.kind !== 'artifactUpdate').map(stateOfEvent)).toEqual(['TASK_STATE_WORKING', 'TASK_STATE_AUTH_REQUIRED'])
      done.open()
      await until(async () => (await stateOf('bus')) === 'TASK_STATE_COMPLETED', 'live COMPLETED saved')
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      expect(a.script.calls).toHaveLength(1)
    })

    it('F-bus (b) the live execution ends INPUT_REQUIRED (kept lane); the refused call still answers within a bound', async () => {
      const a = await host('A')
      await seedIdle(a, 'busb', 'TASK_STATE_WORKING')
      const end = gateOf()
      a.script.run = async (call) => { await end.promise; call.bus.publish(statusEvent('busb', call.rc.contextId, 'TASK_STATE_INPUT_REQUIRED')) }
      const live = send(a, ctx(), { messageId: 'busb-n', taskId: 'busb' })
      const call = await a.script.nth(0)
      const refused = tracked(send(a, ctx(), { messageId: 'busb-r', taskId: 'busb' }))
      const answer = await within(refused.promise, 5000)
      expect(answer.ok && resultState(answer.value)).toBe('TASK_STATE_WORKING')
      end.open()
      expect(resultState(await live)).toBe('TASK_STATE_INPUT_REQUIRED')
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
    })

    it('F-lane (c) a resubscriber gets the begun lane\'s events, never a refused lane\'s republication', async () => {
      const a = await host('A')
      await seedIdle(a, 'lc', 'TASK_STATE_WORKING')
      const next = gateOf()
      a.script.run = async (call) => {
        await next.promise
        call.bus.publish(statusEvent('lc', call.rc.contextId, 'TASK_STATE_WORKING', 'own-step'))
        call.bus.publish(statusEvent('lc', call.rc.contextId, 'TASK_STATE_COMPLETED', 'own-done'))
      }
      const live = send(a, ctx(), { messageId: 'lc-n', taskId: 'lc' })
      const call = await a.script.nth(0)
      const sub = stream(a, ctx(), 'SubscribeToTask', { id: 'lc' })
      await until(() => sub.frames.length === 1, 'resubscribe snapshot')
      const refused = await send(a, ctx(), { messageId: 'lc-r', taskId: 'lc' })
      expect(resultState(refused)).toBe('TASK_STATE_WORKING')
      next.open()
      expect(resultState(await live)).toBe('TASK_STATE_COMPLETED')
      const ended = await within(sub.done.promise, 5000)
      expect(ended.ok).toBe(true)
      expect(sub.frames.map((frame) => frame.text ?? frame.kind)).toEqual(['fixture', 'own-step', 'own-done'])
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
    })
  })

  describe('R-LANE L3: a cancellation is addressed to one claimed operation key', () => {
    it('F-lane (b) under a current claim the host\'s non-terminal cancel status never reaches the lane; its CANCELED does and is dropped under LIVE', async () => {
      const a = await host('A')
      await seedIdle(a, 'lb', 'TASK_STATE_WORKING')
      const parked = gateOf()
      a.script.run = async () => { await parked.promise }
      a.script.cancel = async (taskId, bus) => {
        bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_WORKING', 'canceling'))
        bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_CANCELED', 'canceled-by-host'))
      }
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const live = send(a, ctx(), { messageId: 'lb-n', taskId: 'lb' })
      const call = await a.script.nth(0)
      const canceled = await cancel(a, ctx(), 'lb')
      expect(resultState(canceled)).toBe('TASK_STATE_WORKING')
      expect(resultState(await live)).toBe('TASK_STATE_CANCELED')
      expect(call.events.map(textOfEvent)).toEqual(['canceled-by-host'])
      expect(a.store.saves.filter((save) => save.key === call.key && save.text === 'canceling')).toEqual([])
      expect(await stateOf('lb')).toBe('TASK_STATE_WORKING')
      expect((await ops('lb'))[1]).toMatchObject({ state: 'cancel_pending', recoveryState: 'recovery_required' })
      parked.open()
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      expect(await audit('lb')).toEqual([])
    })

    it('F-lane (d) key guard before expiry: an older generation\'s draining AUTH_REQUIRED lane receives nothing; the claimed live lane receives the CANCELED', async () => {
      const a = await host('A')
      await seedIdle(a, 'ld', 'TASK_STATE_WORKING')
      a.script.run = async (call) => {
        if (a.script.calls.length === 1) { call.bus.publish(statusEvent('ld', call.rc.contextId, 'TASK_STATE_AUTH_REQUIRED', 'x-auth')); return }
        await new Promise<void>(noop)
      }
      const cx = ctx()
      const xResponse = await send(a, cx, { messageId: 'ld-x', taskId: 'ld' })
      expect(resultState(xResponse)).toBe('TASK_STATE_AUTH_REQUIRED')
      // The AUTH_REQUIRED snapshot is resolved only after that event was processed (saved).
      const xCall = a.script.calls[0]!
      expect(await a.recovery.releaseExecution(xCall.handle!)).toBe(true)
      const aResponse = tracked(send(a, ctx(), { messageId: 'ld-a', taskId: 'ld' }))
      const aCall = await a.script.nth(1)
      const xSavesBefore = a.store.saves.filter((save) => save.ctx === cx).length
      const published = gateOf()
      a.script.cancel = async (taskId, bus) => { bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_CANCELED', 'cancel-a')); published.open() }
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const canceling = cancel(a, ctx(), 'ld')
      await published.promise
      // X's lane is kept at AUTH_REQUIRED and its queue still drains: a barrier on X's own lane proves what it processed.
      await drained(a, xCall, cx)
      expect(aCall.events.map(textOfEvent)).toEqual(['cancel-a'])
      expect(a.store.saves.filter((save) => save.ctx === cx && !isBarrier(save))).toHaveLength(xSavesBefore)
      await canceling
      await aResponse.promise
      expect(await a.recovery.releaseExecution(aCall.handle!)).toBe(true)
      expect(await audit('ld')).toEqual([])
    })

    it('F-lane (e) N9: the same generation receives its cancel\'s CANCELED after the claim expired; its later COMPLETED is not saved by it; recovery decides after release', async () => {
      const a = await host('A')
      const c = await host('C')
      await seedIdle(a, 'le', 'TASK_STATE_WORKING')
      const finish = gateOf()
      const completedPublished = gateOf()
      a.script.run = async (call) => { await finish.promise; call.bus.publish(statusEvent('le', call.rc.contextId, 'TASK_STATE_COMPLETED', 'a-completed')); completedPublished.open() }
      const hostCancel = gateOf()
      a.script.cancel = async (taskId, bus) => { await hostCancel.promise; bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_CANCELED', 'late-cancel')) }
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const live = send(a, ctx(), { messageId: 'le-n', taskId: 'le' })
      const call = await a.script.nth(0)
      const canceling = cancel(a, ctx(), 'le')
      await until(async () => (await ops('le'))[1]?.state === 'cancel_pending', 'claim')
      await expireClaim('le')
      hostCancel.open()
      expect(resultState(await live)).toBe('TASK_STATE_CANCELED')
      await canceling
      finish.open()
      // A's queue stopped at the CANCELED it received, so its lane drops the COMPLETED synchronously (SDK queue: stopped => ignored).
      await completedPublished.promise
      expect(call.events.map(textOfEvent)).toEqual(['late-cancel', 'a-completed'])
      expect(await stateOf('le')).toBe('TASK_STATE_WORKING')
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      c.inspect = () => ({ status: 'terminal', receiptRef: digest('3'), terminal: { state: 'completed', parts: [{ text: 'worker done' }] } })
      expect((await scan(c.recovery)).map((row) => row.outcome)).toEqual(['terminal'])
      expect(await stateOf('le')).toBe('TASK_STATE_COMPLETED')
      expect((await audit('le')).map((row) => row.holders)).toEqual([0])
    })

    it('F-lane (f) round 1 regression: a delayed CANCELED of an expired claim never reaches the next generation B; B persists COMPLETED; no CANCELED is written', async () => {
      const a = await host('A')
      await seedIdle(a, 'lf', 'TASK_STATE_WORKING')
      const aEnd = gateOf()
      const bEnd = gateOf()
      a.script.run = async (call) => {
        if (a.script.calls.length === 1) { await aEnd.promise; call.bus.publish(statusEvent('lf', call.rc.contextId, 'TASK_STATE_INPUT_REQUIRED')); return }
        await bEnd.promise
        call.bus.publish(statusEvent('lf', call.rc.contextId, 'TASK_STATE_COMPLETED', 'b-completed'))
      }
      const hostCancel = gateOf()
      a.script.cancel = async (taskId, bus) => { await hostCancel.promise; bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_CANCELED', 'stale-cancel')) }
      a.inspect = () => ({ status: 'stopped', receiptRef: digest('4') })
      const aResponse = send(a, ctx(), { messageId: 'lf-a', taskId: 'lf' })
      const aCall = await a.script.nth(0)
      const canceling = tracked(cancel(a, ctx(), 'lf'))
      await until(async () => (await ops('lf'))[1]?.state === 'cancel_pending', 'claim')
      aEnd.open()
      expect(resultState(await aResponse)).toBe('TASK_STATE_INPUT_REQUIRED')
      expect(await a.recovery.releaseExecution(aCall.handle!)).toBe(true)
      await expireClaim('lf')
      const bResponse = send(a, ctx(), { messageId: 'lf-b', taskId: 'lf' })
      const bCall = await a.script.nth(1)
      hostCancel.open()
      const answer = await canceling.promise
      expect(answer.result).toMatchObject({ status: { state: 'TASK_STATE_WORKING' } })
      expect(bCall.events).toEqual([])
      bEnd.open()
      expect(resultState(await bResponse)).toBe('TASK_STATE_COMPLETED')
      expect(await stateOf('lf')).toBe('TASK_STATE_COMPLETED')
      expect(await a.recovery.releaseExecution(bCall.handle!)).toBe(true)
      expect(await audit('lf')).toEqual([])
    })

    it('F-lane (g) a publication on a retained view after the host promise rejected reaches the claimed lane only, never a resubscriber', async () => {
      const a = await host('A')
      await seedIdle(a, 'lg', 'TASK_STATE_WORKING')
      const parked = gateOf()
      a.script.run = async () => { await parked.promise }
      let retained: ExecutionEventBus | undefined
      a.script.cancel = async (_taskId, bus) => { retained = bus; throw new Error('fixture-host-cancel-rejects') }
      a.stop = () => undefined
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const live = send(a, ctx(), { messageId: 'lg-n', taskId: 'lg' })
      const call = await a.script.nth(0)
      const sub = stream(a, ctx(), 'SubscribeToTask', { id: 'lg' })
      await until(() => sub.frames.length === 1, 'resubscribe snapshot')
      const answer = await cancel(a, ctx(), 'lg')
      expect(resultState(answer)).toBe('TASK_STATE_WORKING')
      retained!.publish(statusEvent('lg', 'ctx-lg', 'TASK_STATE_CANCELED', 'retained-cancel'))
      expect(resultState(await live)).toBe('TASK_STATE_CANCELED')
      expect(call.events.map(textOfEvent)).toEqual(['retained-cancel'])
      parked.open()
      await until(() => sub.done.settled(), 'resubscriber closed with the lane')
      expect(sub.frames.map((frame) => frame.text ?? frame.kind)).toEqual(['fixture'])
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      expect(await audit('lg')).toEqual([])
    })

    it('F-lane (h) O18: a host cancel promise held beyond the claim TTL; WORKING is reselected and resolved by the receipted inspect; INPUT_REQUIRED stays unselected; late settlement reaches only the claimed key', async () => {
      const a = await host('A')
      const c = await host('C')
      // WORKING variant, released late (resolve).
      await seedIdle(a, 'lh', 'TASK_STATE_WORKING')
      const stopA = gateOf()
      a.script.run = async () => { await stopA.promise }
      const hostCancel = gateOf()
      a.script.cancel = async () => { stopA.open(); await hostCancel.promise }
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const live = send(a, ctx(), { messageId: 'lh-n', taskId: 'lh' }).catch(() => ({}))
      const call = await a.script.nth(0)
      const canceling = tracked(cancel(a, ctx(), 'lh'))
      await stopA.promise
      await live
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      await expireClaim('lh')
      c.inspect = () => ({ status: 'stopped', receiptRef: digest('5') })
      expect((await scan(c.recovery)).map((row) => row.outcome)).toEqual(['canceled'])
      expect(await stateOf('lh')).toBe('TASK_STATE_CANCELED')
      expect(canceling.settled()).toBe(false)
      hostCancel.open()
      const answer = await within(canceling.promise, 5000)
      expect(answer.ok && answer.value.result).toMatchObject({ status: { state: 'TASK_STATE_CANCELED' } })
      // INPUT_REQUIRED variant, rejected late; a B begun after expiry is unaffected.
      await seedIdle(a, 'lh2', 'TASK_STATE_WORKING')
      const aEnd = gateOf()
      const bEnd = gateOf()
      a.script.run = async (run) => {
        if (run.rc.userMessage.messageId === 'lh2-a') { await aEnd.promise; run.bus.publish(statusEvent('lh2', run.rc.contextId, 'TASK_STATE_INPUT_REQUIRED')); return }
        await bEnd.promise
        run.bus.publish(statusEvent('lh2', run.rc.contextId, 'TASK_STATE_COMPLETED', 'b-done'))
      }
      const rejectCancel = gateOf()
      let view: ExecutionEventBus | undefined
      a.script.cancel = async (_taskId, bus) => { view = bus; aEnd.open(); await rejectCancel.promise; throw new Error('fixture-late-reject') }
      const aResponse = send(a, ctx(), { messageId: 'lh2-a', taskId: 'lh2' })
      const aCall = await a.script.nth(1)
      const canceling2 = tracked(cancel(a, ctx(), 'lh2'))
      expect(resultState(await aResponse)).toBe('TASK_STATE_INPUT_REQUIRED')
      expect(await a.recovery.releaseExecution(aCall.handle!)).toBe(true)
      await expireClaim('lh2')
      expect(await scan(c.recovery)).toEqual([])
      expect(await stateOf('lh2')).toBe('TASK_STATE_INPUT_REQUIRED')
      const bResponse = send(a, ctx(), { messageId: 'lh2-b', taskId: 'lh2' })
      const bCall = await a.script.nth(2)
      view!.publish(statusEvent('lh2', 'ctx-lh2', 'TASK_STATE_CANCELED', 'late-view'))
      expect(canceling2.settled()).toBe(false)
      rejectCancel.open()
      const answer2 = await within(canceling2.promise, 5000)
      expect(answer2.ok).toBe(true)
      bEnd.open()
      expect(resultState(await bResponse)).toBe('TASK_STATE_COMPLETED')
      expect(bCall.events.map(textOfEvent)).toEqual(['b-done'])
      expect(await a.recovery.releaseExecution(bCall.handle!)).toBe(true)
      expect((await audit()).filter((row) => row.holders > 0)).toEqual([])
    })

    it('F-lane (i) the unclaimed AUTH_REQUIRED cancel: release before the save gives CANCELED; a save under the held lock is dropped (-32002), then a second cancel ends CANCELED; the target stream gets no terminal (documented liveness change)', async () => {
      const a = await host('A')
      await seedIdle(a, 'li', 'TASK_STATE_WORKING')
      const stopped = gateOf()
      a.script.run = async (call) => {
        // A stream must start with a Task (or Message) event (SDK 1.3.0 stream pattern).
        call.bus.publish(taskEvent('li', call.rc.contextId, 'TASK_STATE_WORKING', 'start'))
        call.bus.publish(statusEvent('li', call.rc.contextId, 'TASK_STATE_AUTH_REQUIRED', 'needs-auth'))
        await stopped.promise
      }
      const target = stream(a, ctx(), 'SendStreamingMessage', SendMessageRequest.toJSON(SendMessageRequest.fromJSON({
        message: { messageId: 'li-n', taskId: 'li', role: 'ROLE_USER', parts: [{ text: 'go', mediaType: 'text/plain' }] },
      })) as Record<string, unknown>)
      const call = await a.script.nth(0)
      await until(async () => (await stateOf('li')) === 'TASK_STATE_AUTH_REQUIRED', 'AUTH_REQUIRED saved')
      // Ordering (b): the cancel's CANCELED save runs while the target still holds its lock: dropped, -32002.
      a.script.cancel = async (taskId, bus) => { bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_CANCELED', 'cancel-under-lock')) }
      const first = await cancel(a, ctx(), 'li')
      expect(first.error?.code).toBe(-32002)
      expect(await stateOf('li')).toBe('TASK_STATE_AUTH_REQUIRED')
      // Ordering (a): the host stops and releases before the save: CANCELED, answered CANCELED.
      a.script.cancel = async (taskId, bus) => {
        stopped.open()
        await a.recovery.releaseExecution(call.handle!)
        bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_CANCELED', 'cancel-after-release'))
      }
      const second = await cancel(a, ctx(), 'li')
      expect(second.result).toMatchObject({ status: { state: 'TASK_STATE_CANCELED' } })
      expect(await stateOf('li')).toBe('TASK_STATE_CANCELED')
      expect((await audit('li')).map((row) => row.holders)).toEqual([0])
      // The target's own stream: no CANCELED frame, and it is still open (its lane is kept at AUTH_REQUIRED, L4).
      const ended = await within(target.done.promise, 500)
      expect(ended.ok).toBe(false)
      expect(target.frames.map((frame) => frame.state)).not.toContain('TASK_STATE_CANCELED')
    })

    it('F-lane (j) stream settlement: the claimed target stream gets CANCELED and ends; the resubscriber gets no frame from the view and ends with the lane; variant F7 ends only at the hub cleanup', async () => {
      const a = await host('A')
      await seedIdle(a, 'lj', 'TASK_STATE_WORKING')
      const stopA = gateOf()
      a.script.run = async (call) => { call.bus.publish(taskEvent('lj', call.rc.contextId, 'TASK_STATE_WORKING', 'running')); await stopA.promise }
      const target = stream(a, ctx(), 'SendStreamingMessage', SendMessageRequest.toJSON(SendMessageRequest.fromJSON({
        message: { messageId: 'lj-n', taskId: 'lj', role: 'ROLE_USER', parts: [{ text: 'go', mediaType: 'text/plain' }] },
      })) as Record<string, unknown>)
      const call = await a.script.nth(0)
      await until(() => target.frames.length >= 1, 'target running')
      const sub = stream(a, ctx(), 'SubscribeToTask', { id: 'lj' })
      await until(() => sub.frames.length === 1, 'resubscribe snapshot')
      a.script.cancel = async (taskId, bus) => {
        bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_CANCELED', 'claimed-cancel'))
        stopA.open()
        await until(() => target.done.settled(), 'target ended')
        await a.recovery.releaseExecution(call.handle!)
      }
      a.inspect = () => ({ status: 'stopped', receiptRef: digest('6') })
      const answer = await cancel(a, ctx(), 'lj')
      expect(answer.result).toMatchObject({ status: { state: 'TASK_STATE_CANCELED' } })
      expect(target.frames.map((frame) => frame.text)).toContain('claimed-cancel')
      const ended = await within(sub.done.promise, 5000)
      expect(ended.ok).toBe(true)
      expect(sub.frames.map((frame) => frame.text ?? frame.kind)).not.toContain('claimed-cancel')
      expect(await stateOf('lj')).toBe('TASK_STATE_CANCELED')
      expect((await audit('lj')).map((row) => row.holders)).toEqual([0])
      // Variant F7: the target runs on host B; a lingering INPUT_REQUIRED lane of another key keeps A's hub.
      const b = await host('B')
      await seedIdle(a, 'lj7', 'TASK_STATE_WORKING')
      a.script.run = async (run) => { run.bus.publish(statusEvent('lj7', run.rc.contextId, 'TASK_STATE_INPUT_REQUIRED', 'x-input')) }
      const xResponse = await send(a, ctx(), { messageId: 'lj7-x', taskId: 'lj7' })
      expect(resultState(xResponse)).toBe('TASK_STATE_INPUT_REQUIRED')
      const xCall = a.script.calls[a.script.calls.length - 1]!
      expect(await a.recovery.releaseExecution(xCall.handle!)).toBe(true)
      const stopB = gateOf()
      b.script.run = async () => { await stopB.promise }
      const bLive = send(b, ctx(), { messageId: 'lj7-b', taskId: 'lj7' }).catch(() => ({}))
      const bCall = await b.script.nth(0)
      const sub7 = stream(a, ctx(), 'SubscribeToTask', { id: 'lj7' })
      await until(() => sub7.frames.length === 1, 'resubscribe snapshot F7')
      a.script.cancel = async (taskId, bus) => { bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_CANCELED', 'remote-cancel')) }
      a.stop = async () => { stopB.open(); await bLive; await b.recovery.releaseExecution(bCall.handle!) }
      a.inspect = () => ({ status: 'stopped', receiptRef: digest('7') })
      const answer7 = await cancel(a, ctx(), 'lj7')
      expect(answer7.result).toMatchObject({ status: { state: 'TASK_STATE_CANCELED' } })
      expect((await within(sub7.done.promise, 300)).ok).toBe(false)
      expect(sub7.frames.map((frame) => frame.text ?? frame.kind)).toEqual(['task'])
      const manager = (a.v1.handler as unknown as { requestHandler: { eventBusManager: { cleanupByTaskId(id: string, c: ServerCallContext): void } } }).requestHandler.eventBusManager
      manager.cleanupByTaskId('lj7', ctx())
      expect((await within(sub7.done.promise, 5000)).ok).toBe(true)
    })

    it('F9 the binding comes from the claimed row, not from the route read: the claim lands on B after the route read saw A', async () => {
      const a = await host('A')
      await seedIdle(a, 'l9', 'TASK_STATE_WORKING')
      const aEnd = gateOf()
      const bEnd = gateOf()
      a.script.run = async (call) => {
        if (a.script.calls.length === 1) { await aEnd.promise; call.bus.publish(statusEvent('l9', call.rc.contextId, 'TASK_STATE_AUTH_REQUIRED', 'a-auth')); return }
        await bEnd.promise
      }
      const aResponse = send(a, ctx(), { messageId: 'l9-a', taskId: 'l9' })
      const aCall = await a.script.nth(0)
      a.script.cancel = async (taskId, bus) => { bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_CANCELED', 'bound-cancel')) }
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const claim = a.pool.holdNextConnect()
      const canceling = cancel(a, ctx(), 'l9').catch(() => ({}))
      await claim.reached
      aEnd.open()
      expect(resultState(await aResponse)).toBe('TASK_STATE_AUTH_REQUIRED')
      expect(await a.recovery.releaseExecution(aCall.handle!)).toBe(true)
      const bResponse = send(a, ctx(), { messageId: 'l9-b', taskId: 'l9' })
      const bCall = await a.script.nth(1)
      claim.release()
      expect(resultState(await bResponse)).toBe('TASK_STATE_CANCELED')
      await canceling
      expect(bCall.events.map(textOfEvent)).toEqual(['bound-cancel'])
      expect(aCall.events.map(textOfEvent)).toEqual(['a-auth'])
      bEnd.open()
      expect(await a.recovery.releaseExecution(bCall.handle!)).toBe(true)
    })
  })

  describe('the hold-back CANCELED save in fence mode (DES 2.2)', () => {
    it('F-08a/F-08b a delayed SDK CANCELED save after the claim expired: dropped while gen 2 is locked, and dropped after gen 2 died; the scanner resolves gen 2', async () => {
      for (const variant of ['locked', 'dead'] as const) {
        const a = await host(`A-${variant}`)
        const b = await host(`B-${variant}`)
        const c = await host(`C-${variant}`)
        const id = `h8-${variant}`
        await seedIdle(a, id, 'TASK_STATE_WORKING')
        const stopA = gateOf()
        a.script.run = async () => { await stopA.promise }
        a.script.cancel = async (taskId, bus) => { stopA.open(); bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_CANCELED', 'sdk-cancel')) }
        a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
        const live = send(a, ctx(), { messageId: `${id}-n`, taskId: id }).catch(() => ({}))
        const call = await a.script.nth(0)
        const cc = ctx()
        const stalled = a.store.hold((phase, task, context) => phase === 'save' && context === cc && task !== undefined && taskStateToJSON(task.status!.state) === 'TASK_STATE_CANCELED')
        const canceling = cancel(a, cc, id).catch(() => ({}))
        await stalled.reached
        await live
        expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
        await expireClaim(id)
        const parked = gateOf()
        b.script.run = async () => { await parked.promise }
        const bLive = send(b, ctx(), { messageId: `${id}-2`, taskId: id }).catch(() => ({}))
        await b.script.nth(0)
        if (variant === 'dead') { await kill(b); parked.open(); await bLive }
        stalled.release()
        await canceling
        expect(await stateOf(id), variant).toBe('TASK_STATE_WORKING')
        if (variant === 'dead') {
          expect(await scan(c.recovery)).toHaveLength(1)
          expect(await stateOf(id)).toBe('TASK_STATE_FAILED')
        } else {
          expect(await scan(c.recovery)).toEqual([])
          parked.open()
        }
        expect((await audit(id)).filter((row) => row.state === 'TASK_STATE_CANCELED')).toEqual([])
      }
    })

    it('F-08c the delayed save runs first (no gen 2): held back; the scanner writes CANCELED through the receipted route', async () => {
      const a = await host('A')
      const c = await host('C')
      await seedIdle(a, 'h8c', 'TASK_STATE_WORKING')
      const stopA = gateOf()
      a.script.run = async () => { await stopA.promise }
      a.script.cancel = async (taskId, bus) => { stopA.open(); bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_CANCELED', 'sdk-cancel')) }
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const live = send(a, ctx(), { messageId: 'h8c-n', taskId: 'h8c' }).catch(() => ({}))
      const call = await a.script.nth(0)
      const cc = ctx()
      const stalled = a.store.hold((phase, task, context) => phase === 'save' && context === cc && task !== undefined && taskStateToJSON(task.status!.state) === 'TASK_STATE_CANCELED')
      const canceling = cancel(a, cc, 'h8c').catch(() => ({}))
      await stalled.reached
      await live
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      await expireClaim('h8c')
      stalled.release()
      await canceling
      expect(await stateOf('h8c')).toBe('TASK_STATE_WORKING')
      await expireClaim('h8c')
      c.inspect = () => ({ status: 'stopped', receiptRef: digest('8') })
      expect((await scan(c.recovery)).map((row) => row.outcome)).toEqual(['canceled'])
      expect(await stateOf('h8c')).toBe('TASK_STATE_CANCELED')
      expect((await audit('h8c')).map((row) => row.holders)).toEqual([0])
    })
  })

  describe('R-TURN: every use of the fence session is one exclusive turn (DES 1.5)', () => {
    it('F-turn (a) two non-terminal saves for different tasks on one fence session: the second starts only after the first commits; the first keeps its task lock until its upsert', async () => {
      const a = await host('A')
      await seedIdle(a, 'ta1', 'TASK_STATE_WORKING')
      await seedIdle(a, 'ta2', 'TASK_STATE_WORKING')
      const hook = await dbHook('task-insert', 'ta1')
      a.fence.log.length = 0
      const first = a.store.inner.save(fixture('ta1', 'TASK_STATE_WORKING'), ctx())
      await hook.reached()
      const second = a.store.inner.save(fixture('ta2', 'TASK_STATE_WORKING'), ctx())
      expect((await primary.query(`select count(*)::int as n from pg_locks where locktype = 'advisory' and granted and pid = $1 and objsubid = 1`, [a.pid])).rows[0].n).toBe(1)
      await hook.release()
      await Promise.all([first, second])
      const statements = a.fence.log.map((text) => text.trim().toLowerCase()).filter((text) => text === 'begin' || text === 'commit')
      expect(statements).toEqual(['begin', 'commit', 'begin', 'commit'])
    })

    it('F-turn (b) an R-STATE save and a begin on the same fence session serialize: the save sees the committed mark or the mark follows the committed save', async () => {
      const a = await host('A')
      await seedIdle(a, 'tbb', 'TASK_STATE_INPUT_REQUIRED')
      const stale = fixture('tbb', 'TASK_STATE_INPUT_REQUIRED')
      const [began] = await Promise.all([a.recovery.begin(ctx(), 'tbb', 'tbb-2'), a.store.inner.save(stale, ctx())])
      expect(await stateOf('tbb')).toBe('TASK_STATE_WORKING')
      expect(await a.recovery.releaseExecution(began.execution!)).toBe(true)
    })

    it('F-turn (c) a hold-back CANCELED save held after its task lock on fence A, against a begin of the same task on fence B: B waits, reads CANCELED and refuses', async () => {
      const a = await host('A')
      const b = await host('B', { lockTimeoutMs: 5000 })
      await seedIdle(a, 'tc', 'TASK_STATE_AUTH_REQUIRED')
      await seedIdle(a, 'tc-other', 'TASK_STATE_WORKING')
      const held = a.fence.holdStatement((text) => /insert into "a2a_v1_tasks"/u.test(text))
      const saving = a.store.inner.save(fixture('tc', 'TASK_STATE_CANCELED'), ctx())
      await held.reached
      // Another turn of the same fence session meanwhile (it must not interleave into the held transaction).
      const other = a.store.inner.save(fixture('tc-other', 'TASK_STATE_WORKING'), ctx())
      const begun = b.recovery.begin(ctx(), 'tc', 'tc-follow').then(() => 'begun', (error: unknown) => (error as Error).constructor.name)
      await until(async () => (await advisoryWaiters(b.pid)) > 0, 'B waiting on the task lock')
      held.release()
      await Promise.all([saving, other])
      expect(await begun).not.toBe('begun')
      expect(await stateOf('tc')).toBe('TASK_STATE_CANCELED')
      expect(await ops('tc')).toHaveLength(1)
      expect(await execLocks()).toBe(0)
    })

    it('F-turn (c\') an unlocked terminal save cannot slip in between begin\'s stand-down read and its mark: the FOR UPDATE read blocks it until begin commits', async () => {
      const a = await host('A')
      await seedIdle(a, 'tcu', 'TASK_STATE_WORKING')
      const afterRead = a.fence.holdStatement((text) => /insert into "a2a_v1_operations"/u.test(text))
      const begun = a.recovery.begin(ctx(), 'tcu', 'tcu-2')
      await afterRead.reached
      // An unfenced store's terminal save takes no per-task lock (a single statement).
      const unfencedClient = await newClient()
      const unlocked = tracked(createDrizzleA2AV1TaskStore(drizzle(unfencedClient) as unknown as DrizzleStoreDatabase, { logger: noop }).save(fixture('tcu', 'TASK_STATE_COMPLETED'), ctx()))
      await until(async () => (await primary.query(`select 1 from pg_locks where not granted and locktype in ('transactionid', 'tuple')`)).rowCount! > 0 || unlocked.settled(), 'unlocked save blocked or done')
      expect(unlocked.settled()).toBe(false)
      afterRead.release()
      const result = await begun
      await unlocked.promise
      expect(await ops('tcu')).toHaveLength(2)
      expect(await a.recovery.releaseExecution(result.execution!)).toBe(true)
    })
  })

  describe('CF-CODE-01: in fence mode the cancel channel carries CANCELED only; every other cancel-origin terminal is dropped at the view', () => {
    const OTHER_TERMINALS = ['TASK_STATE_FAILED', 'TASK_STATE_COMPLETED', 'TASK_STATE_REJECTED']

    it.each(OTHER_TERMINALS)('(a) %s published by the host cancelTask while the claimed generation is live never commits; the execution persists its own result', async (state) => {
      const a = await host('A')
      const id = `cta-${state.slice(11).toLowerCase()}`
      await seedIdle(a, id, 'TASK_STATE_WORKING')
      const finish = gateOf()
      a.script.run = async (call) => { await finish.promise; call.bus.publish(statusEvent(id, call.rc.contextId, 'TASK_STATE_COMPLETED', 'own-result')) }
      a.script.cancel = async (taskId, bus) => { bus.publish(statusEvent(taskId, `ctx-${taskId}`, state, 'cancel-terminal')) }
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const live = send(a, ctx(), { messageId: `${id}-n`, taskId: id })
      const call = await a.script.nth(0)
      // The claim route: the view ends its own drain, the SDK reload is not CANCELED, the inspect says running: the stored task.
      const answer = await cancel(a, ctx(), id)
      expect(resultState(answer)).toBe('TASK_STATE_WORKING')
      expect(await stateOf(id)).toBe('TASK_STATE_WORKING')
      expect(call.events).toEqual([])
      expect((await ops(id))[1]).toMatchObject({ state: 'cancel_pending', recoveryState: 'recovery_required' })
      finish.open()
      expect(resultState(await live)).toBe('TASK_STATE_COMPLETED')
      expect(await stateOf(id)).toBe('TASK_STATE_COMPLETED')
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      // No cancel-origin or recovery terminal of any state was written (the execution's own COMPLETED is not one).
      expect(await audit(id)).toEqual([])
    })

    it.each(OTHER_TERMINALS)('(b) %s published after the claim expired and a generation B began: no terminal while B is locked; B consumes and persists its own result', async (state) => {
      const a = await host('A')
      const id = `ctb-${state.slice(11).toLowerCase()}`
      await seedIdle(a, id, 'TASK_STATE_WORKING')
      const aEnd = gateOf()
      const bEnd = gateOf()
      a.script.run = async (call) => {
        // AUTH_REQUIRED, not INPUT_REQUIRED: an interrupted INPUT_REQUIRED end reaches the bound cancel view (L2) and stops the
        // cancel request's queue (SDK stop rule), which would never consume the delayed publication.
        if (call.rc.userMessage.messageId === `${id}-a`) { await aEnd.promise; call.bus.publish(statusEvent(id, call.rc.contextId, 'TASK_STATE_AUTH_REQUIRED')); return }
        await bEnd.promise
        call.bus.publish(statusEvent(id, call.rc.contextId, 'TASK_STATE_COMPLETED', 'b-completed'))
      }
      const hostCancel = gateOf()
      a.script.cancel = async (taskId, bus) => { await hostCancel.promise; bus.publish(statusEvent(taskId, `ctx-${taskId}`, state, 'stale-cancel-terminal')) }
      a.inspect = () => ({ status: 'stopped', receiptRef: digest('4') })
      const aResponse = send(a, ctx(), { messageId: `${id}-a`, taskId: id })
      const aCall = await a.script.nth(0)
      const canceling = tracked(cancel(a, ctx(), id))
      await until(async () => (await ops(id))[1]?.state === 'cancel_pending', 'claim')
      aEnd.open()
      expect(resultState(await aResponse)).toBe('TASK_STATE_AUTH_REQUIRED')
      expect(await a.recovery.releaseExecution(aCall.handle!)).toBe(true)
      await expireClaim(id)
      const bResponse = send(a, ctx(), { messageId: `${id}-b`, taskId: id })
      const bCall = await a.script.nth(1)
      expect(await stateOf(id)).toBe('TASK_STATE_WORKING')
      hostCancel.open()
      // C's flow: drain ended by the view, reload WORKING, inspect `stopped`, the write sees B live ('live', recovery_required).
      const answer = await canceling.promise
      expect(answer.result).toMatchObject({ status: { state: 'TASK_STATE_WORKING' } })
      expect(await stateOf(id)).toBe('TASK_STATE_WORKING')
      expect(bCall.events).toEqual([])
      bEnd.open()
      expect(resultState(await bResponse)).toBe('TASK_STATE_COMPLETED')
      expect(await stateOf(id)).toBe('TASK_STATE_COMPLETED')
      expect(await a.recovery.releaseExecution(bCall.handle!)).toBe(true)
      expect(await audit(id)).toEqual([])
    })

    it.each(OTHER_TERMINALS)('(c) %s on the unbound view of the unclaimed AUTH_REQUIRED route while the target holds its lock never commits (-32002)', async (state) => {
      const a = await host('A')
      const id = `ctc-${state.slice(11).toLowerCase()}`
      await seedIdle(a, id, 'TASK_STATE_WORKING')
      const stopped = gateOf()
      a.script.run = async (call) => { call.bus.publish(statusEvent(id, call.rc.contextId, 'TASK_STATE_AUTH_REQUIRED', 'needs-auth')); await stopped.promise }
      a.script.cancel = async (taskId, bus) => { bus.publish(statusEvent(taskId, `ctx-${taskId}`, state, 'unbound-terminal')) }
      expect(resultState(await send(a, ctx(), { messageId: `${id}-n`, taskId: id }))).toBe('TASK_STATE_AUTH_REQUIRED')
      const call = a.script.calls[0]!
      const answer = await cancel(a, ctx(), id)
      expect(answer.error?.code).toBe(-32002)
      expect(await stateOf(id)).toBe('TASK_STATE_AUTH_REQUIRED')
      stopped.open()
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      expect(await audit(id)).toEqual([])
    })

    it('the SDK no-bus path (cancel on a host with no lane, the execution live on another host): its synthetic CANCELED is fenced under the task lock', async () => {
      const a = await host('A')
      const b = await host('B')
      await seedIdle(b, 'ctf', 'TASK_STATE_WORKING')
      const parked = gateOf()
      b.script.run = async () => { await parked.promise }
      const live = send(b, ctx(), { messageId: 'ctf-n', taskId: 'ctf' }).catch(() => ({}))
      const call = await b.script.nth(0)
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const answer = await cancel(a, ctx(), 'ctf')
      expect(a.script.calls).toHaveLength(0)
      expect(resultState(answer)).toBe('TASK_STATE_WORKING')
      expect(await stateOf('ctf')).toBe('TASK_STATE_WORKING')
      expect(await audit('ctf')).toEqual([])
      parked.open()
      await live
      expect(await b.recovery.releaseExecution(call.handle!)).toBe(true)
    })

    it('non-terminal cancel-origin statuses after B began (AUTH_REQUIRED, INPUT_REQUIRED) never change B\'s state (R-STATE); CANCELED stays fenced', async () => {
      const a = await host('A')
      await seedIdle(a, 'ctn', 'TASK_STATE_WORKING')
      const aEnd = gateOf()
      const bEnd = gateOf()
      a.script.run = async (call) => {
        if (call.rc.userMessage.messageId === 'ctn-a') { await aEnd.promise; call.bus.publish(statusEvent('ctn', call.rc.contextId, 'TASK_STATE_AUTH_REQUIRED')); return }
        await bEnd.promise
        call.bus.publish(statusEvent('ctn', call.rc.contextId, 'TASK_STATE_COMPLETED', 'b-completed'))
      }
      const hostCancel = gateOf()
      a.script.cancel = async (taskId, bus) => {
        await hostCancel.promise
        bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_AUTH_REQUIRED', 'cancel-auth'))
        bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_INPUT_REQUIRED', 'cancel-input'))
      }
      a.inspect = () => ({ status: 'stopped', receiptRef: digest('4') })
      const aResponse = send(a, ctx(), { messageId: 'ctn-a', taskId: 'ctn' })
      const aCall = await a.script.nth(0)
      const cc = ctx()
      const canceling = cancel(a, cc, 'ctn')
      await until(async () => (await ops('ctn'))[1]?.state === 'cancel_pending', 'claim')
      aEnd.open()
      expect(resultState(await aResponse)).toBe('TASK_STATE_AUTH_REQUIRED')
      expect(await a.recovery.releaseExecution(aCall.handle!)).toBe(true)
      await expireClaim('ctn')
      const bResponse = send(a, ctx(), { messageId: 'ctn-b', taskId: 'ctn' })
      const bCall = await a.script.nth(1)
      hostCancel.open()
      expect((await canceling).result).toMatchObject({ status: { state: 'TASK_STATE_WORKING' } })
      // The cancel request's own ResultManager saved both host statuses without a key: both state changes were dropped.
      expect(a.store.saves.filter((save) => save.ctx === cc && save.text?.startsWith('cancel-')).map((save) => save.state)).toEqual(['TASK_STATE_AUTH_REQUIRED', 'TASK_STATE_INPUT_REQUIRED'])
      expect(await stateOf('ctn')).toBe('TASK_STATE_WORKING')
      expect(bCall.events).toEqual([])
      bEnd.open()
      expect(resultState(await bResponse)).toBe('TASK_STATE_COMPLETED')
      expect(await a.recovery.releaseExecution(bCall.handle!)).toBe(true)
    })
  })

  describe('CF-CODE-02: a release is consumed only once its unlock is confirmed', () => {
    it('(a) an unlock that fails before it ran keeps the handle retryable: the retry releases; a new begin and a recovery pass behave', async () => {
      const a = await host('A')
      const c = await host('C')
      const live = await seedLive(a, 'rla', 'TASK_STATE_WORKING')
      a.fence.failStatement(/pg_advisory_unlock\(/u, 'unsent')
      await expect(a.recovery.releaseExecution(live.execution!)).rejects.toBeDefined()
      expect(a.fence.errors).toEqual(['A2A_FENCE_RELEASE_FAILED'])
      expect(await holders('rla')).toEqual([a.pid])
      expect(await a.recovery.releaseExecution(live.execution!)).toBe(true)
      expect(await holders('rla')).toEqual([])
      expect(await a.recovery.releaseExecution(live.execution!)).toBe(false)
      const next = await a.recovery.begin(ctx(), 'rla', 'rla-2')
      expect(await holders('rla')).toEqual([a.pid])
      expect(await a.recovery.releaseExecution(next.execution!)).toBe(true)
      expect((await scan(c.recovery)).map((row) => row.operationKey)).toEqual([next.operationKey])
      expect(await stateOf('rla')).toBe('TASK_STATE_FAILED')
    })

    it('(b) an unlock that ran but reported an error is confirmed by the session\'s own pg_locks: released, handle spent', async () => {
      const a = await host('A')
      const live = await seedLive(a, 'rlb', 'TASK_STATE_WORKING')
      a.fence.failStatement(/pg_advisory_unlock\(/u, 'after')
      expect(await a.recovery.releaseExecution(live.execution!)).toBe(true)
      expect(await holders('rlb')).toEqual([])
      expect(await a.recovery.releaseExecution(live.execution!)).toBe(false)
    })

    it('(c) an unconfirmable outcome retires the fence session: the host is told, the instance begins nothing more, the host drops the session and recovery proceeds', async () => {
      const a = await host('A')
      const c = await host('C')
      const live = await seedLive(a, 'rlc', 'TASK_STATE_WORKING')
      await seedIdle(c, 'rlc-other', 'TASK_STATE_WORKING')
      a.fence.failStatement(/pg_advisory_unlock\(/u, 'unsent')
      a.fence.failStatement(/pg_backend_pid\(\)/u, 'unsent')
      await expect(a.recovery.releaseExecution(live.execution!)).rejects.toBeDefined()
      expect(a.fence.errors).toEqual(['A2A_FENCE_SESSION_RETIRED'])
      const statements = a.fence.log.length
      await expect(a.recovery.begin(ctx(), 'rlc-other', 'rlc-other-2')).rejects.toBeDefined()
      expect(a.fence.log.length).toBe(statements)
      expect(await a.recovery.releaseExecution(live.execution!)).toBe(false)
      expect(await holders('rlc')).toEqual([a.pid])
      await kill(a)
      expect(await holders('rlc')).toEqual([])
      expect((await scan(c.recovery)).map((row) => row.operationKey)).toContain(live.operationKey)
      expect(await stateOf('rlc')).toBe('TASK_STATE_FAILED')
    })

    it('(d) begin\'s cleanup after a failed COMMIT confirms its unlock: one failed unlock is retried; an unconfirmable cleanup retires the session', async () => {
      const a = await host('A')
      await seedIdle(a, 'rld', 'TASK_STATE_WORKING')
      await primary.query(`insert into fence_commit_faults (task_id, mode) values ('rld', 'raise')`)
      a.fence.failStatement(/pg_advisory_unlock\(/u, 'unsent')
      await expect(a.recovery.begin(ctx(), 'rld', 'rld-2')).rejects.toBeDefined()
      expect(await holders('rld')).toEqual([])
      expect(a.fence.errors).toEqual(['A2A_FENCE_BEGIN_FAILED'])
      await primary.query(`delete from fence_commit_faults`)
      const next = await a.recovery.begin(ctx(), 'rld', 'rld-3')
      expect(await a.recovery.releaseExecution(next.execution!)).toBe(true)
      // Persistent failure: both unlock attempts fail and the check fails too.
      const b = await host('B')
      await seedIdle(b, 'rld2', 'TASK_STATE_WORKING')
      await primary.query(`insert into fence_commit_faults (task_id, mode) values ('rld2', 'raise')`)
      b.fence.failStatement(/pg_advisory_unlock\(/u, 'unsent')
      b.fence.failStatement(/pg_advisory_unlock\(/u, 'unsent')
      // Skip the ownership check taken before the lock statement (CF-CODE-R2-02); fail the checks of the cleanup after the rollback.
      b.fence.failStatement(/pg_backend_pid\(\)/u, 'unsent', 1)
      await expect(b.recovery.begin(ctx(), 'rld2', 'rld2-2')).rejects.toBeDefined()
      expect(b.fence.errors).toEqual(['A2A_FENCE_SESSION_RETIRED', 'A2A_FENCE_BEGIN_FAILED'])
      await expect(b.recovery.begin(ctx(), 'rld2', 'rld2-3')).rejects.toBeDefined()
      await kill(b)
      expect(await holders('rld2')).toEqual([])
    })

    it('(e) concurrent releases of one handle are coalesced into one unlock', async () => {
      const a = await host('A')
      const live = await seedLive(a, 'rle', 'TASK_STATE_WORKING')
      a.fence.log.length = 0
      const [first, second] = await Promise.all([a.recovery.releaseExecution(live.execution!), a.recovery.releaseExecution(live.execution!)])
      expect([first, second]).toEqual([true, true])
      expect(a.fence.log.filter((text) => /pg_advisory_unlock\(/u.test(text))).toHaveLength(1)
      expect(await holders('rle')).toEqual([])
    })
  })

  describe('CF-CODE-R2-01: a terminal other than CANCELED published inside a cancel scope is dropped on every bus object', () => {
    // Propagation of the cancel scope (AsyncLocalStorage) into each route, probed on Node 24: a synchronous call, after an await,
    // an EventEmitter listener, an AbortSignal listener and a setImmediate created inside the callback all observe it; a
    // continuation of a promise the execution created before the scope does not (the last test).
    const ROUTES = ['retained-sync', 'retained-await', 'emitter', 'abort', 'immediate'] as const
    const CASES = ['FAILED', 'COMPLETED', 'REJECTED'].flatMap((state) => ROUTES.map((route) => [`TASK_STATE_${state}`, route] as const))

    it.each(CASES)('%s through %s while the claimed execution holds its lock: nothing commits; the execution\'s own later terminal is saved', async (state, route) => {
      const a = await host('A')
      const id = `ro-${state.slice(11, 14).toLowerCase()}-${route}`
      await seedIdle(a, id, 'TASK_STATE_WORKING')
      const ownEnd = gateOf()
      const emitter = new EventEmitter()
      const controller = new AbortController()
      const text = `via-${route}`
      a.script.run = async (call) => {
        // The execution registers its own listeners and keeps its bus (a retained execution bus).
        const publishOnOwnBus = () => call.bus.publish(statusEvent(id, call.rc.contextId, state, text))
        emitter.on('cancel', publishOnOwnBus)
        controller.signal.addEventListener('abort', publishOnOwnBus)
        await ownEnd.promise
        call.bus.publish(statusEvent(id, call.rc.contextId, 'TASK_STATE_COMPLETED', 'own-result'))
      }
      a.script.cancel = async (taskId, view) => {
        const call = a.script.calls[0]!
        if (route === 'retained-sync') call.bus.publish(statusEvent(id, call.rc.contextId, state, text))
        if (route === 'retained-await') { await Promise.resolve(); await primary.query('select 1'); call.bus.publish(statusEvent(id, call.rc.contextId, state, text)) }
        if (route === 'emitter') emitter.emit('cancel')
        if (route === 'abort') controller.abort()
        if (route === 'immediate') await new Promise<void>((resolve) => { setImmediate(() => { call.bus.publish(statusEvent(id, call.rc.contextId, state, text)); resolve() }) })
        // Ends the cancel request's own drain (round 1: dropped at the view).
        view.publish(statusEvent(taskId, `ctx-${taskId}`, state, 'on-view'))
      }
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const live = send(a, ctx(), { messageId: `${id}-n`, taskId: id })
      const call = await a.script.nth(0)
      const answer = await cancel(a, ctx(), id)
      expect(resultState(answer)).toBe('TASK_STATE_WORKING')
      expect(await stateOf(id)).toBe('TASK_STATE_WORKING')
      expect(call.events.map(textOfEvent)).not.toContain(text)
      ownEnd.open()
      expect(resultState(await live)).toBe('TASK_STATE_COMPLETED')
      expect(await stateOf(id)).toBe('TASK_STATE_COMPLETED')
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      expect(await audit(id)).toEqual([])
    })

    it.each(['TASK_STATE_FAILED', 'TASK_STATE_COMPLETED', 'TASK_STATE_REJECTED'])('%s from a continuation the cancel created, running after the cancel request answered, is still cancel-origin and never commits', async (state) => {
      const a = await host('A')
      const id = `rlt-${state.slice(11, 14).toLowerCase()}`
      await seedIdle(a, id, 'TASK_STATE_WORKING')
      const ownEnd = gateOf()
      a.script.run = async (call) => { await ownEnd.promise; call.bus.publish(statusEvent(id, call.rc.contextId, 'TASK_STATE_COMPLETED', 'own-result')) }
      const later = gateOf()
      const published = gateOf()
      a.script.cancel = async (taskId, view) => {
        const call = a.script.calls[0]!
        // Registered inside the cancel scope, run after the cancel request has finished.
        void later.promise.then(() => { call.bus.publish(statusEvent(id, call.rc.contextId, state, 'late-continuation')); published.open() })
        view.publish(statusEvent(taskId, `ctx-${taskId}`, state, 'on-view'))
      }
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const live = send(a, ctx(), { messageId: `${id}-n`, taskId: id })
      const call = await a.script.nth(0)
      expect(resultState(await cancel(a, ctx(), id))).toBe('TASK_STATE_WORKING')
      later.open()
      await published.promise
      expect(call.events.map(textOfEvent)).not.toContain('late-continuation')
      expect(await stateOf(id)).toBe('TASK_STATE_WORKING')
      ownEnd.open()
      expect(resultState(await live)).toBe('TASK_STATE_COMPLETED')
      expect(await stateOf(id)).toBe('TASK_STATE_COMPLETED')
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      expect(await audit(id)).toEqual([])
    })

    it('a non-terminal status (INPUT_REQUIRED) through the retained bus inside a cancel scope never reaches the lane: the dispatch mark is not erased, and a death after it is recovered', async () => {
      const a = await host('A')
      const c = await host('C')
      await seedIdle(a, 'rnt', 'TASK_STATE_INPUT_REQUIRED')
      const parked = gateOf()
      a.script.run = async () => { await parked.promise }
      a.script.cancel = async (taskId, view) => {
        a.script.calls[0]!.bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_INPUT_REQUIRED', 'cancel-input'))
        view.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_FAILED', 'on-view'))
      }
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const cl = ctx()
      const live = send(a, cl, { messageId: 'rnt-n', taskId: 'rnt' }).catch(() => ({}))
      const call = await a.script.nth(0)
      expect(await stateOf('rnt')).toBe('TASK_STATE_WORKING')
      expect(resultState(await cancel(a, ctx(), 'rnt'))).toBe('TASK_STATE_WORKING')
      expect(call.events.map(textOfEvent)).not.toContain('cancel-input')
      // The lane's own queue processed everything it received (a barrier on that lane); the mark is still WORKING.
      await drained(a, call, cl)
      expect(await stateOf('rnt')).toBe('TASK_STATE_WORKING')
      await kill(a)
      parked.open()
      await live
      await expireClaim('rnt')
      c.inspect = () => ({ status: 'stopped', receiptRef: digest('5') })
      expect((await scan(c.recovery)).map((row) => row.outcome)).toEqual(['canceled'])
      expect(await stateOf('rnt')).toBe('TASK_STATE_CANCELED')
    })

    it('after the claim expired and generation B began, a terminal through the claimed execution\'s retained bus never reaches the store: dropped at publication, and refused by the store (an older key while B holds its lock)', async () => {
      const a = await host('A')
      await seedIdle(a, 'rob', 'TASK_STATE_WORKING')
      const aEnd = gateOf()
      const bEnd = gateOf()
      a.script.run = async (call) => {
        if (call.rc.userMessage.messageId === 'rob-a') { await aEnd.promise; call.bus.publish(statusEvent('rob', call.rc.contextId, 'TASK_STATE_AUTH_REQUIRED')); return }
        await bEnd.promise
        call.bus.publish(statusEvent('rob', call.rc.contextId, 'TASK_STATE_COMPLETED', 'b-completed'))
      }
      const hostCancel = gateOf()
      a.script.cancel = async (taskId, view) => {
        await hostCancel.promise
        a.script.calls[0]!.bus.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_FAILED', 'stale-on-retained'))
        view.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_FAILED', 'on-view'))
      }
      a.inspect = () => ({ status: 'stopped', receiptRef: digest('4') })
      const aResponse = send(a, ctx(), { messageId: 'rob-a', taskId: 'rob' })
      const aCall = await a.script.nth(0)
      const canceling = tracked(cancel(a, ctx(), 'rob'))
      await until(async () => (await ops('rob'))[1]?.state === 'cancel_pending', 'claim')
      aEnd.open()
      expect(resultState(await aResponse)).toBe('TASK_STATE_AUTH_REQUIRED')
      expect(await a.recovery.releaseExecution(aCall.handle!)).toBe(true)
      await expireClaim('rob')
      const bResponse = send(a, ctx(), { messageId: 'rob-b', taskId: 'rob' })
      const bCall = await a.script.nth(1)
      hostCancel.open()
      expect((await canceling.promise).result).toMatchObject({ status: { state: 'TASK_STATE_WORKING' } })
      expect(await stateOf('rob')).toBe('TASK_STATE_WORKING')
      bEnd.open()
      expect(resultState(await bResponse)).toBe('TASK_STATE_COMPLETED')
      expect(await a.recovery.releaseExecution(bCall.handle!)).toBe(true)
      expect(await audit('rob')).toEqual([])
    })

    it('store, outside any cancel: while an execution lock is granted only the latest operation\'s own begun request saves a terminal (an older generation released early, a keyless writer)', async () => {
      const a = await host('A')
      await seedIdle(a, 'rst', 'TASK_STATE_WORKING')
      const xLate = gateOf()
      const bEnd = gateOf()
      a.script.run = async (call) => {
        if (call.rc.userMessage.messageId === 'rst-x') { await xLate.promise; call.bus.publish(statusEvent('rst', call.rc.contextId, 'TASK_STATE_COMPLETED', 'x-late')); return }
        await bEnd.promise
        call.bus.publish(statusEvent('rst', call.rc.contextId, 'TASK_STATE_COMPLETED', 'b-completed'))
      }
      const xResponse = send(a, ctx(), { messageId: 'rst-x', taskId: 'rst' })
      const xCall = await a.script.nth(0)
      // X releases early (N2), then B begins and holds its lock.
      expect(await a.recovery.releaseExecution(xCall.handle!)).toBe(true)
      const bResponse = send(a, ctx(), { messageId: 'rst-b', taskId: 'rst' })
      const bCall = await a.script.nth(1)
      xLate.open()
      await xResponse
      expect(await stateOf('rst')).toBe('TASK_STATE_WORKING')
      await a.store.inner.save(fixture('rst', 'TASK_STATE_FAILED'), ctx())
      expect(await stateOf('rst')).toBe('TASK_STATE_WORKING')
      bEnd.open()
      expect(resultState(await bResponse)).toBe('TASK_STATE_COMPLETED')
      expect(await stateOf('rst')).toBe('TASK_STATE_COMPLETED')
      expect(await a.recovery.releaseExecution(bCall.handle!)).toBe(true)
    })

    it('boundary: a terminal the lock holder publishes from its own continuation after the cancel signalled it (a promise created before the scope) is the holder\'s own outcome and is saved', async () => {
      const a = await host('A')
      await seedIdle(a, 'rbd', 'TASK_STATE_WORKING')
      const signal = gateOf()
      a.script.run = async (call) => {
        await signal.promise
        call.bus.publish(statusEvent('rbd', call.rc.contextId, 'TASK_STATE_FAILED', 'own-after-signal'))
      }
      const live = send(a, ctx(), { messageId: 'rbd-n', taskId: 'rbd' })
      const call = await a.script.nth(0)
      a.script.cancel = async (taskId, view) => {
        signal.open()
        await live
        view.publish(statusEvent(taskId, `ctx-${taskId}`, 'TASK_STATE_FAILED', 'on-view'))
      }
      a.inspect = () => ({ status: 'running', receiptRef: digest('1') })
      const answer = await cancel(a, ctx(), 'rbd')
      expect(answer.error?.code).toBe(-32002)
      expect(await stateOf('rbd')).toBe('TASK_STATE_FAILED')
      expect(call.events.map(textOfEvent)).toEqual(['own-after-signal'])
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      // Not a cancel-origin write: the audit (by origin) records nothing.
      expect(await audit('rbd')).toEqual([])
    })
  })

  describe('CF-CODE-R2-02: every fence-session statement whose effect can outlive its error is reconciled from the session, or the session is retired', () => {
    it.each(['unsent', 'after'] as const)('(%s) a fault at the execution-lock statement: no grant of this session remains; retry, release, follow-up begin and recovery behave', async (mode) => {
      const a = await host('A')
      const c = await host('C')
      const id = `ra-${mode}`
      await seedIdle(a, id, 'TASK_STATE_WORKING')
      a.fence.failStatement(/pg_advisory_lock\(/u, mode)
      await expect(a.recovery.begin(ctx(), id, `${id}-2`)).rejects.toBeDefined()
      expect(await sessionGrants(a.pid)).toBe(0)
      expect(await ops(id)).toHaveLength(1)
      expect(a.fence.errors).toEqual(['A2A_FENCE_BEGIN_FAILED'])
      const retry = await a.recovery.begin(ctx(), id, `${id}-2`)
      expect(await holders(id)).toEqual([a.pid])
      expect(await a.recovery.releaseExecution(retry.execution!)).toBe(true)
      expect(await sessionGrants(a.pid)).toBe(0)
      const next = await a.recovery.begin(ctx(), id, `${id}-3`)
      expect(await a.recovery.releaseExecution(next.execution!)).toBe(true)
      expect((await scan(c.recovery)).map((row) => row.operationKey)).toEqual([next.operationKey])
      expect(await stateOf(id)).toBe('TASK_STATE_FAILED')
    })

    it('a COMMIT that took effect but reported an error: no grant remains; the committed row without a lock is recovered', async () => {
      const a = await host('A')
      const c = await host('C')
      await seedIdle(a, 'rc', 'TASK_STATE_INPUT_REQUIRED')
      a.fence.failStatement(/^commit$/iu, 'after')
      await expect(a.recovery.begin(ctx(), 'rc', 'rc-2')).rejects.toBeDefined()
      expect(await sessionGrants(a.pid)).toBe(0)
      expect(await ops('rc')).toHaveLength(2)
      expect(await stateOf('rc')).toBe('TASK_STATE_WORKING')
      expect((await scan(c.recovery)).map((row) => row.operationKey)).toEqual([(await ops('rc'))[1]!.key])
      expect(await stateOf('rc')).toBe('TASK_STATE_FAILED')
    })

    it('a fault on the lock-timeout setting: the local setting does not survive; retry works', async () => {
      const a = await host('A')
      await seedIdle(a, 'rt', 'TASK_STATE_WORKING')
      a.fence.failStatement(/set_config\('lock_timeout'/u, 'after')
      await expect(a.recovery.begin(ctx(), 'rt', 'rt-2')).rejects.toBeDefined()
      const setting = await a.fence.exclusive(async (session) => session.select({ v: sql`current_setting('lock_timeout')` }).from(sql`(select 1) as "x"`))
      expect((setting[0] as { v: string }).v).toBe('0')
      expect(await sessionGrants(a.pid)).toBe(0)
      const retry = await a.recovery.begin(ctx(), 'rt', 'rt-2')
      expect(await a.recovery.releaseExecution(retry.execution!)).toBe(true)
    })

    it('a ROLLBACK that did not take effect leaves a transaction open on the fence session: the session is retired', async () => {
      const a = await host('A')
      const live = await seedLive(a, 'rr', 'TASK_STATE_WORKING')
      a.fence.failStatement(/^rollback$/iu, 'unsent')
      // R-ONE refuses this begin; its rollback fails without running.
      await expect(a.recovery.begin(ctx(), 'rr', 'rr-2')).rejects.toBeDefined()
      expect(a.fence.errors).toContain('A2A_FENCE_SESSION_RETIRED')
      const inTransaction = await a.fence.exclusive(async (session) => session.select({ idle: sql`now() = statement_timestamp()` }).from(sql`(select 1) as "x"`))
      expect((inTransaction[0] as { idle: boolean }).idle).toBe(false)
      await expect(a.recovery.begin(ctx(), 'rr', 'rr-3')).rejects.toBeDefined()
      expect(await a.recovery.releaseExecution(live.execution!)).toBe(false)
      await kill(a)
      expect(await holders('rr')).toEqual([])
    })

    it('a store transaction on the fence session whose COMMIT and ROLLBACK both fail: the session is retired', async () => {
      const a = await host('A')
      await seedIdle(a, 'rs', 'TASK_STATE_WORKING')
      a.fence.failStatement(/^commit$/iu, 'unsent')
      a.fence.failStatement(/^rollback$/iu, 'unsent')
      await expect(a.store.inner.save(fixture('rs', 'TASK_STATE_WORKING'), ctx())).rejects.toBeDefined()
      expect(a.fence.errors).toContain('A2A_FENCE_SESSION_RETIRED')
      await expect(a.recovery.begin(ctx(), 'rs', 'rs-2')).rejects.toBeDefined()
      await kill(a)
    })

    it('a begin over a colliding grant the session already holds (CFD-07) never reaches the lock statement (CF-CODE-R3-01): refused, the earlier grant untouched and released exactly once', async () => {
      const [x, y] = await findCollision('ry-')
      const a = await host('A')
      const live = await seedLive(a, x, 'TASK_STATE_WORKING')
      const lockStatements = a.fence.log.filter((text) => /pg_advisory_lock\(/u.test(text)).length
      await expect(a.recovery.begin(ctx(), y, `${y}-1`)).rejects.toBeInstanceOf(OperationRefusedError)
      expect(a.fence.log.filter((text) => /pg_advisory_lock\(/u.test(text))).toHaveLength(lockStatements)
      expect(a.fence.errors).toEqual([])
      expect(await holders(x)).toEqual([a.pid])
      expect(await ops(y)).toEqual([])
      expect(await a.recovery.releaseExecution(live.execution!)).toBe(true)
      expect(await sessionGrants(a.pid)).toBe(0)
    })
  })

  describe('CF-CODE-R2-03: retirement is checked and recorded inside the fence turn', () => {
    it('a begin queued behind a release that retires the session commits no generation and grants no lock', async () => {
      const a = await host('A')
      const live = await seedLive(a, 'rq', 'TASK_STATE_WORKING')
      await seedIdle(a, 'rq-other', 'TASK_STATE_WORKING')
      a.fence.failStatement(/pg_advisory_unlock\(/u, 'unsent')
      a.fence.failStatement(/pg_backend_pid\(\)/u, 'unsent')
      const occupy = gateOf()
      const occupied = a.fence.exclusive(async () => { await occupy.promise })
      const releasing = a.recovery.releaseExecution(live.execution!).then(() => 'released', () => 'rejected')
      const beginning = a.recovery.begin(ctx(), 'rq-other', 'rq-other-2').then(() => 'begun', () => 'refused')
      occupy.open()
      await occupied
      expect(await releasing).toBe('rejected')
      expect(await beginning).toBe('refused')
      expect(await ops('rq-other')).toHaveLength(1)
      expect(await holders('rq-other')).toEqual([])
      expect(a.fence.errors).toEqual(['A2A_FENCE_SESSION_RETIRED'])
      await kill(a)
    })
  })

  describe('CF-CODE-R3-01: a session never holds one execution tag twice, so no observation of its own grants is ambiguous', () => {
    /** Grants of one tag held by one backend (pg_locks shows a re-entrant grant once; the count is proven by releases). */
    const tagHeldBy = async (pid: number, operationKey: string) => (await primary.query(
      `select count(*)::int as n from pg_locks where locktype = 'advisory' and granted and objsubid = 2 and classid = $3::int::oid and pid = $1
         and objid = (hashtext($2)::bigint & 4294967295)::oid`, [pid, executionLockKey(operationKey), EXECUTION_LOCK_CLASS],
    )).rows[0].n as number

    it('a begin whose key collides with a grant this session holds is refused before any acquisition; X keeps exactly one grant; Y is not stranded and begins after X released', async () => {
      const [x, y] = await findCollision('r3a-')
      const a = await host('A')
      const c = await host('C')
      const xLive = await seedLive(a, x, 'TASK_STATE_WORKING')
      const yKey = operationKeyFor(TENANT, ownerKey, y, 1)
      // Y's first message on the session holding X's colliding grant: refused like R-ONE, no row, no grant added.
      const refused = await a.recovery.begin(ctx(), y, `${y}-1`).then(() => 'begun', (error: unknown) => error)
      expect(refused).toBeInstanceOf(OperationRefusedError)
      expect(await ops(y)).toEqual([])
      expect(a.fence.errors).toEqual([])
      // X's handle releases exactly once and that one release empties the tag: the count was one.
      expect(await a.recovery.releaseExecution(xLive.execution!)).toBe(true)
      expect(await tagHeldBy(a.pid, yKey)).toBe(0)
      expect(await a.recovery.releaseExecution(xLive.execution!)).toBe(false)
      // After X released, Y begins with the same message and is the only holder.
      const yBegun = await a.recovery.begin(ctx(), y, `${y}-1`)
      expect(yBegun.operationKey).toBe(yKey)
      expect(await holders(y)).toEqual([a.pid])
      expect(await a.recovery.releaseExecution(yBegun.execution!)).toBe(true)
      expect(await sessionGrants(a.pid)).toBe(0)
      // Nothing was left outstanding by the refusal: only X's and Y's own orphans are selected, both recoverable.
      const results = await scan(c.recovery)
      expect(results.map((row) => row.operationKey).sort()).toEqual([xLive.operationKey, yKey].sort())
    })

    it('an after-effect unlock failure on X followed by a retry leaves no grant and never touches another execution\'s grant (Y begins on the session only after X released)', async () => {
      const [x, y] = await findCollision('r3b-')
      const a = await host('A')
      const xLive = await seedLive(a, x, 'TASK_STATE_WORKING')
      // The colliding begin is refused, so X's tag has one grant on this session.
      await expect(a.recovery.begin(ctx(), y, `${y}-1`)).rejects.toBeInstanceOf(OperationRefusedError)
      // X's unlock takes effect and then reports an error: the own-session check is exact (nothing else holds the tag here).
      a.fence.failStatement(/pg_advisory_unlock\(/u, 'after')
      expect(await a.recovery.releaseExecution(xLive.execution!)).toBe(true)
      expect(a.fence.errors).toEqual([])
      expect(await sessionGrants(a.pid)).toBe(0)
      // Y, begun afterwards, stays protected until its own release: X's spent handle cannot touch it.
      const yBegun = await a.recovery.begin(ctx(), y, `${y}-1`)
      expect(await a.recovery.releaseExecution(xLive.execution!)).toBe(false)
      expect(await holders(y)).toEqual([a.pid])
      expect(await a.recovery.releaseExecution(yBegun.execution!)).toBe(true)
      expect(await sessionGrants(a.pid)).toBe(0)
    })

    it('the same collision across two fence sessions is false liveness only: Y\'s begin on host B waits and times out, adds nothing, and succeeds after X released', async () => {
      const [x, y] = await findCollision('r3c-')
      const a = await host('A')
      const b = await host('B', { lockTimeoutMs: 300 })
      const xLive = await seedLive(a, x, 'TASK_STATE_WORKING')
      await expect(b.recovery.begin(ctx(), y, `${y}-1`)).rejects.toBeDefined()
      expect(b.fence.errors).toEqual(['A2A_FENCE_BEGIN_TIMEOUT'])
      expect(await ops(y)).toEqual([])
      expect(await sessionGrants(b.pid)).toBe(0)
      expect(await holders(x)).toEqual([a.pid])
      expect(await a.recovery.releaseExecution(xLive.execution!)).toBe(true)
      const yBegun = await b.recovery.begin(ctx(), y, `${y}-1`)
      expect(await holders(y)).toEqual([b.pid])
      expect(await b.recovery.releaseExecution(yBegun.execution!)).toBe(true)
    })

    it('through the SDK: a follow-up to a stored task whose next key collides with a live grant on this host is answered with the stored task, not executed; after X released it executes', async () => {
      const [x, y] = await findCollision('r3d-')
      const a = await host('A')
      const xLive = await seedLive(a, x, 'TASK_STATE_WORKING')
      // A stored task without an operation row (written before any execution), so its next key is generation 1.
      await a.store.inner.save(fixture(y, 'TASK_STATE_INPUT_REQUIRED'), ctx())
      const refused = await send(a, ctx(), { messageId: `${y}-f1`, taskId: y })
      expect(resultState(refused)).toBe('TASK_STATE_INPUT_REQUIRED')
      expect(a.script.calls).toHaveLength(0)
      expect(await ops(y)).toEqual([])
      expect(await stateOf(y)).toBe('TASK_STATE_INPUT_REQUIRED')
      expect(await a.recovery.releaseExecution(xLive.execution!)).toBe(true)
      const executed = await send(a, ctx(), { messageId: `${y}-f2`, taskId: y })
      expect(resultState(executed)).toBe('TASK_STATE_COMPLETED')
      const call = a.script.calls[0]!
      expect(await a.recovery.releaseExecution(call.handle!)).toBe(true)
      expect(await sessionGrants(a.pid)).toBe(0)
    })
  })

  describe('CF-CODE-R3-02: a rejected BEGIN bypasses the driver\'s ROLLBACK; the carrier probes the session', () => {
    it.each(['unsent', 'after'] as const)('(%s) BEGIN of a fenced begin: without effect the session is idle and the retry works; with effect the open transaction retires the session', async (mode) => {
      const a = await host('A')
      const id = `rbg-${mode}`
      await seedIdle(a, id, 'TASK_STATE_WORKING')
      a.fence.failStatement(/^begin$/iu, mode)
      await expect(a.recovery.begin(ctx(), id, `${id}-2`)).rejects.toBeDefined()
      expect(await sessionGrants(a.pid)).toBe(0)
      if (mode === 'unsent') {
        expect(a.fence.errors).toEqual(['A2A_FENCE_BEGIN_FAILED'])
        const retry = await a.recovery.begin(ctx(), id, `${id}-2`)
        expect(await a.recovery.releaseExecution(retry.execution!)).toBe(true)
      } else {
        expect(a.fence.errors).toEqual(['A2A_FENCE_SESSION_RETIRED', 'A2A_FENCE_BEGIN_FAILED'])
        await expect(a.recovery.begin(ctx(), id, `${id}-3`)).rejects.toBeDefined()
        await kill(a)
      }
    })

    it.each(['unsent', 'after'] as const)('(%s) BEGIN of a fenced store transaction: without effect nothing is retired; with effect the session is retired', async (mode) => {
      const a = await host('A')
      const id = `rbs-${mode}`
      await seedIdle(a, id, 'TASK_STATE_WORKING')
      a.fence.failStatement(/^begin$/iu, mode)
      await expect(a.store.inner.save(fixture(id, 'TASK_STATE_WORKING'), ctx())).rejects.toBeDefined()
      if (mode === 'unsent') {
        expect(a.fence.errors).toEqual([])
        await a.store.inner.save(fixture(id, 'TASK_STATE_WORKING'), ctx())
      } else {
        expect(a.fence.errors).toEqual(['A2A_FENCE_SESSION_RETIRED'])
        await kill(a)
      }
    })
  })

  describe('F-pin: the SDK 1.3.0 seams R-LANE rests on (O14\')', () => {
    it('one bus object per send request reaches execute and settleByTaskId, the queue listens on it, cancelTask passes the handler context to getByTaskId', async () => {
      const sdk = JSON.parse(readFileSync(new URL('../../../../node_modules/@a2a-js/sdk/package.json', import.meta.url), 'utf8')) as { version: string }
      expect(sdk.version).toBe('1.3.0')
      const created: Array<{ bus: ExecutionEventBus; context?: ServerCallContext }> = []
      const settled: Array<{ bus: ExecutionEventBus; context: ServerCallContext }> = []
      const looked: Array<ServerCallContext | undefined> = []
      class Spy extends DefaultExecutionEventBusManager {
        override createOrGetByTaskId(taskId: string, context?: ServerCallContext) { const bus = super.createOrGetByTaskId(taskId, context); created.push({ bus, context }); return bus }
        override getByTaskId(taskId: string, context?: ServerCallContext) { looked.push(context); return super.getByTaskId(taskId, context) }
        settleByTaskId(_taskId: string, bus: ExecutionEventBus, _state: unknown, context: ServerCallContext) { settled.push({ bus, context }); return false }
      }
      const executed: ExecutionEventBus[] = []
      let listening = false
      const executor: AgentExecutor = {
        async execute(rc, bus) {
          executed.push(bus)
          listening = (bus as unknown as { eventListeners: Map<unknown, unknown> }).eventListeners.size > 0
          bus.publish(taskEvent(rc.taskId, rc.contextId, 'TASK_STATE_WORKING'))
          bus.publish(statusEvent(rc.taskId, rc.contextId, 'TASK_STATE_INPUT_REQUIRED'))
        },
        async cancelTask(taskId, bus) { bus.publish(statusEvent(taskId, 'ctx', 'TASK_STATE_CANCELED')) },
      }
      const handler = new DefaultRequestHandler(card, new InMemoryTaskStore(dzupOwnerResolver), executor, new Spy(dzupOwnerResolver))
      const c = ctx()
      const sent = await handler.sendMessage(SendMessageRequest.fromJSON({ message: { messageId: 'pin', role: 'ROLE_USER', parts: [{ text: 'go', mediaType: 'text/plain' }] } }), c)
      expect(created).toHaveLength(1)
      expect(created[0]!.context).toBe(c)
      expect(executed[0]).toBe(created[0]!.bus)
      expect(listening).toBe(true)
      await until(() => settled.length === 1, 'settle')
      expect(settled[0]!.bus).toBe(created[0]!.bus)
      expect(settled[0]!.context).toBe(c)
      const cc = ctx()
      await handler.cancelTask({ id: (sent as Task).id, tenant: '' } as never, cc)
      expect(looked).toEqual([cc])
    })
  })

  describe('F-default: a host that supplies no fence behaves as at the base', () => {
    it('no execution lock, no dispatch mark, the base candidates (own boot excluded), the plain SDK bus manager, the base save statement', async () => {
      const pool = new pg.Pool({ ...connection, max: 4 })
      pools.push(pool)
      const db = drizzle(pool) as unknown as DrizzleStoreDatabase
      const recovery = createA2AV1Recovery(db, { logger: noop })
      expect(recovery.fenced).toBe(false)
      const store = createDrizzleA2AV1TaskStore(db, { logger: noop })
      await store.save(fixture('def', 'TASK_STATE_INPUT_REQUIRED'), ctx())
      const began = await recovery.begin(ctx(), 'def', 'def-1')
      expect(began).toEqual({ operationKey: operationKeyFor(TENANT, ownerKey, 'def', 1), generation: 1 })
      expect(await execLocks()).toBe(0)
      expect(await stateOf('def')).toBe('TASK_STATE_INPUT_REQUIRED')
      await store.save(fixture('def', 'TASK_STATE_WORKING'), ctx())
      expect(await recoverOrphanedA2AV1Tasks(recovery, undefined, { minAgeMs: 0 })).toEqual([])
      const other = createA2AV1Recovery(db, { logger: noop })
      expect(await recoverOrphanedA2AV1Tasks(other, undefined, { minAgeMs: 0 })).toEqual([{ operationKey: began.operationKey, outcome: 'recovery_required' }])
      expect(await recovery.releaseExecution({ kind: 'a2a.v1.execution' } as unknown as A2AV1ExecutionHandle)).toBe(false)
      const v1 = createA2AV1Handler({ agentCard: card, executor: new Script(), taskStore: store, recovery })
      const manager = (v1.handler as unknown as { requestHandler: { eventBusManager: unknown } }).requestHandler.eventBusManager
      expect(Object.getPrototypeOf(manager)).toBe(DefaultExecutionEventBusManager.prototype)
      // A stale non-terminal save is still accepted (R-STATE is fence-mode only).
      await store.save(fixture('def', 'TASK_STATE_INPUT_REQUIRED'), ctx())
      expect(await stateOf('def')).toBe('TASK_STATE_INPUT_REQUIRED')
    })
  })

  it('whole-run terminal-write audit: zero holders of the task\'s execution locks at every recovery or cancel terminal', async () => {
    const rows = await audit()
    expect(rows.length).toBeGreaterThan(10)
    expect(rows.filter((row) => row.holders !== 0)).toEqual([])
  })
})
