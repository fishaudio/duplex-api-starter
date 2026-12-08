import { ChevronDown, ChevronRight, KeyRound, LoaderCircle, Lock, Mic, MicOff, Plug, Volume2 } from "lucide-react";
import type { ReactNode } from "react";
import type { AuthScheme, LlmPingResult, LlmProviderId, LlmProviderStatus, VertexTier } from "../../shared/types";
import { Badge, Button, LevelMeter, Segmented, SelectField, Switch } from "./ui";
import type { Choice } from "./ui";
import { VoicePicker } from "../VoicePicker";

const PROVIDER_ORDER: LlmProviderId[] = ["gemini", "openai", "vertex_ai"];
const PROVIDER_SHORT: Record<LlmProviderId, string> = {
  gemini: "Gemini API",
  openai: "OpenAI",
  vertex_ai: "Vertex AI",
};
const SAMPLE_RATES = [24000, 44100, 16000, 48000];

function Section({ title, trail, children }: { title: string; trail?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="section-head">
        <h3>{title}</h3>
        {trail && <div className="trail">{trail}</div>}
      </div>
      {children}
    </section>
  );
}

/** A device row of the Agents test call: icon, a native select dressed as label + value, and an action. */
function DeviceRow({
  icon,
  label,
  value,
  devices,
  fallbackName,
  problem,
  onChange,
  action,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  devices: MediaDeviceInfo[];
  fallbackName: string;
  problem?: string | null;
  onChange: (deviceId: string) => void;
  action?: ReactNode;
}) {
  const options = [{ deviceId: "default", label: fallbackName }, ...devices];
  const current = options.find((d) => d.deviceId === value) ?? options[0];
  const name = (d: { deviceId: string; label: string }, i: number) => d.label || (i === 0 ? fallbackName : `${label} ${i}`);
  return (
    <div className="device-row">
      <span className="device-icon" style={problem ? { color: "var(--fish-v2-status-danger-error)" } : undefined}>
        {icon}
      </span>
      <div className="device-select">
        <span className="k">{label}</span>
        {problem ? (
          <span className="problem">{problem}</span>
        ) : (
          <span className="v">
            <span className="truncate">{name(current, options.indexOf(current))}</span>
            <ChevronDown className="ic" aria-hidden="true" />
          </span>
        )}
        <select aria-label={label} value={current.deviceId} onChange={(event) => onChange(event.target.value)}>
          {options.map((d, i) => (
            <option key={d.deviceId} value={d.deviceId}>
              {name(d, i)}
            </option>
          ))}
        </select>
      </div>
      {action && <span className="trail">{action}</span>}
    </div>
  );
}

function PingStatus({ ping, loading, provider }: { ping: LlmPingResult | null; loading: boolean; provider: LlmProviderId }) {
  if (loading) {
    return (
      <span className="ping">
        <LoaderCircle className="ic spin icon-12" aria-hidden="true" />
        Testing…
      </span>
    );
  }
  if (!ping) {
    return (
      <span className="ping">
        <span className="dot helper" />
        Not tested yet
      </span>
    );
  }
  if (!ping.ok) {
    return (
      <span className="ping" title={ping.error}>
        <span className="dot danger" />
        <span className="bad truncate">{ping.error ?? "The LLM did not answer"}</span>
      </span>
    );
  }
  return (
    <span className="ping" title={ping.sample_reply ? `“${ping.sample_reply}”` : undefined}>
      <span className="dot success" />
      <span className="two">
        <span className="truncate">
          <span className="ok">Verified</span>
          {ping.ttft_ms !== undefined ? ` · first token ${Math.round(ping.ttft_ms)} ms` : ""}
        </span>
        {provider === "vertex_ai" && ping.traffic_type && <span className="mono truncate">{ping.traffic_type}</span>}
      </span>
    </span>
  );
}

function providerNote(status: LlmProviderStatus | undefined): string {
  if (!status) return "";
  if (!status.configured) return "Not set up in config.toml";
  if (status.id === "openai") {
    try {
      return new URL(status.baseUrl ?? "").host;
    } catch {
      return status.baseUrl ?? "";
    }
  }
  const source = status.credentialSource === "config.toml" || !status.credentialSource ? "" : ` · ${status.credentialSource}`;
  return status.id === "gemini" ? `AI Studio key${source}` : "Service account";
}

function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return url;
  }
}

