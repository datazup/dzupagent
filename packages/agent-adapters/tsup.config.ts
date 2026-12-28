import { builtinModules } from "node:module";
import { defineConfig } from "tsup";

const main = defineConfig({
  entry: {
    index: "src/index.ts",
    "codex-goal-control": "src/codex-goal-control.ts",
    providers: "src/providers.ts",
    "acp/index": "src/acp/index.ts",
    orchestration: "src/orchestration.ts",
    workflow: "src/workflow.ts",
    http: "src/http.ts",
    persistence: "src/persistence.ts",
    learning: "src/learning.ts",
    recovery: "src/recovery.ts",
    routing: "src/routing.ts",
    "pipeline/index": "src/pipeline/index.ts",
    "runs/index": "src/runs/index.ts",
    "integration/index": "src/integration/index.ts",
    "dzupagent/index": "src/dzupagent/index.ts",
    rules: "src/rules.ts",
    skills: "src/skills.ts",
    enrichment: "src/enrichment.ts",
    "hard-budget": "src/hard-budget.ts",
    "fleet-executors/index": "src/fleet-executors/index.ts",
    "subagents/index": "src/subagents/index.ts",
    "introspection/index": "src/introspection/index.ts",
    "observability/dashboard": "src/observability/dashboard.ts",
    // createClineTransport resolves this name relative to its root dist chunk.
    "cline-worker": "src/cline/cline-worker.ts",
    "model-facts-cli": "src/model-facts-cli.ts",
  },
  format: ["esm"],
  dts: false,
  clean: true,
  target: "node20",
  sourcemap: true,
  external: [
    /^@dzupagent\//,
    "@agentclientprotocol/sdk",
    "@anthropic-ai/claude-agent-sdk",
    "@openai/codex-sdk",
    "@earendil-works/pi-coding-agent",
    "@opencode-ai/sdk",
    /^@cline\//,
  ],
});

/**
 * `dzup-acp` ships as ONE self-contained ESM file: the ACP SDK and every
 * `@dzupagent/*` import are inlined, only `node:` builtins stay external, so
 * `node dzup-acp.mjs probe ...` runs from any directory without `node_modules`.
 * `DZUP_ACP_BIN_ONLY=1` builds just this file; `DZUP_ACP_BIN_OUT` moves its folder.
 */
const bin = defineConfig({
  entry: { "dzup-acp": "src/acp/cli-main.ts" },
  outDir: process.env["DZUP_ACP_BIN_OUT"] ?? "dist-bin",
  format: ["esm"],
  platform: "node",
  target: "node18",
  dts: false,
  clean: false,
  splitting: false,
  sourcemap: false,
  minify: false,
  noExternal: [/.*/],
  // Keep `node:` on builtins (tsup strips it by default); the one-file test asserts no other bare import.
  removeNodeProtocol: false,
  esbuildPlugins: [
    {
      // A bundled dependency may spell a builtin without the prefix (`from "crypto"`); write it with `node:`.
      name: "node-prefix",
      setup(build) {
        const names = builtinModules.filter((name) => !name.startsWith("_") && !name.startsWith("node:"));
        const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
        // esbuild reads the filter as a Go regular expression: no `u` flag, no escaped slash.
        build.onResolve({ filter: new RegExp(`^(${escaped.join("|")})$`) }, (args) => ({ path: `node:${args.path}`, external: true }));
      },
    },
  ],
  outExtension: () => ({ js: ".mjs" }),
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __dzupCreateRequire } from 'node:module';\nconst require = __dzupCreateRequire(import.meta.url);",
  },
});

export default process.env["DZUP_ACP_BIN_ONLY"] === "1" ? bin : [main, bin];
