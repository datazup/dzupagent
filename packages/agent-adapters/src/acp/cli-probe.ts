import { onAbort } from "./abort.js";
import { AcpError } from "./errors.js";
import { AcpInstanceRefusal, acpInstanceDigest, normalizeSha256, parseAcpInstanceRecord } from "./instance.js";
import { createPlainAcpLauncher } from "./launcher.js";
import { probeAcpInstance } from "./probe.js";
import { PREPARE_BOUND_MS, WRITE_BUDGET_MS, checkPublishable, outputState, publishCheckLine, publishExclusive, publishFailureLine } from "./cli-files.js";
import { raceAbort } from "./regular-file.js";
import { absolute, flag, readInstanceFile, type Flags } from "./cli-args.js";
import { EXIT, isInstant } from "./cli-result.js";
import type { CliDeps } from "./cli.js";

/** Signals that end a command like a cancel: terminal close and `kill -HUP` included. */
export const END_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

export async function digestCommand(
  flags: Flags,
  deps: Required<Pick<CliDeps, "signals" | "stdout" | "stderr" | "cwd">>,
): Promise<number> {
  const controller = new AbortController();
  // Like `probe`: the read has a bound of its own; a signal that came first is the cause.
  const state = { timedOut: false, signalled: false };
  const onSignal = (): void => {
    state.signalled = true;
    controller.abort();
  };
  for (const name of END_SIGNALS) deps.signals.on(name, onSignal);
  const timer = setTimeout(() => {
    state.timedOut = true;
    controller.abort();
  }, PREPARE_BOUND_MS);
  try {
    return await digestInner(flags, deps, controller.signal, state);
  } finally {
    clearTimeout(timer);
    for (const name of END_SIGNALS) deps.signals.off(name, onSignal);
  }
}

async function digestInner(
  flags: Flags,
  deps: Required<Pick<CliDeps, "stdout" | "stderr" | "cwd">>,
  signal: AbortSignal,
  state: { readonly timedOut: boolean; readonly signalled: boolean },
): Promise<number> {
  const path = flag(flags, "instance");
  if (path === undefined) {
    deps.stderr("dzup-acp digest: missing --instance");
    return EXIT.usage;
  }
  let record: unknown;
  try {
    record = await readInstanceFile(absolute(path, deps.cwd), signal);
  } catch {
    if (signal.aborted) {
      if (state.timedOut && !state.signalled) {
        deps.stderr("dzup-acp digest: ACP_SETUP_TIMEOUT");
        return EXIT.timedOut;
      }
      deps.stderr("dzup-acp digest: EXECUTION_CANCELLED");
      return EXIT.cancelled;
    }
    deps.stderr("dzup-acp digest: refused: instance file unreadable");
    return EXIT.refusedBeforeStart;
  }
  const parsed = parseAcpInstanceRecord(record);
  if (!parsed.ok) {
    deps.stderr(`dzup-acp digest: refused: record_invalid: ${parsed.issues.join("; ")}`);
    return EXIT.refusedBeforeStart;
  }
  deps.stdout(acpInstanceDigest(parsed.record).slice("sha256:".length));
  return EXIT.ended;
}

export async function probeCommand(
  flags: Flags,
  deps: Required<Pick<CliDeps, "now" | "signals" | "stdout" | "stderr" | "cwd">>,
): Promise<number> {
  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  for (const name of END_SIGNALS) deps.signals.on(name, onSignal);
  try {
    return await probeInner(flags, deps, controller.signal);
  } finally {
    for (const name of END_SIGNALS) deps.signals.off(name, onSignal);
  }
}

