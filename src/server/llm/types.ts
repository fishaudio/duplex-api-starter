/**
 * The conversation and tools in one form for every LLM provider.
 *
 * `brain.ts` keeps the call's history as `ChatMessage[]` and asks an `LlmProvider` for each hop; each
 * provider turns the messages into its own wire format (Gemini `Content[]`, OpenAI Chat Completions
 * `messages`) and streams the answer back as `LlmEvent`s.
 */

import type { Part } from "@google/genai";
import type { LlmPingResult, LlmProviderId, VertexTier } from "../../shared/types.ts";

/** A tool call the LLM made. `id` is the provider's own ("" when Gemini gives none). */
export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  /** The `id` of the call this answers. */
  callId: string;
  name: string;
  response: Record<string, unknown>;
}

export interface UserMessage {
  role: "user";
  text: string;
}

export interface AssistantMessage {
  role: "assistant";
  /** What the agent said: `heard_text`, or the words written alongside tool calls. */
  text: string;
  toolCalls?: ToolCall[];
  /**
   * The provider's raw answer, sent back as it came. Gemini 3 needs its `Part[]` intact across tool hops:
   * the parts carry `thoughtSignature`. Through an OpenAI-compatible gateway, Gemini 3 puts that signature
   * in a tool call's `extra_content` instead, which must come back on the same call (by call id).
   */
  native?:
    | { provider: "gemini"; parts: Part[] }
    | { provider: "openai"; toolCallExtras: Record<string, Record<string, unknown>> };
}

export interface ToolResultsMessage {
  role: "tool";
  results: ToolResult[];
}

export type ChatMessage = UserMessage | AssistantMessage | ToolResultsMessage;

/** A JSON Schema subset that both Gemini and OpenAI function declarations accept. */
export interface JsonSchema {
  type: "object" | "string" | "integer" | "number" | "boolean" | "array";
  description?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  required?: string[];
  enum?: string[];
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface LlmRequest {
  system: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  maxOutputTokens: number;
  /** Aborted when the run is cancelled (`turn.resumed`, a newer turn, a new call): the HTTP stream closes. */
  signal?: AbortSignal;
}

export type LlmEvent =
  /** Words to speak, as they stream. */
  | { type: "text"; text: string }
  /** The answer is complete: `message` goes into the history when it holds tool calls. */
  | { type: "done"; message: AssistantMessage; trafficType?: string };

export interface LlmProvider {
  readonly id: LlmProviderId;
  /** Changeable during a call (`config.live`). */
  model: string;
  /** Vertex AI only; the others ignore it. */
  tier?: VertexTier;
  stream(request: LlmRequest): AsyncIterable<LlmEvent>;
  /** Asks `prompt` with no tools and times the answer (`/api/llm-ping`). */
  ping(system: string, prompt: string): Promise<LlmPingResult>;
  /** What an `llm.request` event says about the provider. */
  describe(): Record<string, unknown>;
}

/** The answer to a tool call that never ran because its run was cancelled. */
const NOT_RUN = { ok: false, error: "Not run: the guest kept talking before this tool ran." };

/**
 * Every assistant message with tool calls must be followed at once by the answers to all of them:
 * OpenAI rejects a request otherwise, and Gemini answers badly. A run cancelled between the two
 * leaves calls unanswered; they get a "not run" answer here.
 */
export function withToolResultsPaired(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    out.push(message);
    if (message.role !== "assistant" || !message.toolCalls?.length) continue;
    const next = messages[i + 1];
    const answered = new Set(next?.role === "tool" ? next.results.map((r) => r.callId) : []);
    const missing = message.toolCalls.filter((call) => !answered.has(call.id));
    if (missing.length === 0) continue;
    const results = missing.map((call) => ({ callId: call.id, name: call.name, response: NOT_RUN }));
    if (next?.role === "tool") {
      out.push({ role: "tool", results: [...next.results, ...results] });
      i += 1;
    } else {
      out.push({ role: "tool", results });
    }
  }
  return out;
}

export function roundMs(ms: number): number {
  return Math.round(ms * 10) / 10;
}
