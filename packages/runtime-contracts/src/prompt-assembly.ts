/**
 * `dzupagent.promptAssemblyManifest/v1` (DZA-PROMPT-ASSEMBLY-CONTRACT-USER1-20261212-R2).
 *
 * A manifest describes one assembled model request by reference and digest only: the instruction layers it was built
 * from, the context items it included (always untrusted), what it omitted and why, the token budget, where a cache
 * prefix may end, the output contracts it asked for and its retention class. It never holds prompt or context text.
 *
 * Contract only: nothing in DzupAgent emits it yet. `validatePromptAssemblyManifest` is pure, never throws and returns
 * stable error codes. The instruction layer kinds extend `CompiledAgentPromptLayer` (agent-blueprint) with `system` and
 * `role`; `contentSha256` uses the blueprint `sha256:<hex>` form.
 */

export const PROMPT_ASSEMBLY_MANIFEST_SCHEMA = "dzupagent.promptAssemblyManifest/v1" as const;
const PROMPT_ASSEMBLY_NEXT_ACTION_SCHEMA = "datazup/next-action/v1" as const;

export const PROMPT_INSTRUCTION_LAYER_KINDS = Object.freeze(
  ["system", "persona", "task", "role", "blueprint-overlay", "provider-overlay"] as const,
);
export const PROMPT_CONTEXT_SOURCES = Object.freeze(
  ["conversation", "memory", "retrieval", "tool-result", "file", "other"] as const,
);
export const PROMPT_CONTEXT_FRESHNESS = Object.freeze(["current", "stale", "unknown"] as const);
export const PROMPT_OMISSION_REASONS = Object.freeze(
  ["budget", "duplicate", "stale", "scope", "policy", "error"] as const,
);
export const PROMPT_BUDGET_COMPRESSION = Object.freeze(["none", "compressed", "over-budget"] as const);
export const PROMPT_RETENTION_CLASSES = Object.freeze(["ephemeral", "run", "audit"] as const);

export type PromptInstructionLayerKind = (typeof PROMPT_INSTRUCTION_LAYER_KINDS)[number];
export type PromptContextSource = (typeof PROMPT_CONTEXT_SOURCES)[number];
export type PromptContextFreshness = (typeof PROMPT_CONTEXT_FRESHNESS)[number];
export type PromptOmissionReason = (typeof PROMPT_OMISSION_REASONS)[number];
export type PromptBudgetCompression = (typeof PROMPT_BUDGET_COMPRESSION)[number];
export type PromptRetentionClass = (typeof PROMPT_RETENTION_CLASSES)[number];
export type PromptSha256 = `sha256:${string}`;

export interface PromptInstructionLayerV1 {
  readonly kind: PromptInstructionLayerKind;
  readonly ref: string;
  readonly contentSha256: PromptSha256;
  readonly tokens: number;
}

export interface PromptContextItemV1 {
  readonly id: string;
  readonly source: PromptContextSource;
  readonly trust: "untrusted";
  readonly contentSha256: PromptSha256;
  readonly tokens: number;
  readonly provenance: { readonly ref: string; readonly revision?: string };
  readonly freshness: PromptContextFreshness;
  readonly dedupKey?: PromptSha256;
}

export interface PromptOmissionV1 {
  readonly id: string;
  readonly source: PromptContextSource;
  readonly reasonCode: PromptOmissionReason;
}

export interface PromptAssemblyManifestV1 {
  readonly schema: typeof PROMPT_ASSEMBLY_MANIFEST_SCHEMA;
  readonly manifestId: string;
  readonly createdAt: string;
  readonly provider: { readonly id: string; readonly model?: string };
  readonly profiles: {
    readonly personaRef?: string;
    readonly taskRef?: string;
    readonly roleRef?: string;
    readonly blueprint?: { readonly id: string; readonly version: number };
  };
  readonly instructionLayers: readonly PromptInstructionLayerV1[];
  readonly contextItems: readonly PromptContextItemV1[];
  readonly omissions: readonly PromptOmissionV1[];
  readonly budget: {
    readonly limitTokens: number;
    readonly usedTokens: number;
    readonly compression: PromptBudgetCompression;
    readonly beforeTokens?: number;
  };
  readonly cache: { readonly markers: readonly { readonly afterInstructionLayer: number }[] };
  readonly output: {
    readonly structuredOutputSchemaRef?: string;
    readonly nextActionSchema?: typeof PROMPT_ASSEMBLY_NEXT_ACTION_SCHEMA;
  };
  readonly retention: { readonly class: PromptRetentionClass; readonly rawContentRetained: false };
}

