import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AcpAdapter,
  AcpError,
  AcpInstanceRefusal,
  StderrTail,
  buildPlainLauncherEnv,
  createPlainAcpLauncher,
  type AcpLauncher,
} from "./index.js";

/** Starts node with `-e` code, collects stdout until the child closes. */
async function run(launcher: AcpLauncher, code: string, args: string[] = [], extra: { cwd?: string; agentHome?: string; env?: Record<string, string> } = {}): Promise<string> {
  const child = launcher.start({ executablePath: process.execPath, argv: ["-e", code, ...args], ...extra });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
  return Buffer.concat(chunks).toString("utf8");
}

describe("plain launcher (gate C10)", () => {
  let dir: string;
  const sentinels = ["ACP_TEST_SENTINEL", "OPENAI_API_KEY", "GITHUB_TOKEN", "ACP_OTHER"];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-launcher-test-"));
    for (const name of sentinels) process.env[name] = `parent-${name}`;
  });
  afterEach(async () => {
    for (const name of sentinels) delete process.env[name];
    await rm(dir, { recursive: true, force: true });
  });

  it("does not pass a sentinel of the parent environment to the child", async () => {
    const out = JSON.parse(await run(createPlainAcpLauncher(), "process.stdout.write(JSON.stringify(process.env))")) as Record<string, string>;
    for (const name of sentinels) expect(out).not.toHaveProperty(name);
    expect(Object.keys(out).filter((name) => !["PWD", "SHLVL", "_", "LC_CTYPE"].includes(name))).toEqual([]);
  });

  it("M1: a parent PATH, LANG, LC_ALL, TMPDIR and NODE_OPTIONS never reach the child; only HOME and the record's entries do", async () => {
    const saved = { ...process.env };
    process.env["PATH"] = `/parent/bin:${process.env["PATH"] ?? ""}`;
    process.env["LANG"] = "xx_XX.UTF-8";
    process.env["LC_ALL"] = "xx_XX.UTF-8";
    process.env["TMPDIR"] = "/parent/tmp";
    process.env["NODE_OPTIONS"] = "--max-old-space-size=64";
    try {
      const out = JSON.parse(await run(createPlainAcpLauncher(), "process.stdout.write(JSON.stringify(process.env))", [], { agentHome: dir, env: { PATH: "/record/bin" } })) as Record<string, string>;
      expect(out["PATH"]).toBe("/record/bin");
      for (const name of ["LANG", "LC_ALL", "TMPDIR", "NODE_OPTIONS"]) expect(out).not.toHaveProperty(name);
      expect(out["HOME"]).toBe(dir);
      const bare = JSON.parse(await run(createPlainAcpLauncher(), "process.stdout.write(JSON.stringify(process.env))")) as Record<string, string>;
      expect(bare).not.toHaveProperty("PATH");
      expect(bare).not.toHaveProperty("NODE_OPTIONS");
    } finally {
      for (const name of ["PATH", "LANG", "LC_ALL", "TMPDIR", "NODE_OPTIONS"]) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
  });

  it("S1: a parent NODE_V8_COVERAGE never reaches the child, and the child's environment is exactly the expected key set", async () => {
    const saved = process.env["NODE_V8_COVERAGE"];
    process.env["NODE_V8_COVERAGE"] = join(dir, "coverage-of-the-parent");
    try {
      const out = JSON.parse(await run(createPlainAcpLauncher(), "process.stdout.write(JSON.stringify(process.env))", [], { agentHome: dir, env: { A: "1" } })) as Record<string, string>;
      expect(Object.keys(out).sort()).toEqual(["A", "HOME"]);
      const bare = JSON.parse(await run(createPlainAcpLauncher(), "process.stdout.write(JSON.stringify(process.env))")) as Record<string, string>;
      expect(Object.keys(bare)).toEqual([]);
      // A record that names the variable itself still gets its own value.
      const named = JSON.parse(await run(createPlainAcpLauncher(), "process.stdout.write(JSON.stringify(process.env))", [], { env: { NODE_V8_COVERAGE: "/record/cov" } })) as Record<string, string>;
      expect(named).toEqual({ NODE_V8_COVERAGE: "/record/cov" });
    } finally {
      if (saved === undefined) delete process.env["NODE_V8_COVERAGE"];
      else process.env["NODE_V8_COVERAGE"] = saved;
    }
  });

  it("P1: the plain launcher refuses to start an agent when the host Node runs with the permission model, and spawns nothing", async () => {
    const marker = join(dir, "started");
    const descriptor = Object.getOwnPropertyDescriptor(process, "permission");
    // Node defines `process.permission` only under `--permission`; the stub stands for that.
    Object.defineProperty(process, "permission", { value: { has: () => true }, configurable: true });
    try {
      const launcher = createPlainAcpLauncher();
      let thrown: unknown;
      try {
        launcher.start({ executablePath: process.execPath, argv: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`] });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(AcpInstanceRefusal);
      expect(thrown).toMatchObject({ reason: "launcher_refused" });
      expect((thrown as AcpInstanceRefusal).issues.join(" ")).toContain("NODE_OPTIONS");
      // sleep-ok: proves an absence: a wrongly started real process would write its marker file within this time
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (descriptor === undefined) delete (process as { permission?: unknown }).permission;
      else Object.defineProperty(process, "permission", descriptor);
    }
    // Without the permission model the same launcher starts the agent.
    expect(await run(createPlainAcpLauncher(), "process.stdout.write('ok')")).toBe("ok");
  });

  it("builds the environment from the record's entries and HOME only", () => {
    expect(buildPlainLauncherEnv({ agentHome: "/data/home", env: { A: "1" } })).toEqual({ A: "1", HOME: "/data/home" });
    expect(buildPlainLauncherEnv({})).toEqual({});
  });

  it("R9: the child gets the record's entries and HOME, and nothing the host adds", async () => {
    const out = JSON.parse(await run(createPlainAcpLauncher(), "process.stdout.write(JSON.stringify(process.env))", [], { agentHome: dir, env: { GOOSE_PROVIDER: "ollama" } })) as Record<string, string>;
    expect(out).toEqual({ GOOSE_PROVIDER: "ollama", HOME: dir });
  });

  it("R9: an env key on the launcher options has no effect, and cannot override HOME or a record entry", async () => {
    const hostile = { env: { ACP_OTHER: "host-value", HOME: "/host/home", GOOSE_PROVIDER: "host" }, stderrTail: undefined } as unknown as Parameters<typeof createPlainAcpLauncher>[0];
    const launcher = createPlainAcpLauncher(hostile);
    const out = JSON.parse(await run(launcher, "process.stdout.write(JSON.stringify(process.env))", [], { agentHome: dir, env: { GOOSE_PROVIDER: "ollama" } })) as Record<string, string>;
    expect(out).toEqual({ GOOSE_PROVIDER: "ollama", HOME: dir });
    // No HOME at all when the instance names none: the host's value is never used.
    const bare = JSON.parse(await run(launcher, "process.stdout.write(JSON.stringify(process.env))")) as Record<string, string>;
    expect(bare).toEqual({});
    expect(() => createPlainAcpLauncher({ env: { "A B": "1" } } as never)).not.toThrow();
    expect((buildPlainLauncherEnv as (...args: unknown[]) => unknown)({ agentHome: "/data/home", env: { A: "1" } }, { env: { A: "2", B: "3" } })).toEqual({ A: "1", HOME: "/data/home" });
  });

  it("keeps the last 8 KiB of the agent's standard error and discards it without a tail", async () => {
    const tail = new StderrTail();
    const code = "process.stderr.write('x'.repeat(20000)); process.stderr.write('END-OF-STDERR')";
    await run(createPlainAcpLauncher({ stderrTail: tail }), code);
    const kept = tail.bytes().toString("utf8");
    expect(kept.length).toBe(8 * 1024);
    expect(kept.endsWith("END-OF-STDERR")).toBe(true);
    // Without a tail the stream is not piped at all: nothing can be kept, and the child has no stderr stream.
    let piped: unknown = "unset";
    const child = createPlainAcpLauncher().start({ executablePath: process.execPath, argv: ["-e", code] });
    piped = child.stderr;
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    expect(piped).toBeNull();
    const second = new StderrTail();
    second.push(Buffer.from("kept"));
    expect(second.size).toBe(4);
  });

  it("starts the executable without a shell: arguments reach it literally", async () => {
    const hostile = ["a;touch pwned", "$(id)", "`id`", "*", "x y", "'q'"];
    const out = JSON.parse(await run(createPlainAcpLauncher(), "process.stdout.write(JSON.stringify(process.argv.slice(1)))", hostile)) as string[];
    expect(out).toEqual(hostile);
  });

  it("starts the process in the working directory of the request", async () => {
    const out = await run(createPlainAcpLauncher(), "process.stdout.write(process.cwd())", [], { cwd: dir });
    expect(out).toBe(dir);
  });

  it("is never the adapter's default: an execution without a launcher from the host is refused", () => {
    expect(() => new AcpAdapter({} as never)).toThrow(AcpError);
    expect(() => new AcpAdapter({ launcher: undefined } as never)).toThrow(/no default launcher/u);
    expect(() => new AcpAdapter(undefined as never)).toThrow(/no default launcher/u);
  });
});
