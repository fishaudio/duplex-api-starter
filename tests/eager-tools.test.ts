import { afterEach, describe, expect, it } from "vitest";
import { closeHarnesses, harness, until, wait } from "./helpers/brainHarness.ts";
import { PROVIDERS, userSaid } from "./helpers/scriptedLlm.ts";

afterEach(closeHarnesses);

const eager = (text: string, eagerId = "e1", turnId = "t1") => ({ type: "turn.eager", turn_id: turnId, eager_id: eagerId, text });
const committed = (text: string, approved: string | null = "e1", turnId = "t1") => ({
  type: "turn.committed",
  turn_id: turnId,
  text,
  kind: "turn",
  ...(approved ? { approved_eager_id: approved } : {}),
});

describe.each(PROVIDERS)("eager turns and tools with %s", (provider) => {
  it("streams an eager reply with `for: eager_id` on its first frame only", async () => {
    const h = await harness(provider, ["Sure, one burger coming up."]);
    await h.send(eager("One burger please."));
    await until(() => h.frames.some((f) => f.last));

    const replyId = h.frames[0].replyId;
    expect(h.frames.every((f) => f.replyId === replyId)).toBe(true);
    expect(h.frames[0].forId).toBe("e1");
    expect(h.frames.slice(1).every((f) => f.forId === undefined)).toBe(true);
    expect(h.frames.map((f) => f.text).join("")).toBe("Sure, one burger coming up.");
    expect(h.requests[0].at(-1)).toEqual(userSaid("One burger please."));
  });

  it("omits `for` once the turn committed before the first word", async () => {
    const h = await harness(provider, ["Coming right up."], 150);
    await h.send(eager("A cola."));
    await h.send(committed("A cola."));
    await until(() => h.frames.some((f) => f.last));
    expect(h.frames.every((f) => f.forId === undefined)).toBe(true);
    expect(h.events.some((e) => e.type === "llm.eager_approved")).toBe(true);
  });

  it("runs a read-only tool during the eager, parks a write tool until turn.committed approves, and speaks on one reply_id", async () => {
    const h = await harness(provider, [
      { call: "lookup_menu", args: { query: "shake", say: "Let me check." } },
      { call: "add_item", args: { item: "Vanilla Shake", size: "large" } },
      "Added a large Vanilla Shake. Anything else?",
    ]);
    await h.send(eager("Do you have shakes? I'll take a large vanilla."));
    await until(() => h.events.some((e) => e.type === "tool.awaiting_commit"));

    // The read-only lookup ran on the eager; the write waits: no phantom item on the board.
    const executed = () => h.events.filter((e) => e.type === "tool.executed").map((e) => e.tool);
    expect(executed()).toEqual(["lookup_menu"]);
    expect(h.orderState.lines).toHaveLength(0);
    // The filler is flushed at once, held by Fish for the eager.
    expect(h.frames[0]).toMatchObject({ text: "Let me check. ", flush: true, last: false, forId: "e1" });

    await h.send(committed("Do you have shakes? I'll take a large vanilla."));
    await until(() => h.frames.some((f) => f.last));
    expect(executed()).toEqual(["lookup_menu", "add_item"]);
    expect(h.orderState.lines.map((l) => [l.name, l.size])).toEqual([["Vanilla Shake", "large"]]);

    // Hop 3 goes on the same reply_id and ends it.
    const replyId = h.frames[0].replyId;
    expect(h.frames.every((f) => f.replyId === replyId)).toBe(true);
    expect(h.frames.at(-1)!.last).toBe(true);
    expect(h.frames.map((f) => f.text).join("")).toBe("Let me check. Added a large Vanilla Shake. Anything else?");

    // Each hop sent the calls and their answers back, in the provider's own format.
    expect(h.requests[2].slice(-4).map((s) => s.text)).toEqual([
      "tool_call:lookup_menu",
      "tool_result:lookup_menu",
      "tool_call:add_item",
      "tool_result:add_item",
    ]);
    // And the approved turn's tool calls are in the history.
    expect(h.history().filter((m) => m.role === "tool")).toHaveLength(2);
  });

  it("cancels on turn.resumed: reply.cancel is sent, the write tool never runs and nothing reaches the history", async () => {
    const h = await harness(provider, [{ call: "add_item", args: { item: "Cookie Sundae", say: "Adding that." } }]);
    await h.send(eager("One cookie sundae please."));
    await until(() => h.events.some((e) => e.type === "tool.awaiting_commit"));
    const replyId = h.frames[0].replyId;

    await h.send({ type: "turn.resumed", eager_id: "e1" });
    await wait(150);
    expect(h.cancelledIds).toEqual([replyId]);
    expect(h.events.some((e) => e.type === "llm.eager_cancelled")).toBe(true);
    expect(h.events.some((e) => e.type === "tool.executed")).toBe(false);
    expect(h.orderState.lines).toHaveLength(0);
    expect(h.history()).toEqual([]);
  });

  it("aborts the LLM's HTTP stream on turn.resumed, with no error reported", async () => {
    const h = await harness(provider, [{ hang: true }]);
    await h.send(eager("Uh, let me think"));
    await until(() => h.requests.length === 1);
    await wait(50);

    await h.send({ type: "turn.resumed", eager_id: "e1" });
    await until(() => h.llm.aborted === 1);
    await wait(50);
    expect(h.events.some((e) => e.type === "llm.error")).toBe(false);
    expect(h.frames).toEqual([]);
  });

  it("aborts the eager's stream when a newer eager replaces it", async () => {
    const h = await harness(provider, [{ hang: true }, "Two colas, got it."]);
    await h.send(eager("A cola", "e1"));
    await until(() => h.requests.length === 1);
    await h.send(eager("A cola, make it two", "e2"));
    await until(() => h.frames.some((f) => f.last));
    expect(h.llm.aborted).toBe(1);
    expect(h.frames[0].forId).toBe("e2");
  });

  it("reports an LLM failure as llm.error with the provider", async () => {
    const h = await harness(provider, []);
    // A run whose provider throws at once (no credentials, refused key, ...).
    h.brain.llm = {
      ...h.brain.llm,
      id: h.brain.llm.id,
      describe: () => ({ provider }),
      // eslint-disable-next-line require-yield
      stream: async function* () {
        throw new Error("401 key refused");
      },
    };
    await h.send(committed("Hello", null));
    await until(() => h.events.some((e) => e.type === "llm.error"));
    expect(h.events.find((e) => e.type === "llm.error")).toMatchObject({ provider, error: "401 key refused" });
  });
});

