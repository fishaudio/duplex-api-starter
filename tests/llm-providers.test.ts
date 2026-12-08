import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DRIVE_THRU_TOOLS } from "../src/server/driveThru.ts";
import os from "node:os";
import { GeminiProvider, toGeminiContents, toGeminiTool, vertexClientOptions } from "../src/server/llm/gemini.ts";
import { isOpenAiReasoningModel, OpenAIProvider, toOpenAiMessages } from "../src/server/llm/openai.ts";
import { withToolResultsPaired, type ChatMessage, type LlmEvent, type LlmProvider } from "../src/server/llm/types.ts";
import { scriptedLlm, type ScriptedLlm } from "./helpers/scriptedLlm.ts";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function scripted(...args: Parameters<typeof scriptedLlm>): Promise<ScriptedLlm> {
  const llm = await scriptedLlm(...args);
  closers.push(() => llm.close());
  return llm;
}

async function collect(provider: LlmProvider, messages: ChatMessage[], signal?: AbortSignal): Promise<LlmEvent[]> {
  const events: LlmEvent[] = [];
  for await (const event of provider.stream({ system: "Be brief.", messages, tools: DRIVE_THRU_TOOLS, maxOutputTokens: 700, signal })) {
    events.push(event);
  }
  return events;
}

const doneOf = (events: LlmEvent[]) => {
  const done = events.at(-1);
  if (done?.type !== "done") throw new Error("no done event");
  return done;
};

/** A server that answers every request with these raw bytes, written in the given pieces. */
async function rawServer(pieces: Array<string | Buffer>, status = 200): Promise<{ url: string; bodies: Array<Record<string, unknown>> }> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", async () => {
      bodies.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(status, { "Content-Type": status === 200 ? "text/event-stream" : "application/json" });
      for (const piece of pieces) {
        res.write(piece);
        await new Promise((r) => setTimeout(r, 5));
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, bodies };
}

