import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalog } from "../model-catalog-builders.js";
import { MODEL_LISTING_MAX_BYTES } from "../model-facts.js";
import { runModelFactsCli } from "../model-facts-cli.js";
import {
  OPENROUTER_MODEL_LISTING,
  OPENROUTER_OBSERVED_AT,
} from "./fixtures/openrouter-model-listing-recording.js";
import {
  PI_MODEL_LISTING,
  PI_OBSERVED_AT,
} from "./fixtures/pi-model-listing-recording.js";

const UNKNOWN = { value: "unknown" };
const NOW = "2026-12-27T18:19:20.021Z";
const CATALOG = createCatalog({
  providerId: "codex",
  source: "codex-app-server",
  completeness: "account-catalog",
  authenticated: true,
  models: [
    {
      providerId: "codex",
      id: "made-up-5",
      displayName: "Made-up 5",
      maxOutputTokens: 100_000,
    },
  ],
  warnings: [],
  now: () => new Date("2026-12-18T01:02:03.004Z"),
});
const LIVE_BODY = JSON.stringify(OPENROUTER_MODEL_LISTING);
const sha256 = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

let folder: string;
let out: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "model-facts-cli-"));
  out = join(folder, "facts.json");
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

async function save(name: string, content: string | Uint8Array): Promise<string> {
  const file = join(folder, name);
  await writeFile(file, content);
  return file;
}

async function run(
  args: readonly string[],
  respond: () => Promise<Response> = async () => new Response(LIVE_BODY),
  address = "93.184.216.34",
) {
  let stdout = "";
  let stderr = "";
  const fetchImpl = vi.fn(respond);
  const lookup = vi.fn(async () => [{ address, family: 4 }]);
  const now = vi.fn(() => new Date(NOW));
  const status = await runModelFactsCli(args, {
    fetchImpl: fetchImpl as unknown as typeof fetch,
    lookup,
    now,
    stdout: (line) => void (stdout += line),
    stderr: (line) => void (stderr += line),
  });
  const calls = {
    fetch: fetchImpl.mock.calls.length,
    lookup: lookup.mock.calls.length,
    now: now.mock.calls.length,
  };
  return { status, stdout, stderr, calls };
}

const NO_CALLS = { fetch: 0, lookup: 0, now: 0 };
const facts = async () =>
  JSON.parse(await readFile(out, "utf8")) as Record<string, { value: unknown }>;
const LIVE = ["--agent", "openrouter", "--model", "acme/swift-1", "--live"];

