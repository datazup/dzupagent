/**
 * The public OpenRouter model list: one parser and one live read.
 *
 * Only `data[]` and a string `id` per element are required. Every other field
 * is optional and unknown when it is absent or has another form. What the list
 * advertises for a model is not a statement about an agent's tool loop.
 *
 * @module openrouter/openrouter-model-listing
 */

import {
  fetchWithOutboundUrlPolicy,
  type OutboundUrlSecurityPolicy,
} from "@dzupagent/core/security";
import {
  type AdvertisedModel,
  isRecord,
  isTokenCount,
  type ListingAnswer,
  MODEL_LISTING_MAX_BYTES,
  ModelListingError,
  parseJsonListing,
  sha256Hex,
  type TokenCount,
} from "../model-facts.js";

const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const OPENROUTER_LIVE_DEADLINE_MS = 30_000;

export type LiveListingFailure =
  | "policy"
  | "redirect"
  | "status"
  | "deadline"
  | "transport";

export class LiveListingError extends Error {
  constructor(readonly reason: LiveListingFailure) {
    super(reason);
    this.name = "LiveListingError";
  }
}

export interface LiveListingDependencies {
  fetchImpl?: typeof fetch | undefined;
  lookup?: OutboundUrlSecurityPolicy["lookup"];
}

export function readOpenRouterModelListing(
  bytes: Uint8Array,
  model: string,
  observedAt: string,
): ListingAnswer {
  const { data } = parseJsonListing(bytes);
  if (!Array.isArray(data)) throw new ModelListingError("shape");
  const byId = new Map<string, Record<string, unknown>>();
  for (const element of data) {
    if (!isRecord(element) || typeof element["id"] !== "string") {
      throw new ModelListingError("shape");
    }
    if (byId.has(element["id"])) throw new ModelListingError("duplicate");
    byId.set(element["id"], element);
  }
  const listed = byId.get(model);
  return {
    source: `openrouter-models@sha256:${sha256Hex(bytes)}`,
    observedAt,
    listed: listed !== undefined,
    advertised: listed && advertisedModel(listed),
  };
}

function advertisedModel(element: Record<string, unknown>): AdvertisedModel {
  const provider = isRecord(element["top_provider"])
    ? element["top_provider"]
    : {};
  const pricing = isRecord(element["pricing"]) ? element["pricing"] : {};
  const parameters = stringList(element["supported_parameters"]);
  return {
    contextTokens: tokenCount(element["context_length"]),
    maxOutputTokens: tokenCount(provider["max_completion_tokens"]),
    inputUsdPerMillion: usdPerMillion(pricing["prompt"]),
    outputUsdPerMillion: usdPerMillion(pricing["completion"]),
    toolCalling: parameters?.includes("tools"),
    structuredOutput: parameters?.includes("structured_outputs"),
  };
}

function tokenCount(value: unknown): TokenCount | undefined {
  return isTokenCount(value) ? { tokens: value } : undefined;
}

function stringList(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) &&
    value.every((item): item is string => typeof item === "string")
    ? value
    : undefined;
}

/**
 * USD per token to USD per million tokens. The decimal point is moved on the
 * string, so no price passes through a floating-point number.
 */
function usdPerMillion(perToken: unknown): string | undefined {
  if (typeof perToken !== "string" || !/^[0-9]+(\.[0-9]+)?$/u.test(perToken)) {
    return undefined;
  }
  const [whole = "", fraction = ""] = perToken.split(".");
  const moved = fraction.padEnd(6, "0");
  const dollars = `${whole}${moved.slice(0, 6)}`.replace(/^0+(?=[0-9])/u, "");
  // A loop, because /0+$/ takes quadratic time on zeros before another digit.
  let end = moved.length;
  while (end > 6 && moved[end - 1] === "0") end--;
  const rest = moved.slice(6, end);
  return rest ? `${dollars}.${rest}` : dollars;
}

/**
 * The one live read: one GET without a credential, no redirect and no retry.
 * No `allowedHosts` entry is given, because it would switch off the address
 * check and the address pinning. The deadline covers the name lookup, which
 * takes no signal, so it is raced and not only aborted.
 */
export async function fetchOpenRouterModelListing(
  dependencies: LiveListingDependencies = {},
): Promise<Uint8Array> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new LiveListingError("deadline"));
      controller.abort();
    }, OPENROUTER_LIVE_DEADLINE_MS);
  });
  try {
    return await Promise.race([
      requestListing(dependencies, controller.signal),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function requestListing(
  { fetchImpl, lookup }: LiveListingDependencies,
  signal: AbortSignal,
): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetchWithOutboundUrlPolicy(
      OPENROUTER_MODELS_URL,
      { method: "GET", headers: { accept: "application/json" }, signal },
      { maxRedirects: 0, fetchImpl, policy: { lookup } },
    );
  } catch (error) {
    throw new LiveListingError(refusalOf(error));
  }
  if (response.status !== 200) {
    discard(response.body);
    throw new LiveListingError("status");
  }
  return readBody(response.body);
}

function refusalOf(error: unknown): LiveListingFailure {
  if (!isRecord(error) || error["code"] !== "SSRF_BLOCKED") return "transport";
  const context = error["context"];
  return isRecord(context) && "maxRedirects" in context ? "redirect" : "policy";
}

async function readBody(
  body: ReadableStream<Uint8Array> | null,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body?.getReader();
  while (reader) {
    let part: Awaited<ReturnType<typeof reader.read>>;
    try {
      part = await reader.read();
    } catch {
      throw new LiveListingError("transport");
    }
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MODEL_LISTING_MAX_BYTES) {
      reader.cancel().catch(() => undefined);
      throw new ModelListingError("too_large");
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

/** An unread body would keep the connection open. */
function discard(body: ReadableStream<Uint8Array> | null): void {
  body?.cancel().catch(() => undefined);
}
