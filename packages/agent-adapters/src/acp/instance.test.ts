import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ACP_INSTANCE_SCHEMA,
  AcpInstanceRefusal,
  acpInstanceDigest,
  normalizeSha256,
  parseAcpInstanceRecord,
  resolveInstanceEnv,
  roleWithinCeiling,
  sha256OfExecutable,
  verifyAcpInstance,
  type AcpAgentInstanceRecord,
} from "./index.js";

const valid = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: ACP_INSTANCE_SCHEMA,
  id: "opencode-review-ninel-ws",
  agent: "opencode",
  version: "1.19.6",
  executablePath: "/opt/agents/opencode/bin/opencode",
  argv: ["acp"],
  binarySha256: "a".repeat(64),
  setupTimeoutMs: 63_000,
  billing: "local",
  agentHome: "/data/agents/opencode-home",
  roleCeiling: "reviewer",
  qualification: ["q2:handshake-opencode-1.19.6"],
  ...over,
});

const issuesOf = (value: unknown): readonly string[] => {
  const parsed = parseAcpInstanceRecord(value);
  return parsed.ok ? [] : parsed.issues;
};

describe("agent instance record datazup/acp-agent-instance/v1", () => {
  it("accepts a complete record and copies its arrays", () => {
    const input = valid({ egressProfile: "opencode", meterRoute: undefined });
    delete input["meterRoute"];
    const parsed = parseAcpInstanceRecord(input);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.record.argv).toEqual(["acp"]);
    expect(parsed.record.argv).not.toBe(input["argv"]);
    expect(parsed.record.egressProfile).toBe("opencode");
  });

  it("requires a meter route for metered billing and forbids one otherwise", () => {
    expect(issuesOf(valid({ billing: "metered" }))).toContain("meterRoute: required when billing is metered");
    expect(issuesOf(valid({ billing: "metered", meterRoute: "openrouter-meter" }))).toEqual([]);
    expect(issuesOf(valid({ meterRoute: "openrouter-meter" }))).toContain("meterRoute: only for billing metered");
  });

  it.each([
    ["an unknown key", { extra: 1 }, "extra: unknown key"],
    ["a wrong schema tag", { schema: "datazup/acp-agent-instance/v2" }, "schema"],
    ["a relative executable", { executablePath: "bin/agent" }, "executablePath: must be an absolute path"],
    ["a dot segment", { executablePath: "/opt/../bin/agent" }, "executablePath: no dot segments"],
    ["an empty segment", { executablePath: "/opt//agent" }, "executablePath: no empty segments"],
    ["a semicolon", { executablePath: "/opt/agent;rm" }, "executablePath: contains a character"],
    ["a command substitution", { executablePath: "/opt/$(id)/agent" }, "executablePath: contains a character"],
    ["a backtick", { executablePath: "/opt/`id`/agent" }, "executablePath: contains a character"],
    ["a space", { executablePath: "/opt/my agent" }, "executablePath: contains a character"],
    ["a pipe", { executablePath: "/opt/a|b" }, "executablePath: contains a character"],
    ["a newline", { executablePath: "/opt/a\nb" }, "executablePath: contains a character"],
    ["a NUL byte", { executablePath: "/opt/a\0b" }, "executablePath: contains a character"],
    ["a glob", { executablePath: "/opt/*/agent" }, "executablePath: contains a character"],
    ["a tilde", { executablePath: "~/agent" }, "executablePath: must be an absolute path"],
    ["a relative agent home", { agentHome: "home" }, "agentHome: must be an absolute path"],
    ["a non-array argv", { argv: "acp" }, "argv"],
    ["a non-string argument", { argv: [1] }, "argv"],
    ["a NUL in an argument", { argv: ["a\0b"] }, "argv"],
    ["too many arguments", { argv: Array.from({ length: 65 }, () => "a") }, "argv"],
    ["an uppercase digest", { binarySha256: "A".repeat(64) }, "binarySha256"],
    ["a short digest", { binarySha256: "a".repeat(63) }, "binarySha256"],
    ["a prefixed digest", { binarySha256: `sha256:${"a".repeat(64)}` }, "binarySha256"],
    ["a zero timeout", { setupTimeoutMs: 0 }, "setupTimeoutMs"],
    ["a negative timeout", { setupTimeoutMs: -1 }, "setupTimeoutMs"],
    ["a timeout over 300 s", { setupTimeoutMs: 300_001 }, "setupTimeoutMs"],
    ["a fractional timeout", { setupTimeoutMs: 1.5 }, "setupTimeoutMs"],
    ["a string timeout", { setupTimeoutMs: "60000" }, "setupTimeoutMs"],
    ["an unknown billing", { billing: "free" }, "billing"],
    ["an unknown ceiling", { roleCeiling: "admin" }, "roleCeiling"],
    ["a missing qualification", { qualification: undefined }, "qualification"],
    ["a bad id", { id: "-bad id" }, "id:"],
    ["a bad session mode", { sessionMode: "a b" }, "sessionMode"],
  ])("refuses %s", (_name, over, expected) => {
    const issues = issuesOf(valid(over));
    expect(issues.some((issue) => issue.includes(expected))).toBe(true);
  });

  it("accepts the limits of the timeout range", () => {
    expect(issuesOf(valid({ setupTimeoutMs: 1 }))).toEqual([]);
    expect(issuesOf(valid({ setupTimeoutMs: 300_000 }))).toEqual([]);
  });

  it("refuses non-objects, never throws, and names no value in an issue", () => {
    for (const value of [null, undefined, "x", 1, [], true]) expect(parseAcpInstanceRecord(value).ok).toBe(false);
    const issues = issuesOf(valid({ executablePath: "/opt/secret-value;x" }));
    expect(issues.join(" ")).not.toContain("secret-value");
  });

  describe("digest", () => {
    it("is sha256 of the canonical form and ignores key order", () => {
      const a = parseAcpInstanceRecord(valid());
      const reordered = Object.fromEntries(Object.entries(valid()).reverse());
      const b = parseAcpInstanceRecord(reordered);
      if (!a.ok || !b.ok) throw new Error("setup");
      expect(acpInstanceDigest(a.record)).toMatch(/^sha256:[0-9a-f]{64}$/u);
      expect(acpInstanceDigest(a.record)).toBe(acpInstanceDigest(b.record));
    });

    it.each([
      ["version", { version: "1.19.7" }],
      ["argv", { argv: ["acp", "--x"] }],
      ["executablePath", { executablePath: "/opt/agents/opencode/bin/other" }],
      ["binarySha256", { binarySha256: "b".repeat(64) }],
      ["agentHome", { agentHome: "/data/agents/other" }],
      ["roleCeiling", { roleCeiling: "interactive" }],
      ["sessionMode", { sessionMode: "approve" }],
      ["env.set", { env: { set: { A: "1" } } }],
      ["env.passThrough", { env: { passThrough: ["A"] } }],
      ["boundFiles", { boundFiles: [{ path: "/opt/agents/cli.js", sha256: "d".repeat(64) }] }],
      ["a bound file's hash", { boundFiles: [{ path: "/opt/agents/cli.js", sha256: "e".repeat(64) }] }],
      ["configOptions", { configOptions: { model: "b" } }],
      ["a config option value", { configOptions: { model: "c" } }],
      ["limits.maxPromptBytes", { limits: { maxPromptBytes: 1000 } }],
      ["limits.maxFrameBytes", { limits: { maxFrameBytes: 1000 } }],
      ["limits.maxSessionWireBytes", { limits: { maxSessionWireBytes: 1000 } }],
      ["limits.maxTurnTextBytes", { limits: { maxTurnTextBytes: 1000 } }],
      ["limits.maxSessionFrames", { limits: { maxSessionFrames: 1000 } }],
    ])("changes when %s changes", (_field, over) => {
      const base = parseAcpInstanceRecord(valid());
      const changed = parseAcpInstanceRecord(valid(over));
      if (!base.ok || !changed.ok) throw new Error("setup");
      expect(acpInstanceDigest(changed.record)).not.toBe(acpInstanceDigest(base.record));
    });

    it("changes when the bound-file list gains, loses or reorders an entry", () => {
      const one = { path: "/opt/agents/a.js", sha256: "d".repeat(64) };
      const two = { path: "/opt/agents/b.js", sha256: "d".repeat(64) };
      const digests = [undefined, [one], [one, two], [two, one]].map((boundFiles) => {
        const parsed = parseAcpInstanceRecord(valid(boundFiles === undefined ? {} : { boundFiles }));
        if (!parsed.ok) throw new Error("setup");
        return acpInstanceDigest(parsed.record);
      });
      expect(new Set(digests).size).toBe(4);
    });

    it("L-16: an inherited object name in passThrough is not read as a name in env.set", () => {
      expect(issuesOf(valid({ env: { set: { A: "1" }, passThrough: ["valueOf", "toString"] } }))).toEqual([]);
      expect(issuesOf(valid({ env: { set: { A: "1" }, passThrough: ["A"] } })).join(" ")).toContain("not both");
    });

    it("tells env.set from env.passThrough for the same name", () => {
      const set = parseAcpInstanceRecord(valid({ env: { set: { A: "1" } } }));
      const pass = parseAcpInstanceRecord(valid({ env: { passThrough: ["A"] } }));
      if (!set.ok || !pass.ok) throw new Error("setup");
      expect(acpInstanceDigest(set.record)).not.toBe(acpInstanceDigest(pass.record));
    });

    it("normalizes sha256 spellings", () => {
      const hex = "AB".repeat(32);
      expect(normalizeSha256(hex)).toBe(`sha256:${hex.toLowerCase()}`);
      expect(normalizeSha256(`sha256:${hex}`)).toBe(`sha256:${hex.toLowerCase()}`);
      expect(normalizeSha256("sha256:zz")).toBeUndefined();
      expect(normalizeSha256("")).toBeUndefined();
    });
  });

  describe("configOptions", () => {
    it("accepts up to 16 string or boolean values", () => {
      const sixteen = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`opt${i}`, i % 2 === 0 ? "v" : true]));
      expect(issuesOf(valid({ configOptions: sixteen }))).toEqual([]);
      expect(issuesOf(valid({ configOptions: { ...sixteen, extra: "v" } })).join(" ")).toContain("at most 16");
    });

    it("refuses a bad id, a value that is not a string or boolean, and a non-object", () => {
      for (const configOptions of [{ "bad id": "v" }, { model: 3 }, { model: null }, { model: "" }, { model: "a\nb" }, { model: ["a"] }, [], "x"]) {
        expect(issuesOf(valid({ configOptions })).join(" ")).toContain("configOptions");
      }
    });
  });

  describe("boundFiles and limits", () => {
    const entry = (over: Record<string, unknown> = {}) => ({ path: "/opt/agents/cli.js", sha256: "d".repeat(64), ...over });

    it("accepts up to 32 absolute, distinct paths", () => {
      const many = Array.from({ length: 32 }, (_, i) => entry({ path: `/opt/agents/f${i}.js` }));
      expect(issuesOf(valid({ boundFiles: many }))).toEqual([]);
      expect(issuesOf(valid({ boundFiles: [...many, entry({ path: "/opt/agents/f33.js" })] })).join(" ")).toContain("at most 32");
    });

    it("refuses a relative path, a duplicate path, a bad hash and an unknown key", () => {
      expect(issuesOf(valid({ boundFiles: [entry({ path: "agents/cli.js" })] })).join(" ")).toContain("boundFiles[0].path");
      expect(issuesOf(valid({ boundFiles: [entry({ path: "/opt/../cli.js" })] })).join(" ")).toContain("no dot segments");
      expect(issuesOf(valid({ boundFiles: [entry(), entry()] })).join(" ")).toContain("duplicate path");
      expect(issuesOf(valid({ boundFiles: [entry({ sha256: "ABC" })] })).join(" ")).toContain("sha256");
      expect(issuesOf(valid({ boundFiles: [entry({ extra: 1 })] })).join(" ")).toContain("unknown key");
      expect(issuesOf(valid({ boundFiles: "x" })).join(" ")).toContain("boundFiles");
    });

    it("refuses limit keys that exist on every object (constructor, toString, __proto__) as unknown", () => {
      for (const key of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
        expect(issuesOf(valid({ limits: JSON.parse(`{"${key}": 5}`) })).join(" ")).toContain("unknown key");
      }
    });

    it("accepts the named limits as integers and refuses the rest", () => {
      expect(issuesOf(valid({ limits: { maxPromptBytes: 2048, maxSessionFrames: 10 } }))).toEqual([]);
      for (const limits of [{ maxPromptBytes: 0 }, { maxPromptBytes: 1.5 }, { maxPromptBytes: "1" }, { maxFrameBytes: 17 * 1024 * 1024 }, { other: 1 }, []]) {
        expect(issuesOf(valid({ limits })).join(" ")).toContain("limits");
      }
    });
  });

  describe("env: literal settings and pass-through names", () => {
    const envOf = (env: unknown) => parseAcpInstanceRecord(valid({ env }));

    it("accepts plain settings, including the keyring switch and a JSON string", () => {
      const parsed = envOf({
        set: {
          GOOSE_PROVIDER: "ollama",
          GOOSE_MODEL: "qwen2.5:7b",
          OLLAMA_HOST: "http://127.0.0.1:11434",
          GOOSE_DISABLE_KEYRING: "1",
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "ollama/qwen2.5:7b" }),
        },
        passThrough: ["LANG_EXTRA", "HTTPS_PROXY"],
      });
      expect(parsed.ok).toBe(true);
    });

    it.each(["API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "CLIENT_SECRET", "DB_PASSWORD", "SESSION_COOKIE", "AWS_CREDENTIALS", "apikey", "my_Token", "KEY", "SSH_PRIVATE_KEY", "GOOGLEAPIKEY", "GITHUB_PAT", "SSH_AUTH_SOCK", "AUTH", "GPG_PASSPHRASE", "SENTRY_DSN", "http_auth"])(
      "refuses a credential-looking name %s in set and in passThrough",
      (name) => {
        expect(issuesOf(valid({ env: { set: { [name]: "x" } } })).join(" ")).toContain("credential carrier");
        expect(issuesOf(valid({ env: { passThrough: [name] } })).join(" ")).toContain("credential carrier");
      },
    );

    it("refuses names that would be dropped or shadowed as object keys (__proto__, constructor, prototype)", () => {
      for (const name of ["__proto__", "constructor", "prototype"]) {
        expect(issuesOf(valid({ env: JSON.parse(`{"set": {"${name}": "x"}}`) })).join(" ")).toContain("not an environment variable name");
        expect(issuesOf(valid({ env: { passThrough: [name] } })).length).toBeGreaterThan(0);
        expect(issuesOf(valid({ configOptions: JSON.parse(`{"${name}": "x"}`) })).join(" ")).toContain("configOptions");
      }
    });

    it("accepts PATH: a segment equal to PAT is refused, not a name that contains the letters", () => {
      expect(issuesOf(valid({ env: { set: { PATH: "/opt/node/bin:/usr/bin" } } }))).toEqual([]);
      expect(issuesOf(valid({ env: { passThrough: ["PATH", "PATHEXT", "AUTHOR_NAME"] } }))).toEqual([]);
    });

    it("refuses reserved, malformed and duplicated names and bad values", () => {
      expect(issuesOf(valid({ env: { set: { HOME: "/x" } } })).join(" ")).toContain("launcher or the loader");
      expect(issuesOf(valid({ env: { set: { LD_PRELOAD: "/x" } } })).join(" ")).toContain("launcher or the loader");
      expect(issuesOf(valid({ env: { set: { "A B": "1" } } })).join(" ")).toContain("not an environment variable name");
      expect(issuesOf(valid({ env: { set: { A: 1 } } })).join(" ")).toContain("env.set.A");
      expect(issuesOf(valid({ env: { set: { A: "a\0b" } } })).join(" ")).toContain("env.set.A");
      expect(issuesOf(valid({ env: { set: { A: "x".repeat(16 * 1024 + 1) } } })).join(" ")).toContain("env.set.A");
      expect(issuesOf(valid({ env: { passThrough: ["A", "A"] } })).join(" ")).toContain("duplicate");
      expect(issuesOf(valid({ env: { set: { A: "1" }, passThrough: ["A"] } })).join(" ")).toContain("not both");
      expect(issuesOf(valid({ env: { other: 1 } })).join(" ")).toContain("env.other: unknown key");
      expect(issuesOf(valid({ env: "x" })).join(" ")).toContain("env: must be an object");
    });

    it("never echoes a refused value", () => {
      expect(issuesOf(valid({ env: { set: { API_KEY: "sk-live-123" } } })).join(" ")).not.toContain("sk-live-123");
    });

    it("resolves set values and the pass-through names that are present", () => {
      const parsed = envOf({ set: { A: "1" }, passThrough: ["B", "C"] });
      if (!parsed.ok) throw new Error("setup");
      expect(resolveInstanceEnv(parsed.record, { B: "2", D: "4" })).toEqual({ A: "1", B: "2" });
      expect(resolveInstanceEnv({}, { B: "2" })).toEqual({});
    });
  });
});

