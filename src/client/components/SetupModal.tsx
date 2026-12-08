import { ArrowUpRight, Check, Copy, CreditCard, KeyRound, LoaderCircle, Lock, RefreshCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { ConfigValidation, LlmProviderId } from "../../shared/types";
import { Badge, Button, ButtonLink, Segmented } from "./ui";
import { LINKS } from "../links";

const LLM_SETUP: Record<LlmProviderId, { tab: string; snippet: string; hint: string; link: string; linkLabel: string }> = {
  gemini: {
    tab: "Gemini API key",
    snippet: `[llm]\nprovider = "gemini"   # or "auto"\n\n[gemini]\napi_key = "your_gemini_api_key"   # or set GEMINI_API_KEY`,
    hint: "The quickest way in: one key from Google AI Studio, no cloud project.",
    link: LINKS.geminiKey,
    linkLabel: "Get a Gemini API key",
  },
  openai: {
    tab: "OpenAI",
    snippet: `[llm]\nprovider = "openai"\n\n[openai]\napi_key = "your_openai_api_key"   # or set OPENAI_API_KEY\nbase_url = "https://api.openai.com/v1"\ndefault_model = "gpt-6-luna"`,
    hint: "Any OpenAI-compatible server works too: set its base_url and default_model.",
    link: LINKS.openaiKey,
    linkLabel: "Get an OpenAI API key",
  },
  vertex_ai: {
    tab: "Vertex AI",
    snippet: `[llm]\nprovider = "vertex_ai"\n\n[vertex_ai]\ncredentials_path = "/path/to/service-account.json"\ndefault_tier = "priority"   # or "normal"`,
    hint: "A Google Cloud service account with Vertex AI access. The priority tier answers faster.",
    link: LINKS.vertexServiceAccounts,
    linkLabel: "Open service accounts",
  },
};

/** Highlights TOML: sections, keys, strings and comments. */
function Toml({ source }: { source: string }) {
  return (
    <>
      {source.split("\n").map((line, i) => {
        const comment = line.indexOf("#");
        const code = comment >= 0 ? line.slice(0, comment) : line;
        const note = comment >= 0 ? line.slice(comment) : "";
        const section = /^\s*\[[^\]]+\]\s*$/.test(code);
        const pair = /^(\s*)([A-Za-z_]+)(\s*=\s*)(.*)$/.exec(code);
        return (
          <span key={i}>
            {section ? (
              <span className="tok-sec">{code}</span>
            ) : pair ? (
              <>
                {pair[1]}
                <span className="tok-key">{pair[2]}</span>
                {pair[3]}
                <span className={pair[4].startsWith('"') ? "tok-str" : undefined}>{pair[4]}</span>
              </>
            ) : (
              code
            )}
            {note && <span className="tok-com">{note}</span>}
            {"\n"}
          </span>
        );
      })}
    </>
  );
}

function CodeBlock({ source, toml = true }: { source: string; toml?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(source).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="code-block">
      <pre>{toml ? <Toml source={source} /> : source}</pre>
      <Button
        variant="ghost"
        size={24}
        iconOnly
        aria-label={copied ? "Copied" : "Copy"}
        icon={copied ? <Check className="ic" /> : <Copy className="ic" />}
        onClick={copy}
      />
    </div>
  );
}

type StepState = "done" | "current" | "upcoming" | "error";

function Step({
  n,
  state,
  title,
  aside,
  last = false,
  children,
}: {
  n: number;
  state: StepState;
  title: string;
  aside?: ReactNode;
  last?: boolean;
  children: ReactNode;
}) {
  return (
    <li className={`step ${state}`}>
      <div className="step-rail">
        <span className="step-marker" aria-hidden="true">
          {state === "done" ? <Check className="ic" /> : n}
        </span>
        {!last && <span className="step-line" />}
      </div>
      <div className="step-main">
        <div className="step-title">
          <h3 className="head-5">
            <span className="sr-only">
              Step {n}
              {state === "done" ? ", done" : ""}:{" "}
            </span>
            {title}
          </h3>
          {aside}
        </div>
        {children}
      </div>
    </li>
  );
}

