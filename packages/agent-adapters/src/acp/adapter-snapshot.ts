import type { AdapterConfig, AgentInput } from "@dzupagent/adapter-types";
import type { AcpAdapterOptions, AcpInstanceSelection } from "./acp-adapter.js";
import { snapshotLimits, type AcpLauncher, type AcpLimits } from "./launcher.js";

/** Key of `AgentInput.options` that carries the agent instance of one execution. */
export const ACP_INSTANCE_OPTION = "acpInstance";
/** Key of `AgentInput.options` that keeps the session open after `execute()` so `resumeSession` can follow up. */
export const ACP_KEEP_SESSION_OPTION = "acpKeepSession";

/** Caller controls this adapter cannot apply. Passing a meaningful value is refused, never ignored. */
const UNSUPPORTED_INPUT = [
  "systemPrompt",
  "maxTurns",
  "maxBudgetUsd",
  "resumeSessionId",
  "outputSchema",
  "policyContext",
  "executionControlRequirement",
] as const;

function meaningful(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/** A prompt the session would refuse: not a string, blank, or longer than `maxBytes`. Checked before any process starts. */
export function promptInvalid(prompt: unknown, maxBytes: number): boolean {
  return typeof prompt !== "string" || prompt.trim() === "" || Buffer.byteLength(prompt) > maxBytes;
}

/**
 * Everything one execution takes from the host, read once at the entry of `#run` into own data properties: the input,
 * the adapter's options and the adapter's configuration. Host getters run only here, before the first epoch check and
 * before the opening is registered; after that point the execution reads only this snapshot.
 */
export interface RunSnapshot {
  readonly prompt: unknown;
  readonly signal: AbortSignal | undefined;
  readonly workingDirectory: string | undefined;
  readonly correlationId: string | undefined;
  /** The first input field this adapter cannot apply that carries a meaningful value. */
  readonly unsupported: (typeof UNSUPPORTED_INPUT)[number] | undefined;
  /** The `acpInstance` option as read once, or `undefined` when it is not an object. */
  readonly selection: { readonly role: unknown; readonly record: unknown; readonly expectedDigest: unknown } | undefined;
  readonly keepSession: boolean;
  readonly limits: Partial<AcpLimits> | undefined;
  readonly promptTimeoutMs: number | undefined;
  readonly cancellationGraceMs: number | undefined;
  readonly sessionTtlMs: number | undefined;
  readonly closeAfterTurn: boolean | undefined;
  readonly configWorkingDirectory: string | undefined;
  readonly permissionTimeoutMs: number | undefined;
  /** The host launcher's `start`, read once; it is a callback and is called once. */
  readonly launcherStart: AcpLauncher["start"];
}

/** The one place an execution reads the input, the adapter's options and its configuration. */
export function snapshotRun(
  input: AgentInput,
  adapterOptions: AcpAdapterOptions,
  config: AdapterConfig,
  launcher: AcpLauncher,
): RunSnapshot {
  const reads = input as unknown as Record<string, unknown>;
  const unsupportedValues = UNSUPPORTED_INPUT.map((field) => [field, reads[field]] as const);
  const unsupported = unsupportedValues.find(([, value]) => meaningful(value))?.[0];
  const options = input.options;
  const rawSelected = options?.[ACP_INSTANCE_OPTION] as Partial<AcpInstanceSelection> | undefined;
  const selection =
    typeof rawSelected === "object" && rawSelected !== null
      ? { role: rawSelected.role, record: rawSelected.record, expectedDigest: rawSelected.expectedDigest }
      : undefined;
  const keep = options?.[ACP_KEEP_SESSION_OPTION];
  const interactionPolicy = config.interactionPolicy;
  return {
    prompt: input.prompt,
    signal: input.signal,
    workingDirectory: input.workingDirectory,
    correlationId: input.correlationId,
    unsupported,
    selection,
    keepSession: keep === true,
    limits: snapshotLimits(adapterOptions.limits),
    promptTimeoutMs: adapterOptions.promptTimeoutMs,
    cancellationGraceMs: adapterOptions.cancellationGraceMs,
    sessionTtlMs: adapterOptions.sessionTtlMs,
    closeAfterTurn: adapterOptions.closeAfterTurn,
    configWorkingDirectory: config.workingDirectory,
    permissionTimeoutMs: interactionPolicy?.askCaller?.timeoutMs,
    launcherStart: launcher.start,
  };
}
