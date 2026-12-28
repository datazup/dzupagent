import { describe, expect, it } from 'vitest'

import type { AdapterProviderId } from '../types.js'
import { CAPABILITY_RECEIPTS } from '../model-capability-catalog.js'
import { PROVIDER_CATALOG, type ProviderCatalogEntry } from '../provider-catalog/catalog.js'
import receiptsDocument from '../provider-catalog/capability-receipts.json' with { type: 'json' }
import {
  ProviderNotRunnableError,
  assertProviderCatalogEntry,
  assertProviderRunnable,
} from '../provider-catalog/runtime-validation.js'
import {
  ACP_PROVIDER_ENTRY,
  getProductProviders,
  getProviderCapabilities,
  getRunnableProviders,
  selectProviderForExecution,
} from '../provider-catalog/selectors.js'

// UD-MVP-12 / D17: only adapters with a citable qualification receipt are runnable.
const QUALIFIED: Partial<Record<AdapterProviderId, string>> = {
  codex: 'AAI-B002b1d',
  claude: 'AAI-B002b2/E001c2b3',
}

describe('provider catalog runnability (UD-MVP-12)', () => {
  it('marks only receipt-backed providers runnable', () => {
    for (const [id, entry] of Object.entries(PROVIDER_CATALOG) as Array<
      [AdapterProviderId, ProviderCatalogEntry]
    >) {
      const receipt = QUALIFIED[id]
      expect(entry.runnable, id).toBe(receipt !== undefined)
      expect(entry.qualificationReceiptId, id).toBe(receipt ?? null)
    }
    expect(getRunnableProviders().sort()).toEqual(['claude', 'codex'])
  })

  it('every runnable entry names a receipt id that exists in capability-receipts.json', () => {
    const documented = new Map(receiptsDocument.receipts.map((receipt) => [receipt.id, receipt]))
    for (const [id, entry] of Object.entries(PROVIDER_CATALOG) as Array<
      [AdapterProviderId, ProviderCatalogEntry]
    >) {
      if (!entry.runnable) continue
      const receipt = documented.get(entry.qualificationReceiptId ?? '')
      expect(receipt, id).toBeDefined()
      expect(receipt?.providerId, id).toBe(id)
      expect(receipt?.record, id).toMatch(/^workspace-docs:repos\/.+\.md#/)
    }
    expect(CAPABILITY_RECEIPTS.map((receipt) => receipt.id).sort()).toEqual(
      [...documented.keys()].sort(),
    )
  })

  it.each(['qwen', 'crush', 'goose', 'pi', 'opencode', 'cline'] as const)('keeps %s non-runnable', (id) => {
    expect(PROVIDER_CATALOG[id].runnable).toBe(false)
    expect(PROVIDER_CATALOG[id].qualificationReceiptId).toBeNull()
  })

  it('leaves productIntegrated untouched', () => {
    expect(getProductProviders()).toEqual(['claude', 'codex', 'gemini', 'qwen', 'crush', 'openrouter', 'openai'])
  })

  it.each(['qwen', 'crush', 'goose', 'pi', 'opencode', 'cline', 'acp'] as const)(
    'refuses %s for product execution with a typed error naming adapter and receipt',
    (id) => {
      let caught: unknown
      try {
        selectProviderForExecution(id)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(ProviderNotRunnableError)
      const error = caught as ProviderNotRunnableError
      expect(error.code).toBe('PROVIDER_NOT_RUNNABLE')
      expect(error.providerId).toBe(id)
      expect(error.message).toContain(id)
      expect(error.message).toContain('qualification receipt')
      expect(() => assertProviderRunnable(id)).toThrow(ProviderNotRunnableError)
    },
  )

  it('refuses an unknown provider for execution', () => {
    expect(() => selectProviderForExecution('not-a-provider')).toThrow(ProviderNotRunnableError)
  })

  it('has an unqualified, experimental ACP entry that no provider list sees and execution refuses', () => {
    expect(getProviderCapabilities('acp')).toBe(ACP_PROVIDER_ENTRY)
    expect(ACP_PROVIDER_ENTRY).toMatchObject({
      coordinates: { providerId: 'acp' },
      runnable: false,
      qualificationReceiptId: null,
      productIntegrated: false,
      httpAdapterRouting: false,
    })
    expect(() => assertProviderCatalogEntry(ACP_PROVIDER_ENTRY, 'acp')).not.toThrow()
    expect(PROVIDER_CATALOG).not.toHaveProperty('acp')
    expect(getRunnableProviders()).not.toContain('acp')
    expect(getProductProviders()).not.toContain('acp')
    expect(getProviderCapabilities('constructor')).toBeUndefined()
  })

  it('selects qualified providers for execution', () => {
    expect(selectProviderForExecution('codex')).toBe(PROVIDER_CATALOG.codex)
    expect(selectProviderForExecution('claude')).toBe(PROVIDER_CATALOG.claude)
  })

  it('flips to runnable once a qualification receipt id is present', () => {
    const catalog = {
      ...PROVIDER_CATALOG,
      qwen: { ...PROVIDER_CATALOG.qwen, runnable: true, qualificationReceiptId: 'QWEN-QUAL-1' },
    }
    expect(selectProviderForExecution('qwen', catalog)).toBe(catalog.qwen)
    expect(() => selectProviderForExecution('crush', catalog)).toThrow(ProviderNotRunnableError)
  })

  it('R12: a caller catalog that lacks the selected id refuses and never returns undefined', () => {
    const catalogs: Array<Record<string, (typeof PROVIDER_CATALOG)['qwen']>> = [{}, { qwen: PROVIDER_CATALOG.qwen }]
    for (const catalog of catalogs) {
      let caught: unknown
      let returned: unknown = 'not-called'
      try {
        returned = selectProviderForExecution('codex', catalog)
      } catch (error) {
        caught = error
      }
      expect(returned).toBe('not-called')
      expect(caught).toBeInstanceOf(ProviderNotRunnableError)
      expect(caught).toMatchObject({ code: 'PROVIDER_NOT_RUNNABLE', providerId: 'codex' })
    }
    // A prototype key is not an entry either.
    expect(() => selectProviderForExecution('constructor', {})).toThrow(ProviderNotRunnableError)
  })

  it('rejects runnable entries without a receipt and receipts on non-runnable entries', () => {
    const noReceipt = { ...structuredClone(PROVIDER_CATALOG.qwen), runnable: true }
    expect(() => assertProviderCatalogEntry(noReceipt, 'qwen')).toThrow(/qualificationReceiptId/)
    expect(() => assertProviderRunnable('qwen', noReceipt as ProviderCatalogEntry)).toThrow(
      ProviderNotRunnableError,
    )

    const strayReceipt = { ...structuredClone(PROVIDER_CATALOG.qwen), qualificationReceiptId: 'X' }
    expect(() => assertProviderCatalogEntry(strayReceipt, 'qwen')).toThrow(/qualificationReceiptId/)

    const missing: Record<string, unknown> = structuredClone(PROVIDER_CATALOG.claude)
    delete missing.runnable
    expect(() => assertProviderCatalogEntry(missing, 'claude')).toThrow(/runnable/)
  })
})
