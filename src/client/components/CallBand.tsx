import { LoaderCircle, Mic, MicOff, Zap } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Theme } from "../useTheme";
import { FishCallIcon, FishCallOffIcon } from "./icons";
import { Badge, Button, formatDuration } from "./ui";
import { VoiceOrb } from "./VoiceOrb";

export type CallPhase = "idle" | "connecting" | "live" | "ended";
export type VoiceMode = "listening" | "speaking" | "thinking" | "muted";

const BAR_HEIGHTS: Record<VoiceMode, number[]> = {
  speaking: [6, 15, 8, 10, 4],
  listening: [4, 8, 12, 8, 4],
  thinking: [4, 4, 4, 4, 4],
  muted: [2, 2, 2, 2, 2],
};

function VoiceStatus({ mode, voiceName }: { mode: VoiceMode; voiceName: string }) {
  const label = {
    speaking: `${voiceName} is speaking`,
    listening: "Listening",
    thinking: "Thinking",
    muted: "Listening paused",
  }[mode];
  return (
    <div className={`voice-status ${mode}`} role="status">
      <span className="voice-bars" aria-hidden="true">
        {BAR_HEIGHTS[mode].map((height, i) => (
          <i key={i} style={{ height }} />
        ))}
      </span>
      <span>{label}</span>
    </div>
  );
}

const STEP_MS = 150;
const HISTORY = 200;

/** 0..1 for a level in dBFS: below `floor` is silence. */
function loudness(db: number, floor: number): number {
  return Math.max(0, Math.min(1, (db - floor) / 35));
}

/**
 * Who spoke over the last seconds: the caller from the microphone level, the agent from the speaker
 * level while a reply plays (the speaker also carries the kitchen ambience, so its level alone can't
 * tell). Talking over the agent shows as both lanes lit at once.
 */
function TalkTimeline({
  micDb,
  spkDb,
  agentSpeaking,
  paused,
  agentName,
}: {
  micDb: number;
  spkDb: number;
  agentSpeaking: boolean;
  paused: boolean;
  agentName: string;
}) {
  const latest = useRef({ micDb, spkDb, agentSpeaking, paused });
  latest.current = { micDb, spkDb, agentSpeaking, paused };
  const [lanes, setLanes] = useState(() => ({
    caller: new Array<number>(HISTORY).fill(0),
    agent: new Array<number>(HISTORY).fill(0),
  }));

  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = latest.current;
      const caller = now.paused ? 0 : loudness(now.micDb, -52);
      const agent = now.agentSpeaking ? Math.max(0.2, loudness(now.spkDb, -45)) : 0;
      setLanes((prev) => ({
        caller: [...prev.caller, caller].slice(-HISTORY),
        agent: [...prev.agent, agent].slice(-HISTORY),
      }));
    }, STEP_MS);
    return () => window.clearInterval(timer);
  }, []);

  const bars = (values: number[]) =>
    values.map((value, i) =>
      value > 0.02 ? <i key={i} className="on" style={{ height: Math.max(3, Math.round(value * 16)) }} /> : <i key={i} />,
    );

  return (
    <div className="timeline" aria-hidden="true">
      <span className="lane-label">You</span>
      <span className="lane caller">{bars(lanes.caller)}</span>
      <span className="lane-label">{agentName}</span>
      <span className="lane agent">{bars(lanes.agent)}</span>
    </div>
  );
}

function useElapsed(since: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [since]);
  return since === null ? 0 : (now - since) / 1000;
}

