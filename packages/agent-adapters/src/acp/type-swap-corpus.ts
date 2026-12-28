/**
 * Test data of the "type swap" completeness test (type-swap.test.ts): valid messages of the agent, one or more per
 * kind the client reads, and ONE table that says what happens to every JSON path of every message when its value is
 * replaced by a value of the wrong type. A path that is in no row fails the test, so a field that is added to a message
 * cannot stay unclassified.
 */

import type { ContentBlock, PlanEntry, SessionConfigSelectGroup, SessionConfigSelectOptions, SessionUpdate, ToolCallContent } from "@agentclientprotocol/sdk";

export interface Variant {
  readonly name: string;
  readonly kind: "init" | "new" | "update" | "permission" | "prompt" | "error";
  readonly message: unknown;
}

const plan51: PlanEntry[] = Array.from({ length: 51 }, (_, i) => ({
  content: `step ${i}`,
  priority: "medium",
  status: i % 2 === 0 ? "completed" : "pending",
}));
const textBlock = { type: "text", text: "o" } as const satisfies ContentBlock;
const toolContent: ToolCallContent[] = [
  { type: "content", content: textBlock },
  { type: "diff", path: "/a", oldText: "x", newText: "y" },
  { type: "terminal", terminalId: "term-1" },
];
// The SDK's list of a select is either plain options or groups, never both in one list.
const selectOptions: SessionConfigSelectOptions = [
  { value: "a", name: "A", description: "first" },
  { value: "b", name: "B" },
  { value: "c", name: "C" },
];
const groupOptions: SessionConfigSelectGroup[] = [
  { group: "g1", name: "Group 1", options: [{ value: "x", name: "X" }, { value: "y", name: "Y" }] },
  { group: "g2", name: "Group 2", options: [{ value: "z", name: "Z" }] },
];
// Typed with the SDK's own update type, so a message of the corpus that the SDK would not accept fails the typecheck of this file.
const env = (update: SessionUpdate): unknown => ({ sessionId: "s1", update });

export const CORPUS: readonly Variant[] = [
  {
    name: "init",
    kind: "init",
    message: {
      protocolVersion: 1,
      agentInfo: {
        name: "agent",
        title: "Agent",
        version: "1.0",
        _meta: { a: 1 },
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          audio: false,
          embeddedContext: true,
        },
        mcpCapabilities: { http: true, sse: false },
        sessionCapabilities: {
          list: {},
          resume: {},
          fork: {},
          delete: {},
          close: {},
        },
        _meta: { vendor: { x: 1 } },
      },
      authMethods: [
        { id: "login", name: "Log in", description: "d", _meta: {} },
        { id: "key" },
      ],
      _meta: {},
    },
  },
  {
    name: "new",
    kind: "new",
    message: {
      sessionId: "s1",
      modes: {
        currentModeId: "plan",
        availableModes: [
          { id: "plan", name: "Plan", description: "d" },
          { id: "code", name: "Code" },
        ],
      },
      configOptions: [
        {
          id: "sel",
          name: "Model",
          description: "d",
          category: "model",
          type: "select",
          currentValue: "a",
          options: selectOptions,
        },
        { id: "grp", name: "Grouped", type: "select", currentValue: "x", options: groupOptions },
        { id: "flag", name: "Flag", type: "boolean", currentValue: false },
      ],
      _meta: {},
    },
  },
  {
    name: "chunk",
    kind: "update",
    message: env({
      sessionUpdate: "agent_message_chunk",
      content: { ...textBlock, annotations: {}, _meta: {} },
      _meta: {},
    }),
  },
  {
    name: "chunk_image",
    kind: "update",
    message: env({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "AAAA", mimeType: "image/png", uri: "u" },
    }),
  },
  {
    name: "thought",
    kind: "update",
    message: env({ sessionUpdate: "agent_thought_chunk", content: textBlock }),
  },
  {
    name: "tool_call",
    kind: "update",
    message: env({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Run",
      name: "tool-x",
      kind: "execute",
      status: "in_progress",
      content: toolContent,
      locations: [{ path: "/a", line: 1 }],
      rawInput: { cmd: "ls" },
      rawOutput: { out: "x" },
    }),
  },
  {
    name: "tool_call_done",
    kind: "update",
    message: env({
      sessionUpdate: "tool_call",
      toolCallId: "t2",
      title: "Run",
      kind: "read",
      status: "completed",
      content: [{ type: "diff", path: "/b", newText: "z" }],
      rawInput: { a: 1 },
      rawOutput: { b: 2 },
    }),
  },
  {
    name: "tool_update",
    kind: "update",
    message: env({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      title: "Run",
      kind: "execute",
      status: "in_progress",
      content: toolContent,
      locations: [{ path: "/a" }],
      rawInput: { cmd: "ls" },
      rawOutput: { out: "x" },
    }),
  },
  {
    name: "plan",
    kind: "update",
    message: env({ sessionUpdate: "plan", entries: plan51 }),
  },
  {
    name: "plan_items",
    kind: "update",
    message: env({
      sessionUpdate: "plan_update",
      plan: { type: "items", planId: "p1", entries: plan51.slice(0, 2) },
    }),
  },
  {
    name: "plan_text",
    kind: "update",
    message: env({
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "p1", content: "do it" },
    }),
  },
  {
    name: "mode_update",
    kind: "update",
    message: env({
      sessionUpdate: "current_mode_update",
      currentModeId: "plan",
    }),
  },
  {
    name: "config_update",
    kind: "update",
    message: env({
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "sel",
          name: "Model",
          type: "select",
          currentValue: "b",
          options: selectOptions,
        },
        { id: "flag", name: "Flag", type: "boolean", currentValue: true },
        {
          id: "other",
          name: "Other",
          type: "select",
          currentValue: "z",
          options: [{ value: "z", name: "Z" }],
        },
      ],
    }),
  },
  {
    name: "commands",
    kind: "update",
    message: env({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "x", description: "d", input: { hint: "h" } },
      ],
    }),
  },
  {
    name: "usage",
    kind: "update",
    message: env({
      sessionUpdate: "usage_update",
      used: 1,
      size: 2,
      cost: { amount: 1, currency: "USD" },
    }),
  },
  {
    name: "permission",
    kind: "permission",
    message: {
      sessionId: "s1",
      toolCall: {
        toolCallId: "tc",
        title: "Run it",
        kind: "execute",
        status: "pending",
        content: [{ type: "content", content: textBlock }],
        locations: [{ path: "/a" }],
        rawInput: { a: 1 },
        rawOutput: { b: 2 },
        _meta: {},
      },
      options: [
        { optionId: "a", name: "Allow", kind: "allow_once", _meta: {} },
        { optionId: "r", name: "Reject", kind: "reject_once" },
      ],
      _meta: {},
    },
  },
  {
    name: "prompt",
    kind: "prompt",
    message: {
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      _meta: {},
    },
  },
  { name: "error", kind: "error", message: { code: -32602, message: "invalid params", data: { detail: "x" } } },
];
