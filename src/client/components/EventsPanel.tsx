import { Activity, Trash2 } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { InspectorEvent, LlmProviderId } from "../../shared/types";
import { Badge, Button, Switch } from "./ui";

export type EventFilter = "all" | "transcript" | "turns" | "replies" | "llm" | "tools";

const FILTERS: Array<{ value: EventFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "transcript", label: "Transcript" },
  { value: "turns", label: "Turns" },
  { value: "replies", label: "Replies" },
  { value: "llm", label: "LLM" },
  { value: "tools", label: "Tools" },
];

const TRANSCRIPT_TYPES = new Set(["turn.committed", "turn.eager", "reply.done", "reply.interrupted", "tool.executed"]);

function passes(event: InspectorEvent, filter: EventFilter): boolean {
  switch (filter) {
    case "turns":
      return event.type.startsWith("turn.");
    case "replies":
      return event.type.startsWith("reply.") || event.type === "agent.speech";
    case "llm":
      return event.type.startsWith("llm.");
    case "tools":
      return event.type.startsWith("tool.");
    case "transcript":
      return TRANSCRIPT_TYPES.has(event.type);
    default:
      return true;
  }
}

function closeCode(event: InspectorEvent): number {
  return event.type === "ws.closed" ? Number(event.payload.close_code ?? 0) : 0;
}

/** The colour of the row's dot: what part of the conversation it belongs to. */
function family(event: InspectorEvent): string {
  const { type } = event;
  if (/error|refused/.test(type) || closeCode(event) >= 4000) return "error";
  if (type.includes("interrupted")) return "cut";
  if (type.startsWith("turn.")) return "turn";
  if (type.startsWith("reply.") || type === "agent.speech") return "reply";
  if (type.startsWith("llm.")) return "llm";
  if (type.startsWith("tool.")) return "tool";
  return "other";
}

function latencyPill(event: InspectorEvent) {
  const p = event.payload;
  const ms = (value: unknown) => `${Math.round(Number(value) * 10) / 10} ms`;
  if (event.type === "llm.first_token" && p.ttft_ms !== undefined) return <Badge outline mono className="pill">TTFT {ms(p.ttft_ms)}</Badge>;
  if (event.type === "llm.hop_done" && p.total_ms !== undefined) return <Badge outline mono className="pill">{ms(p.total_ms)}</Badge>;
  if (event.type === "tool.executed" && p.latency_ms !== undefined) return <Badge outline mono className="pill">{ms(p.latency_ms)}</Badge>;
  if (event.type === "ws.upgrade_refused") return <Badge tone="error" mono className="pill">HTTP {String(p.status ?? "")}</Badge>;
  if (closeCode(event) >= 4000) return <Badge tone="error" mono className="pill">{closeCode(event)}</Badge>;
  if (event.type === "llm.error") return <Badge tone="error" mono className="pill">error</Badge>;
  return null;
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  return JSON.stringify(value) ?? String(value);
}

const EventRow = memo(function EventRow({ event }: { event: InspectorEvent }) {
  const [open, setOpen] = useState(false);
  const fields = Object.entries(event.payload).filter(([key]) => key !== "type" && key !== "seq");
  const channel = event.channel.replace("->", "→");
  return (
    <button
      type="button"
      className={`ev f-${family(event)}${open ? " open" : ""}`}
      aria-expanded={open}
      onClick={() => setOpen((v) => !v)}
    >
      <span className="type">
        <span className="fam" aria-hidden="true" />
        <span>{event.type}</span>
      </span>
      <span className="ch">
        {channel}
        {event.seq !== undefined ? ` #${event.seq}` : ""}
      </span>
      {latencyPill(event) ?? <span />}
      <span className="ts">{event.ts}</span>
      <span className="payload">
        {fields.length === 0
          ? " "
          : fields.map(([key, value], i) => (
              <span key={key}>
                {i > 0 ? "  " : ""}
                {key} <b>{formatValue(value)}</b>
              </span>
            ))}
      </span>
    </button>
  );
});

