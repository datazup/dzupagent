import { describe, expect, it } from "vitest";
import { acpModelEntry, createCatalog } from "../model-catalog-builders.js";
import type {
  ProviderModelCatalog,
  ProviderModelCatalogCompleteness,
} from "../model-discovery-types.js";
import {
  buildModelFacts,
  isUtcInstant,
  type ListingAnswer,
  MODEL_LISTING_MAX_BYTES,
  ModelListingError,
  readCatalogListing,
} from "../model-facts.js";

const UNKNOWN = { value: "unknown" };
const KEYS = [
  "schema",
  "agent",
  "connection",
  "model",
  "listed",
  "contextTokens",
  "maxInputTokens",
  "maxOutputTokens",
  "inputUsdPerMillion",
  "outputUsdPerMillion",
  "toolCalling",
  "structuredOutput",
  "efforts",
  "backends",
  "dataPolicy",
];
const FACT_KEYS = KEYS.slice(5);
const OBSERVED_AT = "2026-12-19T07:08:09.010Z";

const encode = (value: unknown): Uint8Array =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8");

function reasonOf(read: () => unknown): string {
  try {
    read();
  } catch (error) {
    if (error instanceof ModelListingError) return error.reason;
    throw error;
  }
  return "accepted";
}

function claudeCatalog(
  overrides: Partial<Parameters<typeof createCatalog>[0]> = {},
): ProviderModelCatalog {
  return createCatalog({
    providerId: "claude",
    source: "anthropic-models-api",
    completeness: "account-catalog",
    authenticated: true,
    models: [
      {
        providerId: "claude",
        id: "made-up-large",
        displayName: "Made-up Large",
        maxInputTokens: 180_000,
        maxOutputTokens: 32_000,
        supportedReasoningEfforts: ["low", "high", "medium"],
      },
      { providerId: "claude", id: "made-up-bare", displayName: "Bare" },
    ],
    warnings: [],
    now: () => new Date(OBSERVED_AT),
    ...overrides,
  });
}

/** Every advertised value known, so that a missing rule shows. */
const FULL_ANSWER: ListingAnswer = {
  source: "made-up@sha256:00",
  observedAt: OBSERVED_AT,
  listed: true,
  advertised: {
    contextTokens: { tokens: 131_100, approximate: true },
    maxInputTokens: { tokens: 7 },
    maxOutputTokens: { tokens: 8 },
    inputUsdPerMillion: "3",
    outputUsdPerMillion: "0",
    toolCalling: false,
    structuredOutput: true,
    efforts: ["low"],
  },
};
const facts = (answer?: ListingAnswer) =>
  buildModelFacts({
    agent: "claude",
    connection: "default",
    model: "made-up-large",
    answer,
  });

describe("model facts shape", () => {
  it("has the 15 keys in order, whatever is known", () => {
    expect(Object.keys(facts())).toEqual(KEYS);
    expect(Object.keys(facts(FULL_ANSWER))).toEqual(KEYS);
    expect(facts(FULL_ANSWER)).toMatchObject({
      schema: "datazup/model-facts/v1",
      agent: "claude",
      connection: "default",
      model: "made-up-large",
    });
  });

  it("writes a known value with its source and time, and approximate only where it is rounded", () => {
    const known = (value: unknown) => ({
      value,
      source: "made-up@sha256:00",
      observedAt: OBSERVED_AT,
    });
    expect(facts(FULL_ANSWER)).toStrictEqual({
      schema: "datazup/model-facts/v1",
      agent: "claude",
      connection: "default",
      model: "made-up-large",
      listed: known(true),
      contextTokens: { ...known(131_100), approximate: true },
      maxInputTokens: known(7),
      maxOutputTokens: known(8),
      inputUsdPerMillion: known("3"),
      outputUsdPerMillion: known("0"),
      toolCalling: known(false),
      structuredOutput: known(true),
      efforts: known(["low"]),
      backends: UNKNOWN,
      dataPolicy: UNKNOWN,
    });
  });

  it.each([
    ["no listing", undefined],
    ["an answer that leaves listed open", { ...FULL_ANSWER, listed: undefined }],
  ])("gives exactly the unknown form for listed and all facts with %s", (_name, answer) => {
    const record: Record<string, unknown> = { ...facts(answer) };
    for (const key of ["listed", ...FACT_KEYS]) {
      expect(record[key], key).toStrictEqual(UNKNOWN);
    }
  });

  it("keeps all ten facts unknown when the model is not in the listing", () => {
    const record: Record<string, unknown> = {
      ...facts({ ...FULL_ANSWER, listed: false }),
    };
    expect(record["listed"]).toMatchObject({ value: false });
    for (const key of FACT_KEYS) expect(record[key], key).toStrictEqual(UNKNOWN);
  });
});

