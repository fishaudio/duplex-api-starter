import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AuthScheme,
  ClientCommand,
  ConfigValidation,
  InspectorEvent,
  LlmPingResult,
  LlmProviderId,
  MetaResponse,
  OrderSnapshot,
  ServerMessage,
  VertexTier,
} from "../shared/types";
import { DEFAULT_VOICE_REFERENCE_ID, VOICE_PRESETS } from "../shared/voices";
import { CallBand } from "./components/CallBand";
import type { CallPhase, VoiceMode } from "./components/CallBand";
import { CallNotice } from "./components/CallNotice";
import type { CallFailure } from "./components/CallNotice";
import { EventsPanel } from "./components/EventsPanel";
import { OrderPanel } from "./components/OrderPanel";
import { SettingsAside } from "./components/SettingsAside";
import { SetupModal } from "./components/SetupModal";
import { TopBar } from "./components/TopBar";
import { useAudioRig } from "./useAudioRig";
import { useTheme } from "./useTheme";

type MobileTab = "order" | "menu" | "events" | "settings";

const MOBILE_TABS: Array<{ value: MobileTab; label: string }> = [
  { value: "order", label: "Order" },
  { value: "menu", label: "Menu" },
  { value: "events", label: "Events" },
  { value: "settings", label: "Settings" },
];

/** The inspector keeps the newest events only. */
const MAX_EVENTS = 1500;

function timestamp(): string {
  const now = new Date();
  return `${now.toTimeString().slice(0, 8)}.${String(now.getMilliseconds()).padStart(3, "0")}`;
}

/** Why the microphone could not open, in the user's terms, and the short label for the device row. */
function describeMicError(err: unknown): { message: string; short: string } {
  if (!window.isSecureContext) {
    return {
      message: "The browser allows the microphone only over HTTPS or on localhost. Open this page that way, then try again.",
      short: "Needs HTTPS",
    };
  }
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return {
      message: "The browser blocked the microphone. Allow it for this page (the icon in the address bar), then try again.",
      short: "Blocked",
    };
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return { message: "No microphone was found. Connect one or pick another, then try again.", short: "Not found" };
  }
  return { message: `The microphone could not open: ${String(err)}`, short: "Unavailable" };
}

