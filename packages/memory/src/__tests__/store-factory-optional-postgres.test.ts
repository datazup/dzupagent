/**
 * DZ-MEMORY-CHECKPOINT-DEP-20261128-R1 — `@langchain/langgraph-checkpoint-postgres`
 * is an optional peer of `@dzupagent/memory`, loaded lazily on the `postgres`
 * branch of `createStore` only.
 *
 * Simulates the optional package being absent: any attempt to load it throws.
 * Module evaluation of store-factory.ts must not trigger it.
 */
import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ loads: 0 }))

vi.mock('@langchain/langgraph-checkpoint-postgres/store', () => {
  state.loads += 1
  throw new Error("Cannot find package '@langchain/langgraph-checkpoint-postgres'")
})

import { createStore } from '../store-factory.js'

describe('createStore without the optional Postgres store package', () => {
  it('does not load the Postgres store when the module is imported', () => {
    expect(state.loads).toBe(0)
  })

  it('returns a working in-memory store for type "memory" with the package absent', async () => {
    const store = await createStore({ type: 'memory' })
    await store.put(['ns'], 'k', { text: 'hello' })
    const item = await store.get(['ns'], 'k')
    expect(item?.value).toStrictEqual({ text: 'hello' })
    expect(state.loads).toBe(0)
  })

  it('rejects type "postgres" with an actionable error naming the package', async () => {
    await expect(
      createStore({
        type: 'postgres',
        connectionString: 'mock-connection-not-a-database',
      }),
    ).rejects.toThrow(/@langchain\/langgraph-checkpoint-postgres/)
  })

  it('still validates the postgres connection string before loading the package', async () => {
    const before = state.loads
    await expect(createStore({ type: 'postgres' })).rejects.toThrow(
      'connectionString required for postgres store',
    )
    expect(state.loads).toBe(before)
  })
})