export interface SettingsProps {
  live: boolean;
  // Audio
  inputs: MediaDeviceInfo[];
  outputs: MediaDeviceInfo[];
  inputDeviceId: string;
  outputDeviceId: string;
  onInputDevice: (id: string) => void;
  onOutputDevice: (id: string) => void;
  micDb: number;
  spkDb: number;
  micProblem: string | null;
  speakerPicker: boolean;
  testingAudio: boolean;
  onTestAudio: () => void;
  sampleRate: number;
  onSampleRate: (rate: number) => void;
  echoCancel: boolean;
  onEchoCancel: (on: boolean) => void;
  // Voice
  referenceId: string;
  onReferenceId: (id: string) => void;
  // LLM
  providers: LlmProviderStatus[];
  provider: LlmProviderId;
  onProvider: (id: LlmProviderId) => void;
  model: string;
  onModel: (model: string) => void;
  tier: VertexTier;
  onTier: (tier: VertexTier) => void;
  ping: LlmPingResult | null;
  pinging: boolean;
  onPing: () => void;
  // Ambience
  ambienceEnabled: boolean;
  onAmbienceEnabled: (on: boolean) => void;
  ambienceDb: number;
  onAmbienceDb: (db: number) => void;
  // Connection
  connectionOpen: boolean;
  onConnectionOpen: (open: boolean) => void;
  endpoint: string;
  onEndpoint: (url: string) => void;
  authScheme: AuthScheme;
  onAuthScheme: (scheme: AuthScheme) => void;
  token: string;
  onToken: (token: string) => void;
  username: string;
  onUsername: (name: string) => void;
  password: string;
  onPassword: (password: string) => void;
}