export function App() {
  const { theme, toggle: toggleTheme } = useTheme();
  const rig = useAudioRig();

  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [configStatus, setConfigStatus] = useState<ConfigValidation | null>(null);
  const [showSetup, setShowSetup] = useState(false);
  const [checkingConfig, setCheckingConfig] = useState(false);

  // What the next call uses. Each starts from config.toml.
  const [referenceId, setReferenceId] = useState<string>(DEFAULT_VOICE_REFERENCE_ID);
  const [llmProvider, setLlmProvider] = useState<LlmProviderId>("gemini");
  const [llmModel, setLlmModel] = useState("");
  const [vertexTier, setVertexTier] = useState<VertexTier>("priority");
  const [sampleRate, setSampleRate] = useState(24000);
  const [endpoint, setEndpoint] = useState("");
  const [authScheme, setAuthScheme] = useState<AuthScheme>("bearer");
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [ambienceEnabled, setAmbienceEnabled] = useState(true);
  const [ambienceDb, setAmbienceDb] = useState(0);
  const [rawAudio, setRawAudio] = useState(false);

  // The call.
  const [starting, setStarting] = useState(false);
  const [callLive, setCallLive] = useState(false);
  const [sessionId, setSessionId] = useState("");
  const [sessionStartedAt, setSessionStartedAt] = useState<number | null>(null);
  const [endedAfter, setEndedAfter] = useState<number | null>(null);
  const [paused, setPaused] = useState(false);
  const [agentSpeaking, setAgentSpeaking] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [failure, setFailure] = useState<CallFailure | null>(null);
  const [micProblem, setMicProblem] = useState<string | null>(null);
  const [order, setOrder] = useState<OrderSnapshot | null>(null);
  const [events, setEvents] = useState<InspectorEvent[]>([]);

  const [ping, setPing] = useState<LlmPingResult | null>(null);
  const [pinging, setPinging] = useState(false);
  const [testingAudio, setTestingAudio] = useState(false);
  const [mobileTab, setMobileTab] = useState<MobileTab>("order");

  const wsRef = useRef<WebSocket | null>(null);
  const nextEventId = useRef(1);
  const pendingEvents = useRef<InspectorEvent[]>([]);
  const flushFrame = useRef<number | null>(null);
  const sessionStart = useRef<number | null>(null);
  const liveReplies = useRef(new Set<string>());
  const providerRef = useRef(llmProvider);
  providerRef.current = llmProvider;

  const applyMeta = useCallback((data: MetaResponse, initial: boolean) => {
    const status = data.configStatus;
    setMeta(data);
    setConfigStatus(status);
    if (initial) {
      setReferenceId(status.defaultReferenceId || "");
      setLlmProvider(status.llmProvider);
      setLlmModel(status.defaultModel);
      setVertexTier(status.defaultTier || "priority");
      setAmbienceEnabled(status.ambienceEnabled);
      if (!Number.isNaN(status.ambienceLevelDb)) setAmbienceDb(status.ambienceLevelDb);
      setEndpoint(status.endpoint);
      setAuthScheme(status.authScheme);
      setShowSetup(!status.ready);
      return;
    }
    // A check after editing config.toml keeps the browser's choices, unless its provider is no longer set up.
    if (!status.llmProviders.find((p) => p.id === providerRef.current)?.configured) {
      setLlmProvider(status.llmProvider);
      setLlmModel(status.defaultModel);
    }
    if (status.ready) setShowSetup(false);
  }, []);

  const loadMeta = useCallback(
    async (initial: boolean) => {
      const response = await fetch("/api/meta");
      if (!response.ok) throw new Error(`GET /api/meta: HTTP ${response.status}`);
      applyMeta((await response.json()) as MetaResponse, initial);
    },
    [applyMeta],
  );

  /** Clears what belonged to the call; `ended` keeps how long it lasted for the band. */
  const resetCallState = useCallback(() => {
    const start = sessionStart.current;
    if (start !== null) setEndedAfter((Date.now() - start) / 1000);
    sessionStart.current = null;
    liveReplies.current.clear();
    setStarting(false);
    setCallLive(false);
    setPaused(false);
    setSessionId("");
    setSessionStartedAt(null);
    setAgentSpeaking(false);
    setThinking(false);
  }, []);

  /** Follows the conversation for the call band: who speaks, whether the LLM is working, why a call failed. */
  const followEvent = useCallback((channel: string, type: string, payload: Record<string, unknown>) => {
    if (channel === "S->") {
      const replyId = String(payload.reply_id ?? "");
      if (type === "reply.started") {
        liveReplies.current.add(replyId);
        setAgentSpeaking(true);
        setThinking(false);
      } else if (type === "reply.done" || type === "reply.interrupted") {
        liveReplies.current.delete(replyId);
        setAgentSpeaking(liveReplies.current.size > 0);
      } else if (type === "turn.resumed") {
        setThinking(false);
      }
    } else if (channel === "LLM->") {
      if (type === "llm.request") setThinking(true);
      else if (type === "llm.no_reply" || type === "llm.error" || type === "llm.eager_cancelled") setThinking(false);
    } else if (channel === "WS") {
      if (type === "ws.upgrade_refused") {
        setFailure({
          kind: "refused",
          status: Number(payload.status ?? 0),
          detail: String(payload.detail ?? "").trim(),
          retryAfter: payload.retry_after ? String(payload.retry_after) : null,
          message: null,
        });
      } else if (type === "ws.closed" && Number(payload.close_code) === 4002) {
        setFailure({ kind: "spend_limit" });
      }
    }
  }, []);

  const queueEvent = useCallback((event: InspectorEvent) => {
    // Events can come in bursts (raw audio frames: 100 a second); one render per frame is enough.
    pendingEvents.current.push(event);
    if (flushFrame.current !== null) return;
    flushFrame.current = requestAnimationFrame(() => {
      flushFrame.current = null;
      const batch = pendingEvents.current;
      pendingEvents.current = [];
      setEvents((prev) => {
        const next = prev.concat(batch);
        return next.length > MAX_EVENTS ? next.slice(-MAX_EVENTS) : next;
      });
    });
  }, []);

  useEffect(() => {
    void loadMeta(true).catch(console.error);

    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${window.location.host}/ws`);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    ws.onmessage = (ev: MessageEvent) => {
      if (ev.data instanceof ArrayBuffer) {
        rig.enqueueSpeakerPcm(ev.data);
        return;
      }
      const msg = JSON.parse(ev.data as string) as ServerMessage;
      if (msg.kind === "order") {
        setOrder(msg.order);
      } else if (msg.kind === "call_state") {
        setStarting(false);
        if (msg.live) {
          setCallLive(true);
        } else {
          resetCallState();
          void rig.stopRig();
        }
      } else if (msg.kind === "session_ready") {
        const start = Date.now();
        sessionStart.current = start;
        setSessionStartedAt(start);
        setSessionId(msg.session_id);
        if (msg.output_sample_rate > 0) rig.setServerOutputRate(msg.output_sample_rate);
      } else if (msg.kind === "call_error") {
        const message = msg.error || "The call failed";
        // A refused upgrade or a 4002 close was already explained from its event; keep that.
        setFailure((prev) =>
          prev?.kind === "spend_limit" ? prev : prev?.kind === "refused" ? { ...prev, message } : { kind: "other", message },
        );
      } else if (msg.kind === "config_required") {
        setStarting(false);
        setConfigStatus(msg.configStatus);
        setShowSetup(true);
        void rig.stopRig();
      } else if (msg.kind === "event") {
        const payload = msg.payload;
        const type = String(payload.type ?? "unknown");
        if (type === "reply.interrupted" && payload.final === false) rig.flushSpeaker();
        followEvent(msg.channel, type, payload);
        queueEvent({
          id: nextEventId.current++,
          ts: timestamp(),
          channel: String(msg.channel),
          type,
          seq: typeof payload.seq === "number" ? payload.seq : undefined,
          payload,
        });
      }
    };

    return () => {
      ws.close();
      if (flushFrame.current !== null) cancelAnimationFrame(flushFrame.current);
      flushFrame.current = null;
      void rig.stopRig();
    };
    // The socket lives as long as the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const send = useCallback((command: ClientCommand) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(command));
    }
  }, []);

  // Ambience, model, tier and raw frames apply at once, during a call too.
  useEffect(() => {
    send({
      type: "config.live",
      ambience_enabled: ambienceEnabled,
      ambience_db: ambienceDb,
      llm_provider: llmProvider,
      ...(llmModel ? { llm_model: llmModel } : {}),
      vertex_tier: vertexTier,
      raw_audio: rawAudio,
    });
  }, [send, ambienceEnabled, ambienceDb, llmProvider, llmModel, vertexTier, rawAudio]);

  useEffect(() => {
    setPing(null);
  }, [llmProvider, llmModel, vertexTier]);

  const providers = configStatus?.llmProviders ?? [];
  const pickProvider = (id: LlmProviderId) => {
    setLlmProvider(id);
    setLlmModel(providers.find((p) => p.id === id)?.defaultModel ?? "");
  };

  const startCall = async () => {
    if (starting || callLive) return;
    setFailure(null);
    setEndedAfter(null);
    const runtimeAuth =
      authScheme === "bearer" ? token.trim().length > 0 : username.trim().length > 0 && password.trim().length > 0;
    if (configStatus && !configStatus.ready && !runtimeAuth) {
      setShowSetup(true);
      return;
    }

    setStarting(true);
    try {
      await rig.startRig(sampleRate, (pcm) => {
        if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(pcm);
      });
      setMicProblem(null);
    } catch (err) {
      const problem = describeMicError(err);
      setMicProblem(problem.short);
      setFailure({ kind: "mic", message: problem.message });
      setStarting(false);
      void rig.stopRig();
      return;
    }

    send({
      type: "call.start",
      reference_id: referenceId,
      llm_provider: llmProvider,
      ...(llmModel ? { llm_model: llmModel } : {}),
      vertex_tier: vertexTier,
      sample_rate: sampleRate,
      endpoint,
      auth_scheme: authScheme,
      token,
      username,
      password,
      ambience_enabled: ambienceEnabled,
      ambience_db: ambienceDb,
      raw_audio: rawAudio,
    });
  };

  const endCall = () => {
    send({ type: "call.stop" });
    resetCallState();
    void rig.stopRig();
  };

  const togglePause = () => {
    const next = !paused;
    setPaused(next);
    send({ type: "listen.pause", paused: next });
  };

  const testLlm = async () => {
    setPinging(true);
    try {
      const response = await fetch("/api/llm-ping", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: llmProvider, model: llmModel || undefined, tier: vertexTier }),
      });
      setPing((await response.json()) as LlmPingResult);
    } catch (err) {
      setPing({ ok: false, error: String(err) });
    } finally {
      setPinging(false);
    }
  };

  const testAudio = () => {
    setTestingAudio(true);
    rig
      .testAudioHardware()
      .then(() => setMicProblem(null))
      .catch((err) => {
        const problem = describeMicError(err);
        setMicProblem(problem.short);
        setFailure({ kind: "mic", message: problem.message });
      })
      .finally(() => setTestingAudio(false));
  };

  const recheckConfig = () => {
    setCheckingConfig(true);
    loadMeta(false)
      .catch(console.error)
      .finally(() => setCheckingConfig(false));
  };

  const resetOrder = useCallback(() => send({ type: "order.reset" }), [send]);
  const setDaypart = useCallback((daypart: OrderSnapshot["daypart"]) => send({ type: "order.daypart", daypart }), [send]);
  const clearEvents = useCallback(() => setEvents([]), []);
  const closeSetup = useCallback(() => setShowSetup(false), []);

  const phase: CallPhase = callLive ? (sessionId ? "live" : "connecting") : starting ? "connecting" : endedAfter !== null ? "ended" : "idle";
  const voiceMode: VoiceMode = paused ? "muted" : agentSpeaking ? "speaking" : thinking ? "thinking" : "listening";
  const voiceName = VOICE_PRESETS.find((v) => v.id === referenceId)?.name ?? (referenceId ? "Custom voice" : "Default voice");
  const callActive = callLive || starting;

  return (
    <div className="app">
      <TopBar
        ready={configStatus ? configStatus.ready : null}
        theme={theme}
        onToggleTheme={toggleTheme}
        onOpenSetup={() => setShowSetup(true)}
      />
      <main className="surface">
        <CallBand
          phase={phase}
          ready={configStatus?.ready ?? true}
          theme={theme}
          voiceName={voiceName}
          voiceSeed={referenceId}
          sessionId={sessionId}
          sessionStartedAt={sessionStartedAt}
          endedAfter={endedAfter}
          voiceMode={voiceMode}
          agentSpeaking={agentSpeaking}
          paused={paused}
          micDb={rig.micDb}
          spkDb={rig.spkDb}
          bufferedMs={rig.bufferedMs}
          onStart={() => void startCall()}
          onEnd={endCall}
          onTogglePause={togglePause}
        />
        <div className="mobile-tabs">
          <div className="tabs-line" role="tablist" aria-label="Section">
            {MOBILE_TABS.map((tab) => (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={mobileTab === tab.value}
                onClick={() => setMobileTab(tab.value)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>
        <div className="body" data-tab={mobileTab}>
          <div className="main">
            {failure && (
              <CallNotice
                failure={failure}
                onDismiss={() => setFailure(null)}
                onRetry={() => void startCall()}
                onOpenSetup={() => setShowSetup(true)}
              />
            )}
            <div className="main-cols">
              <OrderPanel order={order} menu={meta?.menu ?? []} onReset={resetOrder} onDaypart={setDaypart} />
              <EventsPanel
                events={events}
                provider={llmProvider}
                rawAudio={rawAudio}
                onRawAudio={setRawAudio}
                onClear={clearEvents}
              />
            </div>
          </div>
          <SettingsAside
            live={callActive}
            inputs={rig.devices.inputs}
            outputs={rig.devices.outputs}
            inputDeviceId={rig.inputDeviceId}
            outputDeviceId={rig.outputDeviceId}
            onInputDevice={rig.setInputDeviceId}
            onOutputDevice={rig.setOutputDeviceId}
            micDb={rig.micDb}
            spkDb={rig.spkDb}
            micProblem={micProblem}
            speakerPicker={"setSinkId" in HTMLMediaElement.prototype}
            testingAudio={testingAudio}
            onTestAudio={testAudio}
            sampleRate={sampleRate}
            onSampleRate={setSampleRate}
            echoCancel={rig.echoCancel}
            onEchoCancel={rig.setEchoCancel}
            referenceId={referenceId}
            onReferenceId={setReferenceId}
            providers={providers}
            provider={llmProvider}
            onProvider={pickProvider}
            model={llmModel}
            onModel={setLlmModel}
            tier={vertexTier}
            onTier={setVertexTier}
            ping={ping}
            pinging={pinging}
            onPing={() => void testLlm()}
            ambienceEnabled={ambienceEnabled}
            onAmbienceEnabled={setAmbienceEnabled}
            ambienceDb={ambienceDb}
            onAmbienceDb={setAmbienceDb}
            connectionOpen={connectionOpen}
            onConnectionOpen={setConnectionOpen}
            endpoint={endpoint}
            onEndpoint={setEndpoint}
            authScheme={authScheme}
            onAuthScheme={setAuthScheme}
            token={token}
            onToken={setToken}
            username={username}
            onUsername={setUsername}
            password={password}
            onPassword={setPassword}
          />
        </div>
      </main>
      {showSetup && configStatus && (
        <SetupModal status={configStatus} checking={checkingConfig} onClose={closeSetup} onRecheck={recheckConfig} />
      )}
    </div>
  );
}