describe("model facts command without a live read", () => {
  it("writes a record of unknown facts when it is given no listing", async () => {
    const result = await run(["--agent", "codex", "--model", "made-up-5", "--out", out]);
    expect(result).toMatchObject({ status: 0, stderr: "", calls: NO_CALLS });
    const record = await facts();
    expect(Object.keys(record)).toHaveLength(15);
    expect(record).toMatchObject({ connection: "default", listed: UNKNOWN, efforts: UNKNOWN });
  });

  it("prints one JSON line with the digest of the file, which is private and ends with one line feed", async () => {
    const before = process.umask(0);
    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await run(["--agent", "codex", "--model", "made-up-5", "--out", out]);
    } finally {
      process.umask(before);
    }
    const text = await readFile(out, "utf8");
    expect(result.stdout).toBe(`${JSON.stringify({ path: out, sha256: sha256(text) })}\n`);
    expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    expect(await readdir(folder)).toEqual(["facts.json"]);
  });

  it("keeps mode 0600 under a umask that takes the owner's rights away", async () => {
    const before = process.umask(0o777);
    try {
      expect((await run(["--agent", "codex", "--model", "m", "--out", out])).status).toBe(0);
    } finally {
      process.umask(before);
    }
    expect((await stat(out)).mode & 0o777).toBe(0o600);
  });

  it("writes in the folder of the target when the path has `..` behind a link", async () => {
    const real = join(folder, "elsewhere", "records");
    await mkdir(real, { recursive: true });
    await mkdir(join(folder, "elsewhere", "deep"));
    await symlink(join(folder, "elsewhere", "deep"), join(folder, "link"));
    // Read as text this is <folder>/records, and that folder is not there.
    const target = `${folder}/link/../records/facts.json`;
    const result = await run(["--agent", "codex", "--model", "m", "--out", target]);
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(await readdir(real)).toEqual(["facts.json"]);
    expect((await readdir(folder)).sort()).toEqual(["elsewhere", "link"]);
  });

  it("reads a saved catalog with its own source and time", async () => {
    const file = await save("catalog.json", JSON.stringify(CATALOG));
    const result = await run(["--agent", "codex", "--model", "made-up-5", "--catalog", file, "--out", out]);
    expect(result).toMatchObject({ status: 0, calls: NO_CALLS });
    expect((await facts())["maxOutputTokens"]).toStrictEqual({
      value: 100_000,
      source: `codex-app-server@${CATALOG.fingerprint}`,
      observedAt: "2026-12-18T01:02:03.004Z",
    });
  });

  it("reads a saved Pi listing with the time it was told", async () => {
    const file = await save("pi.txt", PI_MODEL_LISTING);
    const result = await run([
      "--agent", "pi", "--model", "acme/swift-1", "--out", out,
      "--pi-listing", file, "--pi-observed-at", PI_OBSERVED_AT,
    ]);
    expect(result).toMatchObject({ status: 0, calls: NO_CALLS });
    expect((await facts())["contextTokens"]).toStrictEqual({
      value: 131_100,
      source: `pi-list-models@sha256:${sha256(PI_MODEL_LISTING)}`,
      observedAt: PI_OBSERVED_AT,
      approximate: true,
    });
  });

  it.each(["codex", "claude", "gemini", "qwen", "crush", "pi", "openrouter"])(
    "reads a saved OpenRouter listing for the agent %s",
    async (agent) => {
      const file = await save("openrouter.json", LIVE_BODY);
      const result = await run([
        "--agent", agent, "--connection", "openrouter", "--model", "acme/swift-1", "--out", out,
        "--openrouter-listing", file, "--openrouter-observed-at", OPENROUTER_OBSERVED_AT,
      ]);
      expect(result).toMatchObject({ status: 0, calls: NO_CALLS });
      expect(await facts()).toMatchObject({
        agent,
        connection: "openrouter",
        inputUsdPerMillion: {
          value: "3",
          source: `openrouter-models@sha256:${sha256(LIVE_BODY)}`,
          observedAt: OPENROUTER_OBSERVED_AT,
        },
      });
    },
  );

  it("answers a model that is not listed with exit status 0", async () => {
    const file = await save("catalog.json", JSON.stringify(CATALOG));
    const result = await run(["--agent", "codex", "--model", "Made-Up-5", "--catalog", file, "--out", out]);
    expect(result.status).toBe(0);
    expect(await facts()).toMatchObject({ listed: { value: false }, maxOutputTokens: UNKNOWN });
  });
});

