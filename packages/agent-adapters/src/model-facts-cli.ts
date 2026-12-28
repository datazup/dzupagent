/**
 * `node dist/model-facts-cli.js`: writes the `datazup/model-facts/v1` record of
 * one model from at most one listing.
 *
 *   --agent <agent> --model <id> --out <absolute file> [--connection <name>]
 *   [--catalog <file>
 *    | --pi-listing <file> --pi-observed-at <time>
 *    | --openrouter-listing <file> --openrouter-observed-at <time>
 *    | --live [--save-listing <absolute file>]]
 *
 * Only `--live` makes a request, exactly one. Nothing here starts a process,
 * reads a credential or sends a prompt.
 *
 * @module model-facts-cli
 */

import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { DiscoverableProviderId } from "./model-discovery-types.js";
import { modelIdentifier } from "./model-discovery-values.js";
import {
  buildModelFacts,
  isUtcInstant,
  type ListingAnswer,
  MODEL_FACTS_AGENTS,
  MODEL_LISTING_MAX_BYTES,
  ModelListingError,
  type ModelFactsAgent,
  type ModelFactsConnection,
  readCatalogListing,
  sha256Hex,
} from "./model-facts.js";
import {
  fetchOpenRouterModelListing,
  type LiveListingDependencies,
  LiveListingError,
  readOpenRouterModelListing,
} from "./openrouter/openrouter-model-listing.js";
import { readPiModelListing } from "./pi/pi-model-discovery.js";

export interface ModelFactsCliDependencies extends LiveListingDependencies {
  /** Read once, and only under `--live`. */
  now?: (() => Date) | undefined;
  stdout?: ((line: string) => void) | undefined;
  stderr?: ((line: string) => void) | undefined;
}

type UsageReason =
  | "unknown_argument"
  | "missing_value"
  | "repeated_argument"
  | "missing_argument"
  | "agent"
  | "connection"
  | "model"
  | "listing_flag"
  | "time"
  | "path"
  | "unreadable_listing";

class UsageError extends Error {
  constructor(readonly reason: UsageReason) {
    super(reason);
  }
}
class WriteError extends Error {}

const VALUE_FLAGS = [
  "--agent",
  "--model",
  "--connection",
  "--out",
  "--catalog",
  "--pi-listing",
  "--pi-observed-at",
  "--openrouter-listing",
  "--openrouter-observed-at",
  "--save-listing",
] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

type ListingInput =
  | { kind: "none" }
  | { kind: "catalog"; file: string; agent: DiscoverableProviderId }
  | { kind: "pi" | "openrouter"; file: string; observedAt: string }
  | { kind: "live"; saveTo: string | undefined };

interface Invocation {
  agent: ModelFactsAgent;
  connection: ModelFactsConnection;
  model: string;
  out: string;
  listing: ListingInput;
}

interface SavedListing {
  path: string;
  sha256: string;
  bytes: number;
  observedAt: string;
}

/** Runs the command and returns its exit status. Never throws. */
export async function runModelFactsCli(
  argv: readonly string[],
  dependencies: ModelFactsCliDependencies = {},
): Promise<number> {
  const stdout = dependencies.stdout ?? ((line) => process.stdout.write(line));
  const stderr = dependencies.stderr ?? ((line) => process.stderr.write(line));
  try {
    const invocation = parseInvocation(argv);
    const { answer, saved } = await readListing(invocation, dependencies);
    const facts = buildModelFacts({ ...invocation, answer });
    const file = Buffer.from(`${JSON.stringify(facts, null, 2)}\n`, "utf8");
    await writePrivateFile(invocation.out, file);
    stdout(
      `${JSON.stringify({
        path: invocation.out,
        sha256: sha256Hex(file),
        ...(saved ? { listing: saved } : {}),
      })}\n`,
    );
    return 0;
  } catch (error) {
    const { code, exitStatus } = refusal(error);
    stderr(`${code}\n`);
    return exitStatus;
  }
}

