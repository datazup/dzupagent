import { describe, expect, it } from "vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { AgentEvent } from "@dzupagent/adapter-types";
import { AcpError } from "./errors.js";
import {
  AcpUpdateMapper,
  isStopReason,
  permissionInteractionEvent,
  permissionResolvedEvent,
} from "./event-mapping.js";

function mapper() {
  return new AcpUpdateMapper({ sessionId: "local", correlationId: "corr" });
}

const text = (value: string): SessionUpdate => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: value },
});

describe("ACP update mapping (DD-8)", () => {
  it("maps the started event with the local session id and the resume flag", () => {
    expect(mapper().started(true, 5)).toEqual({
      type: "adapter:started",
      providerId: "acp",
      sessionId: "local",
      timestamp: 5,
      isResume: true,
      correlationId: "corr",
    });
  });

  it("maps text chunks to stream deltas and counts their bytes", () => {
    const m = mapper();
    expect(m.map(text("héllo"), 1)).toEqual([
      {
        type: "adapter:stream_delta",
        providerId: "acp",
        content: "héllo",
        timestamp: 1,
        correlationId: "corr",
      },
    ]);
    m.map(text("!"), 2);
    expect(m.text).toBe("héllo!");
    expect(m.textBytes).toBe(Buffer.byteLength("héllo!"));
  });

  it("ignores empty and non-text chunks, thoughts, usage and other bookkeeping", () => {
    const m = mapper();
    const ignored: SessionUpdate[] = [
      text(""),
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "image", data: "x", mimeType: "image/png" },
      },
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "secret thought" },
      },
      { sessionUpdate: "usage_update", used: 1, size: 2 },
      { sessionUpdate: "current_mode_update", currentModeId: "m" },
    ];
    for (const update of ignored) expect(m.map(update)).toEqual([]);
    expect(m.textBytes).toBe(0);
  });

  it("maps a tool call, its progress and its result with the name and duration", () => {
    const m = mapper();
    const [call] = m.map(
      {
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        title: "Read a.ts",
        name: "read_file",
        rawInput: { path: "a.ts" },
      },
      100,
    );
    expect(call).toMatchObject({
      type: "adapter:tool_call",
      toolName: "read_file",
      toolCallId: "c1",
      input: { path: "a.ts" },
    });
    const [progress] = m.map(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        status: "in_progress",
        title: "Reading",
      },
      110,
    );
    expect(progress).toMatchObject({
      type: "adapter:progress",
      phase: "tool_call",
      message: "Reading",
    });
    const [result] = m.map(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "body" } }],
      },
      160,
    );
    expect(result).toMatchObject({
      type: "adapter:tool_result",
      toolName: "read_file",
      output: "body",
      durationMs: 60,
      isError: false,
    });
  });

  it("falls back to the title when a tool has no name, and marks a failed result", () => {
    const m = mapper();
    const events = m.map({
      sessionUpdate: "tool_call",
      toolCallId: "c2",
      title: "Run tests",
      status: "failed",
      rawOutput: { exit: 1 },
    });
    expect(events.map((event) => event.type)).toEqual([
      "adapter:tool_call",
      "adapter:tool_result",
    ]);
    expect(events[0]).toMatchObject({
      toolName: "Run tests",
      input: { title: "Run tests", kind: "other" },
    });
    expect(events[1]).toMatchObject({ output: '{"exit":1}', isError: true });
  });

  it("round 14 (Q11): a terminal update for a call that was never announced emits nothing; long output of a known call is bounded", () => {
    const m = mapper();
    const ghost = {
      sessionUpdate: "tool_call_update" as const,
      toolCallId: "ghost",
      status: "completed" as const,
      content: [{ type: "content" as const, content: { type: "text" as const, text: "y".repeat(20_000) } }],
    };
    expect(m.map(ghost)).toEqual([]);
    m.map({ sessionUpdate: "tool_call", toolCallId: "ghost", title: "ghost" });
    const [result] = m.map(ghost);
    expect(result).toMatchObject({ toolName: "ghost" });
    expect((result as { output: string }).output.length).toBeLessThan(9_000);
  });

  it("maps a plan to a progress event with counts, and a markdown plan to a message", () => {
    const m = mapper();
    const [plan] = m.map({
      sessionUpdate: "plan",
      entries: [
        { content: "a", priority: "high", status: "completed" },
        { content: "b", priority: "low", status: "pending" },
      ],
    });
    expect(plan).toMatchObject({
      type: "adapter:progress",
      phase: "plan",
      current: 1,
      total: 2,
    });
    const [update] = m.map({
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "p", content: "# plan" },
    });
    expect(update).toMatchObject({ phase: "plan", message: "# plan" });
  });

  it("completes with the assistant message and the stop reason", () => {
    const m = mapper();
    m.map(text("done"));
    const events = m.complete("max_tokens", 1_000, 1_500);
    expect(events.map((event) => event.type)).toEqual([
      "adapter:message",
      "adapter:completed",
    ]);
    expect(events[0]).toMatchObject({ role: "assistant", content: "done" });
    expect(events[1]).toMatchObject({
      result: "done",
      stopReason: "max_tokens",
      durationMs: 500,
      sessionId: "local",
    });
  });

  it("completes without a message when the agent said nothing", () => {
    expect(
      mapper()
        .complete("end_turn", 0, 1)
        .map((event) => event.type),
    ).toEqual(["adapter:completed"]);
  });

  it.each([
    "EXECUTION_CANCELLED",
    "ACP_PROMPT_TIMEOUT",
    "ACP_OUTPUT_LIMIT",
    "ACP_SESSION_LOST",
    "ACP_AUTH_REQUIRED",
    "ACP_PROTOCOL_VERSION",
  ] as const)("fails with the code %s and a fixed message", (code) => {
    expect(mapper().failed(code, 9)).toEqual({
      type: "adapter:failed",
      providerId: "acp",
      sessionId: "local",
      code,
      error: new AcpError(code).message,
      timestamp: 9,
      correlationId: "corr",
    });
  });

  it("recognises exactly the five version 1 stop reasons", () => {
    for (const reason of [
      "end_turn",
      "cancelled",
      "max_tokens",
      "max_turn_requests",
      "refusal",
    ]) {
      expect(isStopReason(reason)).toBe(true);
    }
    for (const value of [undefined, null, "", "error", 1, {}])
      expect(isStopReason(value)).toBe(false);
  });

  it("carries the option list in the one optional field of the interaction event", () => {
    const required = permissionInteractionEvent({
      interactionId: "i1",
      question: "Permission requested: write",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      expiresAt: 99,
      now: 1,
    });
    expect(required).toMatchObject({
      type: "adapter:interaction_required",
      kind: "permission",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    expect(
      permissionResolvedEvent({
        interactionId: "i1",
        question: "q",
        answer: "a",
        resolvedBy: "caller",
      }),
    ).toMatchObject({
      type: "adapter:interaction_resolved",
      resolvedBy: "caller",
    });
  });

  it("R8: output sent in a partial update survives a status-only completed update, bounded", () => {
    const m = mapper();
    m.map({ sessionUpdate: "tool_call", toolCallId: "t", title: "Run", status: "in_progress" } as SessionUpdate, 1);
    const partial = m.map({
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: "partial body" } }],
    } as SessionUpdate, 2);
    expect(partial[0]).toMatchObject({ type: "adapter:progress" });
    const done = m.map({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" } as SessionUpdate, 3);
    expect(done[0]).toMatchObject({ type: "adapter:tool_result", output: "partial body", isError: false });
    // Raw output of a partial update is kept the same way; a terminal update with its own output wins.
    m.map({ sessionUpdate: "tool_call", toolCallId: "u", title: "Run", status: "in_progress" } as SessionUpdate, 1);
    m.map({ sessionUpdate: "tool_call_update", toolCallId: "u", status: "in_progress", rawOutput: { exit: 1 } } as SessionUpdate, 2);
    expect(m.map({ sessionUpdate: "tool_call_update", toolCallId: "u", status: "failed" } as SessionUpdate, 3)[0]).toMatchObject({ output: '{"exit":1}', isError: true });
    m.map({ sessionUpdate: "tool_call", toolCallId: "v", title: "Run", status: "in_progress" } as SessionUpdate, 1);
    m.map({ sessionUpdate: "tool_call_update", toolCallId: "v", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "old" } }] } as SessionUpdate, 2);
    expect(m.map({ sessionUpdate: "tool_call_update", toolCallId: "v", status: "completed", content: [{ type: "content", content: { type: "text", text: "final" } }] } as SessionUpdate, 3)[0]).toMatchObject({ output: "final" });
    // Bounded: a huge partial output is clipped.
    m.map({ sessionUpdate: "tool_call", toolCallId: "w", title: "Run", status: "in_progress" } as SessionUpdate, 1);
    m.map({ sessionUpdate: "tool_call_update", toolCallId: "w", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "x".repeat(100_000) } }] } as SessionUpdate, 2);
    const big = m.map({ sessionUpdate: "tool_call_update", toolCallId: "w", status: "completed" } as SessionUpdate, 3)[0] as { output: string };
    expect(big.output.length).toBeLessThanOrEqual(8 * 1024 + 3);
  });

  it("R16-4: output sent with the first non-terminal tool_call survives a status-only completed update", () => {
    const m = mapper();
    m.map({
      sessionUpdate: "tool_call",
      toolCallId: "a",
      title: "Run",
      status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: "first body" } }],
    } as SessionUpdate, 1);
    expect(m.map({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" } as SessionUpdate, 2)[0]).toMatchObject({ type: "adapter:tool_result", output: "first body", isError: false });
    m.map({ sessionUpdate: "tool_call", toolCallId: "b", title: "Run", status: "in_progress", rawOutput: { exit: 2 } } as SessionUpdate, 1);
    expect(m.map({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "failed" } as SessionUpdate, 2)[0]).toMatchObject({ output: '{"exit":2}', isError: true });
    // Bounded like a partial update, and a later partial update replaces it.
    m.map({ sessionUpdate: "tool_call", toolCallId: "c", title: "Run", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "x".repeat(100_000) } }] } as SessionUpdate, 1);
    const big = m.map({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed" } as SessionUpdate, 2)[0] as { output: string };
    expect(big.output.length).toBeLessThanOrEqual(8 * 1024 + 3);
    m.map({ sessionUpdate: "tool_call", toolCallId: "d", title: "Run", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "old" } }] } as SessionUpdate, 1);
    m.map({ sessionUpdate: "tool_call_update", toolCallId: "d", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "new" } }] } as SessionUpdate, 2);
    expect(m.map({ sessionUpdate: "tool_call_update", toolCallId: "d", status: "completed" } as SessionUpdate, 3)[0]).toMatchObject({ output: "new" });
  });

  it("R16-5: output of a partial update for a call not seen before survives a status-only completed update", () => {
    const m = mapper();
    expect(m.map({ sessionUpdate: "tool_call_update", toolCallId: "n", title: "Run", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "late body" } }] } as SessionUpdate, 1)[0]).toMatchObject({ type: "adapter:progress" });
    expect(m.map({ sessionUpdate: "tool_call_update", toolCallId: "n", status: "completed" } as SessionUpdate, 2)[0]).toMatchObject({ type: "adapter:tool_result", toolName: "Run", output: "late body", isError: false });
    m.map({ sessionUpdate: "tool_call_update", toolCallId: "r", status: "in_progress", rawOutput: { exit: 3 } } as SessionUpdate, 1);
    expect(m.map({ sessionUpdate: "tool_call_update", toolCallId: "r", status: "failed" } as SessionUpdate, 2)[0]).toMatchObject({ output: '{"exit":3}', isError: true });
  });

  describe("R23: the newest output wins, whichever field it came in", () => {
    const call = (id: string, extra: Record<string, unknown>, status = "in_progress"): SessionUpdate =>
      ({ sessionUpdate: "tool_call", toolCallId: id, title: "T", status, ...extra }) as SessionUpdate;
    const upd = (id: string, extra: Record<string, unknown>, status?: string): SessionUpdate =>
      ({ sessionUpdate: "tool_call_update", toolCallId: id, ...(status === undefined ? {} : { status }), ...extra }) as SessionUpdate;
    const body = (value: string) => [{ type: "content", content: { type: "text", text: value } }];

    it("content 'old', then rawOutput 'new', then a status-only completion gives 'new'", () => {
      const m = mapper();
      m.map(call("a", { content: body("old") }), 1);
      m.map(upd("a", { rawOutput: "new" }, "in_progress"), 2);
      expect(m.map(upd("a", {}, "completed"), 3)[0]).toMatchObject({ type: "adapter:tool_result", output: "new" });
    });

    it("rawOutput first, then content, then a status-only completion gives the content", () => {
      const m = mapper();
      m.map(call("b", { rawOutput: "raw first" }), 1);
      m.map(upd("b", { content: body("later content") }, "in_progress"), 2);
      expect(m.map(upd("b", {}, "completed"), 3)[0]).toMatchObject({ output: "later content" });
    });

    it("R34: a call that never carried any output ends with the empty text, not an invented two-character one", () => {
      const m = mapper();
      m.map(call("n", {}), 1);
      const result = m.map(upd("n", {}, "completed"), 2)[0] as { output: string };
      expect(result).toMatchObject({ type: "adapter:tool_result", output: "" });
      expect(result.output).toHaveLength(0);
      // The same for a result for an id that was never seen.
      expect(mapper().map(upd("unseen", {}, "completed"), 1)).toEqual([]);
    });

    it("an explicit empty content or an empty rawOutput clears the earlier output", () => {
      const m = mapper();
      m.map(call("c", { content: body("old") }), 1);
      m.map(upd("c", { content: [] }, "in_progress"), 2);
      expect(m.map(upd("c", {}, "completed"), 3)[0]).toMatchObject({ output: "" });
      m.map(call("d", { content: body("old") }), 1);
      m.map(upd("d", { rawOutput: "" }, "in_progress"), 2);
      expect(m.map(upd("d", {}, "completed"), 3)[0]).toMatchObject({ output: "" });
    });

    it("an update with neither field leaves the output as it was; null counts as absent", () => {
      const m = mapper();
      m.map(call("e", { content: body("kept") }), 1);
      m.map(upd("e", { content: null, rawOutput: null }, "in_progress"), 2);
      m.map(upd("e", { title: "renamed" }, "in_progress"), 2);
      expect(m.map(upd("e", {}, "completed"), 3)[0]).toMatchObject({ output: "kept" });
    });

    it("the terminal update's own output still wins, and the first call's output is replaced too when it is a later partial for an unseen id", () => {
      const m = mapper();
      m.map(call("f", { content: body("old") }), 1);
      m.map(upd("f", { rawOutput: "mid" }, "in_progress"), 2);
      expect(m.map(upd("f", { content: body("final") }, "completed"), 3)[0]).toMatchObject({ output: "final" });
      m.map(upd("g", { content: body("one") }, "in_progress"), 1);
      m.map(upd("g", { rawOutput: "two" }, "in_progress"), 2);
      expect(m.map(upd("g", {}, "failed"), 3)[0]).toMatchObject({ output: "two", isError: true });
    });

    it("P10: real output wins over a label: a diff or terminal item with a rawOutput gives the rawOutput", () => {
      const m = mapper();
      for (const id of ["p", "r", "s", "t"]) m.map(call(id, {}), 0);
      const diff = [{ type: "diff", path: "/x", newText: "n" }];
      expect(m.map(upd("p", { content: diff, rawOutput: "real output" }, "completed"), 1)[0]).toMatchObject({ output: "real output" });
      const terminal = [{ type: "terminal", terminalId: "t1" }];
      m.map(upd("q", { content: terminal, rawOutput: { exit: 0 } }, "in_progress"), 1);
      expect(m.map(upd("q", {}, "completed"), 2)[0]).toMatchObject({ output: '{"exit":0}' });
      // Text items win over both; the label stays only when there is neither text nor rawOutput.
      expect(m.map(upd("r", { content: [...diff, ...body("text")], rawOutput: "raw" }, "completed"), 1)[0]).toMatchObject({ output: "text" });
      expect(m.map(upd("s", { content: diff }, "completed"), 1)[0]).toMatchObject({ output: "diff /x" });
      expect(m.map(upd("t", { content: terminal }, "completed"), 1)[0]).toMatchObject({ output: "terminal output" });
    });

    it("P11 / R38: a second tool_call with an open id is an update: no second adapter:tool_call, the first name is kept, the newer output wins", () => {
      const m = mapper();
      const all: AgentEvent[] = [];
      all.push(...m.map(call("d1", { name: "First", content: body("one") }), 10));
      const second = m.map(call("d1", { name: "Second", content: body("two") }), 50);
      all.push(...second);
      // What the second announcement emits is what an update with the same fields emits: one progress event, no tool_call.
      expect(second.map((event) => event.type)).toEqual(["adapter:progress"]);
      const done = m.map(upd("d1", {}, "completed"), 60);
      all.push(...done);
      expect(all.filter((event) => event.type === "adapter:tool_call")).toHaveLength(1);
      expect(all.find((event) => event.type === "adapter:tool_call")).toMatchObject({ toolName: "First", toolCallId: "d1" });
      expect(done[0]).toMatchObject({ type: "adapter:tool_result", toolName: "First", output: "two", durationMs: 50 });
      expect(JSON.stringify(all)).not.toContain("Second");
      // A second message without output does not drop the retained one.
      m.map(call("d2", { name: "First", content: body("kept") }), 10);
      m.map(call("d2", { name: "Second" }), 20);
      expect(m.map(upd("d2", {}, "completed"), 30)[0]).toMatchObject({ toolName: "First", output: "kept", durationMs: 20 });
    });

    it("R38: a repeated tool_call with a terminal status gives the result under the first name", () => {
      const m = mapper();
      m.map(call("e1", { name: "First" }), 10);
      const events = m.map(call("e1", { name: "Second", status: "failed", content: body("boom") }), 40);
      expect(events.map((event) => event.type)).toEqual(["adapter:tool_result"]);
      expect(events[0]).toMatchObject({ toolName: "First", output: "boom", isError: true, durationMs: 30 });
    });
  });
});
