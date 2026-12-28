import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MODEL_LISTING_MAX_BYTES, ModelListingError } from "../model-facts.js";
import { readPiModelListing } from "../pi/pi-model-discovery.js";
import {
  PI_MODEL_LISTING,
  PI_OBSERVED_AT,
} from "./fixtures/pi-model-listing-recording.js";

const read = (text: string, model = "acme/swift-1") =>
  readPiModelListing(Buffer.from(text, "utf8"), model, PI_OBSERVED_AT);

function reasonOf(text: string): string {
  try {
    read(text);
  } catch (error) {
    if (error instanceof ModelListingError) return error.reason;
    throw error;
  }
  return "accepted";
}

/** A listing with one row that holds the given context cell. */
const withContext = (cell: string) =>
  `provider  model    context  max-out\nacme      swift-1  ${cell}  10\n`;

describe("Pi model listing", () => {
  it("reads one model by provider and model, with the digest of the text as source", () => {
    const digest = createHash("sha256").update(PI_MODEL_LISTING).digest("hex");
    expect(read(PI_MODEL_LISTING)).toEqual({
      source: `pi-list-models@sha256:${digest}`,
      observedAt: PI_OBSERVED_AT,
      listed: true,
      advertised: {
        contextTokens: { tokens: 131_100, approximate: true },
        maxOutputTokens: { tokens: 8_200, approximate: true },
      },
    });
  });

  it("splits the id at the first slash only", () => {
    expect(read(PI_MODEL_LISTING, "acme/family/deep-2").advertised).toEqual({
      contextTokens: { tokens: 1_000_000, approximate: true },
      maxOutputTokens: { tokens: 64_000, approximate: true },
    });
  });

  it("tells the same model of two providers apart, and plain digits are exact", () => {
    expect(read(PI_MODEL_LISTING, "borealis/swift-1").advertised).toStrictEqual({
      contextTokens: { tokens: 512 },
      maxOutputTokens: { tokens: 256 },
    });
  });

  it.each(["acme/Swift-1", "Acme/swift-1", "acme/swift", "borealis/deep-2"])(
    "does not list %s",
    (model) => {
      const answer = read(PI_MODEL_LISTING, model);
      expect(answer.listed).toBe(false);
      expect(answer.advertised).toBeUndefined();
    },
  );

  it.each([
    ["131.1K", { tokens: 131_100, approximate: true }],
    ["128K", { tokens: 128_000, approximate: true }],
    // Neither product is an integer in floating point.
    ["16.1K", { tokens: 16_100, approximate: true }],
    ["4.1M", { tokens: 4_100_000, approximate: true }],
    ["2M", { tokens: 2_000_000, approximate: true }],
    ["999", { tokens: 999 }],
    ["0", undefined],
    ["0K", undefined],
    ["1.25K", undefined],
    ["1.5", undefined],
    ["1k", undefined],
    ["1G", undefined],
    ["-1", undefined],
    ["n/a", undefined],
    ["99999999999999999999", undefined],
  ])("reads the token cell %s as %o", (cell, expected) => {
    const answer = read(withContext(cell));
    expect(answer.listed).toBe(true);
    expect(answer.advertised?.contextTokens).toStrictEqual(expected);
  });

  it("finds the columns by name", () => {
    const text = "max-out  model    provider  context\n1K       swift-1  acme      2K\n";
    expect(read(text).advertised).toEqual({
      contextTokens: { tokens: 2_000, approximate: true },
      maxOutputTokens: { tokens: 1_000, approximate: true },
    });
  });

  it.each([
    ["an empty text", "", "shape"],
    ["a text without a header", "acme  swift-1  1K  1K\n", "shape"],
    ["a message instead of a table", "No models available.\n", "shape"],
    [
      "a row with fewer cells than the header",
      `${PI_MODEL_LISTING}acme  short  1K\n`,
      "shape",
    ],
    [
      "a row with more cells than the header",
      `${PI_MODEL_LISTING}acme  long  1K  1K  yes  no  more\n`,
      "shape",
    ],
    [
      "two rows of one model",
      `${PI_MODEL_LISTING}acme  swift-1  1K  1K  yes  no\n`,
      "duplicate",
    ],
  ])("refuses %s", (_name, text, reason) => {
    expect(reasonOf(text)).toBe(reason);
  });

  it("refuses bytes that are not UTF-8", () => {
    const bytes = Buffer.concat([Buffer.from(PI_MODEL_LISTING), Buffer.from([0xff])]);
    expect(() => readPiModelListing(bytes, "acme/swift-1", PI_OBSERVED_AT)).toThrow(
      new ModelListingError("encoding"),
    );
  });

  it("reads a text of exactly the byte limit and refuses one byte more", () => {
    const full = PI_MODEL_LISTING.padEnd(MODEL_LISTING_MAX_BYTES, "\n");
    expect(read(full).listed).toBe(true);
    expect(reasonOf(`${full}\n`)).toBe("too_large");
  });
});
