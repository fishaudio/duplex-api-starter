import type { LlmModelOption, LlmProviderId } from "../../shared/types.ts";

export const LLM_PROVIDER_LABELS: Record<LlmProviderId, string> = {
  gemini: "Gemini API (Google AI Studio)",
  openai: "OpenAI / OpenAI-compatible",
  vertex_ai: "Vertex AI (Gemini)",
};

/** Fast Gemini models with function calling, served by both the Gemini API and Vertex AI. */
export const GEMINI_MODELS: LlmModelOption[] = [
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash (Recommended)" },
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
];

/**
 * Fast OpenAI models that call tools in Chat Completions (with `reasoning_effort: "none"`). Models that
 * call tools only in the Responses API (such as `gpt-6.1-terra`) do not work here.
 */
export const OPENAI_MODELS: LlmModelOption[] = [{ id: "gpt-6-luna", label: "GPT-6 Luna (Recommended)" }];

export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";

/**
 * The models to offer for a provider, with the configured default first when it is not a preset. An
 * OpenAI-compatible server of another vendor (OpenRouter, Groq, vLLM, Ollama) serves its own models,
 * so only the configured one is offered there.
 */
export function modelOptionsFor(provider: LlmProviderId, defaultModel: string, openaiBaseUrl: string): LlmModelOption[] {
  const presets =
    provider === "openai" ? (openaiBaseUrl === OPENAI_DEFAULT_BASE_URL ? OPENAI_MODELS : []) : GEMINI_MODELS;
  if (!defaultModel || presets.some((m) => m.id === defaultModel)) return presets;
  return [{ id: defaultModel, label: `${defaultModel} (config.toml)` }, ...presets];
}
