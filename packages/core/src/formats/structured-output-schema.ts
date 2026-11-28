/**
 * Structured-output schema utilities — canonicalize, hash, summarize, and
 * attach error context for provider-specific structured-output contracts.
 *
 * These helpers normalize equivalent Zod schemas so they produce stable
 * hashes and previews across call sites, enabling reliable caching and
 * diagnostic correlation.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type {
  StructuredOutputErrorContextInput,
  StructuredOutputErrorSchemaRef,
  StructuredOutputSchemaDescriptor,
  StructuredOutputSchemaSummary,
} from './tool-format-types.js'

/**
 * Strip Zod constraints that OpenAI's structured outputs strict mode rejects.
 *
 * OpenAI's response_format JSON Schema does not support: minLength, maxLength,
 * minItems, maxItems, minimum, maximum, multipleOf, pattern.
 * LangChain's withStructuredOutput passes the Zod schema through zod-to-json-schema,
 * which emits these constraints — OpenAI rejects the call entirely.
 *
 * This wrapper unwraps constraint decorators from Zod nodes so the schema sent
 * to OpenAI only contains type information, while Zod still validates the response
 * after parsing (constraints remain in the caller's original schema).
 */
export function toOpenAISafeSchema<T extends z.ZodType>(schema: T): T {
  return stripZodConstraints(schema) as T
}

/**
 * Convert a Zod schema into a normalized JSON Schema suitable for prompting,
 * logging, hashing, and provider-specific structured-output contracts.
 *
 * The returned schema is canonicalized so equivalent schemas produce stable
 * hashes and previews across different call sites.
 */
export function toStructuredOutputJsonSchema(
  schema: z.ZodType,
  options?: { provider?: 'generic' | 'openai' },
): Record<string, unknown> {
  const provider = options?.provider ?? 'generic'
  const sourceSchema = provider === 'openai'
    ? toOpenAISafeSchema(schema)
    : schema

  const raw = z.toJSONSchema(sourceSchema) as Record<string, unknown>
  return canonicalizeJsonSchema(raw) as Record<string, unknown>
}

export function describeStructuredOutputSchema(
  schema: z.ZodType,
  options?: {
    schemaName?: string
    provider?: 'generic' | 'openai'
    previewChars?: number
  },
): StructuredOutputSchemaDescriptor {
  const provider = options?.provider ?? 'generic'
  const jsonSchema = toStructuredOutputJsonSchema(schema, { provider })
  const stable = JSON.stringify(jsonSchema)
  const previewChars = options?.previewChars ?? 600

  return {
    schemaName: options?.schemaName ?? 'output',
    provider,
    jsonSchema,
    schemaHash: createHash('sha256').update(stable).digest('hex').slice(0, 16),
    schemaPreview: stable.length > previewChars
      ? `${stable.slice(0, previewChars)}...`
      : stable,
    summary: summarizeJsonSchema(jsonSchema),
  }
}

export function buildStructuredOutputSchemaName(
  input: {
    agentId?: string | null
    intent?: string | null
    requiresEnvelope?: boolean
  },
): string {
  const agentId = input.agentId && input.agentId.trim().length > 0
    ? input.agentId
    : 'agent'
  const intentPart = input.intent
    ? input.intent.replace(/[^a-z0-9]+/gi, '.').replace(/^\.+|\.+$/g, '').toLowerCase()
    : 'structured.output'

  return input.requiresEnvelope
    ? `${agentId}.${intentPart}.envelope`
    : `${agentId}.${intentPart}`
}

