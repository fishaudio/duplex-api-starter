import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { decode, encode } from "@msgpack/msgpack";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { ClientCommand, LlmPingResult, MetaResponse, ServerMessage } from "../src/shared/types.ts";
import { createStarterServer } from "../src/server/index.ts";
import { scriptedLlm, userSaid, type Answer, type ScriptedLlm } from "./helpers/scriptedLlm.ts";

const cleanups: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("OPENAI_API_KEY", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A starter server whose config.toml points [openai] at a scripted OpenAI-compatible server. */
async function starter(answers: Answer[], extra: string[] = [], fishUrl = "ws://127.0.0.1:9/v1/duplex/converse") {
  const llm: ScriptedLlm = await scriptedLlm("openai", answers);
  cleanups.push(() => llm.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starter-endpoints-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "config.toml");
  fs.writeFileSync(
    configPath,
    [
      "[fish_realtime]",
      `endpoint = ${JSON.stringify(fishUrl)}`,
      'token = "fish-key"',
      "[openai]",
      'api_key = "test-openai-key"',
      `base_url = ${JSON.stringify(String(llm.provider.describe().base_url))}`,
      'default_model = "gpt-6-luna"',
      "[ambience]",
      "enabled = false",
      ...extra,
    ].join("\n"),
  );
  const srv = await createStarterServer(configPath);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  return { llm, base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` };
}

const post = async (url: string, body: unknown) => {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as LlmPingResult };
};

/** Opens the browser socket and collects its JSON messages. */
async function browser(base: string) {
  const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
  cleanups.push(() => ws.close());
  const messages: ServerMessage[] = [];
  ws.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString("utf8")) as ServerMessage);
  });
  await new Promise((resolve) => ws.once("open", resolve));
  const waitFor = async <K extends ServerMessage["kind"]>(kind: K): Promise<Extract<ServerMessage, { kind: K }>> => {
    for (let i = 0; i < 300; i++) {
      const found = messages.find((m) => m.kind === kind);
      if (found) return found as Extract<ServerMessage, { kind: K }>;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no ${kind}`);
  };
  return { send: (cmd: ClientCommand) => ws.send(JSON.stringify(cmd)), messages, waitFor };
}

describe("the LLM endpoints", () => {
  it("/api/meta lists every provider and the configured one's models", async () => {
    const { base } = await starter([]);
    const meta = (await (await fetch(`${base}/api/meta`)).json()) as MetaResponse;
    expect(meta.configStatus).toMatchObject({ ready: true, llmProvider: "openai", llmProviderSetting: "auto", defaultModel: "gpt-6-luna" });
    expect(meta.models.map((m) => m.id)).toEqual(["gpt-6-luna"]);
    expect(meta.configStatus.llmProviders.map((p) => [p.id, p.configured])).toEqual([
      ["vertex_ai", false],
      ["gemini", false],
      ["openai", true],
    ]);
  });

  it("/api/llm-ping times a greeting from the configured provider, and /api/gemini-ping still answers", async () => {
    const { base, llm } = await starter(["Welcome to the diner!", "Hi there!"]);
    const ping = await post(`${base}/api/llm-ping`, {});
    expect(ping.status).toBe(200);
    expect(ping.json).toMatchObject({ ok: true, provider: "openai", model: "gpt-6-luna", sample_reply: "Welcome to the diner!" });
    expect(ping.json.ttft_ms).toBeGreaterThanOrEqual(0);
    expect(llm.raw[0]).not.toHaveProperty("tools");

    const alias = await post(`${base}/api/gemini-ping`, { model: "my-fine-tune" });
    expect(alias.json).toMatchObject({ ok: true, provider: "openai", model: "my-fine-tune", sample_reply: "Hi there!" });
  });

  it("says which credential a provider that is not configured needs", async () => {
    const { base } = await starter([]);
    const ping = await post(`${base}/api/llm-ping`, { provider: "gemini" });
    expect(ping.status).toBe(400);
    expect(ping.json).toMatchObject({ ok: false, provider: "gemini" });
    expect(ping.json.error).toContain("gemini.api_key");

    const b = await browser(base);
    b.send({ type: "call.start", llm_provider: "vertex_ai" });
    const required = await b.waitFor("config_required");
    expect(required.configStatus.llmProvider).toBe("vertex_ai");
    expect(required.configStatus.missingFields).toContain("vertex_ai.credentials_path (path to GCP Service Account JSON)");
  });

  it("runs a call on the provider and model the browser picks; config.live changes the model only for that provider", async () => {
    // A fake Fish endpoint: starts the session; the test commits the guest's turns.
    const fish = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => fish.once("listening", resolve));
    cleanups.push(() => new Promise<void>((resolve) => fish.close(() => resolve())));
    const replyTexts: Array<Record<string, unknown>> = [];
    let fishSocket: WebSocket | null = null;
    fish.on("connection", (ws) => {
      fishSocket = ws;
      ws.on("message", (data) => {
        const frame = decode(data as Buffer) as Record<string, unknown>;
        if (frame.type === "session.start") {
          ws.send(encode({ type: "session.started", session_id: "s1", audio: { output_sample_rate: 24000 }, text_rules: {} }));
        } else if (frame.type === "reply.text") {
          replyTexts.push(frame);
        }
      });
    });
    const answered = () => replyTexts.filter((f) => f.reply_id !== "r-welcome" && f.last).length;
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
      expect(check()).toBe(true);
    };
    const guestSays = async (turn: number, text: string) => {
      fishSocket!.send(encode({ type: "turn.committed", turn_id: `t${turn}`, text, kind: "turn" }));
      await until(() => answered() === turn);
    };

    const { base, llm } = await starter(
      ["One burger, coming up.", "And a cola.", "Anything else?"],
      [],
      `ws://127.0.0.1:${(fish.address() as AddressInfo).port}/v1/duplex/converse`,
    );
    const b = await browser(base);
    b.send({ type: "call.start", sample_rate: 24000, llm_provider: "openai", llm_model: "model-a" });
    await b.waitFor("session_ready");
    await until(() => replyTexts.some((f) => f.reply_id === "r-welcome"));

    await guestSays(1, "One burger, please.");
    expect(llm.raw[0]).toMatchObject({ model: "model-a" });
    expect(llm.requests[0].at(-1)).toEqual(userSaid("One burger, please."));
    const answer = replyTexts.filter((f) => f.reply_id !== "r-welcome");
    expect(answer.map((f) => f.text).join("")).toBe("One burger, coming up.");

    // A model of another provider waits for the next call; one of this call's provider applies at once.
    b.send({ type: "config.live", llm_provider: "gemini", llm_model: "gemini-3.8-flash" });
    await new Promise((r) => setTimeout(r, 50));
    await guestSays(2, "And a cola.");
    expect(llm.raw[1]).toMatchObject({ model: "model-a" });

    b.send({ type: "config.live", llm_provider: "openai", llm_model: "model-b" });
    await new Promise((r) => setTimeout(r, 50));
    await guestSays(3, "That's it.");
    expect(llm.raw[2]).toMatchObject({ model: "model-b" });
  });
});
