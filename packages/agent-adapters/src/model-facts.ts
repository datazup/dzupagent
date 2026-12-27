/**
 * The portable record of one model on one agent and one connection:
 * `datazup/model-facts/v1`.
 *
 * Every value carries the listing it came from and the time that listing was
 * observed. A value no listing gives is `{ "value": "unknown" }`, never null,
 * zero or a missing key. The record says what a listing advertises; it never
 * says that an agent can run the model now.
 *
 * This module owns the shape, the checks every listing shares and the reading
 * of a saved `ProviderModelCatalog`. It starts no process and opens no socket.
 *
 * @module model-facts
 */

import { createHash } from "node:crypto";
import { createCatalog } from "./model-catalog-builders.js";
import type {
  DiscoverableProviderId,
  ProviderModelCatalog,
  ProviderModelCatalogCompleteness,
  ProviderModelCatalogSource,
} from "./model-discovery-types.js";

export const MODEL_FACTS_AGENTS = [
  "codex",
  "claude",
  "gemini",
  "qwen",
  "crush",
  "pi",
  "openrouter",
] as const;
export type ModelFactsAgent = (typeof MODEL_FACTS_AGENTS)[number];
export type ModelFactsConnection = "default" | "openrouter";

/** 4 MiB. A listing of exactly this size is read, one byte more is refused. */
export const MODEL_LISTING_MAX_BYTES = 4_194_304;

export type ListingRefusal =
  | "too_large"
  | "encoding"
  | "syntax"
  | "shape"
  | "provider"
  | "duplicate"
  | "fingerprint"
  | "time";

/** A malformed or oversized listing. Holds a reason, never listing content. */
export class ModelListingError extends Error {
  constructor(readonly reason: ListingRefusal) {
    super(reason);
    this.name = "ModelListingError";
  }
}

interface KnownFact<T> {
  value: T;
  source: string;
  observedAt: string;
  approximate?: true;
}
interface UnknownFact {
  value: "unknown";
}
type ModelFact<T> = KnownFact<T> | UnknownFact;

export interface ModelFacts {
  schema: "datazup/model-facts/v1";
  agent: ModelFactsAgent;
  connection: ModelFactsConnection;
  model: string;
  listed: ModelFact<boolean>;
  contextTokens: ModelFact<number>;
  maxInputTokens: ModelFact<number>;
  maxOutputTokens: ModelFact<number>;
  inputUsdPerMillion: ModelFact<string>;
  outputUsdPerMillion: ModelFact<string>;
  toolCalling: ModelFact<boolean>;
  structuredOutput: ModelFact<boolean>;
  efforts: ModelFact<readonly string[]>;
  backends: ModelFact<readonly string[]>;
  dataPolicy: UnknownFact;
}

/** A token count; `approximate` when the listing itself had rounded it. */
export interface TokenCount {
  tokens: number;
  approximate?: true;
}

/** What one listing says about one model. An absent value is unknown. */
export interface AdvertisedModel {
  contextTokens?: TokenCount | undefined;
  maxInputTokens?: TokenCount | undefined;
  maxOutputTokens?: TokenCount | undefined;
  inputUsdPerMillion?: string | undefined;
  outputUsdPerMillion?: string | undefined;
  toolCalling?: boolean | undefined;
  structuredOutput?: boolean | undefined;
  efforts?: readonly string[] | undefined;
}

/** The answer of the one listing a run read, with where and when it is from. */
export interface ListingAnswer {
  source: string;
  observedAt: string;
  /** Undefined when the model is absent from a list that does not claim to be complete. */
  listed: boolean | undefined;
  advertised?: AdvertisedModel | undefined;
}

export function buildModelFacts(input: {
  agent: ModelFactsAgent;
  connection: ModelFactsConnection;
  model: string;
  answer?: ListingAnswer | undefined;
}): ModelFacts {
  const { answer } = input;
  const advertised = answer?.listed === true ? answer.advertised : undefined;
  const fact = <T>(value: T | undefined): ModelFact<T> =>
    answer === undefined || value === undefined
      ? { value: "unknown" }
      : { value, source: answer.source, observedAt: answer.observedAt };
  const tokens = (count: TokenCount | undefined): ModelFact<number> => {
    const known = fact(count?.tokens);
    return count?.approximate && "source" in known
      ? { ...known, approximate: true }
      : known;
  };
  return {
    schema: "datazup/model-facts/v1",
    agent: input.agent,
    connection: input.connection,
    model: input.model,
    listed: fact(answer?.listed),
    contextTokens: tokens(advertised?.contextTokens),
    maxInputTokens: tokens(advertised?.maxInputTokens),
    maxOutputTokens: tokens(advertised?.maxOutputTokens),
    inputUsdPerMillion: fact(advertised?.inputUsdPerMillion),
    outputUsdPerMillion: fact(advertised?.outputUsdPerMillion),
    toolCalling: fact(advertised?.toolCalling),
    structuredOutput: fact(advertised?.structuredOutput),
    efforts: fact(advertised?.efforts),
    // No input of this version names a model's backends or its data policy.
    backends: { value: "unknown" },
    dataPolicy: { value: "unknown" },
  };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The exact form `YYYY-MM-DDTHH:mm:ss.sssZ` of a time that exists. */
export function isUtcInstant(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value)) {
    return false;
  }
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
}

