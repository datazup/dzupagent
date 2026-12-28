import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnedChild } from "./owned-child.js";

class Pipe extends EventEmitter {
  destroyed = false;
  destroy(): void {
    this.destroyed = true;
  }
}
class Child extends EventEmitter {
  exitCode: number | null = null;
  signalCode: string | null = null;
  stdin = new Pipe();
  stdout = new Pipe();
  stderr = new Pipe();
  kill(): boolean {
    return true;
  }
}

describe("the stderr drain timer of OwnedChild.release (R68)", () => {
  afterEach(() => vi.useRealTimers());

  it("is kept while the child runs, destroys stderr when it expires, and leaves no timer", () => {
    vi.useFakeTimers();
    const child = new Child();
    OwnedChild.adopt(child).release(250);
    expect(vi.getTimerCount()).toBe(1);
    expect(child.stderr.destroyed).toBe(false);
    vi.advanceTimersByTime(250);
    expect(child.stderr.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is cleared when the child closes before the drain is over", () => {
    vi.useFakeTimers();
    const child = new Child();
    OwnedChild.adopt(child).release(250);
    expect(vi.getTimerCount()).toBe(1);
    child.emit("close");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(child.stderr.destroyed).toBe(false); // nothing redundant ran
  });

  it("is not created for a child that is already closed: stderr is destroyed at once", () => {
    vi.useFakeTimers();
    const child = new Child();
    const owner = OwnedChild.adopt(child);
    child.emit("close");
    owner.release(250);
    expect(vi.getTimerCount()).toBe(0);
    expect(child.stderr.destroyed).toBe(true);
  });

  it("a second release neither adds a timer nor resets the first", () => {
    vi.useFakeTimers();
    const child = new Child();
    const owner = OwnedChild.adopt(child);
    owner.release(250);
    owner.release(250);
    expect(vi.getTimerCount()).toBe(1);
  });
});