export function attachStructuredOutputErrorContext(
  err: unknown,
  input: StructuredOutputErrorContextInput,
): Error {
  const error = err instanceof Error ? err : new Error(String(err))
  const requestSchema = toStructuredOutputErrorSchemaRef(input.requestSchema)
  const responseSchema = input.responseSchema
    ? toStructuredOutputErrorSchemaRef(input.responseSchema)
    : null

  Object.assign(error, {
    ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
    ...(input.intent === undefined ? {} : { intent: input.intent }),
    ...(input.provider === undefined ? {} : { provider: input.provider }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.failureCategory === undefined ? {} : { failureCategory: input.failureCategory }),
    schemaName: requestSchema.name,
    schemaHash: requestSchema.hash,
    schemaPreview: requestSchema.preview,
    schemaTopLevelType: requestSchema.summary.topLevelType,
    schemaPropertyCount: requestSchema.summary.totalProperties,
    schemaRequiredCount: requestSchema.summary.totalRequired,
    ...(input.messageCount === undefined ? {} : { messageCount: input.messageCount }),
    structuredOutput: {
      ...(input.failureCategory === undefined ? {} : { failureCategory: input.failureCategory }),
      requiresEnvelope: input.requiresEnvelope ?? false,
      ...(responseSchema ? { responseSchema } : {}),
      requestSchema,
    },
  })

  return error
}

function stripZodConstraints(node: z.ZodType): z.ZodType {
  // ZodOptional — unwrap, strip inner, re-wrap
  if (node instanceof z.ZodOptional) {
    return stripZodConstraints(node.unwrap() as z.ZodType).optional()
  }

  // ZodNullable — unwrap, strip inner, re-wrap
  if (node instanceof z.ZodNullable) {
    return stripZodConstraints(node.unwrap() as z.ZodType).nullable()
  }

  // ZodObject — recurse into each property
  if (node instanceof z.ZodObject) {
    const shape = node.shape as Record<string, z.ZodType>
    const strippedShape: Record<string, z.ZodType> = {}
    for (const [key, value] of Object.entries(shape)) {
      strippedShape[key] = stripZodConstraints(value)
    }
    return z.object(strippedShape)
  }

  // ZodArray — recurse into element, drop min/max item constraints
  if (node instanceof z.ZodArray) {
    return z.array(stripZodConstraints(node.element as z.ZodType))
  }

  // ZodString — return plain string, drop minLength/maxLength/regex constraints
  if (node instanceof z.ZodString) {
    return z.string()
  }

  // ZodNumber — return plain number, drop min/max/int/positive constraints
  if (node instanceof z.ZodNumber) {
    return z.number()
  }

  // ZodBoolean, ZodEnum, ZodLiteral, ZodUnknown — pass through unchanged
  return node
}

/**
 * Keywords whose value is itself a schema, or an array of schemas. Everything
 * not listed here or in {@link JSON_SCHEMA_MAP_KEYWORDS} (instance data such as
 * `const`, `default`, `enum`, `examples`, name lists such as `required` and
 * `dependentRequired`, and any extension annotation) is data: it is key-sorted
 * like the rest of the schema but never rewritten as a schema node.
 */
const JSON_SCHEMA_SUBSCHEMA_KEYWORDS = new Set([
  'additionalItems',
  'additionalProperties',
  'allOf',
  'anyOf',
  'contains',
  'contentSchema',
  'else',
  'if',
  'items',
  'not',
  'oneOf',
  'prefixItems',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
])

/**
 * Keywords whose values map arbitrary names to subschemas. The names are not
 * keywords (a property may be called `default` or `type`); only the values are
 * schema nodes.
 */
const JSON_SCHEMA_MAP_KEYWORDS = new Set([
  '$defs',
  'definitions',
  'dependencies',
  'dependentSchemas',
  'patternProperties',
  'properties',
])

type JsonSchemaPosition = 'schema' | 'map' | 'data'

function canonicalizeJsonSchema(value: unknown, position: JsonSchemaPosition = 'schema'): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalizeJsonSchema(entry, position === 'data' ? 'data' : 'schema'))
  }

  if (!value || typeof value !== 'object') {
    return value
  }

  const obj = position === 'schema'
    ? expandTypeUnion(value as Record<string, unknown>)
    : value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(obj).sort()) {
    // The `$schema` keyword is dropped from schema nodes only; a property named
    // `$schema` and instance data that contains the key are preserved.
    if (position === 'schema' && key === '$schema') continue
    const normalized = canonicalizeJsonSchema(obj[key], childPosition(position, key))
    if (normalized !== undefined) {
      result[key] = normalized
    }
  }
  return result
}

