import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { onAbort } from "./abort.js";
import { AcpError } from "./errors.js";

/**
 * Opens a file for reading and refuses anything that is not a regular file (a FIFO, a device, a directory).
 * The open is non-blocking, so a FIFO with no writer returns at once instead of leaving a thread stuck in
 * `open()` that would keep the process alive after its work is done. The check runs on the open handle, not on
 * the path, so a path swapped between check and open is not followed into a special file.
 */
export async function openRegularFile(path: string): Promise<FileHandle> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("not a regular file");
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Resolves with `work`, or rejects with `EXECUTION_CANCELLED` as soon as `signal` aborts, even while `work` (a file
 * system call that does not return) is still pending. `work` itself is not stopped; its late result is dropped.
 */
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  work.catch(() => undefined);
  if (signal === undefined) return work;
  return new Promise<T>((resolve, reject) => {
    // Subscribe, then look: a signal that is already aborted rejects at once; the listener never outlives `work`.
    const off = onAbort(signal, () => reject(new AcpError("EXECUTION_CANCELLED")));
    work.then(resolve, reject).finally(off);
  });
}
