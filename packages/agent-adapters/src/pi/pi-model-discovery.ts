/**
 * Reads the saved standard output of `pi --list-models` (no search term).
 *
 * Pi 1.12.0 prints a table: one header line, then one line per model, with
 * padded columns at least two spaces apart. A count of 1,000 or more is
 * rounded to one decimal and `K` or `M`. The table holds only the models Pi
 * reports as available on that host and it has no prices. This module never
 * starts Pi.
 *
 * @module pi/pi-model-discovery
 */

import {
  decodeListing,
  isTokenCount,
  type ListingAnswer,
  ModelListingError,
  sha256Hex,
  type TokenCount,
} from "../model-facts.js";

/** `model` is `<provider>/<model>`, split at the first slash. */
export function readPiModelListing(
  bytes: Uint8Array,
  model: string,
  observedAt: string,
): ListingAnswer {
  const rows = parsePiModelTable(decodeListing(bytes));
  const slash = model.indexOf("/");
  const row = rows.get(rowKey(model.slice(0, slash), model.slice(slash + 1)));
  return {
    source: `pi-list-models@sha256:${sha256Hex(bytes)}`,
    observedAt,
    listed: row !== undefined,
    advertised: row && {
      contextTokens: tokenCell(row["context"]),
      maxOutputTokens: tokenCell(row["max-out"]),
    },
  };
}

function parsePiModelTable(text: string): Map<string, Record<string, string>> {
  const [header, ...lines] = text
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== "")
    .map((line) => line.trimEnd().split(/ {2,}/u));
  if (
    !header?.includes("provider") ||
    !header.includes("model") ||
    new Set(header).size < header.length
  ) {
    throw new ModelListingError("shape");
  }
  const rows = new Map<string, Record<string, string>>();
  for (const cells of lines) {
    if (cells.length !== header.length) throw new ModelListingError("shape");
    const row = Object.fromEntries(
      header.map((name, column) => [name, cells[column] ?? ""]),
    );
    const key = rowKey(row["provider"] ?? "", row["model"] ?? "");
    if (rows.has(key)) throw new ModelListingError("duplicate");
    rows.set(key, row);
  }
  return rows;
}

function rowKey(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

/** Plain digits are exact; `131.1K` was rounded by Pi and is approximate. */
function tokenCell(cell: string | undefined): TokenCount | undefined {
  const match = /^(\d+)(?:(?:\.(\d))?([KM]))?$/u.exec(cell ?? "");
  if (!match) return undefined;
  const [, whole = "", tenth = "0", unit] = match;
  // Moved on the string: 131.1 * 1000 is not an integer in floating point.
  const digits = unit
    ? `${whole}${tenth}${"0".repeat(unit === "K" ? 2 : 5)}`
    : whole;
  const tokens = Number(digits);
  if (!isTokenCount(tokens)) return undefined;
  return unit ? { tokens, approximate: true } : { tokens };
}