export interface PromptAssemblyValidation {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

// Restated from Scripts `workspace/lib/next-action-record.mjs` (SECRET_OR_URL) at a29cfaf8, as next-action.ts does.
const SECRET_OR_URL = /(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S{8,}|https?:\/\//i;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SHA256 = /^sha256:[0-9a-f]{64}$/;
// The optional fraction is captured up to the zone designator and checked on its own, so no quantifier is nested.
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})([^Z+-]*)(?:Z|[+-](\d{2}):(\d{2}))$/;
const FRACTION = /^\.\d{1,9}$/;

type Shape = Readonly<Record<string, boolean>>; // key -> required
const SHAPES = {
  root: { schema: true, manifestId: true, createdAt: true, provider: true, profiles: true, instructionLayers: true,
    contextItems: true, omissions: true, budget: true, cache: true, output: true, retention: true },
  provider: { id: true, model: false },
  profiles: { personaRef: false, taskRef: false, roleRef: false, blueprint: false },
  blueprint: { id: true, version: true },
  layer: { kind: true, ref: true, contentSha256: true, tokens: true },
  item: { id: true, source: true, trust: true, contentSha256: true, tokens: true, provenance: true, freshness: true,
    dedupKey: false },
  provenance: { ref: true, revision: false },
  omission: { id: true, source: true, reasonCode: true },
  budget: { limitTokens: true, usedTokens: true, compression: true, beforeTokens: false },
  cache: { markers: true },
  marker: { afterInstructionLayer: true },
  output: { structuredOutputSchemaRef: false, nextActionSchema: false },
  retention: { class: true, rawContentRetained: true },
} as const satisfies Record<string, Shape>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const TOKENS_MAX = 10_000_000;
const CONTROL = /\p{Cc}/u;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isTokens = (value: unknown): value is number => isCount(value) && value <= TOKENS_MAX;
const isRef = (value: unknown, max = 200): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max && !CONTROL.test(value);
const includes = (list: readonly string[], value: unknown): boolean => typeof value === "string" && list.includes(value);

function isInstant(value: unknown): boolean {
  const m = typeof value === "string" ? INSTANT.exec(value) : null;
  if (!m) return false;
  const [, yyyy, mm, dd, hh, mi, ss, fraction, zoneHour, zoneMinute] = m;
  if (fraction && !FRACTION.test(fraction)) return false;
  const [year, month, day, hour, minute, second, oh, om] = [yyyy, mm, dd, hh, mi, ss, zoneHour, zoneMinute]
    .map((part) => Number(part ?? 0)) as number[];
  const leap = year! % 4 === 0 && (year! % 100 !== 0 || year! % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month! - 1];
  return Boolean(days) && day! >= 1 && day! <= days! && hour! <= 23 && minute! <= 59 && second! <= 59 && oh! <= 23
    && om! <= 59 && Number.isFinite(Date.parse(value as string));
}

/** Validates shape and rules. Returns a frozen `{ ok, errors }`; never throws. */
/** Never throws: an accessor, proxy or iterator that throws while the value is inspected is a refused manifest. */
export function validatePromptAssemblyManifest(value: unknown): PromptAssemblyValidation {
  try {
    return validateManifest(value);
  } catch {
    return Object.freeze({ ok: false, errors: Object.freeze(["manifest:unreadable"]) });
  }
}

