import { basename } from "node:path";
import { AcpAdapter, ACP_INSTANCE_OPTION } from "./acp-adapter.js";
import {
  acpInstanceDigest,
  parseAcpInstanceRecord,
  normalizeSha256,
} from "./instance.js";
import { DEFAULT_LIMITS, StderrTail, createPlainAcpLauncher } from "./launcher.js";
import { WRITE_BUDGET_MS, checkPublishable, outputState, publishCheckLine, publishExclusive, publishFailureLine, readBounded } from "./cli-files.js";
import { raceAbort } from "./regular-file.js";
import { absolute, cleanLine, flag, parseFlags, readInstanceFile, type Flags } from "./cli-args.js";
import { END_SIGNALS, digestCommand, probeCommand } from "./cli-probe.js";
import {
  EXIT,
  buildLaneResult,
  configSummary,
  defaultPacket,
  endingFromFailure,
  exitOf,
  isInstant,
  isPacketId,
  sha256,
  type Ending,
} from "./cli-result.js";

export { EXIT, buildLaneResult };

const PROGRAM_VERSION = "dzup-acp 1 (acp protocol 1)";
const MIN_NODE_MAJOR = 18;
const MAX_DEADLINE_SECONDS = 900;
const DISPOSE_BOUND_MS = 5_000;
/** After an early signal or deadline: the longest the result may take to be published. */
const EARLY_END_BUDGET_MS = 2_000;

interface Signals {
  on(signal: "SIGTERM" | "SIGINT" | "SIGHUP", listener: () => void): unknown;
  off(signal: "SIGTERM" | "SIGINT" | "SIGHUP", listener: () => void): unknown;
}

export interface CliDeps {
  readonly now?: () => Date;
  readonly signals?: Signals;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly cwd?: string;
  readonly nodeVersion?: string;
}


type RunDeps = Required<Pick<CliDeps, "now" | "signals" | "stdout" | "stderr" | "cwd">>;

/** The first thing that aborted the run, and the deadline timer. A later cause never replaces the first. */
interface RunState {
  cause?: "signal" | "deadline";
  timer?: NodeJS.Timeout;
}

async function runCommand(flags: Flags, deps: RunDeps): Promise<number> {
  // Signal handling comes first and stays until the run has written its result.
  const controller = new AbortController();
  const state: RunState = {};
  const onSignal = (): void => {
    state.cause ??= "signal";
    controller.abort();
  };
  for (const name of END_SIGNALS) deps.signals.on(name, onSignal);
  try {
    return await runInner(flags, deps, controller, state);
  } finally {
    clearTimeout(state.timer);
    for (const name of END_SIGNALS) deps.signals.off(name, onSignal);
  }
}