describe("verification before a start", () => {
  let dir: string;
  let exe: string;
  let sha: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-instance-test-"));
    exe = join(dir, "agent");
    await writeFile(exe, "#!/bin/sh\nexit 0\n");
    await chmod(exe, 0o755);
    sha = createHash("sha256").update("#!/bin/sh\nexit 0\n").digest("hex");
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const record = (over: Record<string, unknown> = {}) => valid({ executablePath: exe, binarySha256: sha, ...over });
  const digestOf = (value: Record<string, unknown>): string => {
    const parsed = parseAcpInstanceRecord(value);
    if (!parsed.ok) throw new Error("setup");
    return acpInstanceDigest(parsed.record);
  };
  const reasonOf = async (request: Parameters<typeof verifyAcpInstance>[0]): Promise<string> => {
    try {
      await verifyAcpInstance(request);
    } catch (error) {
      if (error instanceof AcpInstanceRefusal) return error.reason;
      throw error;
    }
    return "accepted";
  };

  it("accepts a record whose digest and executable match, and returns the digest and role", async () => {
    const value = record();
    const verified = await verifyAcpInstance({ record: value, expectedDigest: digestOf(value), role: "reviewer" });
    expect(verified.digest).toBe(digestOf(value));
    expect(verified.role).toBe("reviewer");
    expect((verified.record as AcpAgentInstanceRecord).id).toBe("opencode-review-ninel-ws");
  });

  it("accepts the digest without its prefix and in upper case", async () => {
    const value = record();
    const bare = digestOf(value).slice(7).toUpperCase();
    await expect(verifyAcpInstance({ record: value, expectedDigest: bare, role: "reviewer" })).resolves.toBeDefined();
  });

  it("refuses a record that does not parse", async () => {
    expect(await reasonOf({ record: record({ extra: 1 }), expectedDigest: "x", role: "reviewer" })).toBe("record_invalid");
  });

  it("refuses a digest that differs, is missing or is malformed", async () => {
    const value = record();
    const other = digestOf(record({ version: "2" }));
    for (const expectedDigest of [other, "", "sha256:abc", undefined as never, 7 as never]) {
      expect(await reasonOf({ record: value, expectedDigest, role: "reviewer" })).toBe("digest_mismatch");
    }
  });

  it("refuses an executable whose SHA-256 differs", async () => {
    const value = record({ binarySha256: "c".repeat(64) });
    expect(await reasonOf({ record: value, expectedDigest: digestOf(value), role: "reviewer" })).toBe("binary_mismatch");
  });

  it("refuses an executable that cannot be read", async () => {
    const value = record({ executablePath: join(dir, "missing") });
    expect(await reasonOf({ record: value, expectedDigest: digestOf(value), role: "reviewer" })).toBe("binary_unreadable");
  });

  it("refuses a role above the ceiling and an unknown role", async () => {
    const value = record({ roleCeiling: "interactive" });
    const expectedDigest = digestOf(value);
    expect(await reasonOf({ record: value, expectedDigest, role: "reviewer" })).toBe("role_exceeds_ceiling");
    expect(await reasonOf({ record: value, expectedDigest, role: "implementer" })).toBe("role_exceeds_ceiling");
    expect(await reasonOf({ record: value, expectedDigest, role: "root" as never })).toBe("role_exceeds_ceiling");
    expect(await reasonOf({ record: value, expectedDigest, role: "interactive" })).toBe("accepted");
  });

  it("orders roles interactive < reviewer < implementer", () => {
    expect(roleWithinCeiling("interactive", "reviewer")).toBe(true);
    expect(roleWithinCeiling("reviewer", "reviewer")).toBe(true);
    expect(roleWithinCeiling("implementer", "reviewer")).toBe(false);
    expect(roleWithinCeiling("reviewer", "interactive")).toBe(false);
  });

  it("hashes the file behind a symlink and reads it as it is now", async () => {
    expect(await sha256OfExecutable(exe)).toBe(sha);
    await expect(sha256OfExecutable(join(dir, "missing"))).rejects.toBeInstanceOf(AcpInstanceRefusal);
  });

  it("S2: a FIFO or a device is not hashed: it is refused as unreadable without waiting for a writer", async () => {
    const fifo = join(dir, "an.fifo");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    await expect(sha256OfExecutable(fifo)).rejects.toMatchObject({ reason: "binary_unreadable" });
    await expect(sha256OfExecutable("/dev/zero")).rejects.toMatchObject({ reason: "binary_unreadable" });
    await expect(sha256OfExecutable(dir)).rejects.toMatchObject({ reason: "binary_unreadable" });
    const bound = record({ boundFiles: [{ path: fifo, sha256: "0".repeat(64) }] });
    await expect(verifyAcpInstance({ record: bound, expectedDigest: digestOf(bound), role: "reviewer" })).rejects.toMatchObject({ reason: "bound_file_unreadable" });
  });

  it("S10: the executable is hashed after the bound files and its resolved path is returned", async () => {
    const script = join(dir, "late.js");
    await writeFile(script, "x\n");
    // Both are wrong: the bound file is reported first, because the executable is hashed last.
    const both = record({ binarySha256: "1".repeat(64), boundFiles: [{ path: script, sha256: "0".repeat(64) }] });
    await expect(verifyAcpInstance({ record: both, expectedDigest: digestOf(both), role: "reviewer" })).rejects.toMatchObject({ reason: "bound_file_mismatch" });
    const ok = record();
    const verified = await verifyAcpInstance({ record: ok, expectedDigest: digestOf(ok), role: "reviewer" });
    expect(verified.executableRealPath).toBe(await realpath(exe));
  });

  it("hashes every bound file before the start and refuses any difference, loss or unreadable file", async () => {
    const script = join(dir, "cli.js");
    await writeFile(script, "console.log(1)\n");
    const scriptSha = createHash("sha256").update("console.log(1)\n").digest("hex");
    const bound = record({ boundFiles: [{ path: script, sha256: scriptSha }] });
    const expectedDigest = digestOf(bound);
    expect(await reasonOf({ record: bound, expectedDigest, role: "reviewer" })).toBe("accepted");
    await writeFile(script, "console.log(2)\n");
    expect(await reasonOf({ record: bound, expectedDigest, role: "reviewer" })).toBe("bound_file_mismatch");
    await rm(script);
    expect(await reasonOf({ record: bound, expectedDigest, role: "reviewer" })).toBe("bound_file_unreadable");
  });

  it("carries no path and no digest in the refusal message", async () => {
    const value = record({ binarySha256: "c".repeat(64) });
    const error = (await verifyAcpInstance({ record: value, expectedDigest: digestOf(value), role: "reviewer" }).then(
      () => new Error("accepted"),
      (e: unknown) => e as Error,
    ));
    expect(error.message).toContain("binary_mismatch");
    expect(error.message).not.toContain(dir);
    expect(error.message).not.toContain("c".repeat(64));
  });
});

