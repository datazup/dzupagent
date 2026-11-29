import { describe, expect, it } from 'vitest'
import { AgentCard } from '@a2a-js/sdk'
import {
  CANCELED_TEXT, CANCEL_REFUSED_TEXT, EXECUTION_LOCK_CLASS, RECOVERY_DEFAULTS, RECOVERY_REQUIRED_TEXT, TASK_LOCK_SEED, cancelGuardRefuses, executionLockKey,
  isDispatchOutstanding, operationKeyFor, parseInspectAnswer, parseTextParts, shouldProjectRecovery, type OperationView,
} from '../v1/recovery-port.js'
import { createA2AV1Recovery, type A2AV1ExecutionFence, type A2AV1ExecutionHandle } from '../v1/operation-store.js'
import { createDrizzleA2AV1TaskStore } from '../v1/drizzle-task-store.js'
import { createA2AV1Handler } from '../v1/request-handler.js'
import type { DrizzleStoreDatabase } from '../../persistence/drizzle-store-types.js'

// A2A-M3-RECOVERY-20261111-R1 admission 972a4583. Pure logic only (the fake covers answer validation, projection and
// key format); every predicate that needs a database is proven by the real-Postgres suite.
const digest = `sha256:${'a'.repeat(64)}`
const op = (values: Partial<OperationView> = {}): OperationView => ({
  operationKey: 'a2a:v1:key', generation: 1, state: 'started', recoveryState: null, claimKind: null, bootId: 'boot-a', ...values,
})