async function runInner(
  flags: Flags,
  deps: RunDeps,
  controller: AbortController,
  state: RunState,
): Promise<number> {
  const required = [
    "instance",
    "expect-digest",
    "role",
    "prompt-file",
    "cwd",
    "result-file",
    "deadline-seconds",
    "contained-by",
  ];
  const missing = required.filter((name) => flag(flags, name) === undefined);
  if (missing.length > 0) {
    deps.stderr(`dzup-acp run: missing --${missing.join(", --")}`);
    return EXIT.usage;
  }
  const role = flag(flags, "role");
  // A malformed digest is a usage error here as it is in `probe`: it is checked before any file is touched.
  const expected = normalizeSha256(flag(flags, "expect-digest") as string);
  if (expected === undefined) {
    deps.stderr("dzup-acp run: --expect-digest is 64 hex characters, with or without the sha256: prefix");
    return EXIT.usage;
  }
  const deadlineSeconds = Number(flag(flags, "deadline-seconds"));
  if (role !== "reviewer" && role !== "interactive") {
    deps.stderr("dzup-acp run: --role is reviewer or interactive");
    return EXIT.usage;
  }
  if (
    !Number.isInteger(deadlineSeconds) ||
    deadlineSeconds < 1 ||
    deadlineSeconds > MAX_DEADLINE_SECONDS
  ) {
    deps.stderr(
      `dzup-acp run: --deadline-seconds is a whole number from 1 to ${MAX_DEADLINE_SECONDS}`,
    );
    return EXIT.usage;
  }
  const workDir = absolute(flag(flags, "cwd") as string, deps.cwd);
  const resultFile = absolute(flag(flags, "result-file") as string, deps.cwd);
  const containedBy = flag(flags, "contained-by") as string;
  const now = deps.now();
  const at = flag(flags, "at") ?? now.toISOString();
  const packet = flag(flags, "packet") ?? defaultPacket(now);
  if (!isPacketId(packet)) {
    return deps.stderr("dzup-acp run: --packet does not match the lane-result packet grammar"), EXIT.usage;
  }
  if (!isInstant(at)) {
    return deps.stderr("dzup-acp run: --at is not an ISO 8601 instant with a zone"), EXIT.usage;
  }
  const instancePath = absolute(flag(flags, "instance") as string, deps.cwd);
  const promptPath = absolute(flag(flags, "prompt-file") as string, deps.cwd);
  const answerFile = `${resultFile}.answer.txt`;
  const outputs = [resultFile, answerFile, `${resultFile}.agent-stderr.txt`];
  // The deadline starts here, before the first file access, and covers every step below.
  state.timer = setTimeout(() => {
    state.cause ??= "deadline";
    controller.abort();
  }, deadlineSeconds * 1000);
  const abortEnding = (): Ending =>
    state.cause === "deadline"
      ? { kind: "timed_out", code: "DEADLINE" }
      : { kind: "cancelled", code: "EXECUTION_CANCELLED" };

  let instanceDigest = "";
  let refusedPermissions = 0;
  let answerRef: string | undefined;
  let promptSent = false;
  let configList = "";
  let stderrBytes = 0;
  let writeFailed = false;

  const finish = async (ending: Ending, budgetMs: number = WRITE_BUDGET_MS): Promise<number> => {
    const result = buildLaneResult(ending, {
      packet,
      at,
      instanceDigest,
      containedBy,
      answerRef,
      refusedPermissions,
      stderrBytes,
      configOptions: promptSent ? configList : undefined,
    });
    try {
      // Exclusive: an entry that appeared at the result path during the run is never replaced.
      await publishExclusive(resultFile, `${JSON.stringify(result, null, 2)}\n`, budgetMs);
    } catch (error) {
      deps.stderr(publishFailureLine("run", "the result file", resultFile, error));
      return EXIT.writeFailed;
    }
    const exit = writeFailed ? EXIT.writeFailed : exitOf(ending);
    // Every refusal prints its reason, like `probe` does (one line; `cleanLine` makes it safe).
    if (ending.kind === "refused") {
      deps.stderr(`dzup-acp run: refused:${ending.reason ?? ending.code}${ending.detail === undefined ? "" : ` (${ending.detail})`}`);
    }
    deps.stdout(`dzup-acp run: ${ending.kind} (exit ${exit})`);
    return exit;
  };

  /**
   * The start check: every output path must be free (ENOENT). Nothing is removed, replaced or opened. Returns the exit
   * code to stop with, or `undefined`.
   */
  const startCheck = async (signal: AbortSignal): Promise<number | undefined> => {
    for (const output of outputs) {
      const state = await outputState(output, signal);
      if (state !== "free") {
        deps.stderr(
          `dzup-acp run: ${output} ${state === "taken" ? "already exists" : "cannot be checked"}: nothing was removed or started; pass a fresh --result-file or remove the file yourself`,
        );
        return EXIT.writeFailed;
      }
    }
    // The longest output name decides: its temp name is the longest one the publications will need.
    const longest = outputs.reduce((a, b) => (basename(b).length > basename(a).length ? b : a));
    const check = await raceAbort(checkPublishable(longest), signal);
    if (check !== "ok") {
      deps.stderr(publishCheckLine("run", "the output file", longest, check));
      return EXIT.writeFailed;
    }
    return undefined;
  };

  // The start check comes first (under the signal and the deadline), then one snapshot of the instance file: read
  // once; the same parsed content serves the verification and the run.
  let record: unknown;
  let recordUnreadable = false;
  try {
    const stop = await startCheck(controller.signal);
    if (stop !== undefined) return stop;
    try {
      record = await readInstanceFile(instancePath, controller.signal);
    } catch {
      if (controller.signal.aborted) throw new Error("aborted");
      recordUnreadable = true;
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    // A signal or the deadline came before the start check or the read finished. No check is needed for safety:
    // publication is exclusive. The result is published within a short budget; an entry at the result path (or an
    // expired budget) ends with exit 16 and one line. The sidecars are not touched.
    return finish(abortEnding(), EARLY_END_BUDGET_MS);
  }
  let prompt: string;
  let parsed: ReturnType<typeof parseAcpInstanceRecord> | undefined;
  try {
    if (recordUnreadable) throw new Error("unreadable");
    parsed = parseAcpInstanceRecord(record);
    // The record's own prompt cap wins (as in the adapter): up to its ceiling of 16 MiB, otherwise the 1 MiB default.
    const promptCap = parsed.ok
      ? (parsed.record.limits?.maxPromptBytes ?? DEFAULT_LIMITS.maxPromptBytes)
      : DEFAULT_LIMITS.maxPromptBytes;
    prompt = await readBounded(promptPath, promptCap, controller.signal);
  } catch {
    if (controller.signal.aborted) return finish(abortEnding());
    return finish({
      kind: "refused",
      code: "ACP_INSTANCE_INVALID",
      reason: "input_unreadable",
    });
  }
  if (parsed?.ok) [instanceDigest, configList] = [acpInstanceDigest(parsed.record), configSummary(parsed.record.configOptions)];
  if (prompt.trim() === "") {
    return finish({ kind: "refused", code: "ACP_PROMPT_INVALID", reason: "prompt_invalid" });
  }
  if (controller.signal.aborted) return finish(abortEnding());

  const stderrTail = new StderrTail();
  const adapter = new AcpAdapter({
    launcher: createPlainAcpLauncher({ stderrTail }),
    promptTimeoutMs: MAX_DEADLINE_SECONDS * 1000,
  });
  // Set by the terminal event of the stream. A stream that ends without one is a failure; whether a prompt was sent
  // is decided after the loop, from what was seen.
  let ending: Ending | undefined;
  try {
    // Only prompt, directory, signal and instance are passed.
    const stream = adapter.execute({
      prompt,
      workingDirectory: workDir,
      signal: controller.signal,
      options: {
        [ACP_INSTANCE_OPTION]: { record, expectedDigest: expected, role },
      },
    });
    for await (const event of stream) {
      if (event.type === "adapter:started") {
        promptSent = true;
      } else if (event.type === "adapter:interaction_required") {
        // No person is here: every permission request is refused at once. It is counted when its resolution is seen.
        adapter.refuseInteraction(event.interactionId);
      } else if (event.type === "adapter:interaction_resolved") {
        // One rule for both roles: nothing in this program grants a permission, so every resolution is a refusal. A
        // request that ended without a resolution event (a session that ended first) is not counted.
        refusedPermissions++;
      } else if (event.type === "adapter:completed") {
        const stopReason = (event as { stopReason?: unknown }).stopReason;
        ending = {
          kind: "ended",
          stopReason: typeof stopReason === "string" ? stopReason : "end_turn",
          text: event.result,
        };
      } else if (event.type === "adapter:failed") {
        const code = String((event as { code?: unknown }).code ?? "ACP_PROMPT_FAILED");
        ending = endingFromFailure(code, event.error, state.cause === "deadline", promptSent);
      }
    }
  } catch {
    ending = { kind: "failed", code: "ACP_PROMPT_FAILED", beforePrompt: !promptSent };
  } finally {
    // Bounded: a stuck close must not keep the run from writing its result.
    let disposeTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      adapter.dispose(),
      new Promise<void>((done) => {
        disposeTimer = setTimeout(done, DISPOSE_BOUND_MS);
      }),
    ]).catch(() => undefined);
    clearTimeout(disposeTimer);
  }
  ending ??= { kind: "failed", code: "ACP_PROMPT_FAILED", beforePrompt: !promptSent };
  if (ending.kind === "ended") {
    try {
      await publishExclusive(answerFile, ending.text, WRITE_BUDGET_MS);
      answerRef = `${answerFile} sha256:${sha256(ending.text)}`;
    } catch (error) {
      deps.stderr(publishFailureLine("run", "the answer file", answerFile, error));
      writeFailed = true;
      ending = { kind: "failed", code: "ANSWER_FILE_WRITE", beforePrompt: false };
    }
  }
  // Read once: the count in the result and the bytes in the file are the same buffer.
  const stderrKept = stderrTail.bytes();
  stderrBytes = stderrKept.length;
  if (exitOf(ending) !== EXIT.ended && stderrKept.length > 0) {
    // Only in a file next to the result: never in the result record or in an event.
    const stderrFile = `${resultFile}.agent-stderr.txt`;
    try {
      await publishExclusive(stderrFile, stderrKept, WRITE_BUDGET_MS);
    } catch (error) {
      deps.stderr(publishFailureLine("run", "the agent stderr file", stderrFile, error));
      writeFailed = true;
    }
  }
  const code = await finish(ending);
  return writeFailed ? EXIT.writeFailed : code;
}


