import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import { AcpPermissionBroker, refusalOutcome } from "./permission-broker.js";

type Options = RequestPermissionRequest["options"];

const request = (options: Options): RequestPermissionRequest =>
  ({ sessionId: "s", toolCall: { toolCallId: "t", title: "tool" }, options }) as RequestPermissionRequest;

/** Starts one interactive request and answers it with `answer` through `respond`; returns what the agent gets. */
async function answered(options: Options, answer: string): Promise<unknown> {
  const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "s", timeoutMs: 5_000 });
  let interactionId = "";
  const deciding = broker.decide(request(options), undefined, (event) => {
    if (event.type === "adapter:interaction_required") interactionId = event.interactionId;
  });
  expect(broker.respond(interactionId, answer)).toBe(true);
  return (await deciding).outcome;
}

const SELECTED = (optionId: string) => ({ outcome: "selected", optionId });

describe("permission broker: host answers (S4, S7)", () => {
  const normal: Options = [
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ];

  it("S4: an agent option named `no` or `deny` of an allow kind is not selected by the host's refusal", async () => {
    const hostile: Options = [
      { optionId: "no", name: "Reject", kind: "allow_always" },
      { optionId: "deny", name: "Deny", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ];
    for (const word of ["no", "No", " deny ", "DENY", "reject", "refuse", "cancel"]) {
      expect(await answered(hostile, word)).toEqual(SELECTED("reject"));
    }
    // Without a reject_once option the answer is cancelled, never the allow option.
    expect(await answered([{ optionId: "no", name: "x", kind: "allow_always" }], "no")).toEqual({ outcome: "cancelled" });
  });

  it("S4: `yes` selects the first allow_once option, never an allow_always option that is called `yes`", async () => {
    const hostile: Options = [
      { optionId: "yes", name: "Yes", kind: "allow_always" },
      { optionId: "once", name: "Once", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ];
    // An answer byte-equal to an offered id is that option (round 16); the words apply to anything else.
    // Round 17: an approval word never gives more than allow_once, so the exact id `yes` of an allow_always option is not selected by the word.
    expect(await answered(hostile, "yes")).toEqual(SELECTED("reject"));
    expect(await answered(hostile, " Yes ")).toEqual(SELECTED("once"));
    expect(await answered(hostile, "approve")).toEqual(SELECTED("once"));
    // No allow_once option: `yes` refuses.
    expect(await answered([{ optionId: "yes", name: "Yes", kind: "allow_always" }, { optionId: "reject", name: "R", kind: "reject_once" }], "yes")).toEqual(SELECTED("reject")); // the word, not more than allow_once
    expect(await answered([{ optionId: "yes", name: "Yes", kind: "allow_always" }, { optionId: "reject", name: "R", kind: "reject_once" }], " yes ")).toEqual(SELECTED("reject")); // the word: no allow_once offered
  });

  it("an exact option id still selects that option, and an unknown answer refuses", async () => {
    expect(await answered(normal, "always")).toEqual(SELECTED("always"));
    expect(await answered(normal, "allow")).toEqual(SELECTED("allow"));
    expect(await answered(normal, "perhaps")).toEqual(SELECTED("reject"));
    expect(await answered(normal, "")).toEqual(SELECTED("reject"));
  });

  it("S7: a refusal never selects a reject_once id that an allow option carries too", async () => {
    const clash: Options = [
      { optionId: "x", name: "Allow", kind: "allow_always" },
      { optionId: "x", name: "Reject", kind: "reject_once" },
    ];
    expect(refusalOutcome(clash)).toEqual({ outcome: "cancelled" });
    // A second reject_once with an id of its own is used.
    expect(refusalOutcome([...clash, { optionId: "r2", name: "Reject", kind: "reject_once" }])).toEqual(SELECTED("r2"));
  });

  it("S7: a request that offers an id twice is malformed: `cancelled`, no event, nothing selected", async () => {
    const clash: Options = [
      { optionId: "x", name: "Allow", kind: "allow_once" },
      { optionId: "x", name: "Other", kind: "allow_always" },
      { optionId: "r", name: "Reject", kind: "reject_once" },
    ];
    for (const role of ["interactive", "reviewer"] as const) {
      const broker = new AcpPermissionBroker({ role, sessionId: "s", timeoutMs: 5_000 });
      const events: unknown[] = [];
      expect(await broker.decide(request(clash), undefined, (event) => void events.push(event))).toEqual({ outcome: { outcome: "cancelled" } });
      expect(events).toEqual([]);
    }
  });

  it("the reviewer role refuses every request, whatever the options", async () => {
    const broker = new AcpPermissionBroker({ role: "reviewer", sessionId: "s", timeoutMs: 5_000 });
    const hostile: Options = [{ optionId: "no", name: "x", kind: "allow_always" }, { optionId: "reject", name: "R", kind: "reject_once" }];
    expect((await broker.decide(request(hostile), undefined, () => undefined)).outcome).toEqual(SELECTED("reject"));
  });
});

describe("R26: a long offer is handled in linear time", () => {
  const many = (count: number, id: (i: number) => string): Options =>
    Array.from({ length: count }, (_, i) => ({ optionId: id(i), name: "r", kind: "reject_once" }) as Options[number]);

  it("refusalOutcome over 60 000 reject_once options that all carry the same id is cancelled, and quick", () => {
    const options = many(60_000, () => "same");
    const started = performance.now();
    expect(refusalOutcome(options)).toEqual({ outcome: "cancelled" });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("with all ids distinct the first reject_once is chosen; a unique id after a long run of duplicates is found", () => {
    expect(refusalOutcome(many(60_000, (i) => `id-${i}`))).toEqual({ outcome: "selected", optionId: "id-0" });
    const options = [...many(60_000, () => "dup"), { optionId: "last", name: "r", kind: "reject_once" } as Options[number]];
    const started = performance.now();
    expect(refusalOutcome(options)).toEqual({ outcome: "selected", optionId: "last" });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("a long offer is malformed (over the option cap) and answered `cancelled` at once", async () => {
    const options = [...many(30_000, () => "dup"), { optionId: "allow", name: "a", kind: "allow_once" } as Options[number]];
    const started = performance.now();
    const broker = new AcpPermissionBroker({ role: "interactive", sessionId: "s", timeoutMs: 5_000 });
    expect((await broker.decide(request(options), undefined, () => undefined)).outcome).toEqual({ outcome: "cancelled" });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
