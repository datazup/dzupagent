import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MODEL_LISTING_MAX_BYTES, ModelListingError } from "../model-facts.js";
import {
  fetchOpenRouterModelListing,
  LiveListingError,
  readOpenRouterModelListing,
} from "../openrouter/openrouter-model-listing.js";
import {
  OPENROUTER_MODEL_LISTING,
  OPENROUTER_OBSERVED_AT,
} from "./fixtures/openrouter-model-listing-recording.js";

const encode = (value: unknown): Uint8Array =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8");
const read = (listing: unknown, model: string) =>
  readOpenRouterModelListing(encode(listing), model, OPENROUTER_OBSERVED_AT);

function reasonOf(error: unknown): string {
  if (error instanceof ModelListingError) return `listing:${error.reason}`;
  if (error instanceof LiveListingError) return `live:${error.reason}`;
  throw error;
}
function readReason(listing: unknown): string {
  try {
    read(listing, "acme/swift-1");
  } catch (error) {
    return reasonOf(error);
  }
  return "accepted";
}

describe("OpenRouter model listing", () => {
  it("reads one model, with the digest of the bytes as source", () => {
    const digest = createHash("sha256")
      .update(encode(OPENROUTER_MODEL_LISTING))
      .digest("hex");
    expect(read(OPENROUTER_MODEL_LISTING, "acme/swift-1")).toEqual({
      source: `openrouter-models@sha256:${digest}`,
      observedAt: OPENROUTER_OBSERVED_AT,
      listed: true,
      advertised: {
        contextTokens: { tokens: 200_000 },
        maxOutputTokens: { tokens: 64_000 },
        inputUsdPerMillion: "3",
        outputUsdPerMillion: "0.15",
        toolCalling: true,
        structuredOutput: true,
      },
    });
  });

  it("knows a listed price of zero and an advertised absence of tools", () => {
    expect(read(OPENROUTER_MODEL_LISTING, "acme/free-1:free").advertised).toEqual({
      contextTokens: { tokens: 32_768 },
      inputUsdPerMillion: "0",
      outputUsdPerMillion: "0",
      toolCalling: false,
      structuredOutput: false,
    });
  });

  it.each(["acme/bare", "acme/odd-fields"])(
    "leaves every absent or malformed field of %s open",
    (model) => {
      const answer = read(OPENROUTER_MODEL_LISTING, model);
      expect(answer.listed).toBe(true);
      expect(answer.advertised).toEqual({});
    },
  );

  it.each([
    ["0.000003", "3"],
    ["0.00000015", "0.15"],
    ["0", "0"],
    ["0.0000000", "0"],
    ["0.0000001230", "0.123"],
    ["1", "1000000"],
    ["12.5", "12500000"],
    ["0.1000000000000000000001", "100000.0000000000000001"],
    ["-1", undefined],
    ["1e-6", undefined],
    [".5", undefined],
    ["1.", undefined],
    ["", undefined],
    [" 1", undefined],
    ["1\n", undefined],
    ["0.5\n", undefined],
    [0.000003, undefined],
    [null, undefined],
  ])("turns the price per token %s into %s per million", (price, expected) => {
    const listing = { data: [{ id: "m", pricing: { prompt: price } }] };
    const value = read(listing, "m").advertised?.inputUsdPerMillion;
    expect(value).toBe(expected);
    if (value) expect(value).toMatch(/^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$/u);
  });

  // About 1 ms; quadratic work on this price takes about 20 seconds.
  it("reads a price with a very long run of zeros in linear time", { timeout: 5_000 }, () => {
    const zeros = "0".repeat(200_000);
    const listing = { data: [{ id: "m", pricing: { prompt: `0.000000${zeros}1` } }] };
    const value = read(listing, "m").advertised?.inputUsdPerMillion;
    expect(value === `0.${zeros}1`).toBe(true);
  });

  it.each(["acme/Swift-1", "acme/swift", "swift-1"])("does not list %s", (model) => {
    const answer = read(OPENROUTER_MODEL_LISTING, model);
    expect(answer.listed).toBe(false);
    expect(answer.advertised).toBeUndefined();
  });

  it.each<[string, unknown, string]>([
    ["bad JSON", "{", "listing:syntax"],
    ["a list at the top", [], "listing:shape"],
    ["null at the top", null, "listing:shape"],
    ["no data", {}, "listing:shape"],
    ["data that is no list", { data: {} }, "listing:shape"],
    ["an element that is no object", { data: ["m"] }, "listing:shape"],
    ["an element without an id", { data: [{ name: "m" }] }, "listing:shape"],
    ["an id that is no string", { data: [{ id: 1 }] }, "listing:shape"],
    ["one id twice", { data: [{ id: "m" }, { id: "m" }] }, "listing:duplicate"],
  ])("refuses %s", (_name, listing, reason) => {
    expect(readReason(listing)).toBe(reason);
  });

  it("reads a list of exactly the byte limit and refuses one byte more", () => {
    const full = JSON.stringify(OPENROUTER_MODEL_LISTING).padEnd(
      MODEL_LISTING_MAX_BYTES,
      " ",
    );
    expect(read(full, "acme/swift-1").listed).toBe(true);
    expect(readReason(`${full} `)).toBe("listing:too_large");
  });
});

