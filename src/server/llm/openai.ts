/**
 * OpenAI Chat Completions over plain `fetch` + server-sent events, for OpenAI and any OpenAI-compatible
 * server (OpenRouter, Groq, vLLM, Ollama, ...) at `[openai] base_url`.
 *
 *  - Text deltas are spoken as they stream; `tool_calls` deltas are put together by `index` (id and name
 *    in the first, `arguments` in pieces) and run when the stream ends.
 *  - Tool answers go back as `role: "tool"` messages, one per `tool_call_id`, right after the assistant
 *    message that made the calls; a call's `extra_content` (Gemini 3's `thought_signature` behind an
 *    OpenAI-compatible gateway) goes back on that call as it came.
 *  - The run's `AbortSignal` closes the HTTP request when the turn is cancelled.
 *  - OpenAI reasoning models (o-series, gpt-5 and later) take `reasoning_effort` and
 *    `max_completion_tokens` and no `temperature`; Chat Completions calls their tools only with
 *    `reasoning_effort: "none"`. Other models get `temperature` and `max_tokens`.
 */

import type { LlmPingResult } from "../../shared/types.ts";
import {
  roundMs,
  withToolResultsPaired,
  type AssistantMessage,
  type ChatMessage,
  type LlmEvent,
  type LlmProvider,
  type LlmRequest,
  type ToolCall,
  type ToolSpec,
} from "./types.ts";

interface OpenAiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** Vendor data on the call, such as Gemini's `{ google: { thought_signature } }`: echoed back as it came. */
  extra_content?: Record<string, unknown>;
}

export type OpenAiMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: OpenAiToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

interface ChatCompletionChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
        extra_content?: Record<string, unknown>;
      }>;
    };
  }>;
  error?: { message?: string };
}

/** The URL as it can be shown: without `user:pass@` (config validation refuses such a base URL anyway). */
export function withoutUrlCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return url;
  }
}

/** OpenAI's reasoning models, also behind a vendor prefix such as `openai/` on OpenRouter. */
export function isOpenAiReasoningModel(model: string): boolean {
  const name = model.slice(model.lastIndexOf("/") + 1).toLowerCase();
  return /^(o\d|gpt-([5-9]|\d{2,}))/.test(name);
}

export function toOpenAiTools(tools: ToolSpec[]): Array<{ type: "function"; function: ToolSpec }> {
  return tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

export function toOpenAiMessages(system: string, messages: ChatMessage[]): OpenAiMessage[] {
  const out: OpenAiMessage[] = [{ role: "system", content: system }];
  for (const message of withToolResultsPaired(messages)) {
    if (message.role === "user") {
      out.push({ role: "user", content: message.text });
    } else if (message.role === "tool") {
      for (const result of message.results) {
        out.push({ role: "tool", tool_call_id: result.callId, content: JSON.stringify(result.response) });
      }
    } else if (message.toolCalls?.length) {
      const extras = message.native?.provider === "openai" ? message.native.toolCallExtras : {};
      out.push({
        role: "assistant",
        content: message.text || null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) },
          ...(extras[call.id] ? { extra_content: extras[call.id] } : {}),
        })),
      });
    } else {
      out.push({ role: "assistant", content: message.text });
    }
  }
  return out;
}

/** Tool arguments are a JSON object; anything else (cut off, not JSON) runs the tool with none. */
function parseArguments(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The `data` of each server-sent event, in order; comments and other fields are skipped. */
export async function* readSseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line === "") {
          if (data.length > 0) yield data.join("\n");
          data = [];
        } else if (line.startsWith("data:")) {
          data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
        }
      }
      if (done) return;
    }
  } finally {
    // Stopped early (cancelled run) or done: either way the connection is not read any more.
    await reader.cancel().catch(() => undefined);
  }
}

export interface OpenAIProviderOptions {
  apiKey: string;
  /** Chat Completions base URL, e.g. `https://api.openai.com/v1`. */
  baseUrl: string;
  model: string;
  /** Sent to reasoning models only; empty sends nothing. */
  reasoningEffort: string;
}

export class OpenAIProvider implements LlmProvider {
  public readonly id = "openai" as const;
  public model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly reasoningEffort: string;

  constructor(opts: OpenAIProviderOptions) {
    this.apiKey = opts.apiKey;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.model = opts.model;
    this.reasoningEffort = opts.reasoningEffort;
  }

  public describe(): Record<string, unknown> {
    return { provider: this.id, model: this.model, base_url: withoutUrlCredentials(this.baseUrl) };
  }

