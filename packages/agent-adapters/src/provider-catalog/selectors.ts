import type { AdapterMonitorStatus, AdapterProviderId } from '../types.js'
import { PROVIDER_CATALOG, sdkHost, type ProviderCatalogEntry } from './catalog.js'
import { ProviderNotRunnableError, assertProviderRunnable } from './runtime-validation.js'

/**
 * ACP client entry: experimental and unqualified (no receipt, so never runnable). It is kept
 * out of PROVIDER_CATALOG so the product, HTTP and run-time provider lists never see it;
 * `getProviderCapabilities('acp')` is the one lookup that returns it. The agent behind the
 * `acp` transport is data (an instance record), not a catalog entry.
 */
export const ACP_PROVIDER_ENTRY: ProviderCatalogEntry = sdkHost(
  'acp', 'ACP client (@agentclientprotocol/sdk)', 'agentclientprotocol/agent-client-protocol',
  {
    supportsResume: false, supportsFork: false, supportsToolCalls: true, emitsToolCalls: true,
    executesToolLoop: true, supportsStreaming: true, supportsCostUsage: false,
    nativeToolControls: { mode: false, allowlist: false, blocklist: false },
  },
  { mode: 'none', allowlist: 'none', blocklist: 'none' }, 'none',
)

export const HTTP_ROUTABLE_PROVIDER_IDS = Object.freeze(
  (Object.entries(PROVIDER_CATALOG) as Array<[AdapterProviderId, ProviderCatalogEntry]>)
    .filter(([, caps]) => caps.httpAdapterRouting)
    .map(([id]) => id),
) as readonly AdapterProviderId[]

/** Returns provider IDs where monitor introspection is supported (tier !== 'none'). */
export function getMonitorableProviders(): AdapterProviderId[] {
  return Object.entries(PROVIDER_CATALOG)
    .filter(([, caps]) => caps.monitorIntrospection !== 'none')
    .map(([id]) => id as AdapterProviderId)
}

/** Returns provider IDs registered in the Codev product (productIntegrated === true). */
export function getProductProviders(): AdapterProviderId[] {
  return Object.entries(PROVIDER_CATALOG)
    .filter(([, caps]) => caps.productIntegrated)
    .map(([id]) => id as AdapterProviderId)
}

/** Returns provider IDs qualified for product execution (runnable === true, D17). */
export function getRunnableProviders(): AdapterProviderId[] {
  return Object.entries(PROVIDER_CATALOG)
    .filter(([, caps]) => caps.runnable)
    .map(([id]) => id as AdapterProviderId)
}

/**
 * Selects a provider for product execution, refusing unknown or non-runnable
 * providers with ProviderNotRunnableError. `catalog` defaults to the canonical
 * catalog and exists so a receipt-bearing entry can be supplied explicitly.
 */
export function selectProviderForExecution(
  id: string,
  catalog: Readonly<Record<string, ProviderCatalogEntry>> = PROVIDER_CATALOG,
): ProviderCatalogEntry {
  const entry = Object.hasOwn(catalog, id) ? catalog[id] : undefined
  // The validator's default argument would substitute the canonical entry for an undefined one: a caller's own
  // catalog that lacks the id must refuse here, not pass on the canonical entry and return undefined.
  if (entry === undefined) throw new ProviderNotRunnableError(id)
  assertProviderRunnable(id, entry)
  return entry
}

/** Returns capabilities for a given provider ID, or undefined if unknown. */
export function getProviderCapabilities(id: string): ProviderCatalogEntry | undefined {
  if (id === 'acp') return ACP_PROVIDER_ENTRY
  return Object.hasOwn(PROVIDER_CATALOG, id)
    ? PROVIDER_CATALOG[id as keyof typeof PROVIDER_CATALOG]
    : undefined
}

/** Returns the default idle monitor status implied by provider catalog metadata. */
export function getDefaultMonitorStatus(providerId: AdapterProviderId): AdapterMonitorStatus {
  const tier = getProviderCapabilities(providerId)?.monitorIntrospection ?? 'none'
  if (tier === 'none') {
    return {
      state: 'unsupported',
      supported: false,
      monitorIntrospection: tier,
    }
  }
  return {
    state: 'not_configured',
    supported: true,
    monitorIntrospection: tier,
  }
}
