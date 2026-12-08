import { ArrowUpRight, X } from "lucide-react";
import type { ReactNode } from "react";
import { LINKS } from "../links";
import { FishFilledCloseIcon } from "./icons";
import { Button, ButtonLink } from "./ui";

/** Why the last call could not start or ended early. */
export type CallFailure =
  /** Fish Audio refused the WebSocket upgrade (`ws.upgrade_refused`). */
  | { kind: "refused"; status: number; detail: string; retryAfter: string | null; message: string | null }
  /** Close code 4002 `api_key_spend_limit_exceeded`: the key's spend limit, mid-call. */
  | { kind: "spend_limit" }
  | { kind: "mic"; message: string }
  /** Any other `call_error` from the server, shown as it is. */
  | { kind: "other"; message: string };

const external = <ArrowUpRight className="ic" />;

function Code({ children }: { children: ReactNode }) {
  return <code className="inline">{children}</code>;
}

export function CallNotice({
  failure,
  onDismiss,
  onRetry,
  onOpenSetup,
}: {
  failure: CallFailure;
  onDismiss: () => void;
  onRetry: () => void;
  onOpenSetup: () => void;
}) {
  const manageKeys = (
    <ButtonLink variant="outline" size={32} href={LINKS.apiKeys} iconRight={external}>
      Manage API keys
    </ButtonLink>
  );
  const addCredit = (
    <ButtonLink variant="outline" size={32} href={LINKS.billing} iconRight={external}>
      Add credit
    </ButtonLink>
  );
  const retry = (label: string) => (
    <Button variant="ghost" size={32} onClick={onRetry}>
      {label}
    </Button>
  );
  const said = failure.kind === "refused" && failure.detail ? <> Fish Audio said: “{failure.detail}”</> : null;

  let title: string;
  let body: ReactNode;
  let actions: ReactNode = null;
  if (failure.kind === "spend_limit") {
    title = "Call ended: this API key reached its spend limit";
    body = (
      <>
        Fish Audio closed the session with code{" "}
        <Code>4002 api_key_spend_limit_exceeded</Code>. Raise or reset the key&rsquo;s spend limit before calling again.
      </>
    );
    actions = (
      <>
        {manageKeys}
        {retry("Call again")}
      </>
    );
  } else if (failure.kind === "refused" && failure.status === 401) {
    title = "Fish Audio rejected the API key";
    body = (
      <>
        <Code>HTTP 401</Code>: the key is missing or invalid. Check <Code>fish_realtime.token</Code> in <Code>config.toml</Code>.{said}
      </>
    );
    actions = (
      <>
        {manageKeys}
        <Button variant="ghost" size={32} onClick={onOpenSetup}>
          Open setup
        </Button>
      </>
    );
  } else if (failure.kind === "refused" && failure.status === 402) {
    title = "Can't start the call: no API credit";
    body = (
      <>
        Fish Audio refused the connection with <Code>HTTP 402</Code>: the account is out of API credit, or this key reached its
        spend limit. Duplex costs $1.00 per session hour.{said}
      </>
    );
    actions = (
      <>
        {addCredit}
        {manageKeys}
        {retry("Try again")}
      </>
    );
  } else if (failure.kind === "refused" && failure.status === 403) {
    title = "This API key can't use the Duplex API";
    body = (
      <>
        Fish Audio refused the connection with <Code>HTTP 403</Code>. A scoped key needs the <Code>realtime:write</Code> scope: add it
        to the key, or create a key with it and put it in <Code>config.toml</Code>.{said}
      </>
    );
    actions = (
      <>
        {manageKeys}
        <Button variant="ghost" size={32} onClick={onOpenSetup}>
          Open setup
        </Button>
      </>
    );
  } else if (failure.kind === "refused" && failure.status === 429) {
    title = "Fish Audio is at capacity for this account";
    body = (
      <>
        <Code>HTTP 429</Code>: your concurrency limit or server capacity is reached.{" "}
        {failure.retryAfter ? `Try again in ${failure.retryAfter} s.` : "Try again in a moment."}
        {said}
      </>
    );
    actions = retry("Try again");
  } else if (failure.kind === "refused") {
    title = "Fish Audio refused the connection";
    body = failure.message ?? (
      <>
        <Code>HTTP {failure.status}</Code>
        {said}
      </>
    );
    actions = retry("Try again");
  } else if (failure.kind === "mic") {
    title = "Can't use the microphone";
    body = failure.message;
  } else {
    title = "The call stopped";
    body = failure.message;
    actions = retry("Try again");
  }

  return (
    <div className="notice">
      <div className="alert error" role="alert">
        <span className="alert-icon">
          <FishFilledCloseIcon />
        </span>
        <div className="alert-content">
          <div className="alert-title">{title}</div>
          <div className="alert-desc">{body}</div>
          {actions && <div className="alert-actions">{actions}</div>}
        </div>
        <Button variant="ghost" size={24} iconOnly aria-label="Dismiss" icon={<X className="ic" />} onClick={onDismiss} />
      </div>
    </div>
  );
}
