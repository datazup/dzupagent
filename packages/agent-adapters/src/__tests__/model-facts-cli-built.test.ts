import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCatalog } from "../model-catalog-builders.js";
import type { ProviderModelCatalogEntry } from "../model-discovery-types.js";
import {
  OPENROUTER_MODEL_LISTING,
  OPENROUTER_OBSERVED_AT,
} from "./fixtures/openrouter-model-listing-recording.js";
import {
  PI_MODEL_LISTING,
  PI_OBSERVED_AT,
} from "./fixtures/pi-model-listing-recording.js";

/**
 * Runs the built command. The default test task does not build `dist`: without
 * the packaging flag these cases are skipped, never passed; with it (see
 * `test:packaging`) a missing file fails them.
 */
const PACKAGING_ENV_VAR = "DZUPAGENT_PACKAGING_TESTS";
const packagingEnabled = (process.env[PACKAGING_ENV_VAR] ?? "").length > 0;
const COMMAND = join(process.cwd(), "dist/model-facts-cli.js");

/**
 * Replaces what starts a process, opens a socket, resolves a name or fetches,
 * before the command loads. Each attempt is recorded first and then refused,
 * so an attempt whose error is swallowed is still seen.
 */
const RECORDER = `
import childProcess from 'node:child_process'
import dgram from 'node:dgram'
import dns from 'node:dns'
import { appendFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
const deny = (owner, name, label) => {
  owner[name] = () => {
    appendFileSync(process.env.ATTEMPTS_FILE, label + '\\n')
    throw new Error('FORBIDDEN_IN_THIS_TEST')
  }
}
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) deny(childProcess, name, 'process:' + name)
deny(net.Socket.prototype, 'connect', 'socket:connect')
deny(dgram, 'createSocket', 'socket:dgram')
for (const owner of [dns, dns.promises]) {
  for (const name of Object.keys(owner)) {
    if (name === 'lookup' || name.startsWith('resolve')) deny(owner, name, 'dns:' + name)
  }
}
deny(globalThis, 'fetch', 'fetch')
syncBuiltinESMExports()
`;
const CONTROL = `
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
try { spawn(process.execPath, ['--version']) } catch {}
try { connect(9, '127.0.0.1') } catch {}
`;

let folder: string;
let recorder: string;
let attempts: string;
let out: string;

interface Outcome {
  status: number;
  stdout: string;
  stderr: string;
}
function node(args: readonly string[]): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [...args],
      {
        cwd: folder,
        env: { PATH: process.env["PATH"], HOME: folder, TMPDIR: folder, ATTEMPTS_FILE: attempts },
        timeout: 20_000,
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(error);
        else resolve({ status: Number(error?.code ?? 0), stdout, stderr });
      },
    );
  });
}
const watched = (args: readonly string[]) =>
  node(["--import", pathToFileURL(recorder).href, COMMAND, ...args]);

async function save(name: string, content: string): Promise<string> {
  const file = join(folder, name);
  await writeFile(file, content);
  return file;
}
const catalogOf = (...models: ProviderModelCatalogEntry[]) =>
  JSON.stringify(
    createCatalog({
      providerId: "codex",
      source: "codex-app-server",
      completeness: "account-catalog",
      authenticated: true,
      models,
      warnings: [],
    }),
  );
const KEPT = { providerId: "codex", id: "made-up-5", displayName: "Made-up 5" } as const;
const facts = async () => JSON.parse(await readFile(out, "utf8")) as Record<string, unknown>;

