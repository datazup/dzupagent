/**
 * Store factory — creates a LangGraph BaseStore from configuration.
 *
 * Supports:
 * - `postgres`: PostgresStore via @langchain/langgraph-checkpoint-postgres,
 *   optionally with opt-in record expiry (`ttlMs`, `ttlSweepIntervalMs`)
 * - `memory`: InMemoryBaseStore for development and testing (no database required),
 *   optionally bounded by `maxRecords` / `ttlMs`
 *
 * `@langchain/langgraph-checkpoint-postgres` is an optional peer dependency:
 * it is loaded lazily on the `postgres` branch only, so memory-only consumers
 * can import this module without it installed.
 */
import type * as PostgresStoreModule from '@langchain/langgraph-checkpoint-postgres/store'
import type { BaseStore } from '@langchain/langgraph'
import type { EmbeddingsInterface } from '@langchain/core/embeddings'
import {
  attachMemoryStoreCapabilities,
  DEFAULT_MEMORY_STORE_CAPABILITIES,
  type MemoryStoreCapabilities,
} from './store-capabilities.js'

/**
 * Embedding index configuration for semantic search.
 *
 * When provided, the store will compute embeddings for specified fields
 * and enable vector similarity search via `store.search({ query })`.
 */
export interface StoreIndexConfig {
  /** Embedding model instance (e.g., OpenAIEmbeddings, VoyageEmbeddings) */
  embeddings: EmbeddingsInterface
  /** Embedding vector dimensions (must match the model output) */
  dims: number
  /** Fields in the stored value to embed (default: ["text"]) */
  fields?: string[] | undefined
}

export interface StoreConfig {
  type: 'postgres' | 'memory'
  connectionString?: string | undefined
  /** Optional embedding index config for semantic search */
  index?: StoreIndexConfig | undefined
  /** Explicit capability overrides for the returned store */
  capabilities?: Partial<MemoryStoreCapabilities> | undefined
  /**
   * In-memory store only: maximum number of records across all namespaces.
   * When a `put` exceeds it, the least-recently-written records are deleted.
   * Postgres rejects this option rather than ignoring it.
   */
  maxRecords?: number | undefined
  /**
   * Opt-in record expiry: a record expires this many milliseconds after its
   * last write. Expired records are never returned and are physically deleted.
   * Unset (the default) means records never expire.
   *
   * - `memory`: any positive finite number; expired records are deleted on the
   *   next read or write.
   * - `postgres`: at least 60000 (one minute, the library's unit). Passed to
   *   `PostgresStore` as `ttl: { defaultTtl: ttlMs / 60000, refreshOnRead: false,
   *   sweepIntervalMinutes }`, so reads never extend a record's life. Reads and
   *   searches skip expired rows; a background sweeper deletes them every
   *   `ttlSweepIntervalMs` (default 60 minutes). `closeMemoryStore` stops the
   *   sweeper (it calls the store's `stop()`). No migration of our own: the
   *   library's `setup()` migrations already create `store.expires_at`.
   *
   * Existing Postgres data: a row that is not rewritten while this option is
   * on, and whose `expires_at` is `NULL`, is kept. Rows written by this factory
   * before `ttlMs` was supported have `expires_at = NULL`. Rewriting an existing
   * key while the option is on gives it an expiry, like any new row. The sweeper
   * is schema-wide: it deletes every expired row in the store's schema,
   * including rows another TTL-configured client wrote, so the guarantee holds
   * for the whole schema only when no other client writes TTL rows to it.
   */
  ttlMs?: number | undefined
  /**
   * Postgres store only, and only together with `ttlMs`: milliseconds between
   * runs of the expired-row sweeper. At least 60000 (one minute) and at most
   * 2147483647 (the Node.js timer maximum). Default: 60 minutes, the library's
   * default. The memory store rejects it.
   */
  ttlSweepIntervalMs?: number | undefined
}

/**
 * Query options for InMemoryBaseStore.search().
 * Provides filter, text query, and pagination support.
 */
export interface StoreQueryOptions {
  /** Metadata field equality filters (AND semantics) */
  filter?: Record<string, unknown> | undefined
  /** Case-insensitive substring match against `text` or `content` fields */
  query?: string | undefined
  /** Maximum number of results to return */
  limit?: number | undefined
  /** Number of results to skip before returning */
  offset?: number | undefined
}

/**
 * Capabilities exposed by the in-memory store.
 */
export const IN_MEMORY_STORE_CAPABILITIES: MemoryStoreCapabilities = {
  ...DEFAULT_MEMORY_STORE_CAPABILITIES,
}

interface InMemoryEntry {
  value: Record<string, unknown>
  createdAt: Date
  updatedAt: Date
}

interface InMemoryGrowthLimits {
  maxRecords?: number | undefined
  ttlMs?: number | undefined
}

/** The Postgres library counts TTLs in minutes; anything shorter is refused. */
const POSTGRES_MIN_TTL_MS = 60_000
/** Library default sweep interval (60 minutes), passed explicitly so the sweeper starts. */
const POSTGRES_DEFAULT_SWEEP_INTERVAL_MS = 60 * 60_000
/** Node.js timer maximum; above it `setInterval` fires after 1 ms. */
const MAX_TIMER_MS = 2_147_483_647

