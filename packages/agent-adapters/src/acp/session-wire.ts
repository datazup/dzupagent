import type { ndJsonStream } from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { TransformStream, type ReadableStream as NodeReadableStream } from "node:stream/web";
import { AcpError } from "./errors.js";
import { reqRec, reqSid } from "./agent-read.js";
import { FrameChecker, type AcpLimits } from "./launcher.js";

/**
 * The agent's stdout as a web stream that counts bytes and frames. A session over a byte or frame limit, or a
 * line that is not a JSON object, is reported through `fail` and ends the stream with that error. The SDK drops
 * a line that is not JSON and waits on; a line that is not JSON-RPC ends the session.
 */
export function meteredInput(
  stdout: Readable,
  limits: AcpLimits,
  fail: (error: AcpError) => void,
): NodeReadableStream<Uint8Array> {
  let wireBytes = 0;
  let frames = 0;
  // A frame is a LINE: every newline counts one, an empty line too, and so does a last line without a newline when
  // the output ends (`tail`: bytes after the last newline).
  let tail = false;
  const lines = new FrameChecker(limits.maxFrameBytes);
  return Readable.toWeb(stdout).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        wireBytes += chunk.byteLength;
        for (const byte of chunk) if (byte === 10) frames++;
        if (chunk.byteLength > 0) tail = chunk[chunk.byteLength - 1] !== 10;
        let error: AcpError | undefined;
        if (wireBytes > limits.maxSessionWireBytes || frames > limits.maxSessionFrames) {
          error = new AcpError("ACP_OUTPUT_LIMIT");
        } else if (!lines.accept(chunk)) {
          error = new AcpError("ACP_FRAME_INVALID");
        }
        if (error) {
          fail(error);
          throw error;
        }
        controller.enqueue(chunk);
      },
      // An unterminated last line is a frame like any other, before the stream is closed for the SDK (which would use
      // it): it is counted first, then checked, in the order of `transform`.
      flush: () => {
        let error: AcpError | undefined;
        if (tail && frames + 1 > limits.maxSessionFrames) error = new AcpError("ACP_OUTPUT_LIMIT");
        else if (!lines.finish()) error = new AcpError("ACP_FRAME_INVALID");
        if (!error) return;
        fail(error);
        throw error;
      },
    }),
  );
}

type SdkStreamArgs = Parameters<typeof ndJsonStream>;

/**
 * The SDK declares its streams with the global `ReadableStream` and `WritableStream` names. With the DOM lib in the
 * program those are the DOM types, without it Node's; the two do not match. Node's streams are handed over through
 * the SDK's own parameter types, so the code type-checks with or without the DOM lib.
 */
export const sdkInput = (stream: NodeReadableStream<Uint8Array>): SdkStreamArgs[1] =>
  stream as unknown as SdkStreamArgs[1];
export const sdkOutput = (stdin: Writable): SdkStreamArgs[0] =>
  Writable.toWeb(stdin) as unknown as SdkStreamArgs[0];

/** True when a permission request is an object that names this session: anything else is cancelled by the caller. */
export function isRequestFor(request: unknown, nativeId: string | undefined): boolean {
  try {
    return reqSid(reqRec(request)["sessionId"]) === nativeId;
  } catch {
    return false;
  }
}
