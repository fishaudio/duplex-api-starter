import type { LlmProviderId, VertexTier } from "../../shared/types.ts";
import { defaultModelFor, resolveLlmProvider, type AppConfig } from "../config.ts";
import { GeminiProvider } from "./gemini.ts";
import { OpenAIProvider } from "./openai.ts";
import type { LlmProvider } from "./types.ts";

export { GeminiProvider } from "./gemini.ts";
export { GEMINI_MODELS, LLM_PROVIDER_LABELS, OPENAI_MODELS } from "./models.ts";
export { OpenAIProvider } from "./openai.ts";
export type { ChatMessage, LlmEvent, LlmProvider, LlmRequest, ToolCall, ToolSpec } from "./types.ts";

/**
 * The provider a call uses: the one asked for, else the one config.toml resolves to. Nothing is checked
 * here: missing or wrong credentials fail the first request, as an `llm.error` event.
 */
export function createLlmProvider(
  config: AppConfig,
  opts: { provider?: LlmProviderId; model?: string; tier?: VertexTier } = {},
): LlmProvider {
  const provider = opts.provider ?? resolveLlmProvider(config);
  const model = opts.model?.trim() || defaultModelFor(config, provider);
  if (provider === "openai") {
    return new OpenAIProvider({
      apiKey: config.openai.api_key,
      baseUrl: config.openai.base_url,
      model,
      reasoningEffort: config.openai.reasoning_effort,
    });
  }
  if (provider === "gemini") {
    return new GeminiProvider({ id: "gemini", apiKey: config.gemini.api_key, model });
  }
  return new GeminiProvider({
    id: "vertex_ai",
    credentialsPath: config.vertex_ai.credentials_path,
    location: config.vertex_ai.location,
    model,
    tier: opts.tier ?? config.vertex_ai.default_tier,
  });
}