function validateGrowthLimits(config: StoreConfig): void {
  const { maxRecords, ttlMs, ttlSweepIntervalMs } = config
  if (maxRecords === undefined && ttlMs === undefined && ttlSweepIntervalMs === undefined) return
  if (ttlSweepIntervalMs !== undefined && config.type !== 'postgres') {
    throw new Error('ttlSweepIntervalMs is supported only by the postgres store')
  }
  if (ttlSweepIntervalMs !== undefined && ttlMs === undefined) {
    throw new Error('ttlSweepIntervalMs requires ttlMs')
  }
  if (config.type !== 'memory') {
    if (config.type !== 'postgres' || maxRecords !== undefined) {
      throw new Error('maxRecords/ttlMs are supported only by the in-memory store')
    }
    if (ttlMs !== undefined && !(Number.isFinite(ttlMs) && ttlMs >= POSTGRES_MIN_TTL_MS)) {
      throw new Error(
        `ttlMs must be a finite number of at least ${POSTGRES_MIN_TTL_MS} ms (one minute) for the postgres store, got ${String(ttlMs)}`,
      )
    }
    if (
      ttlSweepIntervalMs !== undefined &&
      !(
        Number.isFinite(ttlSweepIntervalMs) &&
        ttlSweepIntervalMs >= POSTGRES_MIN_TTL_MS &&
        ttlSweepIntervalMs <= MAX_TIMER_MS
      )
    ) {
      throw new Error(
        `ttlSweepIntervalMs must be a finite number of at least ${POSTGRES_MIN_TTL_MS} ms (one minute) and at most ${MAX_TIMER_MS} ms for the postgres store, got ${String(ttlSweepIntervalMs)}`,
      )
    }
    return
  }
  if (maxRecords !== undefined && !(Number.isInteger(maxRecords) && maxRecords > 0)) {
    throw new Error(`maxRecords must be a positive integer, got ${String(maxRecords)}`)
  }
  if (ttlMs !== undefined && !(Number.isFinite(ttlMs) && ttlMs > 0)) {
    throw new Error(`ttlMs must be a positive finite number, got ${String(ttlMs)}`)
  }
}

/**
 * Minimal in-memory BaseStore for dev/test.
 * Implements the LangGraph BaseStore interface without any database.
 */
class InMemoryBaseStore {
  /**
   * Buckets keyed by `JSON.stringify(namespace)` — an injective encoding, so
   * `['a.b','c']` and `['a','b','c']` never share a bucket. The original
   * segment array is kept with the bucket and is never re-split from the key.
   */
  private data = new Map<string, {
    namespace: string[]
    entries: Map<string, InMemoryEntry>
  }>()
  /**
   * Every live record in write order (oldest first), keyed by
   * `JSON.stringify([nsKey, key])`. A rewrite moves the record to the end, so
   * the front is always the least-recently-written — the eviction and expiry
   * candidate.
   */
  private writeOrder = new Map<string, { nsKey: string; key: string; entry: InMemoryEntry }>()
  readonly capabilities = { ...DEFAULT_MEMORY_STORE_CAPABILITIES }
  readonly searchParity = 'limited' as const

  constructor(private readonly limits: InMemoryGrowthLimits = {}) {}

  /** Number of records physically held. */
  get size(): number {
    return this.writeOrder.size
  }

  async setup(): Promise<void> { /* no-op */ }

  async get(namespace: string[], key: string): Promise<InMemoryEntry | undefined> {
    this.sweepExpired()
    return this.data.get(JSON.stringify(namespace))?.entries.get(key)
  }

  async put(namespace: string[], key: string, value: Record<string, unknown>): Promise<void> {
    this.sweepExpired()
    const nsKey = JSON.stringify(namespace)
    let bucket = this.data.get(nsKey)
    if (!bucket) {
      bucket = { namespace: [...namespace], entries: new Map() }
      this.data.set(nsKey, bucket)
    }
    const now = new Date()
    const entry = { value, createdAt: bucket.entries.get(key)?.createdAt ?? now, updatedAt: now }
    bucket.entries.set(key, entry)

    const orderKey = JSON.stringify([nsKey, key])
    this.writeOrder.delete(orderKey)
    this.writeOrder.set(orderKey, { nsKey, key, entry })

    const { maxRecords } = this.limits
    if (maxRecords !== undefined) {
      for (const [oldest, record] of this.writeOrder) {
        if (this.writeOrder.size <= maxRecords) break
        this.remove(oldest, record.nsKey, record.key)
      }
    }
  }

  async delete(namespace: string[], key: string): Promise<void> {
    const nsKey = JSON.stringify(namespace)
    this.remove(JSON.stringify([nsKey, key]), nsKey, key)
  }

  /** Physically delete expired records. Write order is expiry order, so stop at the first live one. */
  private sweepExpired(): void {
    const { ttlMs } = this.limits
    if (ttlMs === undefined) return
    const cutoff = Date.now() - ttlMs
    for (const [orderKey, record] of this.writeOrder) {
      if (record.entry.updatedAt.getTime() > cutoff) break
      this.remove(orderKey, record.nsKey, record.key)
    }
  }

