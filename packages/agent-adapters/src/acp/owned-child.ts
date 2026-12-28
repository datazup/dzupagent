import type { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { AcpError } from "./errors.js";
import type { AcpLimits, AcpProcess } from "./launcher.js";
import { meteredInput, sdkInput, sdkOutput } from "./session-wire.js";

/** Destroys a pipe that exists. A missing or unusable pipe (a launcher may hand back a child without one) is skipped. */
export function destroyPipe(pipe: unknown): void {
  try {
    (pipe as { destroy?: () => void } | null | undefined)?.destroy?.();
  } catch {
    // A pipe that cannot be destroyed is already gone.
  }
}

/** Runs `fn`; a throw (the host's code, or a listener of ours that met a half-built object) ends here. */
function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // Nothing a callback of the child's events may raise can leave this owner.
  }
}

type Raw = Partial<AcpProcess>;
const owners = new WeakMap<object, OwnedChild>();

/**
 * The only holder of a started agent process in the program. The host's launcher returns an object; it is adopted in
 * the statement after `start` returns and from then on every call on it (kill, listener registration, pipe access,
 * pipe destruction, the wait for `close`) goes through this class, which cannot throw: a failure is recorded as the
 * child's failure (`check` reports it), the child is released, and the caller's normal failure path runs. A structural
 * test (`owned-child.structure.test.ts`) fails when a raw call on a host-returned child appears anywhere else.
 */
export class OwnedChild {
  readonly #raw: Raw | undefined;
  readonly #stdin: unknown;
  readonly #stdout: unknown;
  readonly #stderr: unknown;
  readonly #closedPromise: Promise<void>;
  #settleClosed: () => void = () => undefined;
  readonly #closeObservers: (() => void)[] = [];
  #closed = false;
  #failed = false;
  #released = false;
  #stderrTimer: ReturnType<typeof setTimeout> | undefined;

  private constructor(raw: unknown) {
    this.#raw = typeof raw === "object" && raw !== null ? (raw as Raw) : undefined;
    const read = (name: "stdin" | "stdout" | "stderr"): unknown => {
      try {
        return this.#raw?.[name];
      } catch {
        return undefined;
      }
    };
    this.#stdin = read("stdin");
    this.#stdout = read("stdout");
    this.#stderr = read("stderr");
    // The executor calls nothing of the host; `close` is registered below, outside it.
    this.#closedPromise = new Promise<void>((resolve) => {
      this.#settleClosed = resolve;
    });
    if (this.#listen(this.#raw, "once", "close", () => this.#onClosed())) return;
    this.#settleClosed(); // no `close` can be observed: nothing is waited for
  }

  /** Adopts what a launcher returned. Never throws; the same object gives the same owner. */
  static adopt(raw: unknown): OwnedChild {
    const known = typeof raw === "object" && raw !== null ? owners.get(raw) : undefined;
    if (known !== undefined) return known;
    const owner = new OwnedChild(raw);
    if (typeof raw === "object" && raw !== null) owners.set(raw, owner);
    return owner;
  }

  #onClosed(): void {
    this.#closed = true;
    clearTimeout(this.#stderrTimer); // the drain is over: its destruction would be redundant
    for (const observer of this.#closeObservers.splice(0)) safely(observer);
    this.#settleClosed();
  }

  /** Registers `listener` on `target`; a throw is recorded as the child's failure and the child is released. */
  #listen(target: unknown, method: "on" | "once", event: string, listener: () => void): boolean {
    try {
      const register = (target as Record<string, unknown> | undefined)?.[method];
      if (typeof register !== "function") throw new TypeError(`no ${method}`);
      register.call(target, event, () => safely(listener));
      return true;
    } catch {
      this.#failed = true;
      this.release();
      return false;
    }
  }

  /** True when a registration, or the child itself, failed: the child is already released. */
  get failed(): boolean {
    return this.#failed;
  }

  /** Throws `ACP_UNAVAILABLE` when a registration failed, so the caller's own failure path runs. */
  check(): void {
    if (this.#failed) throw new AcpError("ACP_UNAVAILABLE");
  }

  onError(listener: () => void): void {
    this.#listen(this.#raw, "on", "error", listener);
  }

  onExit(listener: () => void): void {
    this.#listen(this.#raw, "once", "exit", listener);
  }

  onClose(listener: () => void): void {
    if (this.#closed) safely(listener);
    else this.#closeObservers.push(listener);
  }

  onStdinError(listener: () => void): void {
    this.#listen(this.#stdin, "on", "error", listener);
  }

  /** After the process exits, destroys its pipes once `ms` have passed (a grandchild may hold stdout open for ever). */
  destroyPipesAfterExit(ms: number): void {
    this.onExit(() => {
      if (this.#closed) return;
      const drain = setTimeout(() => this.#destroyPipes(), ms);
      drain.unref();
      this.onClose(() => clearTimeout(drain));
    });
  }

  #destroyPipes(): void {
    destroyPipe(this.#stdin);
    destroyPipe(this.#stdout);
    destroyPipe(this.#stderr);
  }

  /** True while the process has neither exited nor been killed by a signal (as far as the object says). */
  get alive(): boolean {
    try {
      return this.#raw !== undefined && this.#raw.exitCode == null && this.#raw.signalCode == null;
    } catch {
      return false;
    }
  }

  /** SIGKILL if alive. Never throws. */
  kill(): void {
    try {
      if (this.alive) this.#raw?.kill?.("SIGKILL");
    } catch {
      // A process that cannot be killed again is already dying.
    }
  }

  /**
   * "This child is finished": kills it if alive and destroys each pipe that exists (stderr after `stderrDrainMs`, so
   * bytes written just before a death can still be read). Idempotent; independent of the state of the owner of the
   * session or probe; tolerant of a child that lacks a pipe or any method.
   */
  release(stderrDrainMs = 0): void {
    if (this.#released) return;
    this.#released = true;
    this.kill();
    destroyPipe(this.#stdin);
    destroyPipe(this.#stdout);
    if (stderrDrainMs <= 0 || this.#closed) destroyPipe(this.#stderr); // a closed child has nothing left to drain
    else {
      this.#stderrTimer = setTimeout(() => destroyPipe(this.#stderr), stderrDrainMs);
      this.#stderrTimer.unref();
    }
  }

  /** Waits for the `close` event, at most `boundMs`. The timer does not outlive the wait. */
  async waitClosed(boundMs: number): Promise<void> {
    if (this.#closed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.#closedPromise,
      new Promise<void>((done) => {
        timer = setTimeout(done, boundMs);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }

  /** `release`, then a bounded wait for `close`. */
  reap(boundMs: number): Promise<void> {
    this.release();
    return this.waitClosed(boundMs);
  }

  /**
   * The SDK stream over this child's pipes: stdout metered against `limits` (a violation goes to `fail`), stdin as the
   * sink. A missing or unusable pipe throws here, inside the caller's set-up try, whose catch releases the child.
   */
  ndStream(limits: AcpLimits, fail: (error: AcpError) => void): ReturnType<typeof ndJsonStream> {
    const input = meteredInput(this.#stdout as Readable, limits, fail);
    return ndJsonStream(sdkOutput(this.#stdin as Writable), sdkInput(input), {
      maxMessageBytes: limits.maxFrameBytes,
    });
  }
}