describe('A2A M3a recovery: port answers, key format, projection and cancel guard (pure logic)', () => {
  it('R5 operation key matches the shipped pattern and differs per tenant, owner, task and generation', () => {
    const pattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u
    const base = operationKeyFor('tenant-a', 'owner-a', 'task-a', 1)
    expect(base).toMatch(pattern)
    expect(base.endsWith(':1')).toBe(true)
    expect(operationKeyFor('tenant-a', 'owner-a', 'task-a', 1)).toBe(base)
    const others = [
      operationKeyFor('tenant-b', 'owner-a', 'task-a', 1), operationKeyFor('tenant-a', 'owner-b', 'task-a', 1),
      operationKeyFor('tenant-a', 'owner-a', 'task-b', 1), operationKeyFor('tenant-a', 'owner-a', 'task-a', 2),
    ]
    expect(new Set([base, ...others]).size).toBe(5)
    // The JSON tuple prevents delimiter collisions between the parts.
    expect(operationKeyFor('a', 'b:c', 'd', 1)).not.toBe(operationKeyFor('a:b', 'c', 'd', 1))
  })

  it.each([
    ['running with a valid receipt', { status: 'running', receiptRef: digest }, 'running'],
    ['not_applied with a valid receipt', { status: 'not_applied', receiptRef: digest }, 'not_applied'],
    ['terminal completed with text parts', { status: 'terminal', receiptRef: digest, terminal: { state: 'completed', parts: [{ text: 'done' }] } }, 'terminal'],
    ['terminal failed without parts', { status: 'terminal', receiptRef: digest, terminal: { state: 'failed' } }, 'terminal'],
  ])('R1 accepts %s', (_label, raw, status) => {
    expect(parseInspectAnswer(raw)?.status).toBe(status)
  })

  it.each([
    ['a missing receipt', { status: 'running' }],
    ['a receipt that is not a sha256 digest', { status: 'running', receiptRef: 'sha256:short' }],
    ['an uppercase digest', { status: 'running', receiptRef: `sha256:${'A'.repeat(64)}` }],
    ['an unknown status literal', { status: 'maybe', receiptRef: digest }],
    ['the retired stopped literal', { status: 'stopped', receiptRef: digest }],
    ['a terminal answer without a terminal object', { status: 'terminal', receiptRef: digest }],
    ['a terminal answer with a non-terminal state', { status: 'terminal', receiptRef: digest, terminal: { state: 'working' } }],
    ['a terminal answer with a canceled-era unknown state', { status: 'terminal', receiptRef: digest, terminal: { state: 'stopped' } }],
    ['non-text parts', { status: 'terminal', receiptRef: digest, terminal: { state: 'completed', parts: [{ data: { a: 1 } }] } }],
    ['empty parts', { status: 'terminal', receiptRef: digest, terminal: { state: 'completed', parts: [] } }],
    ['oversized parts', { status: 'terminal', receiptRef: digest, terminal: { state: 'completed', parts: [{ text: 'x'.repeat(1024 * 1024 + 1) }] } }],
    ['a null answer', null],
    ['a string answer', 'running'],
  ])('R1 treats %s as unknown', (_label, raw) => {
    expect(parseInspectAnswer(raw)).toBeUndefined()
  })

  it.each([
    ['an oversized mediaType', [{ text: 'x', mediaType: 'm'.repeat(257) }]],
    ['more than 256 parts', Array.from({ length: 257 }, () => ({ text: '' }))],
    ['a metadata field', [{ text: 'x', metadata: { a: 1 } }]],
    ['a filename field', [{ text: 'x', filename: 'f' }]],
    ['a raw field', [{ text: 'x', raw: 'AAAA' }]],
    ['a non-string mediaType', [{ text: 'x', mediaType: 5 }]],
    ['mediaType bytes pushing the total over 1 MiB', [{ text: 'x'.repeat(1024 * 1024), mediaType: 'text/plain' }]],
  ])('F2 rejects %s before any copy or hash', (_label, parts) => {
    expect(parseTextParts(parts)).toBeUndefined()
  })

  it('F2 still accepts exactly 256 parts, a 256-char mediaType and a 1 MiB text', () => {
    expect(parseTextParts(Array.from({ length: 256 }, () => ({ text: '' })))).toHaveLength(256)
    expect(parseTextParts([{ text: 'x', mediaType: 'm'.repeat(256) }])).toHaveLength(1)
    expect(parseTextParts([{ text: 'x'.repeat(1024 * 1024) }])).toHaveLength(1)
  })

  it.each([
    ['recovery_required on a non-terminal task', op({ recoveryState: 'recovery_required' }), 'TASK_STATE_WORKING', true],
    ['a late-claimed recovering row', op({ recoveryState: 'recovering', claimKind: 'late' }), 'TASK_STATE_WORKING', true],
    ['a scan-recovering row (transient)', op({ recoveryState: 'recovering', claimKind: 'scan' }), 'TASK_STATE_WORKING', false],
    ['attached (a healthy recovered task)', op({ recoveryState: 'attached' }), 'TASK_STATE_WORKING', false],
    ['not_applied', op({ recoveryState: 'not_applied' }), 'TASK_STATE_WORKING', false],
    ['a resolved operation', op({ state: 'resolved', recoveryState: 'recovery_required' }), 'TASK_STATE_WORKING', false],
    ['a terminal task', op({ recoveryState: 'recovery_required' }), 'TASK_STATE_COMPLETED', false],
    ['no operation', undefined, 'TASK_STATE_WORKING', false],
  ])('R9 projection: %s', (_label, operation, taskState, expected) => {
    expect(shouldProjectRecovery(operation, taskState)).toBe(expected)
  })

  it('R7 the user-visible texts are fixed strings', () => {
    expect(RECOVERY_REQUIRED_TEXT).toBe('Recovery required; the operator is informed')
    expect(CANCEL_REFUSED_TEXT).toBe('Task cannot be canceled while recovery is pending')
  })

  it.each([
    ['attached', op({ recoveryState: 'attached' }), 'TASK_STATE_WORKING', 'boot-a', true],
    ['recovery_required', op({ recoveryState: 'recovery_required' }), 'TASK_STATE_WORKING', 'boot-a', true],
    ['recovering', op({ recoveryState: 'recovering', claimKind: 'scan' }), 'TASK_STATE_WORKING', 'boot-a', true],
    ['not_applied on the current boot', op({ recoveryState: 'not_applied' }), 'TASK_STATE_WORKING', 'boot-a', false],
    ['an unscanned other-boot WORKING orphan', op(), 'TASK_STATE_WORKING', 'boot-b', true],
    ['an unscanned other-boot SUBMITTED orphan', op(), 'TASK_STATE_SUBMITTED', 'boot-b', true],
    ['an other-boot INPUT_REQUIRED task (the scanner never touches it)', op(), 'TASK_STATE_INPUT_REQUIRED', 'boot-b', false],
    ['an other-boot AUTH_REQUIRED task', op(), 'TASK_STATE_AUTH_REQUIRED', 'boot-b', false],
    ['a same-boot live task', op(), 'TASK_STATE_WORKING', 'boot-a', false],
    ['an other-boot resolved operation', op({ state: 'resolved' }), 'TASK_STATE_WORKING', 'boot-b', false],
    ['a terminal task', op({ recoveryState: 'recovery_required' }), 'TASK_STATE_COMPLETED', 'boot-b', false],
    ['no operation row (M2 behaviour)', undefined, 'TASK_STATE_WORKING', 'boot-b', false],
  ])('R4 cancel guard: %s', (_label, operation, taskState, currentBoot, expected) => {
    expect(cancelGuardRefuses(operation, taskState, currentBoot)).toBe(expected)
  })
})