describe("model facts command refusals", () => {
  const T = PI_OBSERVED_AT;
  /** The arguments after --out; `file` stands for a listing that exists. */
  it.each<[string, string[], string]>([
    ["no agent", ["--model", "m"], "missing_argument"],
    ["no model", ["--agent", "codex"], "missing_argument"],
    ["another agent", ["--agent", "goose", "--model", "m"], "agent"],
    ["another connection", ["--agent", "codex", "--model", "m", "--connection", "vertex"], "connection"],
    ["openrouter on the default connection", ["--agent", "openrouter", "--model", "m", "--connection", "default"], "connection"],
    ["an unknown argument", ["--agent", "codex", "--model", "m", "--verbose"], "unknown_argument"],
    ["a flag without a value", ["--agent", "codex", "--model"], "missing_value"],
    ["one flag twice", ["--agent", "codex", "--agent", "pi", "--model", "m"], "repeated_argument"],
    ["--live twice", [...LIVE, "--live"], "repeated_argument"],
    ["a model id with a space before it", ["--agent", "codex", "--model", " m"], "model"],
    ["a model id with a line feed after it", ["--agent", "codex", "--model", "m\n"], "model"],
    ["a model id that is an address", ["--agent", "codex", "--model", "https://m"], "model"],
    ["a Pi model without a provider", ["--agent", "pi", "--model", "swift-1"], "model"],
    ["a Pi provider without a model", ["--agent", "pi", "--model", "acme/"], "model"],
    ["a catalog for Pi", ["--agent", "pi", "--model", "a/m", "--catalog", "file"], "listing_flag"],
    ["a catalog for OpenRouter", ["--agent", "openrouter", "--model", "m", "--catalog", "file"], "listing_flag"],
    ["a catalog on the connection openrouter", ["--agent", "codex", "--connection", "openrouter", "--model", "m", "--catalog", "file"], "listing_flag"],
    ["a Pi listing for Codex", ["--agent", "codex", "--model", "m", "--pi-listing", "file", "--pi-observed-at", T], "listing_flag"],
    ["a Pi listing on the connection openrouter", ["--agent", "pi", "--connection", "openrouter", "--model", "m", "--pi-listing", "file", "--pi-observed-at", T], "listing_flag"],
    ["an OpenRouter listing on the default connection", ["--agent", "codex", "--model", "m", "--openrouter-listing", "file", "--openrouter-observed-at", T], "listing_flag"],
    ["a live read on the default connection", ["--agent", "codex", "--model", "m", "--live"], "listing_flag"],
    ["two listing flags", ["--agent", "codex", "--model", "m", "--catalog", "file", "--pi-listing", "file", "--pi-observed-at", T], "listing_flag"],
    ["a saved and a live listing", [...LIVE, "--openrouter-listing", "file", "--openrouter-observed-at", T], "listing_flag"],
    ["a Pi listing without its time", ["--agent", "pi", "--model", "a/m", "--pi-listing", "file"], "missing_argument"],
    ["an OpenRouter listing without its time", ["--agent", "openrouter", "--model", "m", "--openrouter-listing", "file"], "missing_argument"],
    ["a Pi time in another form", ["--agent", "pi", "--model", "a/m", "--pi-listing", "file", "--pi-observed-at", "2026-12-20"], "time"],
    ["an OpenRouter time in another form", ["--agent", "openrouter", "--model", "m", "--openrouter-listing", "file", "--openrouter-observed-at", "now"], "time"],
    ["a time without its listing", ["--agent", "pi", "--model", "a/m", "--pi-observed-at", T], "listing_flag"],
    ["--save-listing without --live", ["--agent", "openrouter", "--model", "m", "--save-listing", "/made-up"], "listing_flag"],
    ["a relative path to save the listing", [...LIVE, "--save-listing", "listing.json"], "path"],
    ["a listing that is not there", ["--agent", "codex", "--model", "m", "--catalog", "/made-up/none"], "unreadable_listing"],
  ])("refuses %s as wrong usage", async (_name, args, reason) => {
    const file = await save("listing", "{}");
    await writeFile(out, "old");
    const given = args.map((value) => (value === "file" ? file : value));
    expect(await run(["--out", out, ...given])).toEqual({
      status: 64,
      stdout: "",
      stderr: `MODEL_FACTS_USAGE:${reason}\n`,
      calls: NO_CALLS,
    });
    expect(await readFile(out, "utf8")).toBe("old");
    expect((await readdir(folder)).sort()).toEqual(["facts.json", "listing"]);
  });

  it("refuses a missing or relative --out, and --save-listing on the path of --out", async () => {
    const args = ["--agent", "codex", "--model", "m"];
    expect((await run(args)).stderr).toBe("MODEL_FACTS_USAGE:missing_argument\n");
    expect((await run([...args, "--out", "facts.json"])).stderr).toBe("MODEL_FACTS_USAGE:path\n");
    const same = await run([...LIVE, "--out", out, "--save-listing", join(folder, "x", "..", "facts.json")]);
    expect(same).toMatchObject({ status: 64, stderr: "MODEL_FACTS_USAGE:path\n", calls: NO_CALLS });
    const missing = join(folder, "none", "facts.json");
    expect(await run([...LIVE, "--out", missing, "--save-listing", missing])).toMatchObject({
      status: 64,
      calls: NO_CALLS,
    });
    expect(await readdir(folder)).toEqual([]);
  });

  it("refuses --save-listing on the path of --out through a linked folder", async () => {
    const real = join(folder, "real");
    const alias = join(folder, "alias");
    await mkdir(join(real, "deep"), { recursive: true });
    await symlink(real, alias);
    await symlink(join(real, "deep"), join(folder, "deep"));
    out = join(real, "facts.json");
    await writeFile(out, "old");
    // A listing of a wrong form is saved before it is refused.
    const malformed = async () => new Response('{"models":[]}');
    for (const [target, saved] of [
      [out, join(alias, "facts.json")],
      [join(alias, "facts.json"), out],
      // The system takes `..` from the folder behind the link.
      [out, `${folder}/deep/../facts.json`],
    ] as const) {
      expect(await run([...LIVE, "--out", target, "--save-listing", saved], malformed)).toEqual({
        status: 64,
        stdout: "",
        stderr: "MODEL_FACTS_USAGE:path\n",
        calls: NO_CALLS,
      });
      expect(await readFile(out, "utf8")).toBe("old");
    }
    expect((await run([...LIVE, "--out", out, "--save-listing", join(folder, "facts.json")])).status).toBe(0);
  });

  const catalogText = JSON.stringify(CATALOG);
  it.each<[string, string | Uint8Array]>([
    ["encoding", Buffer.concat([Buffer.from(catalogText), Buffer.from([0xc3])])],
    ["syntax", catalogText.slice(0, -1)],
    ["shape", JSON.stringify({ ...CATALOG, schemaVersion: "other" })],
    ["provider", JSON.stringify({ ...CATALOG, providerId: "claude" })],
    ["duplicate", JSON.stringify({ ...CATALOG, models: [...CATALOG.models, { ...CATALOG.models[0], hidden: true }] })],
    ["fingerprint", JSON.stringify({ ...CATALOG, fingerprint: "sha256:0" })],
    ["time", JSON.stringify({ ...CATALOG, discoveredAt: "2026-12-18" })],
    ["too_large", catalogText.padEnd(MODEL_LISTING_MAX_BYTES + 1, " ")],
  ])("refuses a catalog with the reason %s and leaves the old file alone", async (reason, content) => {
    const file = await save("listing", content);
    await writeFile(out, "old");
    expect(
      await run(["--agent", "codex", "--model", "made-up-5", "--catalog", file, "--out", out]),
    ).toEqual({
      status: 2,
      stdout: "",
      stderr: `MODEL_FACTS_INVALID_INPUT:${reason}\n`,
      calls: NO_CALLS,
    });
    expect(await readFile(out, "utf8")).toBe("old");
    expect((await readdir(folder)).sort()).toEqual(["facts.json", "listing"]);
  });

  it("accepts a catalog file of exactly the byte limit", async () => {
    const file = await save("listing", catalogText.padEnd(MODEL_LISTING_MAX_BYTES, " "));
    const result = await run(["--agent", "codex", "--model", "made-up-5", "--catalog", file, "--out", out]);
    expect(result.status).toBe(0);
    expect((await facts())["listed"]).toMatchObject({ value: true });
  });

  it("reports a failed write and leaves no temporary file", async () => {
    const args = ["--agent", "codex", "--model", "m", "--out"];
    const refused = { status: 4, stdout: "", stderr: "MODEL_FACTS_WRITE_FAILED\n", calls: NO_CALLS };
    expect(await run([...args, join(folder, "none", "facts.json")])).toEqual(refused);
    expect(await readdir(folder)).toEqual([]);
    await mkdir(out);
    expect(await run([...args, out])).toEqual(refused);
    expect(await readdir(folder)).toEqual(["facts.json"]);
    expect(await readdir(out)).toEqual([]);
  });
});

