/**
 * Made-up rows in the form the public OpenRouter model list is assumed to
 * have. Only `data[]` and a string `id` are required by the parser.
 */
export const OPENROUTER_MODEL_LISTING = {
  data: [
    {
      id: "acme/swift-1",
      name: "Acme: Swift 1",
      context_length: 200_000,
      top_provider: { context_length: 200_000, max_completion_tokens: 64_000 },
      pricing: { prompt: "0.000003", completion: "0.00000015" },
      supported_parameters: ["max_tokens", "tools", "structured_outputs"],
    },
    {
      id: "acme/free-1:free",
      context_length: 32_768,
      top_provider: { max_completion_tokens: null },
      pricing: { prompt: "0", completion: "0" },
      supported_parameters: ["max_tokens"],
    },
    { id: "acme/bare" },
    {
      id: "acme/odd-fields",
      context_length: "200000",
      top_provider: { max_completion_tokens: 0.5 },
      pricing: { prompt: 0.000003, completion: "-1" },
      supported_parameters: ["tools", 7],
    },
  ],
} as const;

/** The time the made-up listing is said to be from. */
export const OPENROUTER_OBSERVED_AT = "2026-12-21T09:00:00.000Z";