/** What config.toml still lacks, step by step, with the lines to paste. */
export function SetupModal({
  status,
  checking,
  onClose,
  onRecheck,
}: {
  status: ConfigValidation;
  checking: boolean;
  onClose: () => void;
  onRecheck: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const configured = status.llmProviders.filter((p) => p.configured).map((p) => p.id);
  const [tab, setTab] = useState<LlmProviderId>(
    status.llmProviderSetting !== "auto" ? status.llmProviderSetting : (configured[0] ?? "gemini"),
  );

  useEffect(() => {
    dialogRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const syntax = status.missingFields.filter((f) => f.startsWith("Invalid TOML"));
  const fileOk = status.configFileExists && syntax.length === 0;
  const fishMissing = status.missingFields.filter((f) => f.startsWith("fish_realtime"));
  const llmMissing = status.missingFields.filter(
    (f) => !f.startsWith("fish_realtime") && !f.startsWith("Invalid TOML") && !f.includes("config.toml file not found"),
  );
  const fishOk = fileOk && fishMissing.length === 0;
  const llmOk = fileOk && llmMissing.length === 0;
  const remaining = [fileOk, fishOk, llmOk].filter((ok) => !ok).length;
  const setup = LLM_SETUP[tab];

  const stateOf = (ok: boolean, isCurrent: boolean): StepState => (ok ? "done" : isCurrent ? "current" : "upcoming");
  const fileState: StepState = syntax.length > 0 ? "error" : stateOf(fileOk, true);
  const fishState = stateOf(fishOk, fileOk);
  const llmState = stateOf(llmOk, fileOk && fishOk);

  const description = !status.configFileExists
    ? "The starter reads your keys from config.toml on your machine. It doesn't exist yet."
    : syntax.length > 0
      ? "config.toml has a syntax error. Fix it, then check again."
      : status.ready
        ? "Everything is set. You can start a call."
        : `The starter reads them from config.toml on your machine. ${remaining === 1 ? "One step is" : `${remaining} steps are`} left.`;

  return (
    <>
      <div className="overlay" onClick={onClose} />
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="setup-title" tabIndex={-1} ref={dialogRef}>
        <div className="modal-header">
          <div className="modal-header-content">
            <h2 className="head-4" id="setup-title">
              {status.ready ? "Your keys are set" : "Add your keys to start a call"}
            </h2>
            <p className="desc-14">{description}</p>
          </div>
          <Button variant="ghost" size={32} iconOnly aria-label="Close" icon={<X className="ic" />} onClick={onClose} />
        </div>

        <div className="modal-body">
          <ol className="steps" style={{ listStyle: "none", margin: 0 }}>
            <Step
              n={1}
              state={fileState}
              title="Create config.toml"
              aside={
                <span className="desc-12 truncate" title={status.configPath}>
                  {status.configFileExists ? `Found at ${status.configPath}` : `Expected at ${status.configPath}`}
                </span>
              }
            >
              {syntax.length > 0 ? (
                <ul className="field-list">
                  {syntax.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              ) : (
                !status.configFileExists && <CodeBlock source="cp config.example.toml config.toml" toml={false} />
              )}
            </Step>

            <Step
              n={2}
              state={fishState}
              title="Add a Fish Audio API key"
              aside={fishMissing.length > 0 ? <Badge tone="error">Missing</Badge> : fishOk ? <Badge tone="success">Set</Badge> : undefined}
            >
              {!fishOk && (
                <>
                  <p className="desc-14">Create a key that can open Duplex sessions. Calls use your API credit.</p>
                  <div className="step-facts">
                    <Badge outline size={24}>
                      <KeyRound className="ic" aria-hidden="true" />
                      Scope <span className="mono c-title">realtime:write</span>
                    </Badge>
                    <Badge outline size={24}>
                      <CreditCard className="ic" aria-hidden="true" />
                      <span className="c-title">$1.00</span> per session hour
                    </Badge>
                  </div>
                  <CodeBlock source={`[fish_realtime]\ntoken = "your_fish_api_key"`} />
                  {fishMissing.length > 0 && (
                    <ul className="field-list">
                      {fishMissing.map((f) => (
                        <li key={f}>{f}</li>
                      ))}
                    </ul>
                  )}
                  <div className="row">
                    <ButtonLink variant="outline" size={32} href={LINKS.apiKeys} iconRight={<ArrowUpRight className="ic" />}>
                      Create an API key
                    </ButtonLink>
                    <ButtonLink variant="ghost" size={32} href={LINKS.billing} iconRight={<ArrowUpRight className="ic" />}>
                      Add credit
                    </ButtonLink>
                  </div>
                </>
              )}
            </Step>

            <Step
              n={3}
              state={llmState}
              title="Connect an LLM"
              last
              aside={llmMissing.length > 0 && fileOk ? <Badge tone="error">Missing</Badge> : llmOk ? <Badge tone="success">Set</Badge> : undefined}
            >
              {!llmOk && (
                <>
                  <p className="desc-14">The LLM writes the replies and calls the order tools. Set up one provider.</p>
                  <Segmented
                    label="LLM provider"
                    size={32}
                    value={tab}
                    onChange={setTab}
                    choices={(["gemini", "openai", "vertex_ai"] as LlmProviderId[]).map((id) => ({
                      value: id,
                      label: LLM_SETUP[id].tab,
                    }))}
                  />
                  <CodeBlock source={setup.snippet} />
                  {llmMissing.length > 0 && fileOk && (
                    <ul className="field-list">
                      {llmMissing.map((f) => (
                        <li key={f}>{f}</li>
                      ))}
                    </ul>
                  )}
                  <div className="row between" style={{ alignItems: "flex-start", gap: 16 }}>
                    <span className="caption" style={{ paddingTop: 8 }}>
                      {setup.hint}
                    </span>
                    <ButtonLink variant="outline" size={32} href={setup.link} iconRight={<ArrowUpRight className="ic" />}>
                      {setup.linkLabel}
                    </ButtonLink>
                  </div>
                </>
              )}
            </Step>
          </ol>
        </div>

        <div className="modal-footer">
          <span className="row caption grow">
            <Lock className="ic icon-12" aria-hidden="true" />
            Your keys stay in config.toml on this machine.
          </span>
          <Button variant="secondary" onClick={onClose}>
            {status.ready ? "Close" : "Explore the UI first"}
          </Button>
          <Button
            variant="primary"
            disabled={checking}
            icon={checking ? <LoaderCircle className="ic spin" /> : <RefreshCw className="ic" />}
            onClick={onRecheck}
          >
            Check config.toml again
          </Button>
        </div>
      </div>
    </>
  );
}