function refusal(error: unknown): { code: string; exitStatus: number } {
  if (error instanceof UsageError) {
    return { code: `MODEL_FACTS_USAGE:${error.reason}`, exitStatus: 64 };
  }
  if (error instanceof ModelListingError) {
    return { code: `MODEL_FACTS_INVALID_INPUT:${error.reason}`, exitStatus: 2 };
  }
  if (error instanceof LiveListingError) {
    return { code: `MODEL_FACTS_LIVE_FAILED:${error.reason}`, exitStatus: 3 };
  }
  if (error instanceof WriteError) {
    return { code: "MODEL_FACTS_WRITE_FAILED", exitStatus: 4 };
  }
  // A defect, not a refusal. Its text could hold listing content or a path.
  return { code: "MODEL_FACTS_INTERNAL", exitStatus: 70 };
}

function parseInvocation(argv: readonly string[]): Invocation {
  const { values, live } = parseFlags(argv);
  const agent = MODEL_FACTS_AGENTS.find((name) => name === values.get("--agent"));
  if (!agent) {
    throw new UsageError(values.has("--agent") ? "agent" : "missing_argument");
  }
  const connection =
    values.get("--connection") ??
    (agent === "openrouter" ? "openrouter" : "default");
  if (
    (connection !== "default" && connection !== "openrouter") ||
    (agent === "openrouter" && connection !== "openrouter")
  ) {
    throw new UsageError("connection");
  }
  const model = values.get("--model");
  const out = values.get("--out");
  if (model === undefined || out === undefined) {
    throw new UsageError("missing_argument");
  }
  if (!isModelId(model, agent === "pi" && connection === "default")) {
    throw new UsageError("model");
  }
  if (!isAbsolute(out)) throw new UsageError("path");
  const listing = parseListing(values, live, agent, connection);
  if (
    listing.kind === "live" &&
    listing.saveTo !== undefined &&
    (!isAbsolute(listing.saveTo) || isSameDestination(listing.saveTo, out))
  ) {
    throw new UsageError("path");
  }
  return { agent, connection, model, out, listing };
}

/**
 * The writes follow links on the way to the folder, so the folders are compared
 * and not the strings. The last part of a path is replaced, never followed.
 */
function isSameDestination(one: string, other: string): boolean {
  if (basename(one) !== basename(other)) return false;
  try {
    const left = statSync(dirname(one), { bigint: true });
    const right = statSync(dirname(other), { bigint: true });
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    // A folder that is not there refuses the write itself.
    return resolve(dirname(one)) === resolve(dirname(other));
  }
}

function parseFlags(argv: readonly string[]): {
  values: Map<ValueFlag, string>;
  live: boolean;
} {
  const values = new Map<ValueFlag, string>();
  let live = false;
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--live") {
      if (live) throw new UsageError("repeated_argument");
      live = true;
      continue;
    }
    const flag = VALUE_FLAGS.find((name) => name === argv[index]);
    if (!flag) throw new UsageError("unknown_argument");
    if (values.has(flag)) throw new UsageError("repeated_argument");
    const value = argv[++index];
    if (value === undefined) throw new UsageError("missing_value");
    values.set(flag, value);
  }
  return { values, live };
}

/** The existing rule trims; a value it would have to repair is refused. */
function isModelId(model: string, qualifiedByProvider: boolean): boolean {
  try {
    if (modelIdentifier(model, "model") !== model) return false;
  } catch {
    return false;
  }
  return !qualifiedByProvider || /^[^/]+\/./u.test(model);
}

