import { randomBytes } from "node:crypto";
import { link, lstat, open, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { openRegularFile, raceAbort } from "./regular-file.js";

/**
 * Reads at most `maxBytes` of a regular file; anything else (a FIFO, a device, a directory) is refused. With a
 * signal the call ends as soon as the signal aborts, even while a read is slow.
 */
export function readBounded(path: string, maxBytes: number, signal?: AbortSignal): Promise<string> {
  return raceAbort(readNow(path, maxBytes, signal), signal);
}

async function readNow(path: string, maxBytes: number, signal?: AbortSignal): Promise<string> {
  const handle = await openRegularFile(path);
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    // A short read is not the end of the file: read until the end or the cap.
    while (total < buffer.length) {
      if (signal?.aborted) throw new Error("aborted");
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) throw new Error("too large");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, total));
  } finally {
    await handle.close();
  }
}

/** The longest the steps before the agent is looked at (checking the output paths, reading the instance file) of `probe` and `digest` may take. */
export const PREPARE_BOUND_MS = 30_000;

/** The longest one awaited file write of `run` and `probe` may take (a stalled file system must not hold a command). */
export const WRITE_BUDGET_MS = 10_000;

/**
 * Why an output file was not published. `exists`: something stands at the path (it was left as it is);
 * `timeout`: the write did not finish within its budget (it may still complete later); `failed`: any other error,
 * including a file system without hard links.
 */
export class PublishError extends Error {
  constructor(readonly reason: "exists" | "timeout" | "failed") {
    super(`publish_${reason}`);
  }
}

/**
 * The state of an output path before anything starts: `free` only when `lstat` says ENOENT. An entry of any kind
 * (file, symlink, dangling symlink, FIFO, socket, device, directory) is `taken`; any other error is `unchecked`.
 * Nothing is opened, followed, removed or replaced. Ends with `EXECUTION_CANCELLED` when `signal` aborts.
 */
export async function outputState(path: string, signal?: AbortSignal): Promise<"free" | "taken" | "unchecked"> {
  try {
    await raceAbort(lstat(path), signal);
    return "taken";
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "free" : "unchecked";
  }
}

/**
 * Creates `path` with `content`, exclusively, within `budgetMs`: a temp file with a random name (flag `wx`, mode
 * 0600, same directory) is written and then hard-linked to `path`; `link` refuses an existing entry of any kind, a
 * dangling symlink included, so nothing at `path` is ever replaced, followed or removed. The temp file (this call's
 * own) is unlinked afterwards. There is no fallback: a file system without hard links is a `failed`.
 * A write that was given up on after the budget may still land later.
 */
export function publishExclusive(path: string, content: string | Uint8Array, budgetMs: number = WRITE_BUDGET_MS): Promise<void> {
  const work = publishNow(path, content);
  work.catch(() => undefined);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PublishError("timeout")), budgetMs);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function publishNow(path: string, content: string | Uint8Array): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
  let handle: FileHandle | undefined;
  let created = false;
  try {
    handle = await open(temp, "wx", 0o600);
    created = true;
    await handle.writeFile(content);
    await handle.close();
    try {
      await link(temp, path);
    } catch (error) {
      throw new PublishError((error as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "failed");
    }
  } catch (error) {
    throw error instanceof PublishError ? error : new PublishError("failed");
  } finally {
    await handle?.close().catch(() => undefined);
    // The temp file is this call's own (random name, created above); the other unlinks of the module are the start
    // check's own two files.
    if (created) await unlink(temp).catch(() => undefined);
  }
}

/** One stderr line for a failed publication: which path, and whether anything was left as it was. */
export function publishFailureLine(command: string, label: string, path: string, error: unknown): string {
  const reason = error instanceof PublishError ? error.reason : "failed";
  if (reason === "exists") return `dzup-acp ${command}: ${label} ${path} exists and was left as it is: no file of this run was written there`;
  if (reason === "timeout") return `dzup-acp ${command}: ${label} ${path} was not written within its time budget (a write given up on may still complete later)`;
  return `dzup-acp ${command}: ${label} ${path} cannot be written`;
}

/** What the start check found: `ok`, or the one thing that would make the publication of an output fail. */
export type PublishCheck = "ok" | "directory" | "name_too_long" | "no_hard_links";

/**
 * Does, for `path`, what `publishExclusive` will do: creates a temp file with exactly the temp name pattern and length
 * of the publication (`.<name>.<16 hex>.tmp`, flag `wx`, mode 0600), hard-links it to a second random name of the same
 * length (`.<name>.<16 hex>.lnk`), and unlinks both. Both are this call's own (random names, created here). A directory
 * that is not writable, a name too long for the temp file, and a file system without hard links are found here, before
 * anything starts.
 */
export async function checkPublishable(path: string): Promise<PublishCheck> {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
  const second = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString("hex")}.lnk`);
  let created = false;
  let linked = false;
  let step: "create" | "link" = "create";
  try {
    const handle = await open(temp, "wx", 0o600);
    created = true;
    await handle.close();
    step = "link";
    await link(temp, second);
    linked = true;
    return "ok";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") return "name_too_long";
    return step === "link" ? "no_hard_links" : "directory";
  } finally {
    // Both files are this call's own: random names, created above.
    if (linked) await unlink(second).catch(() => undefined);
    if (created) await unlink(temp).catch(() => undefined);
  }
}

/** One stderr line for a failed start check of `path` (the longest output name of the command). */
export function publishCheckLine(command: string, label: string, path: string, check: Exclude<PublishCheck, "ok">): string {
  const reason =
    check === "name_too_long"
      ? "its name is too long for the temp file of its publication"
      : check === "no_hard_links"
        ? "the file system does not support hard links, which the publication needs"
        : "the directory is not writable or does not exist";
  return `dzup-acp ${command}: ${label} ${path} cannot be written: ${reason}; nothing was started`;
}
