/**
 * A scripted LLM for each provider, speaking that provider's wire format:
 *  - `vertex_ai`: a fake `@google/genai` client (Vertex auth needs Google; the request shape is the SDK's);
 *  - `gemini`: a local HTTP server answering the real SDK's `:streamGenerateContent?alt=sse` requests;
 *  - `openai`: a local HTTP server answering `fetch` Chat Completions requests with SSE chunks.
 * Each request is answered with the next scripted answer and recorded as a provider-neutral transcript.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Content, GenerateContentParameters, GenerateContentResponse } from "@google/genai";
import type { LlmProviderId } from "../../src/shared/types.ts";
import { GeminiProvider } from "../../src/server/llm/gemini.ts";
import { OpenAIProvider, type OpenAiMessage } from "../../src/server/llm/openai.ts";
import type { LlmProvider } from "../../src/server/llm/types.ts";

/**
 * Words to say ("" = no words at all), a tool call, or a stream that only an abort ends. A tool call's
 * `extra` is sent as the OpenAI call's `extra_content`, as Gemini 3 behind an OpenAI-compatible gateway does.
 */
export type Answer = string | { call: string; args: Record<string, unknown>; extra?: Record<string, unknown> } | { hang: true };

/** One message of a request, the same for every provider. Tool turns read `tool_call:<names>` / `tool_result:<names>`. */
export interface Said {
  role: "user" | "assistant" | "tool";
  text: string;
}

export const userSaid = (text: string): Said => ({ role: "user", text });
export const agentSaid = (text: string): Said => ({ role: "assistant", text });

export const PROVIDERS: LlmProviderId[] = ["vertex_ai", "gemini", "openai"];

export interface ScriptedLlm {
  provider: LlmProvider;
  /** Each request's conversation, oldest first. */
  requests: Said[][];
  /** Each request as the provider sent it: the SDK's parameters (Vertex AI) or the HTTP JSON body. */
  raw: Array<Record<string, unknown>>;
  /** Headers of each HTTP request (Gemini API and OpenAI only). */
  headers: http.IncomingHttpHeaders[];
  /** Requests whose stream was closed by the client before it ended. */
  aborted: number;
  close(): Promise<void>;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const THOUGHT_SIGNATURE = "c2lnLTE=";

function geminiTranscript(contents: Content[]): Said[] {
  return contents.map((content) => {
    const parts = content.parts ?? [];
    const calls = parts.filter((p) => p.functionCall).map((p) => p.functionCall!.name);
    const results = parts.filter((p) => p.functionResponse).map((p) => p.functionResponse!.name);
    if (calls.length > 0) return { role: "assistant", text: `tool_call:${calls.join(",")}` };
    if (results.length > 0) return { role: "tool", text: `tool_result:${results.join(",")}` };
    const text = parts.map((p) => (p.thought ? "" : (p.text ?? ""))).join("");
    return { role: content.role === "model" ? "assistant" : "user", text };
  });
}

function openAiTranscript(messages: OpenAiMessage[]): Said[] {
  const out: Said[] = [];
  const names = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      out.push({ role: "user", text: message.content });
    } else if (message.role === "assistant") {
      if (message.tool_calls?.length) {
        for (const call of message.tool_calls) names.set(call.id, call.function.name);
        out.push({ role: "assistant", text: `tool_call:${message.tool_calls.map((c) => c.function.name).join(",")}` });
      } else {
        out.push({ role: "assistant", text: message.content ?? "" });
      }
    } else {
      const name = names.get(message.tool_call_id) ?? "?";
      const last = out.at(-1);
      if (last?.role === "tool") last.text += `,${name}`;
      else out.push({ role: "tool", text: `tool_result:${name}` });
    }
  }
  return out;
}

/** Gemini response chunks for an answer. */
function geminiChunks(answer: Exclude<Answer, { hang: true }>): GenerateContentResponse[] {
  const chunk = (parts: unknown[]) =>
    ({ candidates: [{ content: { role: "model", parts } }], usageMetadata: { trafficType: "ON_DEMAND" } }) as unknown as GenerateContentResponse;
  if (typeof answer !== "string") {
    return [chunk([{ functionCall: { name: answer.call, args: answer.args }, thoughtSignature: THOUGHT_SIGNATURE }])];
  }
  if (!answer) return [];
  const cut = Math.ceil(answer.length / 2);
  return [chunk([{ text: answer.slice(0, cut) }]), chunk([{ text: answer.slice(cut) }])];
}