export function isTokenCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** Size and encoding, checked before anything is parsed. */
export function decodeListing(bytes: Uint8Array): string {
  if (bytes.byteLength > MODEL_LISTING_MAX_BYTES) {
    throw new ModelListingError("too_large");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ModelListingError("encoding");
  }
}

export function parseJsonListing(bytes: Uint8Array): Record<string, unknown> {
  const text = decodeListing(bytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ModelListingError("syntax");
  }
  if (!isRecord(parsed)) throw new ModelListingError("shape");
  return parsed;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Keyed by the union types, so a new source or completeness does not compile
// until it is named here.
const CATALOG_SOURCES: Readonly<Record<ProviderModelCatalogSource, true>> = {
  "codex-app-server": true,
  "openai-models-api": true,
  "anthropic-models-api": true,
  "claude-cli": true,
  "gemini-cli-acp": true,
  "qwen-cli-acp": true,
  "crush-profile": true,
  "crush-underlying-provider": true,
};
/** Whether a catalog of this completeness claims to name every model. */
const NAMES_EVERY_MODEL: Readonly<
  Record<ProviderModelCatalogCompleteness, boolean>
> = {
  "account-catalog": true,
  "runtime-catalog": true,
  "aliases-only": false,
  "provider-default": false,
};

/** Reads one model from a saved `ProviderModelCatalog`. */
export function readCatalogListing(
  bytes: Uint8Array,
  agent: DiscoverableProviderId,
  model: string,
): ListingAnswer {
  const raw = parseJsonListing(bytes);
  const { catalog, ids } = checkedCatalog(raw, agent);
  const provenance = {
    source: `${catalog.source}@${catalog.fingerprint}`,
    observedAt: catalog.discoveredAt,
  };
  // Exact, byte for byte: the code that binds a run compares the same way.
  if (!ids.includes(model)) {
    return {
      ...provenance,
      listed: NAMES_EVERY_MODEL[catalog.completeness] ? false : undefined,
    };
  }
  const entry = catalog.models.find(({ id }) => id === model);
  const count = (value: number | undefined): TokenCount | undefined =>
    value === undefined ? undefined : { tokens: value };
  return {
    ...provenance,
    listed: true,
    advertised: {
      // Only this source fills the field from a value named a largest input.
      // The ACP sources write a context limit into it, and the saved catalog
      // does not show which of the two it was.
      maxInputTokens:
        catalog.source === "anthropic-models-api"
          ? count(entry?.maxInputTokens)
          : undefined,
      maxOutputTokens: count(entry?.maxOutputTokens),
      efforts: entry?.supportedReasoningEfforts,
    },
  };
}

function checkedCatalog(
  raw: Record<string, unknown>,
  agent: DiscoverableProviderId,
): { catalog: ProviderModelCatalog; ids: string[] } {
  const { source, completeness, discoveredAt, models } = raw;
  if (raw["schemaVersion"] !== "dzupagent/provider-model-catalog/v1") {
    throw new ModelListingError("shape");
  }
  if (raw["providerId"] !== agent) throw new ModelListingError("provider");
  if (
    !isKeyOf(CATALOG_SOURCES, source) ||
    !isKeyOf(NAMES_EVERY_MODEL, completeness) ||
    !Array.isArray(models) ||
    !models.every(isRecord)
  ) {
    throw new ModelListingError("shape");
  }
  if (!isUtcInstant(discoveredAt)) throw new ModelListingError("time");
  if (models.some((entry) => entry["providerId"] !== agent)) {
    throw new ModelListingError("provider");
  }
  const claimed = raw as unknown as ProviderModelCatalog;
  let catalog: ProviderModelCatalog;
  try {
    // The builder that writes catalogs also checks this one: same model
    // rules, same identity, same fingerprint.
    catalog = createCatalog({
      providerId: agent,
      source,
      completeness,
      authenticated: null,
      ...(raw["installationId"] !== undefined || raw["backendId"] !== undefined
        ? {
            sourceEvidence: {
              installationId: claimed.installationId as string,
              backendId: claimed.backendId as string,
              sourceRevision: claimed.sourceRevision,
            },
          }
        : {}),
      models: claimed.models,
      providerDefaultExecution: claimed.providerDefaultExecution,
      warnings: [],
      now: () => new Date(discoveredAt),
    });
  } catch {
    throw new ModelListingError(
      repeatsAnId(models) ? "duplicate" : "shape",
    );
  }
  if (catalog.fingerprint !== raw["fingerprint"]) {
    throw new ModelListingError("fingerprint");
  }
  return { catalog, ids: claimed.models.map(({ id }) => id) };
}

/** The builder folds case when it looks for a second row of the same model. */
function repeatsAnId(models: readonly Record<string, unknown>[]): boolean {
  const ids = models.map(({ id }) =>
    typeof id === "string" ? id.trim().toLowerCase() : id,
  );
  return new Set(ids).size < ids.length;
}

function isKeyOf<T extends object>(table: T, key: unknown): key is keyof T {
  return typeof key === "string" && Object.hasOwn(table, key);
}