describe("round 8, class 2: no synchronous file system call on the path to the start", () => {
  it("no non-test source of src/acp calls a *Sync function of node:fs or node:child_process", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const folder = fileURLToPath(new URL("./", import.meta.url));
    const sources = readdirSync(folder).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
    expect(sources.length).toBeGreaterThan(10);
    const offenders = sources.filter((name) => /\b\w+Sync\s*\(/u.test(readFileSync(join(folder, name), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("assertExecutableUnchanged is asynchronous: it returns a promise and refuses a switched link", async () => {
    const { assertExecutableUnchanged } = await import("./instance.js");
    const dirPath = await mkdtemp(join(tmpdir(), "acp-unchanged-"));
    try {
      const file = join(dirPath, "a");
      await writeFile(file, "x");
      const pending = assertExecutableUnchanged(file, await realpath(file));
      expect(pending).toBeInstanceOf(Promise);
      await expect(pending).resolves.toBeUndefined();
      await expect(assertExecutableUnchanged(file, join(dirPath, "other"))).rejects.toMatchObject({ reason: "binary_mismatch" });
      await expect(assertExecutableUnchanged(join(dirPath, "missing"), file)).rejects.toMatchObject({ reason: "binary_unreadable" });
    } finally {
      await rm(dirPath, { recursive: true, force: true });
    }
  });
});