export function CallBand({
  phase,
  ready,
  theme,
  voiceName,
  voiceSeed,
  sessionId,
  sessionStartedAt,
  endedAfter,
  voiceMode,
  agentSpeaking,
  paused,
  micDb,
  spkDb,
  bufferedMs,
  onStart,
  onEnd,
  onTogglePause,
}: {
  phase: CallPhase;
  ready: boolean;
  theme: Theme;
  voiceName: string;
  voiceSeed: string;
  sessionId: string;
  sessionStartedAt: number | null;
  endedAfter: number | null;
  voiceMode: VoiceMode;
  agentSpeaking: boolean;
  paused: boolean;
  micDb: number;
  spkDb: number;
  bufferedMs: number;
  onStart: () => void;
  onEnd: () => void;
  onTogglePause: () => void;
}) {
  const elapsed = useElapsed(phase === "live" ? sessionStartedAt : null);

  if (phase === "live" || phase === "connecting") {
    const connecting = phase === "connecting";
    return (
      <div className="band live">
        <VoiceOrb seed={voiceSeed} theme={theme} speaking={agentSpeaking} />
        <div className="band-title">
          <div className="line body-14m tnum">
            {connecting ? (
              <LoaderCircle className="ic spin spin-ic" aria-hidden="true" />
            ) : (
              <span className="live-dot" aria-hidden="true" />
            )}
            <span>
              <span role="status">{connecting ? "Connecting" : "Live"}</span>
              {!connecting && <span aria-hidden="true"> · {formatDuration(elapsed)}</span>}
            </span>
          </div>
          {sessionId && (
            <div className="line only-wide">
              <span className="code-12 c-helper truncate" style={{ fontWeight: 400, maxWidth: 180 }} title={sessionId}>
                {sessionId}
              </span>
            </div>
          )}
        </div>
        <span className="band-divider only-wide" />
        <div id="voiceStatus">
          <VoiceStatus mode={connecting ? "thinking" : voiceMode} voiceName={voiceName} />
        </div>
        <TalkTimeline micDb={micDb} spkDb={spkDb} agentSpeaking={agentSpeaking} paused={paused} agentName={voiceName} />
        <div className="band-actions">
          <Badge outline mono className="only-wide" title="Agent audio waiting to play in this browser">
            buf {Math.round(bufferedMs)} ms
          </Badge>
          <Button
            variant={paused ? "primary" : "secondary"}
            icon={paused ? <MicOff className="ic" /> : <Mic className="ic" />}
            aria-pressed={paused}
            disabled={connecting}
            className="only-wide"
            onClick={onTogglePause}
          >
            {paused ? "Resume listening" : "Pause listening"}
          </Button>
          <Button variant="primary" destructive icon={<FishCallOffIcon />} className="only-wide" onClick={onEnd}>
            {connecting ? "Cancel" : "End call"}
          </Button>
          <Button
            variant={paused ? "primary" : "secondary"}
            size={32}
            iconOnly
            icon={<MicOff className="ic" />}
            aria-label={paused ? "Resume listening" : "Pause listening"}
            aria-pressed={paused}
            disabled={connecting}
            className="only-narrow"
            onClick={onTogglePause}
          />
          <Button
            variant="primary"
            destructive
            size={32}
            iconOnly
            icon={<FishCallOffIcon />}
            aria-label={connecting ? "Cancel call" : "End call"}
            className="only-narrow"
            onClick={onEnd}
          />
        </div>
      </div>
    );
  }

  const subtitle =
    phase === "ended" && endedAfter !== null
      ? `Call ended after ${formatDuration(endedAfter)}`
      : ready
        ? `${voiceName} · Ready at speaker post 1`
        : "Add your keys to start a call";
  const startLabel = phase === "ended" ? "Call again" : "Start call";

  return (
    <div className="band ready">
      <VoiceOrb seed={voiceSeed} theme={theme} />
      <div className="band-title">
        <div className="line">
          <h1 className="head-5">Drive-thru order taker</h1>
        </div>
        <div className="line desc-12">{subtitle}</div>
      </div>
      <div className="band-actions">
        <Badge outline className="only-wide" title="Replies start on turn.eager, before the caller's turn is final">
          <Zap className="ic" aria-hidden="true" />
          Eager turns on
        </Badge>
        <Button variant="primary" icon={<FishCallIcon />} className="only-wide" onClick={onStart}>
          {startLabel}
        </Button>
        <button type="button" className="call-round only-narrow" id="call-round" aria-label={startLabel} onClick={onStart}>
          <FishCallIcon />
        </button>
        <label className="body-14m call-round-label only-narrow" htmlFor="call-round">
          {startLabel}
        </label>
      </div>
    </div>
  );
}