describe("model facts command with a live read", () => {
  const ONE_READ = { fetch: 1, lookup: 1, now: 1 };

  it("reads the list once and the clock once, and saves the answer as it came", async () => {
    const saved = join(folder, "listing.json");
    const result = await run([...LIVE, "--out", out, "--save-listing", saved]);
    expect(result).toMatchObject({ status: 0, stderr: "", calls: ONE_READ });
    expect(await readFile(saved, "utf8")).toBe(LIVE_BODY);
    expect((await stat(saved)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(result.stdout)).toEqual({
      path: out,
      sha256: sha256(await readFile(out)),
      listing: {
        path: saved,
        sha256: sha256(LIVE_BODY),
        bytes: Buffer.byteLength(LIVE_BODY),
        observedAt: NOW,
      },
    });
    expect((await facts())["listed"]).toStrictEqual({
      value: true,
      source: `openrouter-models@sha256:${sha256(LIVE_BODY)}`,
      observedAt: NOW,
    });
  });

  it("prints no listing when none was saved", async () => {
    const result = await run([...LIVE, "--out", out]);
    expect(result).toMatchObject({ status: 0, calls: ONE_READ });
    expect(Object.keys(JSON.parse(result.stdout) as object)).toEqual(["path", "sha256"]);
  });

  it("keeps a complete answer of an unexpected form, and nothing else", async () => {
    await writeFile(out, "old");
    const saved = join(folder, "listing.json");
    const result = await run(
      [...LIVE, "--out", out, "--save-listing", saved],
      async () => new Response('{"models":[]}'),
    );
    expect(result).toEqual({
      status: 2,
      stdout: "",
      stderr: "MODEL_FACTS_INVALID_INPUT:shape\n",
      calls: ONE_READ,
    });
    expect(await readFile(saved, "utf8")).toBe('{"models":[]}');
    expect(await readFile(out, "utf8")).toBe("old");
    expect((await readdir(folder)).sort()).toEqual(["facts.json", "listing.json"]);
  });

  it.each<[string, () => Promise<Response>, string, number, string, number]>([
    ["an oversized answer", async () => new Response(new Uint8Array(MODEL_LISTING_MAX_BYTES + 1)), "93.184.216.34", 2, "MODEL_FACTS_INVALID_INPUT:too_large", 1],
    ["a redirect", async () => new Response(null, { status: 302, headers: { location: "https://openrouter.ai/x" } }), "93.184.216.34", 3, "MODEL_FACTS_LIVE_FAILED:redirect", 1],
    ["status 204", async () => new Response(null, { status: 204 }), "93.184.216.34", 3, "MODEL_FACTS_LIVE_FAILED:status", 1],
    ["status 404", async () => new Response(LIVE_BODY, { status: 404 }), "93.184.216.34", 3, "MODEL_FACTS_LIVE_FAILED:status", 1],
    ["status 429", async () => new Response(LIVE_BODY, { status: 429 }), "93.184.216.34", 3, "MODEL_FACTS_LIVE_FAILED:status", 1],
    ["status 500", async () => new Response(LIVE_BODY, { status: 500 }), "93.184.216.34", 3, "MODEL_FACTS_LIVE_FAILED:status", 1],
    ["a private address", async () => new Response(LIVE_BODY), "192.168.1.4", 3, "MODEL_FACTS_LIVE_FAILED:policy", 0],
    ["a failed transport", async () => Promise.reject(new TypeError("made up")), "93.184.216.34", 3, "MODEL_FACTS_LIVE_FAILED:transport", 1],
  ])("saves nothing after %s", async (_name, respond, address, status, line, fetches) => {
    const saved = join(folder, "listing.json");
    const result = await run([...LIVE, "--out", out, "--save-listing", saved], respond, address);
    expect(result).toEqual({
      status,
      stdout: "",
      stderr: `${line}\n`,
      calls: { fetch: fetches, lookup: 1, now: 0 },
    });
    expect(await readdir(folder)).toEqual([]);
  });

  it("saves nothing after the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = run(
        [...LIVE, "--out", out, "--save-listing", join(folder, "listing.json")],
        () => new Promise(() => undefined),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await pending).toMatchObject({
        status: 3,
        stdout: "",
        stderr: "MODEL_FACTS_LIVE_FAILED:deadline\n",
      });
    } finally {
      vi.useRealTimers();
    }
    expect(await readdir(folder)).toEqual([]);
  });

  it("writes no facts when the listing cannot be saved", async () => {
    const refused = { status: 4, stdout: "", stderr: "MODEL_FACTS_WRITE_FAILED\n" };
    const missing = join(folder, "none", "listing.json");
    expect(await run([...LIVE, "--out", out, "--save-listing", missing])).toMatchObject(refused);
    expect(await readdir(folder)).toEqual([]);
    const taken = join(folder, "taken");
    await mkdir(taken);
    expect(await run([...LIVE, "--out", out, "--save-listing", taken])).toMatchObject(refused);
    expect(await readdir(folder)).toEqual(["taken"]);
    expect(await readdir(taken)).toEqual([]);
  });
});
