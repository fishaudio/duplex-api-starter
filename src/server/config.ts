import fs from "node:fs";
import path from "node:path";
import { parse as parseToml, TomlError } from "smol-toml";
import type {
  AuthScheme,
  ConfigValidation,
  LlmProviderId,
  LlmProviderSetting,
  LlmProviderStatus,
  VertexTier,
} from "../shared/types.ts";
import { DEFAULT_VOICE_REFERENCE_ID } from "../shared/voices.ts";
import { LLM_PROVIDER_LABELS, modelOptionsFor, OPENAI_DEFAULT_BASE_URL } from "./llm/models.ts";
import { withoutUrlCredentials } from "./llm/openai.ts";

export { OPENAI_DEFAULT_BASE_URL };

/** The order `[llm] provider = "auto"` tries: Vertex AI first, so configs from before `[llm]` behave as they did. */
export const LLM_PROVIDER_ORDER: LlmProviderId[] = ["vertex_ai", "gemini", "openai"];

export interface AppConfig {
  server: {
    port: number;
  };
  fish_realtime: {
    endpoint: string;
    auth_scheme: AuthScheme;
    token: string;
    username: string;
    password: string;
    reference_id: string;
  };
  llm: {
    provider: LlmProviderSetting;
  };
  gemini: {
    /** `[gemini] api_key`, else the `GEMINI_API_KEY` environment variable. */
    api_key: string;
    api_key_source: "config.toml" | "GEMINI_API_KEY" | null;
    default_model: string;
  };
  openai: {
    /** `[openai] api_key`, else the `OPENAI_API_KEY` environment variable. */
    api_key: string;
    api_key_source: "config.toml" | "OPENAI_API_KEY" | null;
    /** Chat Completions base URL, without a trailing slash. */
    base_url: string;
    default_model: string;
    /** Sent to OpenAI reasoning models (o-series, gpt-5 and later); empty sends nothing. */
    reasoning_effort: string;
  };
  vertex_ai: {
    credentials_path: string;
    location: string;
    default_model: string;
    default_tier: VertexTier;
  };
  ambience: {
    enabled: boolean;
    level_db: number;
  };
}

const DEFAULT_CONFIG: AppConfig = {
  server: { port: 8080 },
  fish_realtime: {
    endpoint: "wss://api.fish.audio/v1/duplex/converse",
    auth_scheme: "bearer",
    token: "",
    username: "",
    password: "",
    reference_id: DEFAULT_VOICE_REFERENCE_ID,
  },
  llm: { provider: "auto" },
  gemini: { api_key: "", api_key_source: null, default_model: "gemini-3.8-flash" },
  openai: {
    api_key: "",
    api_key_source: null,
    base_url: OPENAI_DEFAULT_BASE_URL,
    default_model: "gpt-6-luna",
    reasoning_effort: "none",
  },
  vertex_ai: {
    credentials_path: "",
    location: "global",
    default_model: "gemini-3.8-flash",
    default_tier: "priority",
  },
  ambience: {
    enabled: true,
    level_db: 0.0,
  },
};

export function resolveConfigPath(overridePath?: string): string {
  if (overridePath) return path.resolve(overridePath);
  if (process.env.STARTER_CONFIG_PATH) return path.resolve(process.env.STARTER_CONFIG_PATH);
  return path.resolve(process.cwd(), "config.toml");
}

function text(value: unknown, fallback = ""): string {
  return String(value ?? fallback).trim();
}

/** A key from config.toml, else from the environment variable, with where it came from. */
function secret<Env extends string>(
  value: unknown,
  envName: Env,
): { key: string; source: "config.toml" | Env | null } {
  const fromConfig = text(value);
  if (fromConfig) return { key: fromConfig, source: "config.toml" };
  const fromEnv = (process.env[envName] ?? "").trim();
  return fromEnv ? { key: fromEnv, source: envName } : { key: "", source: null };
}

/** The provider's credentials are set (they may still be wrong: the call or `/api/llm-ping` tells). */
export function llmConfigured(config: AppConfig, provider: LlmProviderId): boolean {
  if (provider === "vertex_ai") return Boolean(config.vertex_ai.credentials_path);
  if (provider === "gemini") return Boolean(config.gemini.api_key);
  // A local or self-hosted OpenAI-compatible server may need no key: a base URL of its own is enough.
  return Boolean(config.openai.api_key) || config.openai.base_url !== OPENAI_DEFAULT_BASE_URL;
}

