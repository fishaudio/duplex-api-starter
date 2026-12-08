import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import type {
  AuthScheme,
  LlmPingRequest,
  LlmPingResult,
  LlmProviderId,
  MetaResponse,
  ServerMessage,
  VertexTier,
} from "../shared/types.ts";
import { AmbienceMixer, preloadAmbienceAsset } from "./ambience.ts";
import { VoiceBrain } from "./brain.ts";
import { buildAuthHeader, LLM_PROVIDER_ORDER, llmMissingFields, loadAndValidateConfig } from "./config.ts";
import { DriveThruOrderState, MENU_CATALOG } from "./driveThru.ts";
import { describeRealtimeFailure, FishRealtimeClient } from "./fishRealtime.ts";
import { createLlmProvider } from "./llm/index.ts";
import { buildDriveThruPrompt, DRIVE_THRU_PING_PROMPT } from "./prompts.ts";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

/** Vite's dev server (`npm run dev`), which proxies `/api` and `/ws` here. */
const DEV_ORIGINS = new Set(["http://localhost:5173", "http://127.0.0.1:5173"]);

/**
 * Is this request from a page allowed to start calls billed to the configured keys? A page of any other
 * site could otherwise open `/ws` or POST `/api/*` from a visitor's browser. Allowed: no `Origin` (curl,
 * tests, server-to-server), the page this server serves (same host, or the host a reverse proxy puts in
 * `X-Forwarded-Host`), and the Vite dev server. A cross-site page can set neither header on a WebSocket
 * or on a POST without a CORS preflight, which this server never answers.
 */
export function originAllowed(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (DEV_ORIGINS.has(origin)) return true;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  const forwardedHost = String(req.headers["x-forwarded-host"] ?? "").split(",")[0].trim();
  return host === req.headers.host || (forwardedHost !== "" && host === forwardedHost);
}

function parseProvider(value: unknown): LlmProviderId | undefined {
  return (LLM_PROVIDER_ORDER as unknown[]).includes(value) ? (value as LlmProviderId) : undefined;
}

function parseTier(value: unknown): VertexTier | undefined {
  return value === "priority" || value === "normal" ? value : undefined;
}

