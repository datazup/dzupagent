import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { openRegularFile } from "./regular-file.js";

// File checks of an agent instance (hashing, the last look at the executable) and the one-read snapshot of a record.
// `AcpInstanceRefusal` is imported from instance.ts at run time only (a class used inside functions), so there is no cycle at load.
import { AcpInstanceRefusal } from "./instance.js";

/** The most bytes of one file that is hashed (an executable or a bound file); a larger one is `binary_unreadable`. */
export const MAX_HASHED_FILE_BYTES = 4 * 1024 ** 3;

/**
 * SHA-256 and resolved path of the regular file behind `path`. Throws `AcpInstanceRefusal('binary_unreadable')`. The
 * signal is looked at before every read, so a cancelled or timed-out caller leaves no hash running; the byte cap ends
 * a file that is very large or grows while it is read.
 */
export async function hashRegularFile(path: string, signal?: AbortSignal, maxBytes = MAX_HASHED_FILE_BYTES): Promise<{ readonly hash: string; readonly real: string }> {
  try {
    const real = await realpath(path);
    const hash = createHash("sha256");
    // A regular file only: a FIFO or a device is refused instead of read (it could block or never end).
    const handle = await openRegularFile(real);
    try {
      const chunk = Buffer.alloc(64 * 1024);
      let total = 0;
      for (;;) {
        if (signal?.aborted) throw new Error("aborted");
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) throw new Error("too large");
        hash.update(chunk.subarray(0, bytesRead));
      }
    } finally {
      await handle.close();
    }
    return { hash: hash.digest("hex"), real };
  } catch {
    throw new AcpInstanceRefusal("binary_unreadable");
  }
}

/** SHA-256 of the regular file behind `path`, following symlinks. Throws `AcpInstanceRefusal('binary_unreadable')`. */
export async function sha256OfExecutable(path: string, signal?: AbortSignal, maxBytes?: number): Promise<string> {
  return (await hashRegularFile(path, signal, maxBytes)).hash;
}

/**
 * The last step before the process is started: the path of the executable must still resolve to the file that was
 * hashed. A `current` link switched after the hash is refused. It is asynchronous (a stalled file system must not
 * block the thread, so a caller can race it against its cancellation) and the caller starts the process in the same
 * synchronous step that follows it. It narrows the window between check and start to that step; it does not close
 * it (a file replaced in place under the same resolved path is not seen).
 */
export async function assertExecutableUnchanged(executablePath: string, verifiedRealPath: string): Promise<void> {
  let now: string;
  try {
    now = await realpath(executablePath);
  } catch {
    throw new AcpInstanceRefusal("binary_unreadable");
  }
  if (now !== verifiedRealPath) throw new AcpInstanceRefusal("binary_mismatch");
}


const MAX_SNAPSHOT_NODES = 20_000;
const MAX_SNAPSHOT_DEPTH = 8;

/** One read of an untrusted value into plain data (null-prototype objects, arrays, strings, numbers, booleans). Throws on anything else or on too much. */
export function plainSnapshot(value: unknown): unknown {
  let nodes = 0;
  const walk = (item: unknown, depth: number): unknown => {
    if (++nodes > MAX_SNAPSHOT_NODES) throw new Error("size");
    if (item === undefined || item === null || typeof item === "string" || typeof item === "number" || typeof item === "boolean") return item;
    if (typeof item !== "object" || depth >= MAX_SNAPSHOT_DEPTH) throw new Error("type");
    if (Array.isArray(item)) {
      const length = item.length;
      if (length > MAX_SNAPSHOT_NODES) throw new Error("size");
      const copy: unknown[] = [];
      for (let i = 0; i < length; i++) copy.push(walk((item as unknown[])[i], depth + 1));
      return copy;
    }
    const copy = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(item)) copy[key] = walk((item as Record<string, unknown>)[key], depth + 1);
    return copy;
  };
  return walk(value, 0);
}