  private remove(orderKey: string, nsKey: string, key: string): void {
    this.writeOrder.delete(orderKey)
    const bucket = this.data.get(nsKey)
    if (!bucket) return
    bucket.entries.delete(key)
    if (bucket.entries.size === 0) this.data.delete(nsKey)
  }

  async search(
    namespacePrefix: string[],
    options?: StoreQueryOptions,
  ): Promise<Array<{ namespace: string[]; key: string; value: Record<string, unknown> }>> {
    this.sweepExpired()
    let results: Array<{ namespace: string[]; key: string; value: Record<string, unknown> }> = []

    for (const { namespace, entries } of this.data.values()) {
      // Segment-wise prefix match: `['t1']` must not match `['t10', ...]`.
      if (
        namespacePrefix.length <= namespace.length &&
        namespacePrefix.every((segment, i) => namespace[i] === segment)
      ) {
        for (const [key, entry] of entries) {
          results.push({ namespace: [...namespace], key, value: entry.value })
        }
      }
    }

    // Apply metadata field equality filters (AND semantics)
    if (options?.filter) {
      const filterEntries = Object.entries(options.filter)
      results = results.filter(r =>
        filterEntries.every(([field, expected]) => r.value[field] === expected),
      )
    }

    // Apply case-insensitive substring text query against `text` or `content` fields
    if (options?.query) {
      const q = options.query.toLowerCase()
      results = results.filter(r => {
        const text = r.value['text']
        const content = r.value['content']
        if (typeof text === 'string' && text.toLowerCase().includes(q)) return true
        if (typeof content === 'string' && content.toLowerCase().includes(q)) return true
        return false
      })
    }

    // Apply pagination
    if (options?.offset) {
      results = results.slice(options.offset)
    }
    if (options?.limit !== undefined) {
      results = results.slice(0, options.limit)
    }

    return results
  }

  /** Clear all data (for test teardown) */
  clear(): void {
    this.data.clear()
    this.writeOrder.clear()
  }
}

const POSTGRES_STORE_PACKAGE = '@langchain/langgraph-checkpoint-postgres'

/**
 * Load the Postgres store only when the postgres branch runs, so importing
 * `@dzupagent/memory` never evaluates the Postgres store (or its `pg` driver)
 * for memory-only consumers.
 */
async function loadPostgresStore(): Promise<typeof PostgresStoreModule.PostgresStore> {
  try {
    const mod = (await import(
      '@langchain/langgraph-checkpoint-postgres/store'
    )) as typeof PostgresStoreModule
    return mod.PostgresStore
  } catch (cause) {
    throw new Error(
      `postgres store requires the optional package "${POSTGRES_STORE_PACKAGE}"; install it to use type "postgres"`,
      { cause },
    )
  }
}

/**
 * Create and initialize a LangGraph store.
 *
 * For postgres: requires `connectionString`. Calls `setup()` to ensure tables exist.
 * The optional `@langchain/langgraph-checkpoint-postgres` package is loaded lazily
 * on this branch only.
 * For memory: returns an InMemoryBaseStore (no database required); works without
 * the Postgres package installed.
 */
export async function createStore(config: StoreConfig): Promise<BaseStore> {
  validateGrowthLimits(config)

  if (config.type === 'postgres') {
    if (!config.connectionString) {
      throw new Error('connectionString required for postgres store')
    }
    const indexConfig = config.index
      ? {
          dims: config.index.dims,
          embed: config.index.embeddings,
          fields: config.index.fields ?? ['text'],
        }
      : undefined
    const ttlConfig =
      config.ttlMs !== undefined
        ? {
            defaultTtl: config.ttlMs / 60_000,
            refreshOnRead: false,
            sweepIntervalMinutes:
              (config.ttlSweepIntervalMs ?? POSTGRES_DEFAULT_SWEEP_INTERVAL_MS) / 60_000,
          }
        : undefined
    // Without `ttlMs` this is exactly the pre-TTL call: `{ index }` or `undefined`.
    const options =
      indexConfig || ttlConfig
        ? {
            ...(indexConfig ? { index: indexConfig } : {}),
            ...(ttlConfig ? { ttl: ttlConfig } : {}),
          }
        : undefined
    const PostgresStore = await loadPostgresStore()
    const store = PostgresStore.fromConnString(config.connectionString, options)
    await store.setup()
    return attachMemoryStoreCapabilities(store as BaseStore, config.capabilities)
  }

  if (config.type === 'memory') {
    const store = new InMemoryBaseStore({ maxRecords: config.maxRecords, ttlMs: config.ttlMs })
    await store.setup()
    return attachMemoryStoreCapabilities(store as unknown as BaseStore, config.capabilities)
  }

  throw new Error(`Unknown store type: ${String(config.type)}`)
}

// Store shutdown lives in `store-lifecycle.ts` so that `MemoryService` can
// import it without dragging the Postgres driver into every consumer bundle.
export { closeMemoryStore } from './store-lifecycle.js'
