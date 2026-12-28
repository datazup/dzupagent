import { describe, expect, it } from "vitest";
import { FrameChecker } from "./launcher.js";

const frame = (id: string): string => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: id, title: "x" } } });

describe("FrameChecker decodes lines without repair (R65)", () => {
  const permission = (optionId: string): string =>
    JSON.stringify({ jsonrpc: "2.0", id: "p1", method: "session/request_permission", params: { sessionId: "s", toolCall: { toolCallId: "t" }, options: [{ optionId, name: "A", kind: "allow_once" }] } });
  const withByte = (text: string, marker: string, byte: number[]): Uint8Array => {
    const i = text.indexOf(marker);
    return Buffer.concat([Buffer.from(text.slice(0, i)), Buffer.from(byte), Buffer.from(text.slice(i + marker.length))]);
  };

  it("a complete line with a byte that is no UTF-8 is refused; the same line with valid text is accepted", () => {
    const good = permission("a");
    expect(new FrameChecker(1 << 20).accept(Buffer.concat([Buffer.from(good), Buffer.from("\n")]))).toBe(true);
    for (const byte of [[0xff], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xf8, 0x88, 0x80, 0x80, 0x80]]) {
      const line = Buffer.concat([withByte(permission("a@@"), "@@", byte), Buffer.from("\n")]);
      expect(new FrameChecker(1 << 20).accept(line), JSON.stringify(byte)).toBe(false);
    }
  });

  it("the unterminated tail is decoded the same way", () => {
    const checker = new FrameChecker(1 << 20);
    expect(checker.accept(withByte(permission("a@@"), "@@", [0xff]))).toBe(true);
    expect(checker.finish()).toBe(false);
    const ok = new FrameChecker(1 << 20);
    ok.accept(Buffer.from(permission("a")));
    expect(ok.finish()).toBe(true);
  });

  it("a multi-byte character cut by a chunk boundary is complete when the line is, and a line that starts with a BOM is refused", () => {
    const text = Buffer.from(`${permission("caf\u00e9")}\n`);
    const cut = text.indexOf(0xc3) + 1;
    const checker = new FrameChecker(1 << 20);
    expect(checker.accept(text.subarray(0, cut))).toBe(true);
    expect(checker.accept(text.subarray(cut))).toBe(true);
    expect(new FrameChecker(1 << 20).accept(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(permission("a")), Buffer.from("\n")]))).toBe(false);
  });
});

describe("one rule for a line over the limit, whatever the chunk boundaries (R66)", () => {
  const limit = 200;
  const long = `{"x":"${"y".repeat(limit)}`; // malformed and over the limit
  const small = frame("a");

  it("an over-long malformed line is left to the SDK in one chunk, in several chunks and as the tail", () => {
    const whole = Buffer.from(`${long}\n`);
    expect(new FrameChecker(limit).accept(whole)).toBe(true);
    for (const size of [1, 7, 150, 199, 200, 201, whole.length - 1]) {
      const checker = new FrameChecker(limit);
      let ok = true;
      for (let i = 0; i < whole.length; i += size) ok = checker.accept(whole.subarray(i, i + size)) && ok;
      expect(ok, `chunk ${size}`).toBe(true);
    }
    const tail = new FrameChecker(limit);
    expect(tail.accept(Buffer.from(long))).toBe(true);
    expect(tail.finish()).toBe(true);
    const tailOneChunkLine = new FrameChecker(limit);
    expect(tailOneChunkLine.accept(Buffer.from(`${long}\n${small}\n`))).toBe(true);
  });

  it("the limit is on the line, so a line of exactly the limit is checked and one byte more is not", () => {
    const bad = (n: number): Buffer => Buffer.from(`{${"x".repeat(n - 1)}`); // not JSON
    expect(new FrameChecker(limit).accept(Buffer.concat([bad(limit), Buffer.from("\n")]))).toBe(false);
    expect(new FrameChecker(limit).accept(Buffer.concat([bad(limit + 1), Buffer.from("\n")]))).toBe(true);
    const split = new FrameChecker(limit);
    expect(split.accept(bad(limit))).toBe(true);
    expect(split.accept(Buffer.from("\n"))).toBe(false);
    const splitOver = new FrameChecker(limit);
    expect(splitOver.accept(bad(limit))).toBe(true);
    expect(splitOver.accept(Buffer.from("z\n"))).toBe(true);
  });

  it("a line after an over-long one is checked again", () => {
    const checker = new FrameChecker(limit);
    expect(checker.accept(Buffer.from(`${long}\n`))).toBe(true);
    expect(checker.accept(Buffer.from("{broken\n"))).toBe(false);
  });
});

describe("a deeply nested line is a refusal or a pass, never an exception (R67)", () => {
  it("JSON.parse inside the checker is guarded: 100000 nested arrays in a frame do not throw", () => {
    const deep = `${"[".repeat(100_000)}${"]".repeat(100_000)}`;
    const line = `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"plan","entries":[],"_meta":${deep}}}}\n`;
    let result: boolean | undefined;
    expect(() => { result = new FrameChecker(1 << 20).accept(Buffer.from(line)); }).not.toThrow();
    expect(typeof result).toBe("boolean");
  });
});
