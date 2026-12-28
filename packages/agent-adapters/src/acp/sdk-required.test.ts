import { describe, expect, it } from "vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk";

/**
 * Round 18b (B3): the five fields the client refuses when they are absent are REQUIRED in the SDK's own types. Each
 * `@ts-expect-error` below is an object that omits one of them: if the SDK ever makes the field optional the line stops
 * being an error and this file fails to typecheck (check:test-typecheck), which is the cue to tolerate the absence.
 */
type Kind<K extends SessionUpdate["sessionUpdate"]> = Extract<SessionUpdate, { sessionUpdate: K }>;

describe("the SDK types say these fields are required", () => {
  it("compiles", () => {
    const present = [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } } satisfies Kind<"agent_message_chunk">,
      { sessionUpdate: "plan", entries: [] } satisfies Kind<"plan">,
      { sessionUpdate: "current_mode_update", currentModeId: "m" } satisfies Kind<"current_mode_update">,
      { sessionUpdate: "config_option_update", configOptions: [] } satisfies Kind<"config_option_update">,
    ];
    const withValues = [
      { id: "o", name: "O", type: "select", options: [], currentValue: "a" } satisfies Kind<"config_option_update">["configOptions"][number],
      { id: "o", name: "O", type: "boolean", currentValue: true } satisfies Kind<"config_option_update">["configOptions"][number],
    ];
    // @ts-expect-error `sessionUpdate`, the discriminator, is required
    const noKind = { content: { type: "text", text: "x" } } satisfies SessionUpdate;
    // @ts-expect-error `content` of an agent message chunk is required
    const noContent = { sessionUpdate: "agent_message_chunk" } satisfies Kind<"agent_message_chunk">;
    // @ts-expect-error `entries` of a plan is required
    const noEntries = { sessionUpdate: "plan" } satisfies Kind<"plan">;
    // @ts-expect-error `currentModeId` of a current mode update is required
    const noMode = { sessionUpdate: "current_mode_update" } satisfies Kind<"current_mode_update">;
    // @ts-expect-error `configOptions` of a config option update is required
    const noConfig = { sessionUpdate: "config_option_update" } satisfies Kind<"config_option_update">;
    type Option = Kind<"config_option_update">["configOptions"][number];
    // @ts-expect-error `currentValue` of a select option is required
    const noSelectValue = { id: "o", name: "O", type: "select", options: [] } satisfies Option;
    // @ts-expect-error `currentValue` of a boolean option is required
    const noFlagValue = { id: "o", name: "O", type: "boolean" } satisfies Option;
    expect([present.length, withValues.length, noKind, noContent, noEntries, noMode, noConfig, noSelectValue, noFlagValue].length).toBe(9);
  });
});
