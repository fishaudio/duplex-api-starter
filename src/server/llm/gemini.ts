/**
 * Gemini through `@google/genai`, on Vertex AI (service account, `priority` / `normal` PayGo tier) or on
 * the Gemini API with a Google AI Studio key. Both take the same requests:
 *  - fast thinking (`thinkingBudget: 64` on Flash 3.5 / 3.8, `ThinkingLevel.LOW` otherwise);
 *  - the model's raw `Part[]` go back unchanged in the next hop, so Gemini 3 keeps its `thoughtSignature`;
 *  - the run's `AbortSignal` closes the HTTP stream when the turn is cancelled.
 */

import fs from "node:fs";
import {
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type Content,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type Part,
  type Schema,
  type Tool,
} from "@google/genai";
import type { LlmPingResult, VertexTier } from "../../shared/types.ts";
import {
  roundMs,
  withToolResultsPaired,
  type ChatMessage,
  type JsonSchema,
  type LlmEvent,
  type LlmProvider,
  type LlmRequest,
  type ToolCall,
  type ToolSpec,
} from "./types.ts";

export function getThinkingConfig(model: string): { thinkingBudget?: number; thinkingLevel?: ThinkingLevel } {
  // Keep a small thinking budget for the supported Flash models.
  if (model.startsWith("gemini-3.8") || model.startsWith("gemini-3.5")) {
    return { thinkingBudget: 64 };
  }
  return { thinkingLevel: ThinkingLevel.LOW };
}

const SCHEMA_TYPES: Record<JsonSchema["type"], Type> = {
  object: Type.OBJECT,
  string: Type.STRING,
  integer: Type.INTEGER,
  number: Type.NUMBER,
  boolean: Type.BOOLEAN,
  array: Type.ARRAY,
};

export function toGeminiSchema(schema: JsonSchema): Schema {
  const out: Schema = { type: SCHEMA_TYPES[schema.type] };
  if (schema.description !== undefined) out.description = schema.description;
  if (schema.items) out.items = toGeminiSchema(schema.items);
  if (schema.properties) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, property]) => [name, toGeminiSchema(property)]),
    );
  }
  if (schema.required) out.required = [...schema.required];
  if (schema.enum) out.enum = [...schema.enum];
  return out;
}

export function toGeminiTool(tools: ToolSpec[]): Tool {
  return {
    functionDeclarations: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: toGeminiSchema(tool.parameters),
    })),
  };
}

export function toGeminiContents(messages: ChatMessage[]): Content[] {
  return withToolResultsPaired(messages).map((message): Content => {
    if (message.role === "user") return { role: "user", parts: [{ text: message.text }] };
    if (message.role === "tool") {
      return {
        role: "user",
        parts: message.results.map((result) => ({
          functionResponse: {
            ...(result.callId ? { id: result.callId } : {}),
            name: result.name,
            response: result.response,
          },
        })),
      };
    }
    // Gemini's own answer goes back as it came: its parts carry the `thoughtSignature`.
    if (message.native?.provider === "gemini") return { role: "model", parts: message.native.parts };
    const parts: Part[] = message.text ? [{ text: message.text }] : [];
    for (const call of message.toolCalls ?? []) {
      parts.push({ functionCall: { ...(call.id ? { id: call.id } : {}), name: call.name, args: call.args } });
    }
    return { role: "model", parts };
  });
}

/** The part of the SDK client used here; tests pass a fake one. */
export interface GenAiModels {
  generateContentStream(params: GenerateContentParameters): Promise<AsyncIterable<GenerateContentResponse>>;
}

export type GeminiProviderOptions =
  | {
      id: "vertex_ai";
      credentialsPath: string;
      location: string;
      model: string;
      tier: VertexTier;
      client?: GenAiModels;
    }
  | {
      id: "gemini";
      apiKey: string;
      model: string;
      /** Another Gemini API host (a proxy, or a test server). */
      baseUrl?: string;
      client?: GenAiModels;
    };

export class GeminiProvider implements LlmProvider {
  public readonly id: "vertex_ai" | "gemini";
  public model: string;
  public tier: VertexTier;
  private readonly opts: GeminiProviderOptions;

  constructor(opts: GeminiProviderOptions) {
    this.opts = opts;
    this.id = opts.id;
    this.model = opts.model;
    this.tier = opts.id === "vertex_ai" ? opts.tier : "priority";
  }