async function probeInner(
  flags: Flags,
  deps: Required<Pick<CliDeps, "now" | "stdout" | "stderr" | "cwd">>,
  signal: AbortSignal,
): Promise<number> {
  const missing = ["instance", "out"].filter(
    (name) => flag(flags, name) === undefined,
  );
  if (missing.length > 0) {
    deps.stderr(`dzup-acp probe: missing --${missing.join(", --")}`);
    return EXIT.usage;
  }
  const at = flag(flags, "at") ?? deps.now().toISOString();
  if (!isInstant(at)) {
    return deps.stderr("dzup-acp probe: --at is not an ISO 8601 instant with a zone"), EXIT.usage;
  }
  // Optional: without it the probe trusts the record it is given (it compares the record with itself).
  const expectDigest = flag(flags, "expect-digest");
  const expectedDigest = expectDigest === undefined ? undefined : normalizeSha256(expectDigest);
  if (expectDigest !== undefined && expectedDigest === undefined) {
    deps.stderr("dzup-acp probe: --expect-digest is 64 hex characters, with or without the sha256: prefix");
    return EXIT.usage;
  }
  const out = absolute(flag(flags, "out") as string, deps.cwd);
  const instancePath = absolute(flag(flags, "instance") as string, deps.cwd);
  // Everything before the agent is looked at is bounded: by the signal, and by one set-up budget that starts before
  // the first file access. (The probe's own set-up timeout, from the record, covers the check and the start.)
  const prepare = new AbortController();
  let prepareTimedOut = false;
  const forward = (): void => prepare.abort();
  const offForward = onAbort(signal, forward);
  const prepareTimer = setTimeout(() => {
    prepareTimedOut = true;
    prepare.abort();
  }, PREPARE_BOUND_MS);
  let record: unknown;
  let unreadable = false;
  try {
    // The start check: the output path must be free (ENOENT). Nothing is removed, replaced or opened.
    const state = await outputState(out, prepare.signal);
    if (state !== "free") {
      deps.stderr(
        `dzup-acp probe: ${out} ${state === "taken" ? "already exists" : "cannot be checked"}: nothing was removed or started; pass a fresh --out or remove the file yourself`,
      );
      return EXIT.writeFailed;
    }
    const check = await raceAbort(checkPublishable(out), prepare.signal);
    if (check !== "ok") {
      deps.stderr(publishCheckLine("probe", "the output file", out, check));
      return EXIT.writeFailed;
    }
    try {
      // One snapshot of the instance file: this parsed content serves the check and the probe.
      record = await readInstanceFile(instancePath, prepare.signal);
    } catch {
      if (prepare.signal.aborted) throw new Error("aborted");
      unreadable = true;
    }
  } catch (error) {
    if (!prepare.signal.aborted) throw error;
    // Nothing was started and nothing is written.
    if (prepareTimedOut && !signal.aborted) {
      deps.stderr("dzup-acp probe: ACP_SETUP_TIMEOUT");
      return EXIT.timedOut;
    }
    deps.stderr("dzup-acp probe: EXECUTION_CANCELLED");
    return EXIT.cancelled;
  } finally {
    clearTimeout(prepareTimer);
    offForward();
  }
  if (unreadable) {
    deps.stderr("dzup-acp probe: unreadable");
    return EXIT.refusedBeforeStart;
  }
  let probe;
  try {
    probe = await probeAcpInstance({
      selection: { record },
      launcher: createPlainAcpLauncher(),
      cwd: absolute(flag(flags, "cwd") ?? deps.cwd, deps.cwd),
      withSession: flags.get("session") === true,
      ...(expectedDigest === undefined ? {} : { expectedDigest }),
      at,
      signal,
    });
  } catch (error) {
    if (error instanceof AcpInstanceRefusal) {
      deps.stderr(`dzup-acp probe: refused:${error.reason}${error.issues.length > 0 ? ` (${error.issues.join("; ")})` : ""}`);
      return EXIT.refusedBeforeStart;
    }
    // Its own failures: the failed code, never the refused code.
    const code = error instanceof AcpError ? error.code : "ACP_UNAVAILABLE";
    deps.stderr(`dzup-acp probe: ${code}`);
    if (code === "ACP_SETUP_TIMEOUT") return EXIT.timedOut;
    return code === "EXECUTION_CANCELLED" ? EXIT.cancelled : EXIT.failed;
  }
  try {
    // Exclusive: an entry that appeared at the output path during the probe is never replaced.
    await publishExclusive(out, `${JSON.stringify(probe, null, 2)}\n`, WRITE_BUDGET_MS);
  } catch (error) {
    deps.stderr(publishFailureLine("probe", "the output file", out, error));
    return EXIT.writeFailed;
  }
  deps.stdout(
    `dzup-acp probe: ${probe.agent.name ?? "agent"} ${probe.agent.version ?? ""} protocol ${probe.protocolVersion} in ${probe.startupMs} ms`.replace(
      / +/gu,
      " ",
    ),
  );
  return EXIT.ended;
}