describe("OpenRouter live read", () => {
  const publicAddress = async () => [{ address: "93.184.216.34", family: 4 }];
  const body = JSON.stringify(OPENROUTER_MODEL_LISTING);
  type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;
  const live = async (
    respond: FetchImpl,
    lookup: () => Promise<{ address: string; family: number }[]> = publicAddress,
  ) => {
    const fetchImpl = vi.fn(respond);
    const outcome = await fetchOpenRouterModelListing({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      lookup,
    }).catch(reasonOf);
    return { fetchImpl, outcome };
  };

  it("sends one GET with one header and nothing else, and returns the bytes as they came", async () => {
    const { fetchImpl, outcome } = await live(async () => new Response(body));
    expect(Buffer.from(outcome as Uint8Array).toString("utf8")).toBe(body);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://openrouter.ai/api/v1/models");
    expect(init.method).toBe("GET");
    expect(init.headers).toStrictEqual({ accept: "application/json" });
    expect(init).not.toHaveProperty("body");
    expect(init).not.toHaveProperty("credentials");
  });

  it("does not follow a redirect", async () => {
    const { fetchImpl, outcome } = await live(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://openrouter.ai/elsewhere" },
        }),
    );
    expect(outcome).toBe("live:redirect");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([204, 302, 404, 429, 500])(
    "refuses status %i after one call without reading the body",
    async (status) => {
      const cancel = vi.fn();
      const pull = vi.fn();
      const stream =
        status === 204
          ? null
          : new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
      const { fetchImpl, outcome } = await live(
        async () => new Response(stream, { status }),
      );
      expect(outcome).toBe("live:status");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(pull).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(status === 204 ? 0 : 1);
    },
  );

  it("refuses a private address before any request", async () => {
    const { fetchImpl, outcome } = await live(
      async () => new Response(body),
      async () => [{ address: "10.0.0.7", family: 4 }],
    );
    expect(outcome).toBe("live:policy");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("tries a failed request and a broken body once", async () => {
    const failed = await live(async () => {
      throw new TypeError("made-up transport failure");
    });
    expect(failed.outcome).toBe("live:transport");
    expect(failed.fetchImpl).toHaveBeenCalledTimes(1);

    const broken = await live(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encode("{"));
              controller.error(new TypeError("made-up reset"));
            },
          }),
        ),
    );
    expect(broken.outcome).toBe("live:transport");
    expect(broken.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reads a body of exactly the byte limit and stops at one byte more", async () => {
    const chunked = (size: number, cancel = vi.fn()) => {
      let left = size;
      // Without a buffer the end is seen only by a further read, so a reader
      // that stops at the limit finds the stream still open.
      return new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const next = Math.min(left, 65_536);
            left -= next;
            if (next > 0) controller.enqueue(new Uint8Array(next));
            else controller.close();
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
    };
    const full = await live(
      async () => new Response(chunked(MODEL_LISTING_MAX_BYTES)),
    );
    expect((full.outcome as Uint8Array).byteLength).toBe(MODEL_LISTING_MAX_BYTES);
    const cancel = vi.fn();
    const over = await live(
      async () => new Response(chunked(MODEL_LISTING_MAX_BYTES + 1, cancel)),
    );
    expect(over.outcome).toBe("listing:too_large");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  describe("deadline", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const never = <T>() => new Promise<T>(() => undefined);

    it.each<[string, FetchImpl, (() => ReturnType<typeof publicAddress>) | undefined, number]>([
      ["a name lookup that never answers", async () => new Response(body), never, 0],
      ["an answer whose headers never come", () => never(), undefined, 1],
      [
        "a body that never ends",
        async () =>
          new Response(
            new ReadableStream({
              start: (controller) => controller.enqueue(encode("{")),
            }),
          ),
        undefined,
        1,
      ],
    ])("refuses %s at 30 seconds, not before, and aborts it", async (_name, respond, lookup, calls) => {
      let outcome: unknown = "open";
      const fetchImpl = vi.fn(respond);
      const done = fetchOpenRouterModelListing({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookup: lookup ?? publicAddress,
      }).then(
        () => (outcome = "accepted"),
        (error: unknown) => (outcome = reasonOf(error)),
      );
      await vi.advanceTimersByTimeAsync(29_999);
      expect(outcome).toBe("open");
      expect(fetchImpl).toHaveBeenCalledTimes(calls);
      const signal = fetchImpl.mock.calls[0]?.[1].signal;
      if (calls > 0) expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(outcome).toBe("live:deadline");
      if (calls > 0) expect(signal?.aborted).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(calls);
    });

    it("leaves no timer behind after an answer", async () => {
      await live(async () => new Response(body));
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