/** Everything that shapes a call, grouped once: audio, voice, LLM, ambience, connection. */
export function SettingsAside(props: SettingsProps) {
  const { live } = props;
  const selected = props.providers.find((p) => p.id === props.provider);
  const providerChoices: Array<Choice<LlmProviderId>> = PROVIDER_ORDER.map((id) => {
    const status = props.providers.find((p) => p.id === id);
    return {
      value: id,
      label: PROVIDER_SHORT[id],
      disabled: !status?.configured,
      title: status?.configured ? status.label : `${status?.label ?? PROVIDER_SHORT[id]}: add its credentials to config.toml`,
    };
  });
  const modelChoices = (selected?.models ?? []).map((m) => ({ value: m.id, label: m.label }));
  if (props.model && !modelChoices.some((m) => m.value === props.model)) {
    modelChoices.unshift({ value: props.model, label: props.model });
  }
  const ambiencePct = ((props.ambienceDb + 15) / 25) * 100;
  const dbLabel = (db: number) => `${db > 0 ? "+" : db < 0 ? "−" : ""}${Math.abs(db)} dB`;
  const lockedNote = (
    <span className="row desc-12" style={{ gap: 4 }}>
      <Lock className="ic icon-12" aria-hidden="true" />
      Applies to the next call
    </span>
  );

  return (
    <aside className="aside scroll" aria-label="Call settings">
      <Section title="Audio">
        <div className="stack-8">
          <div className="devices">
            <DeviceRow
              icon={props.micProblem ? <MicOff className="ic" /> : <Mic className="ic" />}
              label="Microphone"
              value={props.inputDeviceId}
              devices={props.inputs}
              fallbackName="System default"
              problem={props.micProblem}
              onChange={props.onInputDevice}
              action={<LevelMeter db={props.micDb} label="Microphone level" />}
            />
            <DeviceRow
              icon={<Volume2 className="ic" />}
              label="Speaker"
              value={props.outputDeviceId}
              devices={props.speakerPicker ? props.outputs : []}
              fallbackName="System default"
              onChange={props.onOutputDevice}
              action={
                live ? (
                  <LevelMeter db={props.spkDb} label="Speaker level" />
                ) : (
                  <Button size={32} disabled={props.testingAudio} onClick={props.onTestAudio} title="Play a chime and show the microphone level">
                    {props.testingAudio ? "Testing…" : "Test"}
                  </Button>
                )
              }
            />
          </div>
          <div className="setting-row">
            <span className="field-label">Sample rate</span>
            <span style={{ width: 120, display: "block" }}>
              <SelectField
                label="Sample rate"
                size={32}
                value={String(props.sampleRate)}
                disabled={live}
                onChange={(v) => props.onSampleRate(Number(v))}
                choices={SAMPLE_RATES.map((rate) => ({ value: String(rate), label: `${rate / 1000} kHz` }))}
              />
            </span>
          </div>
          <div className="setting-row">
            <span className="field-label">Echo cancellation</span>
            <Switch label="Echo cancellation" checked={props.echoCancel} disabled={live} onChange={props.onEchoCancel} />
          </div>
        </div>
      </Section>

      <VoicePicker value={props.referenceId} onChange={props.onReferenceId} disabled={live} lockedNote={lockedNote} />

      <Section title="LLM" trail={<span className="desc-12 truncate" style={{ maxWidth: 210 }}>{providerNote(selected)}</span>}>
        <div className="stack-8">
          <Segmented label="LLM provider" equal value={props.provider} choices={providerChoices} disabled={live} onChange={props.onProvider} />
          <SelectField label="Model" value={props.model} choices={modelChoices} onChange={props.onModel} />
          {props.provider === "vertex_ai" && (
            <div className="setting-row">
              <span className="field-label">Request tier</span>
              <Segmented
                label="Vertex AI request tier"
                size={32}
                value={props.tier}
                onChange={props.onTier}
                choices={[
                  { value: "priority", label: "Priority", title: "ON_DEMAND_PRIORITY" },
                  { value: "normal", label: "Standard", title: "ON_DEMAND" },
                ]}
              />
            </div>
          )}
          <div className="setting-row">
            <PingStatus ping={props.ping} loading={props.pinging} provider={props.provider} />
            <Button size={32} disabled={props.pinging || !selected?.configured} onClick={props.onPing}>
              Test LLM
            </Button>
          </div>
          {live && <span className="caption">The provider applies to the next call; the model and tier apply now.</span>}
        </div>
      </Section>

      <Section
        title="Kitchen ambience"
        trail={
          <>
            <span className="desc-12">Ducked while the agent speaks</span>
            <Switch label="Kitchen ambience" checked={props.ambienceEnabled} onChange={props.onAmbienceEnabled} />
          </>
        }
      >
        <div className="slider-row">
          <input
            type="range"
            className="slider"
            min={-15}
            max={10}
            step={1}
            value={props.ambienceDb}
            aria-label="Ambience level"
            disabled={!props.ambienceEnabled}
            style={{ ["--pct" as string]: `${ambiencePct}%` }}
            onChange={(event) => props.onAmbienceDb(Number(event.target.value))}
          />
          <span className="slider-value">{dbLabel(props.ambienceDb)}</span>
          <div className="slider-labels">
            <span>−15 dB</span>
            <span>+10 dB</span>
          </div>
        </div>
      </Section>

      <Section title="Connection">
        {props.connectionOpen ? (
          <div className="stack-8">
            <div className="field">
              <label htmlFor="endpoint">Realtime endpoint</label>
              <div className="input code" aria-disabled={live || undefined}>
                <input
                  id="endpoint"
                  type="text"
                  value={props.endpoint}
                  disabled={live}
                  spellCheck={false}
                  placeholder="wss://api.fish.audio/v1/duplex/converse"
                  onChange={(event) => props.onEndpoint(event.target.value)}
                />
              </div>
            </div>
            <div className="setting-row">
              <span className="field-label">Auth</span>
              <Segmented
                label="Auth scheme"
                size={32}
                value={props.authScheme}
                disabled={live}
                onChange={props.onAuthScheme}
                choices={[
                  { value: "bearer", label: "API key" },
                  { value: "basic", label: "Basic auth" },
                ]}
              />
            </div>
            {props.authScheme === "bearer" ? (
              <div className="field">
                <label htmlFor="token">API key override</label>
                <div className="input" aria-disabled={live || undefined}>
                  <input
                    id="token"
                    type="password"
                    autoComplete="off"
                    value={props.token}
                    disabled={live}
                    placeholder="Leave empty to use config.toml"
                    onChange={(event) => props.onToken(event.target.value)}
                  />
                  <KeyRound className="ic" aria-hidden="true" />
                </div>
              </div>
            ) : (
              <div className="row" style={{ alignItems: "flex-start" }}>
                <div className="field grow">
                  <label htmlFor="basic-user">Username</label>
                  <div className="input" aria-disabled={live || undefined}>
                    <input id="basic-user" type="text" autoComplete="off" value={props.username} disabled={live} placeholder="From config.toml" onChange={(event) => props.onUsername(event.target.value)} />
                  </div>
                </div>
                <div className="field grow">
                  <label htmlFor="basic-pass">Password</label>
                  <div className="input" aria-disabled={live || undefined}>
                    <input id="basic-pass" type="password" autoComplete="off" value={props.password} disabled={live} placeholder="From config.toml" onChange={(event) => props.onPassword(event.target.value)} />
                  </div>
                </div>
              </div>
            )}
            <div className="row between">
              <span className="caption">For the next call. Keys in config.toml go only to its own endpoint.</span>
              <Button variant="ghost" size={24} onClick={() => props.onConnectionOpen(false)}>
                Done
              </Button>
            </div>
          </div>
        ) : (
          <button type="button" className="conn-summary" disabled={live} onClick={() => props.onConnectionOpen(true)}>
            <Plug className="ic" aria-hidden="true" />
            <span className="url truncate grow">{hostOf(props.endpoint)}</span>
            <Badge>{props.authScheme === "bearer" ? (props.token ? "Key override" : "API key") : "Basic"}</Badge>
            <ChevronRight className="ic" aria-hidden="true" />
          </button>
        )}
      </Section>
    </aside>
  );
}