describe("OpenAI / OpenAI-compatible Chat Completions", () => {
  it("sends the key, the system prompt first and the tools as functions; reasoning models get reasoning_effort", async () => {
    const llm = await scripted("openai", ["Hi there!"]);
    const events = await collect(llm.provider, [{ role: "user", text: "Hello" }]);

    expect(llm.headers[0].authorization).toBe("Bearer test-openai-key");
    const body = llm.raw[0];
    expect(body).toMatchObject({ model: "gpt-6-luna", stream: true, max_completion_tokens: 700, reasoning_effort: "none" });
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("max_tokens");
    expect((body.messages as unknown[])[0]).toEqual({ role: "system", content: "Be brief." });
    const tools = body.tools as Array<{ type: string; function: { name: string; parameters: { type: string } } }>;
    expect(tools.map((t) => t.function.name)).toEqual(DRIVE_THRU_TOOLS.map((t) => t.name));
    expect(tools.every((t) => t.type === "function" && t.function.parameters.type === "object")).toBe(true);

    expect(events.filter((e) => e.type === "text").map((e) => (e.type === "text" ? e.text : "")).join("")).toBe("Hi there!");
    expect(doneOf(events).message).toEqual({ role: "assistant", text: "Hi there!", toolCalls: [] });
  });

  it("sends temperature and max_tokens to other models, e.g. on a compatible server", () => {
    const provider = new OpenAIProvider({ apiKey: "", baseUrl: "http://localhost:8000/v1/", model: "llama-3.3-70b-versatile", reasoningEffort: "none" });
    const body = provider.requestBody({ system: "s", messages: [], maxOutputTokens: 700 });
    expect(body).toMatchObject({ temperature: 0.4, max_tokens: 700 });
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("tools");
    expect(provider.describe()).toMatchObject({ base_url: "http://localhost:8000/v1" });

    expect(isOpenAiReasoningModel("gpt-6-luna")).toBe(true);
    expect(isOpenAiReasoningModel("openai/gpt-5.4-mini")).toBe(true);
    expect(isOpenAiReasoningModel("o4-mini")).toBe(true);
    expect(isOpenAiReasoningModel("gpt-4.1-mini")).toBe(false);
    expect(isOpenAiReasoningModel("meta-llama/llama-3.3-70b")).toBe(false);
  });

  it("puts tool calls together from their deltas, by index, across SSE pieces split anywhere", async () => {
    const chunk = (delta: Record<string, unknown>) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\r\n\r\n`;
    const stream = [
      ": OPENROUTER PROCESSING\n\n",
      chunk({ content: "One sec… " }),
      chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "lookup_menu", arguments: "" } }] }),
      chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "add_item", arguments: '{"item":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"query":"shake"}' } }] }),
      chunk({ tool_calls: [{ index: 1, function: { arguments: '"Burger","qty":2}' } }] }),
      "data: [DONE]\n\n",
    ].join("");
    // Cut mid-line, between "\r" and "\n", and inside the 3 bytes of "…".
    const bytes = Buffer.from(stream, "utf8");
    const ellipsis = bytes.indexOf(Buffer.from("…", "utf8"));
    const crlf = bytes.indexOf("\r\n");
    const cuts = [7, crlf + 1, ellipsis + 1, ellipsis + 2, 180, 300, bytes.length].sort((a, b) => a - b);
    const pieces = cuts.map((at, i) => bytes.subarray(i ? cuts[i - 1] : 0, at));
    const { url } = await rawServer(pieces);
    const provider = new OpenAIProvider({ apiKey: "k", baseUrl: url, model: "gpt-6-luna", reasoningEffort: "none" });

    const done = doneOf(await collect(provider, [{ role: "user", text: "A shake and two burgers" }]));
    expect(done.message.text).toBe("One sec… ");
    expect(done.message.toolCalls).toEqual([
      { id: "call_a", name: "lookup_menu", args: { query: "shake" } },
      { id: "call_b", name: "add_item", args: { item: "Burger", qty: 2 } },
    ]);
  });

  it("takes calls from servers that leave out index or repeat the id, and runs a call with broken arguments with none", async () => {
    const chunk = (delta: Record<string, unknown>) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
    const { url } = await rawServer([
      chunk({ tool_calls: [{ id: "x1", function: { name: "get_order", arguments: "{}" } }] }),
      chunk({ tool_calls: [{ id: "x2", function: { name: "add_item", arguments: '{"item":"Co' } }] }),
      chunk({ tool_calls: [{ id: "x2", function: { arguments: 'la"}' } }] }),
      chunk({ tool_calls: [{ id: "x3", function: { name: "remove_item", arguments: "{not json" } }] }),
      "data: [DONE]\n\n",
    ]);
    const provider = new OpenAIProvider({ apiKey: "k", baseUrl: url, model: "local-model", reasoningEffort: "" });
    const done = doneOf(await collect(provider, [{ role: "user", text: "hi" }]));
    expect(done.message.toolCalls).toEqual([
      { id: "x1", name: "get_order", args: {} },
      { id: "x2", name: "add_item", args: { item: "Cola" } },
      { id: "x3", name: "remove_item", args: {} },
    ]);
  });

  it("starts a new call when a parallel call reuses index 0 with its own id", async () => {
    const chunk = (delta: Record<string, unknown>) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
    const { url } = await rawServer([
      chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "add_item", arguments: '{"item":"Bur' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: 'ger"}' } }] }),
      chunk({ tool_calls: [{ index: 0, id: "call_2", type: "function", function: { name: "add_item", arguments: '{"item":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"Cola","size":"large"}' } }] }),
      "data: [DONE]\n\n",
    ]);
    const provider = new OpenAIProvider({ apiKey: "k", baseUrl: url, model: "gpt-6-luna", reasoningEffort: "none" });
    const done = doneOf(await collect(provider, [{ role: "user", text: "A burger and a large cola" }]));
    expect(done.message.toolCalls).toEqual([
      { id: "call_1", name: "add_item", args: { item: "Burger" } },
      { id: "call_2", name: "add_item", args: { item: "Cola", size: "large" } },
    ]);
  });

  it("echoes a call's extra_content (Gemini 3's thought_signature behind a gateway) on the next hop, and adds none otherwise", async () => {
    const signature = { google: { thought_signature: "c2lnLWNvbXBhdA==" } };
    const chunk = (delta: Record<string, unknown>) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
    const { url, bodies } = await rawServer([
      chunk({
        tool_calls: [
          { index: 0, id: "call_a", type: "function", function: { name: "add_item", arguments: '{"item":"Cheeseburger"}' }, extra_content: signature },
        ],
      }),
      chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "add_item", arguments: '{"item":"Cola"}' } }] }),
      "data: [DONE]\n\n",
    ]);
    const provider = new OpenAIProvider({ apiKey: "k", baseUrl: url, model: "google/gemini-3.8-flash", reasoningEffort: "" });
    const first = doneOf(await collect(provider, [{ role: "user", text: "A cheeseburger and a cola" }]));
    expect(first.message.native).toEqual({ provider: "openai", toolCallExtras: { call_a: signature } });

    await collect(provider, [
      { role: "user", text: "A cheeseburger and a cola" },
      first.message,
      {
        role: "tool",
        results: [
          { callId: "call_a", name: "add_item", response: { ok: true } },
          { callId: "call_b", name: "add_item", response: { ok: true } },
        ],
      },
    ]);
    const assistant = (bodies[1].messages as Array<Record<string, unknown>>)[2];
    expect(assistant.tool_calls).toEqual([
      { id: "call_a", type: "function", function: { name: "add_item", arguments: '{"item":"Cheeseburger"}' }, extra_content: signature },
      { id: "call_b", type: "function", function: { name: "add_item", arguments: '{"item":"Cola"}' } },
    ]);

    // A plain OpenAI answer keeps no native data, and its next request carries no extra_content.
    const plain = await scripted("openai", [{ call: "get_order", args: {} }]);
    const plainDone = doneOf(await collect(plain.provider, [{ role: "user", text: "What do I have?" }]));
    expect(plainDone.message).not.toHaveProperty("native");
    const [, , call] = toOpenAiMessages("s", [{ role: "user", text: "x" }, plainDone.message]);
    expect(call).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: plainDone.message.toolCalls![0].id, type: "function", function: { name: "get_order", arguments: "{}" } }],
    });
  });

  it("says what an HTTP error or a stream error was", async () => {
    const { url } = await rawServer([JSON.stringify({ error: { message: "Incorrect API key provided" } })], 401);
    const provider = new OpenAIProvider({ apiKey: "bad", baseUrl: url, model: "gpt-6-luna", reasoningEffort: "none" });
    await expect(collect(provider, [{ role: "user", text: "hi" }])).rejects.toThrow(/HTTP 401: Incorrect API key provided/);

    const streamed = await rawServer([`data: ${JSON.stringify({ error: { message: "model overloaded" } })}\n\n`]);
    const other = new OpenAIProvider({ apiKey: "k", baseUrl: streamed.url, model: "gpt-6-luna", reasoningEffort: "none" });
    await expect(collect(other, [{ role: "user", text: "hi" }])).rejects.toThrow(/model overloaded/);
  });

  it("closes the HTTP stream when the run is aborted", async () => {
    const llm = await scripted("openai", [{ hang: true }]);
    const abort = new AbortController();
    const pending = collect(llm.provider, [{ role: "user", text: "hi" }], abort.signal);
    await new Promise((r) => setTimeout(r, 100));
    abort.abort();
    await expect(pending).rejects.toThrow(/abort/i);
    await new Promise((r) => setTimeout(r, 50));
    expect(llm.aborted).toBe(1);
  });

  it("answers each tool call with a tool message right after the assistant's calls", () => {
    const messages = toOpenAiMessages("sys", [
      { role: "user", text: "A burger" },
      { role: "assistant", text: "", toolCalls: [{ id: "c1", name: "add_item", args: { item: "Burger" } }] },
      { role: "tool", results: [{ callId: "c1", name: "add_item", response: { ok: true } }] },
      { role: "assistant", text: "Added a burger." },
    ]);
    expect(messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "A burger" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "add_item", arguments: '{"item":"Burger"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: '{"ok":true}' },
      { role: "assistant", content: "Added a burger." },
    ]);
  });
});

describe("Gemini API (Google AI Studio key)", () => {
  it("sends the key and the Gemini request, and keeps the raw parts with their thoughtSignature for the next hop", async () => {
    const llm = await scripted("gemini", [{ call: "lookup_menu", args: { query: "shake", say: "Let me check." } }, "We have vanilla and chocolate."]);
    const first = doneOf(await collect(llm.provider, [{ role: "user", text: "Any shakes?" }]));

    expect(llm.headers[0]["x-goog-api-key"]).toBe("test-gemini-key");
    expect(llm.headers[0].authorization).toBeUndefined();
    const body = llm.raw[0] as {
      systemInstruction: { parts: Array<{ text: string }> };
      tools: Array<{ functionDeclarations: unknown[] }>;
      generationConfig: { thinkingConfig: { thinkingBudget: number }; maxOutputTokens: number };
    };
    expect(body.systemInstruction.parts[0].text).toBe("Be brief.");
    expect(body.tools[0].functionDeclarations).toHaveLength(DRIVE_THRU_TOOLS.length);
    expect(body.generationConfig).toMatchObject({ maxOutputTokens: 700, thinkingConfig: { thinkingBudget: 64 } });

    expect(first.trafficType).toBe("ON_DEMAND");
    expect(first.message.toolCalls).toEqual([{ id: "", name: "lookup_menu", args: { query: "shake", say: "Let me check." } }]);
    expect(first.message.native).toMatchObject({ provider: "gemini", parts: [{ thoughtSignature: "c2lnLTE=" }] });

    // The next hop sends the model's own parts back unchanged, then the tool's answer.
    await collect(llm.provider, [
      { role: "user", text: "Any shakes?" },
      first.message,
      { role: "tool", results: [{ callId: "", name: "lookup_menu", response: { ok: true } }] },
    ]);
    const contents = (llm.raw[1] as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> }).contents;
    expect(contents[1]).toEqual({ role: "model", parts: [{ functionCall: { name: "lookup_menu", args: { query: "shake", say: "Let me check." } }, thoughtSignature: "c2lnLTE=" }] });
    expect(contents[2]).toEqual({ role: "user", parts: [{ functionResponse: { name: "lookup_menu", response: { ok: true } } }] });
  });

  it("closes the HTTP stream when the run is aborted", async () => {
    const llm = await scripted("gemini", [{ hang: true }]);
    const abort = new AbortController();
    const pending = collect(llm.provider, [{ role: "user", text: "hi" }], abort.signal);
    await new Promise((r) => setTimeout(r, 100));
    abort.abort();
    await expect(pending).rejects.toThrow(/abort/i);
    await new Promise((r) => setTimeout(r, 50));
    expect(llm.aborted).toBe(1);
  });
});

describe("Vertex AI", () => {
  it("sends the shared-request priority headers on the priority tier only", () => {
    const base = { credentialsPath: "/sa.json", projectId: "demo", location: "global" };
    expect(vertexClientOptions({ ...base, tier: "priority" })).toEqual({
      vertexai: true,
      project: "demo",
      location: "global",
      googleAuthOptions: { keyFilename: "/sa.json" },
      httpOptions: {
        headers: { "X-Vertex-AI-LLM-Request-Type": "shared", "X-Vertex-AI-LLM-Shared-Request-Type": "priority" },
      },
    });
    expect(vertexClientOptions({ ...base, tier: "normal" }).httpOptions).toBeUndefined();
  });

  it("keeps one client per credentials and tier, so a hop does not fetch a new OAuth token", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starter-vertex-"));
    closers.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
    const credentialsPath = path.join(dir, "sa.json");
    fs.writeFileSync(credentialsPath, JSON.stringify({ project_id: "demo" }));
    const make = () => new GeminiProvider({ id: "vertex_ai", credentialsPath, location: "global", model: "gemini-3.8-flash", tier: "priority" });
    const connect = (p: GeminiProvider) => (p as unknown as { connect(): { models: unknown; projectId?: string } }).connect();

    const first = make();
    const priority = connect(first);
    expect(priority.projectId).toBe("demo");
    expect(connect(first)).toBe(priority);
    expect(connect(make())).toBe(priority);
    first.tier = "normal";
    const normal = connect(first);
    expect(normal).not.toBe(priority);
    expect(connect(first)).toBe(normal);
  });
});

describe("tools and history in every wire format", () => {
  it("declares the same Gemini tools as before the providers were split out (Vertex AI requests are unchanged)", () => {
    const before = JSON.parse(fs.readFileSync(path.resolve("tests/fixtures/gemini-tools.json"), "utf8")) as unknown;
    expect(JSON.parse(JSON.stringify(toGeminiTool(DRIVE_THRU_TOOLS)))).toEqual(before);
  });

  it("answers tool calls a cancelled run left unanswered, so no provider rejects the history", () => {
    const history: ChatMessage[] = [
      { role: "user", text: "Two burgers" },
      { role: "assistant", text: "", toolCalls: [{ id: "a", name: "add_item", args: {} }, { id: "b", name: "get_order", args: {} }] },
      { role: "tool", results: [{ callId: "a", name: "add_item", response: { ok: true } }] },
      { role: "assistant", text: "", toolCalls: [{ id: "c", name: "confirm_order", args: {} }] },
      { role: "user", text: "Wait" },
    ];
    const paired = withToolResultsPaired(history);
    expect(paired.map((m) => (m.role === "tool" ? m.results.map((r) => `${r.callId}:${r.response.ok}`).join(" ") : m.role))).toEqual([
      "user",
      "assistant",
      "a:true b:false",
      "assistant",
      "c:false",
      "user",
    ]);
    expect(toGeminiContents(history).map((c) => c.role)).toEqual(["user", "model", "user", "model", "user", "user"]);
  });
});