/** The numbers of the last LLM hop and tool call, as in the conversation trace on fish.audio. */
function LastTurn({ events, provider }: { events: InspectorEvent[]; provider: LlmProviderId }) {
  const last = (type: string) => {
    for (let i = events.length - 1; i >= 0; i--) if (events[i].type === type) return events[i];
    return undefined;
  };
  const firstToken = last("llm.first_token");
  if (!firstToken) return null;
  const hop = last("llm.hop_done");
  const tool = last("tool.executed");
  const request = last("llm.request");
  const round = (value: unknown) => `${Math.round(Number(value))} ms`;
  const vertex = provider === "vertex_ai";
  return (
    <div className="metrics" aria-label="Last LLM turn">
      <div className="metric">
        <span className="k">LLM first token</span>
        <span className="v tnum">{round(firstToken.payload.ttft_ms)}</span>
      </div>
      <div className="metric">
        <span className="k">LLM total</span>
        <span className="v tnum">{hop ? round(hop.payload.total_ms) : "—"}</span>
      </div>
      <div className="metric mid">
        <span className="k">Tool call</span>
        <span className="v tnum">
          {tool ? `${Number(tool.payload.latency_ms)} ms ` : "—"}
          {tool && <small>{String(tool.payload.tool ?? "")}</small>}
        </span>
      </div>
      <div className="metric wide">
        <span className="k">{vertex ? "Traffic type" : "Model"}</span>
        <span className="v" title={String((vertex ? hop?.payload.traffic_type : request?.payload.model) ?? "")}>
          {String((vertex ? hop?.payload.traffic_type : request?.payload.model) ?? "—")}
        </span>
      </div>
    </div>
  );
}

export const EventsPanel = memo(function EventsPanel({
  events,
  provider,
  rawAudio,
  onRawAudio,
  onClear,
}: {
  events: InspectorEvent[];
  provider: LlmProviderId;
  rawAudio: boolean;
  onRawAudio: (on: boolean) => void;
  onClear: () => void;
}) {
  const [filter, setFilter] = useState<EventFilter>("all");
  const shown = useMemo(() => events.filter((event) => passes(event, filter)), [events, filter]);
  const listRef = useRef<HTMLDivElement | null>(null);
  const following = useRef(true);

  // Keep the newest event in view unless the reader scrolled up to look at an older one.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list && following.current) list.scrollTop = list.scrollHeight;
  }, [shown]);
  useEffect(() => {
    following.current = true;
  }, [filter]);

  return (
    <section className="col-events" aria-label="Events">
      <div className="panel-head">
        <h2 className="head-5">Events</h2>
        <Badge mono>{events.length}</Badge>
        <div className="trail">
          <label className="row desc-12 only-wide" style={{ gap: 6, cursor: "pointer" }}>
            <Switch size={16} label="Raw audio frames" checked={rawAudio} onChange={onRawAudio} />
            Raw audio frames
          </label>
          <Button variant="ghost" size={32} icon={<Trash2 className="ic" />} disabled={events.length === 0} onClick={onClear}>
            Clear
          </Button>
        </div>
      </div>
      <div className="filters">
        <div className="tabs-fill" role="tablist" aria-label="Event filter">
          {FILTERS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={filter === option.value}
              onClick={() => setFilter(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      <LastTurn events={events} provider={provider} />
      <div
        className="event-list scroll"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {shown.length === 0 ? (
          <div className="empty">
            <span className="ico">
              <Activity className="ic" aria-hidden="true" />
            </span>
            <div className="body-14m">{events.length ? "Nothing matches this filter" : "No events yet"}</div>
            <p className="desc-12">
              {events.length
                ? "Pick another filter to see the other frames."
                : "Every Fish Audio frame, LLM hop and tool call streams here during a call, with its latency."}
            </p>
            {events.length === 0 && (
              <div className="legend">
                <span className="f-turn">
                  <i className="fam" />
                  <code>turn.*</code>caller turns
                </span>
                <span className="f-llm">
                  <i className="fam" />
                  <code>llm.*</code>model hops
                </span>
                <span className="f-tool">
                  <i className="fam" />
                  <code>tool.*</code>order tools
                </span>
                <span className="f-reply">
                  <i className="fam" />
                  <code>reply.*</code>agent speech
                </span>
              </div>
            )}
          </div>
        ) : (
          shown.map((event) => <EventRow key={event.id} event={event} />)
        )}
      </div>
    </section>
  );
});