/** OpenAI SSE chunks for an answer: words in two deltas, a tool call's arguments in pieces. */
function openAiChunks(answer: Exclude<Answer, { hang: true }>, n: number): unknown[] {
  const delta = (d: Record<string, unknown>, finish: string | null = null) => ({
    id: `chatcmpl-${n}`,
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: d, finish_reason: finish }],
  });
  if (typeof answer !== "string") {
    const args = JSON.stringify(answer.args);
    const cut = Math.ceil(args.length / 2);
    return [
      delta({ role: "assistant", content: null }),
      delta({
        tool_calls: [
          {
            index: 0,
            id: `call_${n}`,
            type: "function",
            function: { name: answer.call, arguments: "" },
            ...(answer.extra ? { extra_content: answer.extra } : {}),
          },
        ],
      }),
      delta({ tool_calls: [{ index: 0, function: { arguments: args.slice(0, cut) } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: args.slice(cut) } }] }),
      delta({}, "tool_calls"),
    ];
  }
  const cut = Math.ceil(answer.length / 2);
  return [
    delta({ role: "assistant", content: "" }),
    ...(answer ? [delta({ content: answer.slice(0, cut) }), delta({ content: answer.slice(cut) })] : []),
    delta({}, "stop"),
  ];
}

export async function scriptedLlm(kind: LlmProviderId, answers: Answer[], delayMs = 0): Promise<ScriptedLlm> {
  const llm: ScriptedLlm = {
    provider: undefined as unknown as LlmProvider,
    requests: [],
    raw: [],
    headers: [],
    aborted: 0,
    close: async () => undefined,
  };

  if (kind === "vertex_ai") {
    const client = {
      async generateContentStream(params: GenerateContentParameters) {
        llm.raw.push(structuredClone({ ...params, config: { ...params.config, abortSignal: undefined } }));
        llm.requests.push(geminiTranscript(params.contents as Content[]));
        const signal = params.config?.abortSignal;
        const answer = answers.shift() ?? "";
        return (async function* () {
          const aborted = new Promise<never>((_, reject) => {
            signal?.addEventListener("abort", () => {
              llm.aborted += 1;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
          aborted.catch(() => undefined);
          if (delayMs > 0) await Promise.race([wait(delayMs), aborted]);
          if (typeof answer === "object" && "hang" in answer) await aborted;
          else for (const chunk of geminiChunks(answer)) yield chunk;
        })();
      },
    };
    llm.provider = new GeminiProvider({
      id: "vertex_ai",
      credentialsPath: "",
      location: "global",
      model: "gemini-3.8-flash",
      tier: "priority",
      client,
    });
    return llm;
  }

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      llm.raw.push(body);
      llm.headers.push(req.headers);
      llm.requests.push(
        kind === "gemini"
          ? geminiTranscript(body.contents as Content[])
          : openAiTranscript(body.messages as OpenAiMessage[]),
      );
      const n = llm.requests.length;
      const answer = answers.shift() ?? "";
      res.on("close", () => {
        if (!res.writableFinished) llm.aborted += 1;
      });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.flushHeaders();
      if (delayMs > 0) await wait(delayMs);
      if (typeof answer === "object" && "hang" in answer) {
        res.write(": the stream stays open until the client closes it\n\n");
        return;
      }
      if (res.destroyed) return;
      if (kind === "gemini") {
        for (const chunk of geminiChunks(answer)) res.write(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
      } else {
        res.write(": keep-alive comment\n\n");
        for (const chunk of openAiChunks(answer, n)) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.write("data: [DONE]\n\n");
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  llm.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  llm.provider =
    kind === "gemini"
      ? new GeminiProvider({ id: "gemini", apiKey: "test-gemini-key", model: "gemini-3.8-flash", baseUrl: `http://127.0.0.1:${port}` })
      : new OpenAIProvider({ apiKey: "test-openai-key", baseUrl: `http://127.0.0.1:${port}/v1`, model: "gpt-6-luna", reasoningEffort: "none" });
  return llm;
}