/** The first non-empty model name of these (the new field, then its deprecated alias). */
function parseModel(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function sendJsonResponse(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const str = Buffer.concat(chunks).toString("utf8");
        resolve(str ? (JSON.parse(str) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export async function createStarterServer(configOverridePath?: string): Promise<http.Server> {
  await preloadAmbienceAsset();

  const distDir = path.resolve(process.cwd(), "dist");
  const publicDir = path.resolve(process.cwd(), "public");

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (req.method === "POST" && url.pathname.startsWith("/api/") && !originAllowed(req)) {
      sendJsonResponse(res, 403, { ok: false, error: "Cross-site request refused" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/meta") {
      const { validation } = loadAndValidateConfig(configOverridePath);
      const body: MetaResponse = {
        models: validation.llmProviders.find((p) => p.id === validation.llmProvider)?.models ?? [],
        menu: MENU_CATALOG,
        configStatus: validation,
      };
      sendJsonResponse(res, 200, body);
      return;
    }

    // `/api/gemini-ping` is the name from before other providers: it pings the configured one the same way.
    if (req.method === "POST" && (url.pathname === "/api/llm-ping" || url.pathname === "/api/gemini-ping")) {
      try {
        const payload = (await readJsonBody(req)) as LlmPingRequest;
        const { config, validation } = loadAndValidateConfig(configOverridePath);
        const provider = parseProvider(payload.provider) ?? validation.llmProvider;
        const missing = llmMissingFields(config, provider);
        if (missing.length > 0) {
          const body: LlmPingResult = { ok: false, provider, error: `Missing ${missing.join("; ")} in ${validation.configPath}` };
          sendJsonResponse(res, 400, body);
          return;
        }
        const llm = createLlmProvider(config, {
          provider,
          model: parseModel(payload.model),
          tier: parseTier(payload.tier),
        });
        const ping = await llm.ping(buildDriveThruPrompt(undefined, "regular"), DRIVE_THRU_PING_PROMPT);
        sendJsonResponse(res, 200, ping);
      } catch (err) {
        const body: LlmPingResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
        sendJsonResponse(res, 400, body);
      }
      return;
    }

    // Static serving for production single-port mode (`npm run build && npm start`)
    for (const root of [distDir, publicDir]) {
      if (!fs.existsSync(root)) continue;
      const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      const candidate = path.resolve(root, rel);
      if (candidate.startsWith(root) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const ext = path.extname(candidate);
        res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" });
        fs.createReadStream(candidate).pipe(res);
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 262_144 });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    if (!originAllowed(req)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (browserWs: WebSocket) => {
    const { config: initialCfg } = loadAndValidateConfig(configOverridePath);
    const orderState = new DriveThruOrderState();
    const ambience = new AmbienceMixer({
      sampleRate: 24000,
      enabled: initialCfg.ambience.enabled,
      levelDb: initialCfg.ambience.level_db,
    });

    let rtClient: FishRealtimeClient | null = null;
    let showRawAudio = false;

    const sendJson = (msg: ServerMessage) => {
      if (browserWs.readyState === WebSocket.OPEN) {
        browserWs.send(JSON.stringify(msg));
      }
    };

    const brain = new VoiceBrain({
      llm: createLlmProvider(initialCfg),
      orderState,
      onEvent: async (channel, payload) => {
        sendJson({ kind: "event", channel, payload });
      },
      onOrderUpdate: async (snapshot) => {
        sendJson({ kind: "order", order: snapshot });
      },
      onHangupRequested: async (reason) => {
        sendJson({
          kind: "event",
          channel: "WS",
          payload: { type: "call.ended_by_agent", reason },
        });
        stopActiveCall(true);
      },
    });

    const handleRealtimeEvent = async (channel: string, payload: Record<string, unknown>) => {
      if ((channel === "C->audio" || channel === "S->audio") && !showRawAudio) {
        return;
      }
      const sanitized: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(payload)) {
        sanitized[k] = v instanceof Uint8Array ? `<${v.byteLength}B>` : v;
      }
      sendJson({ kind: "event", channel, payload: sanitized });

      // Refused upgrades (401 key, 402 credit, 403 scope, 429 busy) and a 4002 spend-limit close say what to fix.
      const failure = channel === "WS" ? describeRealtimeFailure(payload) : null;
      if (failure) {
        sendJson({ kind: "call_error", error: failure });
      }

      if (channel === "S->" && rtClient) {
        if (payload.type === "session.started") {
          ambience.setSampleRate(rtClient.outputSampleRate);
          sendJson({
            kind: "session_ready",
            session_id: rtClient.sessionId,
            output_sample_rate: rtClient.outputSampleRate,
          });
        }
        await brain.handleRealtimeEvent(payload, rtClient);
      }
    };

    const stopActiveCall = (notifyClient = true) => {
      if (rtClient) {
        rtClient.close();
        rtClient = null;
      }
      if (notifyClient) {
        sendJson({ kind: "call_state", live: false });
      }
    };

    // Initial order snapshot
    sendJson({ kind: "order", order: orderState.snapshot() });

    browserWs.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) {
        if (rtClient) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          rtClient.feedCallerPcm(buf);
        }
        return;
      }

      const cmd = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
      const ctype = String(cmd.type ?? "");

      if (ctype === "call.start") {
        // Close any previous upstream socket silently without telling browser `live: false`
        // (telling browser `live: false` here would tear down the AudioContext it just opened!)
        stopActiveCall(false);
        // The browser may pick any configured provider; config.toml's choice otherwise.
        const { config, validation } = loadAndValidateConfig(configOverridePath, {
          llmProvider: parseProvider(cmd.llm_provider),
        });
        const llmProvider = validation.llmProvider;

        // Allow optional runtime endpoint/auth overrides from UI; fall back to config.toml
        const endpoint = String(cmd.endpoint ?? "").trim() || config.fish_realtime.endpoint;
        const authScheme: AuthScheme =
          cmd.auth_scheme === "basic" || cmd.auth_scheme === "bearer"
            ? cmd.auth_scheme
            : config.fish_realtime.auth_scheme;
        // The credentials in config.toml go only to the endpoint in config.toml: another endpoint typed in
        // the browser must come with its own.
        const configCredentials = endpoint === config.fish_realtime.endpoint;
        const authHeader = buildAuthHeader({
          authScheme,
          token: String(cmd.token ?? "").trim() || (configCredentials ? config.fish_realtime.token : ""),
          username: String(cmd.username ?? "").trim() || (configCredentials ? config.fish_realtime.username : ""),
          password: String(cmd.password ?? "").trim() || (configCredentials ? config.fish_realtime.password : ""),
        });
        if (!authHeader && !configCredentials) {
          sendJson({
            kind: "call_error",
            error: `The credentials in config.toml are sent only to ${config.fish_realtime.endpoint}. Enter a token for ${endpoint} under Endpoint & Auth.`,
          });
          sendJson({ kind: "call_state", live: false });
          return;
        }

        if (!authHeader || llmMissingFields(config, llmProvider).length > 0) {
          sendJson({
            kind: "config_required",
            configStatus: validation,
          });
          return;
        }

        brain.resetCall();
        brain.llm = createLlmProvider(config, {
          provider: llmProvider,
          model: parseModel(cmd.llm_model, cmd.gemini_model),
          tier: parseTier(cmd.vertex_tier ?? cmd.gemini_tier),
        });

        const sampleRate = Number(cmd.sample_rate ?? 24000);
        ambience.setSampleRate(sampleRate);
        ambience.enabled = cmd.ambience_enabled !== undefined ? Boolean(cmd.ambience_enabled) : config.ambience.enabled;
        ambience.levelDb = cmd.ambience_db !== undefined ? Number(cmd.ambience_db) : config.ambience.level_db;
        showRawAudio = Boolean(cmd.raw_audio);

        const client = new FishRealtimeClient(
          {
            url: endpoint,
            authHeader,
            sampleRate,
            referenceId:
              cmd.reference_id !== undefined
                ? String(cmd.reference_id).trim()
                : config.fish_realtime.reference_id,
          },
          handleRealtimeEvent,
          (agentPcm) => {
            if (browserWs.readyState !== WebSocket.OPEN) return;
            const mixed = ambience.mixPcmS16le(agentPcm);
            browserWs.send(mixed);
          },
        );
        rtClient = client;
        sendJson({ kind: "call_state", live: true });

        void client.connectAndRun().finally(() => {
          if (rtClient === client) {
            rtClient = null;
            sendJson({ kind: "call_state", live: false });
          }
        });
      } else if (ctype === "call.stop") {
        stopActiveCall();
      } else if (ctype === "config.live") {
        if (cmd.ambience_enabled !== undefined) ambience.enabled = Boolean(cmd.ambience_enabled);
        if (cmd.ambience_db !== undefined) ambience.levelDb = Number(cmd.ambience_db);
        // A model of another provider than the call's waits for the next `call.start`.
        const provider = parseProvider(cmd.llm_provider);
        if (!provider || provider === brain.llm.id) {
          const model = parseModel(cmd.llm_model, cmd.gemini_model);
          if (model) brain.llm.model = model;
          const tier = parseTier(cmd.vertex_tier ?? cmd.gemini_tier);
          if (tier && brain.llm.id === "vertex_ai") brain.llm.tier = tier;
        }
        if (cmd.raw_audio !== undefined) showRawAudio = Boolean(cmd.raw_audio);
      } else if (ctype === "listen.pause" && rtClient) {
        rtClient.setPaused(Boolean(cmd.paused));
      } else if (ctype === "order.daypart") {
        orderState.daypart = cmd.daypart === "breakfast" ? "breakfast" : "regular";
        sendJson({ kind: "order", order: orderState.snapshot() });
      } else if (ctype === "order.reset") {
        orderState.reset();
        sendJson({ kind: "order", order: orderState.snapshot() });
      }
    });

    browserWs.on("close", () => {
      stopActiveCall();
    });
  });

  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { config } = loadAndValidateConfig();
  const srv = await createStarterServer();
  srv.listen(config.server.port, "127.0.0.1", () => {
    console.log(`Fish Realtime Starter (TypeScript) listening on http://localhost:${config.server.port}`);
  });
}
