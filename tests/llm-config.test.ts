import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAndValidateConfig } from "../src/server/config.ts";
import { createLlmProvider, GeminiProvider, OpenAIProvider } from "../src/server/llm/index.ts";

const dirs: string[] = [];
beforeEach(() => {
  // The developer's own keys must not leak into these tests.
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("OPENAI_API_KEY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starter-llm-config-"));
  dirs.push(dir);
  return dir;
}

/** A config.toml with a Fish key and these extra lines. */
function configWith(...lines: string[]): string {
  const file = path.join(tempDir(), "config.toml");
  fs.writeFileSync(file, ["[fish_realtime]", 'token = "fish-key"', ...lines].join("\n"));
  return file;
}

function serviceAccount(): string {
  const file = path.join(tempDir(), "vertex.json");
  fs.writeFileSync(file, JSON.stringify({ project_id: "demo" }));
  return file;
}

/** The [vertex_ai] section of config.example.toml before the [llm] section existed. */
const vertexOnly = (credentials: string) => [
  "[vertex_ai]",
  `credentials_path = ${JSON.stringify(credentials)}`,
  'location = "global"',
  'default_model = "gemini-3.8-flash"',
  'default_tier = "normal"',
];

describe("[llm] provider selection", () => {
  it("keeps a config.toml from before [llm] on Vertex AI, even with other keys in the environment", () => {
    vi.stubEnv("GEMINI_API_KEY", "env-gemini");
    vi.stubEnv("OPENAI_API_KEY", "env-openai");
    const { config, validation } = loadAndValidateConfig(configWith(...vertexOnly(serviceAccount())));
    expect(validation.ready).toBe(true);
    expect(validation.llmProviderSetting).toBe("auto");
    expect(validation.llmProvider).toBe("vertex_ai");
    expect(validation.defaultModel).toBe("gemini-3.8-flash");
    expect(validation.defaultTier).toBe("normal");

    const llm = createLlmProvider(config);
    expect(llm).toBeInstanceOf(GeminiProvider);
    expect(llm.describe()).toEqual({ provider: "vertex_ai", model: "gemini-3.8-flash", tier: "normal" });
  });

  it("still reports a Vertex AI credentials file that is not there", () => {
    const { validation } = loadAndValidateConfig(configWith(...vertexOnly("/nope/vertex.json")));
    expect(validation.llmProvider).toBe("vertex_ai");
    expect(validation.missingFields).toEqual(["vertex_ai.credentials_path does not exist on disk: /nope/vertex.json"]);
  });

  it("uses the Gemini API with a key from config.toml, or from GEMINI_API_KEY", () => {
    const fromFile = loadAndValidateConfig(configWith("[gemini]", 'api_key = "file-key"')).validation;
    expect(fromFile).toMatchObject({ ready: true, llmProvider: "gemini", defaultModel: "gemini-3.8-flash" });
    expect(fromFile.llmProviders.find((p) => p.id === "gemini")).toMatchObject({ configured: true, credentialSource: "config.toml" });

    vi.stubEnv("GEMINI_API_KEY", "env-key");
    const { config, validation } = loadAndValidateConfig(configWith());
    expect(validation).toMatchObject({ ready: true, llmProvider: "gemini" });
    expect(validation.llmProviders.find((p) => p.id === "gemini")?.credentialSource).toBe("GEMINI_API_KEY");
    expect(config.gemini.api_key).toBe("env-key");
    expect(createLlmProvider(config).describe()).toEqual({ provider: "gemini", model: "gemini-3.8-flash" });
  });

  it("prefers the key in config.toml over the environment, and never shows a key", () => {
    vi.stubEnv("OPENAI_API_KEY", "env-key");
    const { config, validation } = loadAndValidateConfig(configWith("[openai]", 'api_key = "file-key"'));
    expect(config.openai.api_key).toBe("file-key");
    expect(JSON.stringify(validation)).not.toContain("file-key");
    expect(JSON.stringify(validation)).not.toContain("env-key");
  });

  it("uses OpenAI with OPENAI_API_KEY and offers its fast models", () => {
    vi.stubEnv("OPENAI_API_KEY", "env-key");
    const { config, validation } = loadAndValidateConfig(configWith());
    expect(validation).toMatchObject({ ready: true, llmProvider: "openai", defaultModel: "gpt-6-luna" });
    const status = validation.llmProviders.find((p) => p.id === "openai")!;
    expect(status).toMatchObject({ configured: true, credentialSource: "OPENAI_API_KEY", baseUrl: "https://api.openai.com/v1" });
    // Only models that call tools in Chat Completions (gpt-6.1-terra needs the Responses API for tools).
    expect(status.models.map((m) => m.id)).toEqual(["gpt-6-luna"]);
    const llm = createLlmProvider(config);
    expect(llm).toBeInstanceOf(OpenAIProvider);
    expect((llm as OpenAIProvider).requestBody({ system: "s", messages: [], maxOutputTokens: 700 })).toMatchObject({
      reasoning_effort: "none",
    });
  });

  it("takes an OpenAI-compatible server with a base_url and no key, offering only its configured model", () => {
    const { config, validation } = loadAndValidateConfig(
      configWith("[openai]", 'base_url = "http://localhost:8000/v1/"', 'default_model = "Qwen/Qwen3-8B"', 'reasoning_effort = ""'),
    );
    expect(validation).toMatchObject({ ready: true, llmProvider: "openai", defaultModel: "Qwen/Qwen3-8B" });
    const status = validation.llmProviders.find((p) => p.id === "openai")!;
    expect(status.baseUrl).toBe("http://localhost:8000/v1");
    expect(status.models).toEqual([{ id: "Qwen/Qwen3-8B", label: "Qwen/Qwen3-8B (config.toml)" }]);
    expect(createLlmProvider(config).describe()).toEqual({ provider: "openai", model: "Qwen/Qwen3-8B", base_url: "http://localhost:8000/v1" });
  });

  it("lists a custom default model first, next to the presets", () => {
    const { validation } = loadAndValidateConfig(configWith("[gemini]", 'api_key = "k"', 'default_model = "gemini-4-hydrogen"'));
    expect(validation.defaultModel).toBe("gemini-4-hydrogen");
    expect(validation.llmProviders.find((p) => p.id === "gemini")!.models.map((m) => m.id)).toEqual([
      "gemini-4-hydrogen",
      "gemini-3.8-flash",
      "gemini-3.5-flash-lite",
    ]);
  });

  it("asks for an LLM when no provider has credentials", () => {
    const { validation } = loadAndValidateConfig(configWith());
    expect(validation.ready).toBe(false);
    expect(validation.llmProvider).toBe("gemini");
    expect(validation.missingFields).toEqual([
      "An LLM: [gemini] api_key (or GEMINI_API_KEY), [openai] api_key (or OPENAI_API_KEY), or [vertex_ai] credentials_path",
    ]);
  });

  it("names the missing key of an explicit provider, even when another has credentials", () => {
    const { validation } = loadAndValidateConfig(configWith("[llm]", 'provider = "openai"', "[gemini]", 'api_key = "k"'));
    expect(validation.llmProvider).toBe("openai");
    expect(validation.missingFields).toEqual(["openai.api_key (OpenAI API key, or set OPENAI_API_KEY)"]);

    const gemini = loadAndValidateConfig(configWith("[llm]", 'provider = "gemini"', ...vertexOnly(serviceAccount())));
    expect(gemini.validation.missingFields).toEqual(["gemini.api_key (Google AI Studio API key, or set GEMINI_API_KEY)"]);
  });

  it("rejects an unknown provider and a base_url that is not HTTP", () => {
    const unknown = loadAndValidateConfig(configWith("[llm]", 'provider = "claude"', "[gemini]", 'api_key = "k"')).validation;
    expect(unknown.missingFields).toEqual(['llm.provider must be "auto", "gemini", "openai", or "vertex_ai" (got "claude")']);

    const badUrl = loadAndValidateConfig(configWith("[llm]", 'provider = "openai"', "[openai]", 'api_key = "k"', 'base_url = "api.openai.com"'));
    expect(badUrl.validation.missingFields).toEqual(["openai.base_url (must start with https:// or http://)"]);
  });

  it("reports a TOML syntax error by line and column only, never with the line (it may hold a key)", () => {
    const file = configWith("[openai]", 'api_key = "sk-secret-123');
    const { validation } = loadAndValidateConfig(file);
    expect(validation.ready).toBe(false);
    expect(validation.missingFields).toEqual(["Invalid TOML syntax in config.toml at line 4, column 11"]);
    expect(JSON.stringify(validation)).not.toContain("sk-secret-123");
  });

  it("refuses a base_url with user:pass@ in it, and never shows them", () => {
    const { config, validation } = loadAndValidateConfig(
      configWith("[llm]", 'provider = "openai"', "[openai]", 'base_url = "https://user:sk-pass-456@llm.example.com/v1"'),
    );
    expect(validation.missingFields).toEqual([
      "openai.base_url must not contain credentials (user:pass@): put the key in openai.api_key",
    ]);
    expect(validation.llmProviders.find((p) => p.id === "openai")?.baseUrl).toBe("https://llm.example.com/v1");
    expect(JSON.stringify(validation)).not.toContain("sk-pass-456");
    expect(JSON.stringify(createLlmProvider(config).describe())).not.toContain("sk-pass-456");
  });

  it("validates the provider the browser picks instead of the configured one", () => {
    const file = configWith(...vertexOnly(serviceAccount()));
    const { validation } = loadAndValidateConfig(file, { llmProvider: "openai" });
    expect(validation.llmProvider).toBe("openai");
    expect(validation.defaultModel).toBe("gpt-6-luna");
    expect(validation.missingFields).toEqual(["openai.api_key (OpenAI API key, or set OPENAI_API_KEY)"]);
  });

  it("parses config.example.toml: auto, every provider section, nothing configured yet", () => {
    const { config, validation } = loadAndValidateConfig(path.resolve("config.example.toml"));
    expect(config.llm.provider).toBe("auto");
    expect(config.gemini.default_model).toBe("gemini-3.8-flash");
    expect(config.openai).toMatchObject({ base_url: "https://api.openai.com/v1", default_model: "gpt-6-luna", reasoning_effort: "none" });
    expect(config.vertex_ai.default_model).toBe("gemini-3.8-flash");
    expect(validation.llmProviders.map((p) => [p.id, p.configured])).toEqual([
      ["vertex_ai", false],
      ["gemini", false],
      ["openai", false],
    ]);
  });
});