describe("a run cancelled as its stream ends", () => {
  it("runs none of its tool calls, though cancelling opened the commit gate", async () => {
    const h = await harness("openai", []);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let asked = false;
    // The answer is complete, then the stream stays open a moment (as an HTTP stream does before it closes).
    h.brain.llm = {
      ...h.brain.llm,
      id: "openai",
      describe: () => ({ provider: "openai" }),
      stream: async function* () {
        asked = true;
        yield {
          type: "done" as const,
          message: { role: "assistant" as const, text: "", toolCalls: [{ id: "c1", name: "add_item", args: { item: "Burger" } }] },
        };
        await released;
      },
    };
    await h.send(eager("A burger"));
    await until(() => asked);
    await wait(20);

    await h.send({ type: "turn.resumed", eager_id: "e1" });
    release();
    await wait(100);
    expect(h.events.some((e) => e.type === "tool.executed")).toBe(false);
    expect(h.events.some((e) => e.type === "llm.hop_done")).toBe(false);
    expect(h.orderState.lines).toHaveLength(0);
  });
});

describe("Gemini 3 behind an OpenAI-compatible gateway", () => {
  it("sends each tool call's thought_signature back on the next hop, from the history", async () => {
    const signature = { google: { thought_signature: "c2lnLWdhdGV3YXk=" } };
    const h = await harness("openai", [{ call: "add_item", args: { item: "Cheeseburger" }, extra: signature }, "One cheeseburger."]);
    await h.send(committed("A cheeseburger", null));
    await until(() => h.frames.some((f) => f.last));

    const messages = h.llm.raw[1].messages as Array<{ role: string; tool_calls?: Array<Record<string, unknown>> }>;
    const withCalls = messages.filter((m) => m.tool_calls);
    expect(withCalls).toHaveLength(1);
    expect(withCalls[0].tool_calls![0]).toMatchObject({ function: { name: "add_item" }, extra_content: signature });
    expect(h.orderState.lines.map((l) => l.name)).toEqual(["Cheeseburger"]);
  });
});