  public describe(): Record<string, unknown> {
    return this.id === "vertex_ai"
      ? { provider: this.id, model: this.model, tier: this.tier }
      : { provider: this.id, model: this.model };
  }

  private connect(): { models: GenAiModels; projectId?: string } {
    const opts = this.opts;
    if (opts.client) return { models: opts.client };
    if (opts.id === "gemini") {
      if (!opts.apiKey) throw new Error("Gemini API key missing: set [gemini] api_key in config.toml or GEMINI_API_KEY.");
      const ai = new GoogleGenAI({
        vertexai: false,
        apiKey: opts.apiKey,
        httpOptions: opts.baseUrl ? { baseUrl: opts.baseUrl } : undefined,
      });
      return { models: ai.models };
    }

    if (!opts.credentialsPath || !fs.existsSync(opts.credentialsPath)) {
      throw new Error(`Vertex credentials file not found: '${opts.credentialsPath}'. Update config.toml.`);
    }
    const sa = JSON.parse(fs.readFileSync(opts.credentialsPath, "utf8")) as { project_id: string };
    const headers: Record<string, string> = {};
    if (this.tier === "priority") {
      headers["X-Vertex-AI-LLM-Request-Type"] = "shared";
      headers["X-Vertex-AI-LLM-Shared-Request-Type"] = "priority";
    }
    const ai = new GoogleGenAI({
      vertexai: true,
      project: sa.project_id,
      location: opts.location,
      googleAuthOptions: { keyFilename: opts.credentialsPath },
      httpOptions: Object.keys(headers).length > 0 ? { headers } : undefined,
    });
    return { models: ai.models, projectId: sa.project_id };
  }

  public async *stream(request: LlmRequest): AsyncGenerator<LlmEvent> {
    const { models } = this.connect();
    const stream = await models.generateContentStream({
      model: this.model,
      contents: toGeminiContents(request.messages),
      config: {
        systemInstruction: request.system,
        ...(request.tools?.length ? { tools: [toGeminiTool(request.tools)] } : {}),
        temperature: 0.4,
        maxOutputTokens: request.maxOutputTokens,
        thinkingConfig: getThinkingConfig(this.model),
        abortSignal: request.signal,
      },
    });

    let trafficType = "UNKNOWN";
    const parts: Part[] = [];
    const text: string[] = [];
    const toolCalls: ToolCall[] = [];
    for await (const chunk of stream) {
      if (chunk.usageMetadata?.trafficType) trafficType = String(chunk.usageMetadata.trafficType);
      for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
        // Keep every raw part, thoughts too: they go back in the next hop as they came.
        parts.push(part);
        if (part.thought) continue;
        if (part.functionCall) {
          const call = part.functionCall;
          toolCalls.push({ id: call.id ?? "", name: call.name ?? "unknown", args: { ...(call.args ?? {}) } });
        } else if (part.text) {
          text.push(part.text);
          yield { type: "text", text: part.text };
        }
      }
    }
    yield {
      type: "done",
      trafficType,
      message: { role: "assistant", text: text.join(""), toolCalls, native: { provider: "gemini", parts } },
    };
  }

  public async ping(system: string, prompt: string): Promise<LlmPingResult> {
    const { models, projectId } = this.connect();
    const t0 = performance.now();
    let ttftMs: number | null = null;
    let trafficType = "UNKNOWN";
    const textChunks: string[] = [];

    const stream = await models.generateContentStream({
      model: this.model,
      contents: prompt,
      config: {
        systemInstruction: system,
        temperature: 0.4,
        maxOutputTokens: 512,
        thinkingConfig: getThinkingConfig(this.model),
      },
    });
    for await (const chunk of stream) {
      if (chunk.usageMetadata?.trafficType) trafficType = String(chunk.usageMetadata.trafficType);
      for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
        if (part.thought || !part.text) continue;
        if (ttftMs === null) ttftMs = performance.now() - t0;
        textChunks.push(part.text);
      }
    }

    const totalMs = performance.now() - t0;
    return {
      ok: true,
      provider: this.id,
      model: this.model,
      ttft_ms: roundMs(ttftMs ?? totalMs),
      total_ms: roundMs(totalMs),
      sample_reply: textChunks.join("").trim(),
      ...(this.id === "vertex_ai" ? { project_id: projectId, tier: this.tier, traffic_type: trafficType } : {}),
    };
  }
}
