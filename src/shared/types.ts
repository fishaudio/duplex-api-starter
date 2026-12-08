// The contract between the Node server and the React client: `/api/*` bodies and `/ws` messages.
// `npm run typecheck` checks both sides against it.

// ---------------------------------------------------------------------------------------------------
// LLM providers
// ---------------------------------------------------------------------------------------------------

/** The LLM that writes the agent's replies and picks its tools. */
export type LlmProviderId = "gemini" | "openai" | "vertex_ai";

/** `[llm] provider` in config.toml: a provider, or `auto` (the one whose credentials are set). */
export type LlmProviderSetting = LlmProviderId | "auto";

/** Vertex AI PayGo request tier: `priority` (ON_DEMAND_PRIORITY) or `normal` (ON_DEMAND). Vertex AI only. */
export type VertexTier = "priority" | "normal";

export interface LlmModelOption {
  id: string;
  label: string;
}

/** @deprecated Renamed to `LlmModelOption`. */
export type GeminiModelOption = LlmModelOption;

export interface LlmProviderStatus {
  id: LlmProviderId;
  /** For a provider picker, e.g. "Gemini API (Google AI Studio)". */
  label: string;
  /** Its credentials are set, so a call can use it. */
  configured: boolean;
  /** Where the credentials come from, e.g. "config.toml" or "GEMINI_API_KEY"; never the secret itself. */
  credentialSource?: string;
  /** Models to offer; `defaultModel` is always one of them. */
  models: LlmModelOption[];
  defaultModel: string;
  /** OpenAI only: the Chat Completions endpoint requests go to. */
  baseUrl?: string;
  /** Vertex AI only: the configured request tier. */
  defaultTier?: VertexTier;
}

/** `POST /api/llm-ping` (alias `/api/gemini-ping`) body; every field defaults to config.toml. */
export interface LlmPingRequest {
  provider?: LlmProviderId;
  model?: string;
  /** Vertex AI only. */
  tier?: VertexTier;
}

/** `POST /api/llm-ping` (alias `/api/gemini-ping`) response. */
export interface LlmPingResult {
  ok: boolean;
  error?: string;
  provider?: LlmProviderId;
  model?: string;
  ttft_ms?: number;
  total_ms?: number;
  sample_reply?: string;
  /** Vertex AI only. */
  project_id?: string;
  /** Vertex AI only. */
  tier?: VertexTier;
  /** Vertex AI only: the traffic type Vertex billed, e.g. ON_DEMAND_PRIORITY. */
  traffic_type?: string;
  /** OpenAI only. */
  base_url?: string;
}

/** @deprecated Renamed to `LlmPingResult`. */
export type GeminiPingResult = LlmPingResult;

// ---------------------------------------------------------------------------------------------------
// Configuration and `GET /api/meta`
// ---------------------------------------------------------------------------------------------------

export type AuthScheme = "bearer" | "basic";

export interface ConfigValidation {
  ready: boolean;
  configPath: string;
  configFileExists: boolean;
  missingFields: string[];
  endpoint: string;
  authScheme: AuthScheme;
  defaultReferenceId: string;
  /** The provider calls use unless the browser picks another configured one. */
  llmProvider: LlmProviderId;
  /** What config.toml asks for; `auto` resolves to `llmProvider`. */
  llmProviderSetting: LlmProviderSetting;
  /** Every provider, configured or not, in the order `auto` tries them. */
  llmProviders: LlmProviderStatus[];
  /** Default model of `llmProvider`. */
  defaultModel: string;
  /** Vertex AI default tier (used only when `llmProvider` is `vertex_ai`). */
  defaultTier: VertexTier;
  ambienceEnabled: boolean;
  ambienceLevelDb: number;
}

export interface MenuItem {
  id: string;
  name: string;
  category: string;
  daypart: "regular" | "breakfast" | "all";
  price: number;
  meal_add?: number;
  sizes?: Record<string, number>;
}

export interface MetaResponse {
  /** Models of `configStatus.llmProvider` (each provider's own list is in `configStatus.llmProviders`). */
  models: LlmModelOption[];
  menu: MenuItem[];
  configStatus: ConfigValidation;
}

// ---------------------------------------------------------------------------------------------------
// Order state
// ---------------------------------------------------------------------------------------------------

export interface OrderLine {
  line: number;
  item_id: string;
  name: string;
  qty: number;
  size: string;
  meal: boolean;
  drink: string;
  modifiers: string[];
  unit_price: number;
  line_total: number;
}

export interface OrderSnapshot {
  daypart: "regular" | "breakfast";
  status: "open" | "confirmed" | "cancelled";
  order_number: number;
  lines: OrderLine[];
  subtotal: number;
  tax: number;
  total: number;
}

// ---------------------------------------------------------------------------------------------------
// `/ws`: JSON text frames (binary frames are pcm_s16le audio: caller audio up, agent audio down)
// ---------------------------------------------------------------------------------------------------

/** Starts a call. Fields left out come from config.toml. */
export interface CallStartCommand {
  type: "call.start";
  sample_rate?: number;
  reference_id?: string;
  /** A configured provider; defaults to `configStatus.llmProvider`. */
  llm_provider?: LlmProviderId;
  /** A model of that provider; defaults to its `defaultModel`. */
  llm_model?: string;
  /** Vertex AI only; defaults to `[vertex_ai] default_tier`. */
  vertex_tier?: VertexTier;
  /** @deprecated Use `llm_model`. */
  gemini_model?: string;
  /** @deprecated Use `vertex_tier`. */
  gemini_tier?: VertexTier;
  endpoint?: string;
  auth_scheme?: AuthScheme;
  token?: string;
  username?: string;
  password?: string;
  ambience_enabled?: boolean;
  ambience_db?: number;
  raw_audio?: boolean;
}

/** Settings that apply at once, during a call too. */
export interface ConfigLiveCommand {
  type: "config.live";
  ambience_enabled?: boolean;
  ambience_db?: number;
  /** The model is changed only when this is the provider of the current call (or is left out). */
  llm_provider?: LlmProviderId;
  llm_model?: string;
  /** Vertex AI only. */
  vertex_tier?: VertexTier;
  /** @deprecated Use `llm_model`. */
  gemini_model?: string;
  /** @deprecated Use `vertex_tier`. */
  gemini_tier?: VertexTier;
  raw_audio?: boolean;
}

export type ClientCommand =
  | CallStartCommand
  | ConfigLiveCommand
  | { type: "call.stop" }
  | { type: "listen.pause"; paused: boolean }
  | { type: "order.daypart"; daypart: "regular" | "breakfast" }
  | { type: "order.reset" };

/** An event for the inspector: Fish frames (`S->`, `C->`), `WS` socket events, `LLM->` and `TOOL->`. */
export interface EventMessage {
  kind: "event";
  channel: string;
  payload: Record<string, unknown>;
}

export type ServerMessage =
  | { kind: "order"; order: OrderSnapshot }
  | { kind: "call_state"; live: boolean }
  | { kind: "session_ready"; session_id: string; output_sample_rate: number }
  | { kind: "call_error"; error: string }
  | { kind: "config_required"; configStatus: ConfigValidation }
  | EventMessage;

export interface InspectorEvent {
  id: number;
  ts: string;
  channel: string;
  type: string;
  seq?: number;
  payload: Record<string, unknown>;
}

export interface TextRules {
  numbers?: "spoken" | "written" | string;
  ack_in_t?: boolean;
  avoid?: string[] | string;
}