describe.skipIf(!packagingEnabled)("built model facts command", () => {
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "model-facts-built-"));
    recorder = await save("recorder.mjs", RECORDER);
    attempts = await save("attempts", "");
    out = join(folder, "facts.json");
    if (packagingEnabled) {
      await access(COMMAND).catch(() => {
        throw new Error(
          `${PACKAGING_ENV_VAR} is set but dist/model-facts-cli.js is missing; run build:verify for @dzupagent/agent-adapters first`,
        );
      });
    }
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("is what the package script runs", async () => {
    const manifest = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts["model-facts"]).toBe("node dist/model-facts-cli.js");
  });

  it.each<[string, () => Promise<string[]>, number]>([
    ["no listing", async () => ["--agent", "codex", "--model", "made-up-5"], 0],
    [
      "a catalog",
      async () => ["--agent", "codex", "--model", "made-up-5", "--catalog", await save("catalog", catalogOf(KEPT))],
      0,
    ],
    [
      "a Pi listing",
      async () => [
        "--agent", "pi", "--model", "acme/swift-1",
        "--pi-listing", await save("pi", PI_MODEL_LISTING), "--pi-observed-at", PI_OBSERVED_AT,
      ],
      0,
    ],
    [
      "an OpenRouter listing",
      async () => [
        "--agent", "openrouter", "--model", "acme/swift-1",
        "--openrouter-listing", await save("openrouter", JSON.stringify(OPENROUTER_MODEL_LISTING)),
        "--openrouter-observed-at", OPENROUTER_OBSERVED_AT,
      ],
      0,
    ],
    [
      "a refused input",
      async () => ["--agent", "codex", "--model", "made-up-5", "--catalog", await save("catalog", "{")],
      2,
    ],
  ])("starts no process and opens no socket with %s", async (_name, args, status) => {
    const result = await watched([...(await args()), "--out", out]);
    expect(await readFile(attempts, "utf8")).toBe("");
    expect(result.status).toBe(status);
    if (status === 0) {
      const digest = createHash("sha256").update(await readFile(out)).digest("hex");
      expect(result).toEqual({
        status,
        stdout: `${JSON.stringify({ path: out, sha256: digest })}\n`,
        stderr: "",
      });
    } else {
      expect(result).toEqual({ status, stdout: "", stderr: "MODEL_FACTS_INVALID_INPUT:syntax\n" });
      expect(await readdir(folder)).not.toContain("facts.json");
    }
  });

  it("would see a process and a socket", async () => {
    const control = await save("control.mjs", CONTROL);
    expect((await node(["--import", pathToFileURL(recorder).href, control])).status).toBe(0);
    expect(await readFile(attempts, "utf8")).toBe("process:spawn\nsocket:connect\n");
  });

  it("knows a model nobody wrote down while it is listed", async () => {
    const id = `fresh-${randomUUID()}`;
    const fresh = { providerId: "codex", id, displayName: id, maxOutputTokens: 4_321 } as const;
    const args = async (catalog: string) => [
      COMMAND, "--agent", "codex", "--model", id, "--catalog", await save("catalog", catalog), "--out", out,
    ];
    expect((await node(await args(catalogOf(KEPT, fresh)))).status).toBe(0);
    expect(await facts()).toMatchObject({
      model: id,
      listed: { value: true },
      maxOutputTokens: { value: 4_321 },
    });
    expect((await node(await args(catalogOf(KEPT)))).status).toBe(0);
    expect(await facts()).toMatchObject({
      listed: { value: false },
      maxOutputTokens: { value: "unknown" },
    });
  });

  it("runs through a symbolic link, as an installed package is", async () => {
    const link = join(folder, "linked.js");
    await symlink(COMMAND, link);
    const result = await node([link, "--agent", "codex", "--model", "m", "--out", out]);
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(await facts()).toMatchObject({ model: "m" });
  });

  it("does nothing when it is only imported", async () => {
    const importer = await save("importer.mjs", `await import(${JSON.stringify(pathToFileURL(COMMAND).href)})\n`);
    const before = await readdir(folder);
    expect(await node([importer, "--agent", "codex", "--model", "m", "--out", out])).toEqual({
      status: 0,
      stdout: "",
      stderr: "",
    });
    expect(await readdir(folder)).toEqual(before);
  });
});