/** Runs `dzup-acp`. Returns the exit code; never calls `process.exit`. */
export async function main(
  argv: readonly string[],
  deps: CliDeps = {},
): Promise<number> {
  // The host's `deps` is read here, once per field; every command below gets plain objects built from these values.
  const { now: hostNow, signals: hostSignals, stdout: hostStdout, stderr: hostStderr, cwd: hostCwd, nodeVersion: hostNodeVersion } = deps;
  // Every printed line passes through `cleanLine`: agent-named and input-named text cannot forge lines or drive the terminal.
  const rawOut = hostStdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const rawErr = hostStderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const stdout = (line: string): void => rawOut(cleanLine(line));
  const stderr = (line: string): void => rawErr(cleanLine(line));
  const major = Number(
    (hostNodeVersion ?? process.versions.node).split(".")[0],
  );
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    stderr(`dzup-acp needs Node ${MIN_NODE_MAJOR} or newer`);
    return EXIT.nodeTooOld;
  }
  const [command, ...rest] = argv;
  if (command === "--version" || command === "version") {
    stdout(PROGRAM_VERSION);
    return EXIT.ended;
  }
  if (command !== "probe" && command !== "run" && command !== "digest") {
    stderr(
      "usage: dzup-acp probe --instance <file> [--expect-digest <sha256>] [--session] --out <file> | dzup-acp run --instance <file> --expect-digest <sha256> --role reviewer|interactive --prompt-file <file> --cwd <dir> --result-file <file> --deadline-seconds <n> --contained-by <text> | dzup-acp digest --instance <file> | dzup-acp --version",
    );
    return EXIT.usage;
  }
  const flags = parseFlags(command, rest);
  if (typeof flags === "string") return stderr(`dzup-acp ${command}: ${flags}`), EXIT.usage;
  const common = {
    now: hostNow ?? (() => new Date()),
    stdout,
    stderr,
    cwd: hostCwd ?? process.cwd(),
  };
  const signals = hostSignals ?? process;
  try {
    if (command === "digest") return await digestCommand(flags, { ...common, signals });
    return command === "probe"
      ? await probeCommand(flags, { ...common, signals })
      : await runCommand(flags, { ...common, signals });
  } catch {
    // Never an unhandled rejection: one line and the failed code.
    stderr(`dzup-acp ${command}: internal error`);
    return EXIT.failed;
  }
}