/** `auto` picks the first provider with credentials; with none, Gemini (its setup is the shortest). */
export function resolveLlmProvider(config: AppConfig): LlmProviderId {
  if (config.llm.provider !== "auto") return config.llm.provider;
  return LLM_PROVIDER_ORDER.find((provider) => llmConfigured(config, provider)) ?? "gemini";
}

export function defaultModelFor(config: AppConfig, provider: LlmProviderId): string {
  return config[provider].default_model;
}

/** A URL with `user:pass@` in it: its credentials would be shown wherever the URL is. */
function hasUrlCredentials(url: string): boolean {
  try {
    const parsed = new URL(url);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

/** What is missing for a call to use this provider; empty when it is ready. */
export function llmMissingFields(config: AppConfig, provider: LlmProviderId): string[] {
  if (provider === "vertex_ai") {
    const credentials = config.vertex_ai.credentials_path;
    if (!credentials) return ["vertex_ai.credentials_path (path to GCP Service Account JSON)"];
    if (!fs.existsSync(credentials)) return [`vertex_ai.credentials_path does not exist on disk: ${credentials}`];
    return [];
  }
  if (provider === "gemini") {
    return config.gemini.api_key ? [] : ["gemini.api_key (Google AI Studio API key, or set GEMINI_API_KEY)"];
  }
  const missing: string[] = [];
  if (!/^https?:\/\//.test(config.openai.base_url)) {
    missing.push("openai.base_url (must start with https:// or http://)");
  } else if (hasUrlCredentials(config.openai.base_url)) {
    missing.push("openai.base_url must not contain credentials (user:pass@): put the key in openai.api_key");
  }
  if (!llmConfigured(config, "openai")) {
    missing.push("openai.api_key (OpenAI API key, or set OPENAI_API_KEY)");
  }
  return missing;
}

export function llmProviderStatuses(config: AppConfig): LlmProviderStatus[] {
  return LLM_PROVIDER_ORDER.map((id) => {
    const status: LlmProviderStatus = {
      id,
      label: LLM_PROVIDER_LABELS[id],
      configured: llmConfigured(config, id),
      models: modelOptionsFor(id, defaultModelFor(config, id), config.openai.base_url),
      defaultModel: defaultModelFor(config, id),
    };
    if (id === "vertex_ai") {
      if (config.vertex_ai.credentials_path) status.credentialSource = "config.toml";
      status.defaultTier = config.vertex_ai.default_tier;
    } else if (id === "gemini") {
      if (config.gemini.api_key_source) status.credentialSource = config.gemini.api_key_source;
    } else {
      if (config.openai.api_key_source) status.credentialSource = config.openai.api_key_source;
      status.baseUrl = withoutUrlCredentials(config.openai.base_url);
    }
    return status;
  });
}

function parseProviderSetting(value: unknown): LlmProviderSetting | null {
  const setting = text(value, "auto").toLowerCase() || "auto";
  return setting === "auto" || (LLM_PROVIDER_ORDER as string[]).includes(setting)
    ? (setting as LlmProviderSetting)
    : null;
}

export function loadAndValidateConfig(
  overridePath?: string,
  /** Validate the LLM part for this provider instead of the one config.toml resolves to. */
  opts: { llmProvider?: LlmProviderId } = {},
): {
  config: AppConfig;
  validation: ConfigValidation;
} {
  const configPath = resolveConfigPath(overridePath);
  const exists = fs.existsSync(configPath);

  let raw: Record<string, unknown> = {};
  let syntaxError: string | null = null;
  if (exists) {
    try {
      raw = parseToml(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    } catch (err) {
      // Line and column only: the parser's message quotes the offending line, which may hold a key, and this
      // text reaches the browser (`/api/meta`, `config_required`).
      syntaxError =
        err instanceof TomlError
          ? `Invalid TOML syntax in config.toml at line ${err.line}, column ${err.column}`
          : "Invalid TOML syntax in config.toml";
    }
  }

  const srv = (raw.server ?? {}) as Record<string, unknown>;
  const fr = (raw.fish_realtime ?? {}) as Record<string, unknown>;
  const llm = (raw.llm ?? {}) as Record<string, unknown>;
  const gm = (raw.gemini ?? {}) as Record<string, unknown>;
  const oa = (raw.openai ?? {}) as Record<string, unknown>;
  const vx = (raw.vertex_ai ?? {}) as Record<string, unknown>;
  const amb = (raw.ambience ?? {}) as Record<string, unknown>;

  const authScheme: AuthScheme = fr.auth_scheme === "basic" ? "basic" : "bearer";
  const defaultTier: VertexTier = vx.default_tier === "normal" ? "normal" : "priority";
  const providerSetting = parseProviderSetting(llm.provider);
  const geminiKey = secret(gm.api_key, "GEMINI_API_KEY");
  const openaiKey = secret(oa.api_key, "OPENAI_API_KEY");

  const config: AppConfig = {
    server: {
      port: Number(srv.port ?? process.env.PORT ?? 8080),
    },
    fish_realtime: {
      endpoint: text(fr.endpoint, DEFAULT_CONFIG.fish_realtime.endpoint),
      auth_scheme: authScheme,
      token: text(fr.token),
      username: text(fr.username),
      password: text(fr.password),
      reference_id: text(fr.reference_id, DEFAULT_VOICE_REFERENCE_ID),
    },
    llm: { provider: providerSetting ?? "auto" },
    gemini: {
      api_key: geminiKey.key,
      api_key_source: geminiKey.source,
      default_model: text(gm.default_model) || DEFAULT_CONFIG.gemini.default_model,
    },
    openai: {
      api_key: openaiKey.key,
      api_key_source: openaiKey.source,
      base_url: (text(oa.base_url) || OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, ""),
      default_model: text(oa.default_model) || DEFAULT_CONFIG.openai.default_model,
      reasoning_effort: text(oa.reasoning_effort, DEFAULT_CONFIG.openai.reasoning_effort),
    },
    vertex_ai: {
      credentials_path: text(vx.credentials_path),
      location: text(vx.location, "global") || "global",
      default_model: text(vx.default_model) || DEFAULT_CONFIG.vertex_ai.default_model,
      default_tier: defaultTier,
    },
    ambience: {
      enabled: amb.enabled !== undefined ? Boolean(amb.enabled) : true,
      level_db: Number(amb.level_db ?? 0),
    },
  };

  const llmProvider = opts.llmProvider ?? resolveLlmProvider(config);

  const missingFields: string[] = [];
  if (syntaxError) {
    missingFields.push(syntaxError);
  } else if (!exists) {
    missingFields.push("config.toml file not found (run: cp config.example.toml config.toml)");
  } else {
    if (!config.fish_realtime.endpoint.startsWith("ws")) {
      missingFields.push("fish_realtime.endpoint (must start with wss:// or ws://)");
    }
    if (config.fish_realtime.auth_scheme === "bearer") {
      if (!config.fish_realtime.token || config.fish_realtime.token.includes("your_")) {
        missingFields.push("fish_realtime.token (required when auth_scheme = 'bearer')");
      }
    } else {
      if (!config.fish_realtime.username || !config.fish_realtime.password) {
        missingFields.push("fish_realtime.username & fish_realtime.password (required when auth_scheme = 'basic')");
      }
    }
    if (!providerSetting) {
      missingFields.push(`llm.provider must be "auto", "gemini", "openai", or "vertex_ai" (got "${text(llm.provider)}")`);
    } else if (!opts.llmProvider && config.llm.provider === "auto" && !llmConfigured(config, llmProvider)) {
      missingFields.push(
        "An LLM: [gemini] api_key (or GEMINI_API_KEY), [openai] api_key (or OPENAI_API_KEY), or [vertex_ai] credentials_path",
      );
    } else {
      missingFields.push(...llmMissingFields(config, llmProvider));
    }
  }

  return {
    config,
    validation: {
      ready: missingFields.length === 0,
      configPath,
      configFileExists: exists,
      missingFields,
      endpoint: config.fish_realtime.endpoint,
      authScheme: config.fish_realtime.auth_scheme,
      defaultReferenceId: config.fish_realtime.reference_id,
      llmProvider,
      llmProviderSetting: config.llm.provider,
      llmProviders: llmProviderStatuses(config),
      defaultModel: defaultModelFor(config, llmProvider),
      defaultTier: config.vertex_ai.default_tier,
      ambienceEnabled: config.ambience.enabled,
      ambienceLevelDb: config.ambience.level_db,
    },
  };
}

export function buildAuthHeader(opts: {
  authScheme: AuthScheme;
  token?: string;
  username?: string;
  password?: string;
}): string | undefined {
  if (opts.authScheme === "basic") {
    if (!opts.username && !opts.password) return undefined;
    const encoded = Buffer.from(`${opts.username ?? ""}:${opts.password ?? ""}`).toString("base64");
    return `Basic ${encoded}`;
  }
  const tok = (opts.token ?? "").trim();
  return tok ? `Bearer ${tok}` : undefined;
}