function validateManifest(value: unknown): PromptAssemblyValidation {
  const errors: string[] = [];
  const err = (code: string): void => { if (!errors.includes(code)) errors.push(code); };
  const shape = (node: unknown, kind: keyof typeof SHAPES, path: string): node is Record<string, unknown> => {
    if (!isRecord(node)) { err(`${path}:type`); return false; }
    const spec: Shape = SHAPES[kind];
    for (const key of Object.keys(node)) if (!Object.hasOwn(spec, key)) err(`unknown:${path}.${key}`);
    for (const [key, required] of Object.entries(spec)) if (required && !Object.hasOwn(node, key)) err(`${path}.${key}:missing`);
    return true;
  };
  const refs: string[] = [];
  const ref = (node: Record<string, unknown>, key: string, path: string, max = 200): void => {
    if (!Object.hasOwn(node, key)) return;
    if (isRef(node[key], max)) refs.push(node[key] as string);
    else err(`${path}.${key}`);
  };
  const array = (node: Record<string, unknown>, key: string, min: number, max: number): unknown[] => {
    const list = node[key];
    if (!Array.isArray(list) || list.length < min || list.length > max) { if (Object.hasOwn(node, key)) err(key); return []; }
    // A hole is not skipped by forEach; Array.from turns it into undefined so every position is validated.
    return Array.from(list as unknown[]);
  };

  if (!shape(value, "root", "manifest")) return Object.freeze({ ok: false, errors: Object.freeze(errors) });
  if (Object.hasOwn(value, "schema") && value.schema !== PROMPT_ASSEMBLY_MANIFEST_SCHEMA) err("schema");
  if (Object.hasOwn(value, "manifestId") && !(typeof value.manifestId === "string" && ID.test(value.manifestId))) err("manifestId");
  else if (typeof value.manifestId === "string") refs.push(value.manifestId);
  if (Object.hasOwn(value, "createdAt") && !isInstant(value.createdAt)) err("createdAt");

  if (Object.hasOwn(value, "provider") && shape(value.provider, "provider", "provider")) {
    ref(value.provider, "id", "provider", 128);
    ref(value.provider, "model", "provider", 128);
  }
  if (Object.hasOwn(value, "profiles") && shape(value.profiles, "profiles", "profiles")) {
    for (const key of ["personaRef", "taskRef", "roleRef"]) ref(value.profiles, key, "profiles");
    const blueprint = value.profiles.blueprint;
    if (Object.hasOwn(value.profiles, "blueprint") && shape(blueprint, "blueprint", "profiles.blueprint")) {
      ref(blueprint, "id", "profiles.blueprint");
      if (Object.hasOwn(blueprint, "version") && !(isCount(blueprint.version) && blueprint.version >= 1)) {
        err("profiles.blueprint.version");
      }
    }
  }

  const layers = array(value, "instructionLayers", 1, 32);
  const layerDigests = new Set<string>();
  let tokenSum = 0;
  layers.forEach((layer, i) => {
    const path = `instructionLayers[${i}]`;
    if (!shape(layer, "layer", path)) return;
    if (!includes(PROMPT_INSTRUCTION_LAYER_KINDS, layer.kind)) err(`${path}.kind`);
    ref(layer, "ref", path);
    if (typeof layer.contentSha256 === "string" && SHA256.test(layer.contentSha256)) layerDigests.add(layer.contentSha256);
    else err(`${path}.contentSha256`);
    if (isTokens(layer.tokens)) tokenSum += layer.tokens; else err(`${path}.tokens`);
  });

  const items = array(value, "contextItems", 0, 256);
  const ids = new Set<string>();
  const included = new Set<string>();
  const dedupKeys = new Set<string>();
  items.forEach((item, i) => {
    const path = `contextItems[${i}]`;
    if (!shape(item, "item", path)) return;
    if (typeof item.id === "string" && ID.test(item.id)) {
      refs.push(item.id);
      if (ids.has(item.id)) err("rule:duplicate_id");
      ids.add(item.id);
      included.add(item.id);
    } else err(`${path}.id`);
    if (!includes(PROMPT_CONTEXT_SOURCES, item.source)) err(`${path}.source`);
    if (item.trust !== "untrusted") err(`${path}.trust`);
    if (typeof item.contentSha256 === "string" && SHA256.test(item.contentSha256)) {
      if (layerDigests.has(item.contentSha256)) err("rule:context_as_instruction");
    } else err(`${path}.contentSha256`);
    if (isTokens(item.tokens)) tokenSum += item.tokens; else err(`${path}.tokens`);
    if (Object.hasOwn(item, "provenance") && shape(item.provenance, "provenance", `${path}.provenance`)) {
      ref(item.provenance, "ref", `${path}.provenance`);
      ref(item.provenance, "revision", `${path}.provenance`, 128);
    }
    if (!includes(PROMPT_CONTEXT_FRESHNESS, item.freshness)) err(`${path}.freshness`);
    else if (item.freshness === "stale") err("rule:stale_included");
    if (Object.hasOwn(item, "dedupKey")) {
      if (typeof item.dedupKey === "string" && SHA256.test(item.dedupKey)) {
        if (dedupKeys.has(item.dedupKey)) err("rule:duplicate_context");
        dedupKeys.add(item.dedupKey);
      } else err(`${path}.dedupKey`);
    }
  });

  array(value, "omissions", 0, 256).forEach((omission, i) => {
    const path = `omissions[${i}]`;
    if (!shape(omission, "omission", path)) return;
    if (typeof omission.id === "string" && ID.test(omission.id)) {
      refs.push(omission.id);
      if (included.has(omission.id)) err("rule:omitted_and_included");
      else if (ids.has(omission.id)) err("rule:duplicate_id");
      ids.add(omission.id);
    } else err(`${path}.id`);
    if (!includes(PROMPT_CONTEXT_SOURCES, omission.source)) err(`${path}.source`);
    if (!includes(PROMPT_OMISSION_REASONS, omission.reasonCode)) err(`${path}.reasonCode`);
  });

  if (Object.hasOwn(value, "budget") && shape(value.budget, "budget", "budget")) {
    const { limitTokens, usedTokens, compression, beforeTokens } = value.budget;
    if (!(isTokens(limitTokens) && limitTokens >= 1)) err("budget.limitTokens");
    if (!isTokens(usedTokens)) err("budget.usedTokens");
    if (!includes(PROMPT_BUDGET_COMPRESSION, compression)) err("budget.compression");
    const hasBefore = Object.hasOwn(value.budget, "beforeTokens");
    if (hasBefore && !isTokens(beforeTokens)) err("budget.beforeTokens");
    const shapeOk = isTokens(limitTokens) && limitTokens >= 1 && isTokens(usedTokens)
      && includes(PROMPT_BUDGET_COMPRESSION, compression) && (!hasBefore || isTokens(beforeTokens));
    if (shapeOk) {
      if (usedTokens !== tokenSum) err("rule:budget_sum");
      if (usedTokens > limitTokens && compression !== "over-budget") err("rule:budget_exceeded");
      if (compression === "compressed" && !(hasBefore && (beforeTokens as number) > usedTokens)) err("rule:compression_before");
      if (compression === "none" && hasBefore) err("rule:compression_before");
    }
  }

  if (Object.hasOwn(value, "cache") && shape(value.cache, "cache", "cache")) {
    let previous = -1;
    array(value.cache, "markers", 0, 4).forEach((marker, i) => {
      if (!shape(marker, "marker", `cache.markers[${i}]`)) return;
      const at = marker.afterInstructionLayer;
      if (!isCount(at) || at >= layers.length || at <= previous) err("rule:cache_marker_range");
      else previous = at;
    });
  }

  if (Object.hasOwn(value, "output") && shape(value.output, "output", "output")) {
    ref(value.output, "structuredOutputSchemaRef", "output");
    if (Object.hasOwn(value.output, "nextActionSchema") && value.output.nextActionSchema !== PROMPT_ASSEMBLY_NEXT_ACTION_SCHEMA) {
      err("output.nextActionSchema");
    }
  }

  if (Object.hasOwn(value, "retention") && shape(value.retention, "retention", "retention")) {
    if (!includes(PROMPT_RETENTION_CLASSES, value.retention.class)) err("retention.class");
    if (value.retention.rawContentRetained !== false) err("retention.rawContentRetained");
  }

  if (refs.some((entry) => SECRET_OR_URL.test(entry))) err("rule:secret_or_url");
  return Object.freeze({ ok: errors.length === 0, errors: Object.freeze(errors) });
}