/** At most one listing, and only the kind that fits agent and connection. */
function parseListing(
  values: ReadonlyMap<ValueFlag, string>,
  live: boolean,
  agent: ModelFactsAgent,
  connection: ModelFactsConnection,
): ListingInput {
  const catalog = values.get("--catalog");
  const pi = values.get("--pi-listing");
  const openrouter = values.get("--openrouter-listing");
  const given = [catalog, pi, openrouter].filter((file) => file !== undefined);
  if (given.length + (live ? 1 : 0) > 1) throw new UsageError("listing_flag");
  if (
    (values.has("--pi-observed-at") && pi === undefined) ||
    (values.has("--openrouter-observed-at") && openrouter === undefined) ||
    (values.has("--save-listing") && !live)
  ) {
    throw new UsageError("listing_flag");
  }
  if (live || openrouter !== undefined) {
    if (connection !== "openrouter") throw new UsageError("listing_flag");
    return openrouter === undefined
      ? { kind: "live", saveTo: values.get("--save-listing") }
      : {
          kind: "openrouter",
          file: openrouter,
          observedAt: observedAt(values.get("--openrouter-observed-at")),
        };
  }
  if (pi !== undefined) {
    if (agent !== "pi" || connection !== "default") {
      throw new UsageError("listing_flag");
    }
    return {
      kind: "pi",
      file: pi,
      observedAt: observedAt(values.get("--pi-observed-at")),
    };
  }
  if (catalog === undefined) return { kind: "none" };
  if (agent === "pi" || agent === "openrouter" || connection !== "default") {
    throw new UsageError("listing_flag");
  }
  return { kind: "catalog", file: catalog, agent };
}

/** A saved listing does not say when it was made, and the clock would lie. */
function observedAt(value: string | undefined): string {
  if (value === undefined) throw new UsageError("missing_argument");
  if (!isUtcInstant(value)) throw new UsageError("time");
  return value;
}

async function readListing(
  { listing, model }: Invocation,
  dependencies: ModelFactsCliDependencies,
): Promise<{ answer?: ListingAnswer; saved?: SavedListing | undefined }> {
  switch (listing.kind) {
    case "none":
      return {};
    case "catalog":
      return {
        answer: readCatalogListing(
          await readListingFile(listing.file),
          listing.agent,
          model,
        ),
      };
    case "pi":
    case "openrouter": {
      const read =
        listing.kind === "pi" ? readPiModelListing : readOpenRouterModelListing;
      const bytes = await readListingFile(listing.file);
      return { answer: read(bytes, model, listing.observedAt) };
    }
    case "live": {
      const bytes = await fetchOpenRouterModelListing(dependencies);
      const now = dependencies.now ?? (() => new Date());
      const time = now().toISOString();
      // Saved before it is checked: there is one live answer, and it is worth
      // keeping most when its form is not the expected one.
      if (listing.saveTo !== undefined) {
        await writePrivateFile(listing.saveTo, bytes);
      }
      return {
        answer: readOpenRouterModelListing(bytes, model, time),
        saved:
          listing.saveTo === undefined
            ? undefined
            : {
                path: listing.saveTo,
                sha256: sha256Hex(bytes),
                bytes: bytes.byteLength,
                observedAt: time,
              },
      };
    }
  }
}

/** Reads one byte past the limit at most, so a huge file is never loaded. */
async function readListingFile(file: string): Promise<Uint8Array> {
  try {
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(MODEL_LISTING_MAX_BYTES + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      return buffer.subarray(0, size);
    } finally {
      await handle.close();
    }
  } catch {
    throw new UsageError("unreadable_listing");
  }
}

/** Mode 0600 whatever the umask, complete or not there at all. */
async function writePrivateFile(target: string, bytes: Uint8Array): Promise<void> {
  // Not `join`: it drops `..` as text, but the system takes it behind a link,
  // so the two files could be in different folders.
  const temporary = `${dirname(target)}/.model-facts-${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new WriteError();
  }
}

/** True when Node was started with this file, also through a symbolic link. */
function isProgram(entry: string | undefined): boolean {
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

// Importing this module does nothing.
if (isProgram(process.argv[1])) {
  // A refused live read can leave a name lookup behind that nothing can
  // cancel. The command ends without it, once both streams are written.
  void runModelFactsCli(process.argv.slice(2)).then((status) => {
    process.stdout.write("", () => {
      process.stderr.write("", () => process.exit(status));
    });
  });
}