function childPosition(parent: JsonSchemaPosition, key: string): JsonSchemaPosition {
  if (parent === 'data') return 'data'
  if (parent === 'map') return 'schema'
  if (JSON_SCHEMA_MAP_KEYWORDS.has(key)) return 'map'
  if (JSON_SCHEMA_SUBSCHEMA_KEYWORDS.has(key)) return 'schema'
  return 'data'
}

/**
 * Spell a multi-member `type` array as an `anyOf` of single-type branches.
 *
 * zod 4.6.6 and later compact `anyOf: [{ type: 'string' }, { type: 'null' }]`
 * (the output of `.nullable()` on a primitive, or a union of primitives) into
 * `type: ['string', 'null']`. Both spellings accept exactly the same instances;
 * the canonical form keeps the `anyOf` branches so schema hashes stay stable
 * across zod versions and providers whose schema dialect only allows a single
 * `type` string (Gemini `responseSchema`) keep receiving the shape they accept.
 * Sibling keywords stay on the node, where they applied before the compaction.
 */
function expandTypeUnion(node: Record<string, unknown>): Record<string, unknown> {
  const type = node['type']
  if (
    !Array.isArray(type)
    || type.length < 2
    || !type.every((member) => typeof member === 'string')
  ) {
    return node
  }

  const branches = (type as string[]).map((member) => ({ type: member }))
  const expanded: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(node)) {
    if (key !== 'type') expanded[key] = entry
  }

  if (node['anyOf'] === undefined) {
    expanded['anyOf'] = branches
    return expanded
  }

  // The node already constrains itself with `anyOf`. Both constraints must
  // still hold, so the type union joins `allOf` and the existing `anyOf` stays.
  const existingAllOf = node['allOf']
  if (existingAllOf !== undefined && !Array.isArray(existingAllOf)) return node
  expanded['allOf'] = [...(existingAllOf ?? []), { anyOf: branches }]
  return expanded
}

function toStructuredOutputErrorSchemaRef(
  descriptor: StructuredOutputSchemaDescriptor,
): StructuredOutputErrorSchemaRef {
  return {
    name: descriptor.schemaName,
    hash: descriptor.schemaHash,
    preview: descriptor.schemaPreview,
    summary: descriptor.summary,
  }
}

function summarizeJsonSchema(schema: Record<string, unknown>): StructuredOutputSchemaSummary {
  const summary: StructuredOutputSchemaSummary = {
    topLevelType: typeof schema['type'] === 'string' ? schema['type'] as string : null,
    topLevelAdditionalProperties: typeof schema['additionalProperties'] === 'boolean'
      ? schema['additionalProperties'] as boolean
      : null,
    totalProperties: 0,
    totalRequired: 0,
    enumCount: 0,
    nullableCount: 0,
    maxDepth: 0,
  }

  function walk(node: unknown, depth: number): void {
    if (!node || typeof node !== 'object') return
    summary.maxDepth = Math.max(summary.maxDepth, depth)

    const obj = node as Record<string, unknown>
    const properties = obj['properties']
    if (properties && typeof properties === 'object' && !Array.isArray(properties)) {
      summary.totalProperties += Object.keys(properties as Record<string, unknown>).length
    }

    const required = obj['required']
    if (Array.isArray(required)) {
      summary.totalRequired += required.length
    }

    const enumValues = obj['enum']
    if (Array.isArray(enumValues) && enumValues.length > 0) {
      summary.enumCount += 1
    }

    const anyOf = obj['anyOf']
    if (Array.isArray(anyOf) && anyOf.some(
      (entry) => entry && typeof entry === 'object' && (entry as Record<string, unknown>)['type'] === 'null',
    )) {
      summary.nullableCount += 1
    }

    for (const value of Object.values(obj)) {
      if (Array.isArray(value)) {
        for (const child of value) walk(child, depth + 1)
        continue
      }
      walk(value, depth + 1)
    }
  }

  walk(schema, 1)
  return summary
}