// A2A-M3B-20261111-R1 admission 0d4601bd (D3, D2.6, D13): the cancel kind of the port answer, projection and guard (pure logic).
describe('A2A M3b cancel propagation: port answer kind, projection, guard and defaults (pure logic)', () => {
  it('C3 `stopped` is a cancel-kind answer only: accepted for cancel, still unknown for dispatch and for a missing kind', () => {
    const raw = { status: 'stopped', receiptRef: digest }
    expect(parseInspectAnswer(raw, 'cancel')).toEqual({ status: 'stopped', receiptRef: digest })
    expect(parseInspectAnswer(raw, 'dispatch')).toBeUndefined()
    expect(parseInspectAnswer(raw)).toBeUndefined()
  })

  it('C3 a cancel-kind answer is still receipted and still one of the literals', () => {
    expect(parseInspectAnswer({ status: 'stopped' }, 'cancel')).toBeUndefined()
    expect(parseInspectAnswer({ status: 'stopped', receiptRef: 'sha256:nope' }, 'cancel')).toBeUndefined()
    expect(parseInspectAnswer({ status: 'canceled', receiptRef: digest }, 'cancel')).toBeUndefined()
    expect(parseInspectAnswer({ status: 'not_applied', receiptRef: digest }, 'cancel')?.status).toBe('not_applied')
    expect(parseInspectAnswer({ status: 'terminal', receiptRef: digest, terminal: { state: 'completed' } }, 'cancel')?.status).toBe('terminal')
  })

  it.each([
    ['cancel_pending + recovery_required', op({ state: 'cancel_pending', recoveryState: 'recovery_required' }), 'TASK_STATE_WORKING', true],
    ['cancel_pending + recovering (transient)', op({ state: 'cancel_pending', recoveryState: 'recovering', claimKind: 'cancel' }), 'TASK_STATE_WORKING', false],
    ['cancel_pending on a terminal task', op({ state: 'cancel_pending', recoveryState: 'recovery_required' }), 'TASK_STATE_COMPLETED', false],
    ['a resolved cancel', op({ state: 'resolved', recoveryState: null }), 'TASK_STATE_WORKING', false],
  ])('C11 projection: %s', (_label, operation, taskState, expected) => {
    expect(shouldProjectRecovery(operation, taskState)).toBe(expected)
  })

  it.each([
    ['a leftover cancel_pending row on a WORKING task', op({ state: 'cancel_pending', recoveryState: 'recovery_required' }), 'TASK_STATE_WORKING', 'boot-a', true],
    ['a leftover cancel_pending row on an INPUT_REQUIRED task', op({ state: 'cancel_pending', recoveryState: 'recovery_required' }), 'TASK_STATE_INPUT_REQUIRED', 'boot-a', true],
    ['a cancel_pending row with a live claim', op({ state: 'cancel_pending', recoveryState: 'recovering', claimKind: 'cancel' }), 'TASK_STATE_WORKING', 'boot-a', true],
    ['a cancel_pending row of a terminal task', op({ state: 'cancel_pending', recoveryState: 'recovery_required' }), 'TASK_STATE_COMPLETED', 'boot-a', false],
  ])('C13 the guard of a recovery instance without a port: %s', (_label, operation, taskState, currentBoot, expected) => {
    expect(cancelGuardRefuses(operation, taskState, currentBoot)).toBe(expected)
  })

  it('C1 a dispatch can be outstanding only for SUBMITTED and WORKING tasks (INPUT_REQUIRED and AUTH_REQUIRED keep the M2 synthetic cancel)', () => {
    expect(isDispatchOutstanding('TASK_STATE_SUBMITTED')).toBe(true)
    expect(isDispatchOutstanding('TASK_STATE_WORKING')).toBe(true)
    for (const state of ['TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED', 'TASK_STATE_COMPLETED', 'TASK_STATE_CANCELED']) {
      expect(isDispatchOutstanding(state)).toBe(false)
    }
  })

  it('C12 the shared defaults and the fixed cancel text', () => {
    expect(RECOVERY_DEFAULTS).toEqual({ minAgeMs: 60_000, claimTtlMs: 300_000, inspectTimeoutMs: 10_000 })
    expect(CANCELED_TEXT).toBe('Task was canceled')
  })
})