describe("saved catalog", () => {
  const read = (catalog: unknown, model = "made-up-large") =>
    readCatalogListing(encode(catalog), "claude", model);

  it("carries the catalog's own source, fingerprint and time", () => {
    const catalog = claudeCatalog();
    expect(read(catalog)).toEqual({
      source: `anthropic-models-api@${catalog.fingerprint}`,
      observedAt: OBSERVED_AT,
      listed: true,
      advertised: {
        maxInputTokens: { tokens: 180_000 },
        maxOutputTokens: { tokens: 32_000 },
        efforts: ["low", "high", "medium"],
      },
    });
  });

  it("leaves a field the entry does not have open", () => {
    const record = facts(read(claudeCatalog(), "made-up-bare"));
    expect(record.listed).toMatchObject({ value: true });
    expect(record.maxInputTokens).toStrictEqual(UNKNOWN);
    expect(record.maxOutputTokens).toStrictEqual(UNKNOWN);
    expect(record.efforts).toStrictEqual(UNKNOWN);
  });

  it.each(["contextLimit", "maxInputTokens"])(
    "does not call the ACP field %s a largest input or a context size",
    (field) => {
      const catalog = createCatalog({
        providerId: "gemini",
        source: "gemini-cli-acp",
        completeness: "runtime-catalog",
        authenticated: null,
        models: [
          acpModelEntry(
            "gemini",
            { modelId: "made-up-pro", name: "Pro", _meta: { [field]: 180_000 } },
            0,
          ),
        ],
        warnings: [],
      });
      expect(catalog.models[0]?.maxInputTokens).toBe(180_000);
      const record = facts(
        readCatalogListing(encode(catalog), "gemini", "made-up-pro"),
      );
      expect(record.listed).toMatchObject({ value: true });
      expect(record.maxInputTokens).toStrictEqual(UNKNOWN);
      expect(record.contextTokens).toStrictEqual(UNKNOWN);
    },
  );

  it("knows the largest input from the Anthropic list, and never a context size", () => {
    const record = facts(read(claudeCatalog()));
    expect(record.maxInputTokens).toMatchObject({ value: 180_000 });
    expect(record.contextTokens).toStrictEqual(UNKNOWN);
  });

  it.each<[ProviderModelCatalogCompleteness, boolean | undefined]>([
    ["account-catalog", false],
    ["runtime-catalog", false],
    ["aliases-only", undefined],
    ["provider-default", undefined],
  ])("answers a missing model from a %s catalog with %s", (completeness, listed) => {
    const catalog = claudeCatalog({
      completeness,
      ...(completeness === "provider-default"
        ? { providerDefaultExecution: { qualifiedVersion: "1.0.0" } }
        : {}),
    });
    expect(read(catalog, "made-up-other").listed).toBe(listed);
    expect(read(catalog).listed).toBe(true);
  });

  it("does not fold case", () => {
    expect(read(claudeCatalog(), "Made-Up-Large").listed).toBe(false);
  });

  it("accepts the empty provider-default catalog of Crush, and no other empty one", () => {
    const catalog = createCatalog({
      providerId: "crush",
      source: "crush-profile",
      completeness: "provider-default",
      authenticated: null,
      models: [],
      providerDefaultExecution: { qualifiedVersion: "0.9.0" },
      warnings: [],
    });
    expect(
      readCatalogListing(encode(catalog), "crush", "made-up-large").listed,
    ).toBeUndefined();
    expect(reasonOf(() => read({ ...claudeCatalog(), models: [] }))).toBe("shape");
  });

  it("accepts a catalog that names the installation it came from", () => {
    const catalog = claudeCatalog({
      sourceEvidence: {
        installationId: "install-1",
        backendId: "backend-1",
        sourceRevision: "2.0.0",
      },
    });
    expect(read(catalog).source).toBe(
      `anthropic-models-api@${catalog.fingerprint}`,
    );
  });

  it.each<[string, (catalog: ProviderModelCatalog) => unknown, string]>([
    ["bad JSON", (c) => JSON.stringify(c).slice(1), "syntax"],
    ["a list instead of an object", () => [], "shape"],
    ["null instead of an object", () => null, "shape"],
    ["another schema", (c) => ({ ...c, schemaVersion: "v2" }), "shape"],
    ["another provider", (c) => ({ ...c, providerId: "codex" }), "provider"],
    [
      "a model of another provider",
      (c) => ({ ...c, models: [{ ...c.models[0], providerId: "codex" }] }),
      "provider",
    ],
    ["an unknown source", (c) => ({ ...c, source: "toString" }), "shape"],
    ["an unknown completeness", (c) => ({ ...c, completeness: "all" }), "shape"],
    ["models that are no list", (c) => ({ ...c, models: {} }), "shape"],
    ["a model that is no object", (c) => ({ ...c, models: [null] }), "shape"],
    [
      "a negative count",
      (c) => ({ ...c, models: [{ ...c.models[0], maxOutputTokens: -1 }] }),
      "shape",
    ],
    [
      "two different rows of one model",
      (c) => ({
        ...c,
        models: [c.models[0], { ...c.models[0], displayName: "Other" }],
      }),
      "duplicate",
    ],
    [
      "a time without milliseconds",
      (c) => ({ ...c, discoveredAt: "2026-12-19T07:08:09Z" }),
      "time",
    ],
    [
      "a changed value under the old fingerprint",
      (c) => ({ ...c, models: [{ ...c.models[0], maxOutputTokens: 1 }] }),
      "fingerprint",
    ],
    ["no fingerprint", (c) => ({ ...c, fingerprint: undefined }), "fingerprint"],
  ])("refuses %s", (_name, change, reason) => {
    expect(reasonOf(() => read(change(claudeCatalog())))).toBe(reason);
  });

  it("refuses bytes that are not UTF-8", () => {
    const bytes = Buffer.from(encode(claudeCatalog()));
    bytes[bytes.indexOf("Made-up")] = 0xff;
    expect(reasonOf(() => readCatalogListing(bytes, "claude", "x"))).toBe(
      "encoding",
    );
  });

  it("reads a catalog of exactly the byte limit and refuses one byte more before parsing it", () => {
    const text = JSON.stringify(claudeCatalog());
    expect(read(text.padEnd(MODEL_LISTING_MAX_BYTES, " ")).listed).toBe(true);
    // Not JSON either: the size is what refuses it.
    expect(
      reasonOf(() => read("{".padEnd(MODEL_LISTING_MAX_BYTES + 1, " "))),
    ).toBe("too_large");
  });
});

describe("time form", () => {
  it.each([
    ["2026-12-19T07:08:09.010Z", true],
    ["2026-12-19T07:08:09Z", false],
    ["2026-12-19T07:08:09.010+00:00", false],
    ["2026-02-30T07:08:09.010Z", false],
    ["2026-13-01T00:00:00.000Z", false],
    [" 2026-12-19T07:08:09.010Z", false],
    [1_766_000_000_000, false],
  ])("judges %s as %s", (value, expected) => {
    expect(isUtcInstant(value)).toBe(expected);
  });
});