  /** The Chat Completions request body for these messages. */
  public requestBody(request: LlmRequest): Record<string, unknown> {
    const reasoning = isOpenAiReasoningModel(this.model);
    return {
      model: this.model,
      messages: toOpenAiMessages(request.system, request.messages),
      ...(request.tools?.length ? { tools: toOpenAiTools(request.tools) } : {}),
      stream: true,
      ...(reasoning
        ? {
            max_completion_tokens: request.maxOutputTokens,
            ...(this.reasoningEffort ? { reasoning_effort: this.reasoningEffort } : {}),
          }
        : { max_tokens: request.maxOutputTokens, temperature: 0.4 }),
    };
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok || !response.body) {
      const raw = (await response.text().catch(() => "")).slice(0, 600);
      let detail = raw;
      try {
        detail = (JSON.parse(raw) as { error?: { message?: string } }).error?.message ?? raw;
      } catch {
        // not JSON: the raw body says it
      }
      throw new Error(
        `OpenAI-compatible API at ${withoutUrlCredentials(this.baseUrl)} returned HTTP ${response.status}: ${detail}`,
      );
    }
    return response.body;
  }

  public async *stream(request: LlmRequest): AsyncGenerator<LlmEvent> {
    const body = await this.post(this.requestBody(request), request.signal);
    let text = "";
    // Calls in the order they started. `index` usually tells which call a delta belongs to, but some
    // servers reuse an index for parallel calls (each starting with its own id) or leave it out.
    const calls: Array<{ id: string; name: string; args: string; extra?: Record<string, unknown> }> = [];
    const byIndex = new Map<number, number>();
    let last = -1;

    for await (const data of readSseData(body)) {
      if (data === "[DONE]") break;
      const chunk = JSON.parse(data) as ChatCompletionChunk;
      if (chunk.error) throw new Error(`OpenAI-compatible stream error: ${chunk.error.message ?? data}`);
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) {
        text += delta.content;
        yield { type: "text", text: delta.content };
      }
      for (const piece of delta.tool_calls ?? []) {
        let at: number | undefined;
        if (piece.index !== undefined) {
          at = byIndex.get(piece.index);
          // The same index with another id is the next parallel call, not more of this one.
          if (at !== undefined && piece.id && calls[at].id && calls[at].id !== piece.id) at = undefined;
        } else if (piece.id) {
          const known = calls.findIndex((call) => call.id === piece.id);
          at = known >= 0 ? known : undefined;
        } else if (last >= 0) {
          at = last;
        }
        if (at === undefined) {
          at = calls.push({ id: "", name: "", args: "" }) - 1;
        }
        if (piece.index !== undefined) byIndex.set(piece.index, at);
        last = at;
        const call = calls[at];
        if (piece.id) call.id = piece.id;
        if (piece.function?.name && !call.name) call.name = piece.function.name;
        if (piece.function?.arguments) call.args += piece.function.arguments;
        if (piece.extra_content) call.extra = { ...call.extra, ...piece.extra_content };
      }
    }

    const toolCalls: ToolCall[] = calls.map((call, i) => ({
      id: call.id || `call_${i}`,
      name: call.name || "unknown",
      args: parseArguments(call.args),
    }));
    const message: AssistantMessage = { role: "assistant", text, toolCalls };
    const extras = Object.fromEntries(
      calls.flatMap((call, i) => (call.extra ? [[toolCalls[i].id, call.extra] as const] : [])),
    );
    if (Object.keys(extras).length > 0) message.native = { provider: "openai", toolCallExtras: extras };
    yield { type: "done", message };
  }

  public async ping(system: string, prompt: string): Promise<LlmPingResult> {
    const t0 = performance.now();
    let ttftMs: number | null = null;
    const textChunks: string[] = [];
    for await (const event of this.stream({
      system,
      messages: [{ role: "user", text: prompt }],
      maxOutputTokens: 512,
    })) {
      if (event.type !== "text") continue;
      if (ttftMs === null) ttftMs = performance.now() - t0;
      textChunks.push(event.text);
    }
    const totalMs = performance.now() - t0;
    return {
      ok: true,
      provider: this.id,
      model: this.model,
      base_url: withoutUrlCredentials(this.baseUrl),
      ttft_ms: roundMs(ttftMs ?? totalMs),
      total_ms: roundMs(totalMs),
      sample_reply: textChunks.join("").trim(),
    };
  }
}