// A2A-CARRIER-FENCE-CODE-USER1-20261128-R1 step 2: the opt-in fence's configuration rules (DES 3.1); its behaviour is proven by
// a2a-v1-fence.integration.test.ts on real PostgreSQL.
describe('A2A carrier execution fence: options and wiring (pure logic)', () => {
  const pooled = () => ({ transaction: async () => undefined, $client: { totalCount: 0 } }) as unknown as DrizzleStoreDatabase
  const fence: A2AV1ExecutionFence = { exclusive: async () => { throw new Error('not used') } }
  const port = { inspect: () => undefined }
  const card = AgentCard.fromJSON({ name: 'fence-unit', defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'] })
  const executor = { async execute() {}, async cancelTask() {} }

  it('the execution lock class is a fixed positive int4 apart from the task-lock seed, and the key is prefixed', () => {
    expect(Number.isInteger(EXECUTION_LOCK_CLASS) && EXECUTION_LOCK_CLASS > 0 && EXECUTION_LOCK_CLASS <= 2 ** 31 - 1).toBe(true)
    expect(EXECUTION_LOCK_CLASS).not.toBe(TASK_LOCK_SEED)
    expect(executionLockKey('a2a:v1:abc:1')).toBe('a2a:v1:exec:a2a:v1:abc:1')
  })

  it('a fence needs a port, and lockTimeoutMs must be a positive integer', () => {
    expect(() => createA2AV1Recovery(pooled(), { fence })).toThrow(/port/u)
    expect(() => createA2AV1Recovery(pooled(), { fence: { ...fence, lockTimeoutMs: 0 }, port })).toThrow(/lockTimeoutMs/u)
    expect(() => createA2AV1Recovery(pooled(), { fence: { ...fence, lockTimeoutMs: 1.5 }, port })).toThrow(/lockTimeoutMs/u)
    expect(createA2AV1Recovery(pooled(), { fence, port }).fenced).toBe(true)
    expect(createA2AV1Recovery(pooled(), { port }).fenced).toBe(false)
  })

  it('a fenced store needs the hold-back; the handler refuses a fenced recovery whose store is not bound to the same fence', () => {
    const recovery = createA2AV1Recovery(pooled(), { fence, port })
    expect(() => createDrizzleA2AV1TaskStore(pooled(), { fence: recovery })).toThrow(/hold-back/u)
    const unbound = createDrizzleA2AV1TaskStore(pooled(), { cancelHoldBack: true })
    expect(() => createA2AV1Handler({ agentCard: card, executor, taskStore: unbound, recovery })).toThrow(/fence/u)
    const other = createDrizzleA2AV1TaskStore(pooled(), { cancelHoldBack: true, fence: createA2AV1Recovery(pooled(), { fence, port }) })
    expect(() => createA2AV1Handler({ agentCard: card, executor, taskStore: other, recovery })).toThrow(/fence/u)
    const bound = createDrizzleA2AV1TaskStore(pooled(), { cancelHoldBack: true, fence: recovery, fenceSession: fence })
    expect(() => createA2AV1Handler({ agentCard: card, executor, taskStore: bound, recovery })).not.toThrow()
  })

  it('a handle is one-shot and owned: an unknown handle, or any handle of an unfenced instance, releases nothing', async () => {
    const forged = { kind: 'a2a.v1.execution' } as unknown as A2AV1ExecutionHandle
    expect(await createA2AV1Recovery(pooled(), { fence, port }).releaseExecution(forged)).toBe(false)
    expect(await createA2AV1Recovery(pooled(), {}).releaseExecution(forged)).toBe(false)
  })
})
