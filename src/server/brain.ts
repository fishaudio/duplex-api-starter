/**
 * Voice Brain Orchestrator (Eager-First + Commit-Gated Tools), for any LLM provider in `llm/`.
 *
 * Production best practices demonstrated here:
 *  1. Eager-first execution (`turn.eager` -> `for=eager_id`): begins LLM streaming immediately
 *     during caller pause so Fish synthesizes & buffers speech ahead of `turn.committed`.
 *  2. Write-tool commit gate: read-only tools (`lookup_menu`, `get_order`) run immediately during
 *     `turn.eager`, while mutating tools (`add_item`, `update_item`, `remove_item`, `confirm_order`)
 *     park at `commitGate` until `turn.committed` approves `eager_id`—eliminating phantom POS items!
 *  3. Zero-dead-air tool speech (`say` + `flush: true`): flushes a short spoken phrase before tool
 *     execution and continues Hop 2 on the SAME `reply_id`.
 *  4. Barge-in alignment & false-barge recovery:
 *     - Appends ONLY `reply.done.heard_text` into conversation history.
 *     - `turn.committed (kind: "aside")` never cancels an already-committed active reply.
 *     - If caller barge-in / echo interrupts a reply and then resolves as `turn.dropped`
 *       (`echo`, `filler`, `nonuser`, `no_commit`) or `aside`, automatically resumes the unspoken tail.
 *     - An `aside` said while a reply is in flight is held until the reply ends, then goes to the LLM as
 *       the guest's words (`heldAsides.ts`); the LLM may answer with nothing, and then nothing is sent.
 *  5. One brain, three LLM providers (`llm/`): Vertex AI and the Gemini API (`@google/genai`, raw `Part[]`
 *     kept for `thoughtSignature`), and OpenAI / OpenAI-compatible Chat Completions. Each run has an
 *     `AbortController`: a cancelled run (`turn.resumed`, a newer turn) closes its HTTP stream.
 */

import crypto from "node:crypto";
import type { LlmPingResult, OrderSnapshot, TextRules } from "../shared/types.ts";
import { DRIVE_THRU_TOOLS, DriveThruOrderState, READ_ONLY_TOOLS } from "./driveThru.ts";
import type { FishRealtimeClient } from "./fishRealtime.ts";
import { HeldAsides } from "./heldAsides.ts";
import { roundMs, type AssistantMessage, type ChatMessage, type LlmProvider, type ToolResult } from "./llm/types.ts";
import { buildDriveThruPrompt, DRIVE_THRU_PING_PROMPT } from "./prompts.ts";

/** An aside is held over a reply only when it has a word in it, not a lone sound or punctuation. */
const HAS_WORDS = /[\p{L}\p{N}]/u;
/** How long the `reply.done` of a stopped reply is waited for: it comes at most ~2 s after the stop. */
const RECEIPT_WAIT_MS = 3000;

function joinSpokenChunks(head: string, tail: string): string {
  const a = head.trimEnd();
  const b = tail.trimStart();
  if (!a) return tail.trim();
  if (!b) return head.trim();
  if (/^\s/.test(tail) || /\s$/.test(head) || /^[,.;:!?']/.test(b)) {
    return `${a}${tail.startsWith(" ") || /^[,.;:!?']/.test(b) ? "" : " "}${b}`.trim();
  }
  return `${a} ${b}`.trim();
}

class AsyncGate {
  private opened = false;
  private resolvers: Array<() => void> = [];

  public get isOpen(): boolean {
    return this.opened;
  }

  public open(): void {
    this.opened = true;
    for (const r of this.resolvers.splice(0)) r();
  }

  public wait(): Promise<void> {
    if (this.opened) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.resolvers.push(resolve);
    });
  }
}

interface InFlightRun {
  replyId: string;
  turnId: string;
  eagerId: string | null;
  cancelled: boolean;
  wireStopped: boolean;
  firstSent: boolean;
  unsentTail: string;
  commitGate: AsyncGate;
  stagedHistory: ChatMessage[];
  /** Aborted when the run is cancelled: closes the LLM's HTTP stream. */
  abort: AbortController;
}

interface RecoverableCut {
  text: string;
  createdAt: number;
  sourceRun: InFlightRun | null;
  hangupReason?: string;
}

export interface BrainOptions {
  /** Writes the replies; `createLlmProvider` (`llm/index.ts`) makes one from config.toml. */
  llm: LlmProvider;
  orderState: DriveThruOrderState;
  onEvent?: (channel: string, payload: Record<string, unknown>) => void | Promise<void>;
  onOrderUpdate?: (snapshot: OrderSnapshot) => void | Promise<void>;
  onHangupRequested?: (reason: string) => void | Promise<void>;
}

export class VoiceBrain {
  /** The LLM of the call: set before `call.start`; its `model` may change during a call. */
  public llm: LlmProvider;
  public readonly orderState: DriveThruOrderState;

  private textRules: TextRules = {};
  private history: ChatMessage[] = [];
  private active: InFlightRun | null = null;
  private replyCounter = 0;
  private pendingHangup: { replyId: string; reason: string } | null = null;
  private recoverableCut: RecoverableCut | null = null;
  private partialRetriedReplies = new Set<string>();
  /** Replies the caller hears or is about to: sent to be said at once, or started, and not yet stopped or done. */
  private liveReplies = new Set<string>();
  /** Replies stopped (`reply.interrupted`) whose `reply.done` has not come yet, with when they stopped. */
  private stoppedReplies = new Map<string, number>();
  /** The farewell is over and the call closes in ~500 ms. */
  private hangingUp = false;
  private hangupTimer: ReturnType<typeof setTimeout> | undefined;
  private rt: FishRealtimeClient | null = null;
  private readonly heldAsides = new HeldAsides({
    replyInFlight: () => this.rt?.isLive === true && (this.replyInFlight() || this.receiptAwaited()),
    release: (text) => this.releaseHeldAsides(text),
  });

  private readonly onEvent?: (channel: string, payload: Record<string, unknown>) => void | Promise<void>;
  private readonly onOrderUpdate?: (snapshot: OrderSnapshot) => void | Promise<void>;
  private readonly onHangupRequested?: (reason: string) => void | Promise<void>;

  constructor(opts: BrainOptions) {
    this.llm = opts.llm;
    this.orderState = opts.orderState;
    this.onEvent = opts.onEvent;
    this.onOrderUpdate = opts.onOrderUpdate;
    this.onHangupRequested = opts.onHangupRequested;
  }

  private async emit(channel: string, payload: Record<string, unknown>): Promise<void> {
    if (this.onEvent) await this.onEvent(channel, payload);
  }

  private nextReplyId(prefix = "r"): string {
    this.replyCounter += 1;
    return `${prefix}-${this.replyCounter}-${crypto.randomBytes(2).toString("hex")}`;
  }

  public resetCall(): void {
    this.history = [];
    this.textRules = {};
    this.pendingHangup = null;
    this.recoverableCut = null;
    this.partialRetriedReplies.clear();
    this.liveReplies.clear();
    this.stoppedReplies.clear();
    this.hangingUp = false;
    clearTimeout(this.hangupTimer);
    this.hangupTimer = undefined;
    this.heldAsides.clear();
    this.rt = null;
    if (this.active) {
      this.active.cancelled = true;
      this.active.commitGate.open();
      this.active.abort.abort();
      this.active = null;
    }
    this.replyCounter = 0;
  }

  /** A one-sentence greeting from the LLM, timed (`/api/llm-ping`). */
  public pingModel(): Promise<LlmPingResult> {
    return this.llm.ping(buildDriveThruPrompt(this.textRules, this.orderState.daypart), DRIVE_THRU_PING_PROMPT);
  }

  public async handleRealtimeEvent(event: Record<string, unknown>, rt: FishRealtimeClient): Promise<void> {
    const etype = String(event.type ?? "");
    this.rt = rt;

    if (etype === "session.started") {
      this.textRules = (event.text_rules ?? {}) as TextRules;
      rt.replyText("r-welcome", "Welcome! What can I get started for you today?", {
        last: true,
      });
      this.liveReplies.add("r-welcome");
      return;
    }

    if (etype === "reply.started") {
      this.liveReplies.add(String(event.reply_id ?? ""));
      return;
    }

    if (etype === "turn.interim") {
      this.heldAsides.onCallerHeard();
      return;
    }

    if (etype === "reply.interrupted") {
      const replyId = String(event.reply_id ?? "");
      this.liveReplies.delete(replyId);
      if (!this.stoppedReplies.has(replyId)) this.stoppedReplies.set(replyId, Date.now());
      // A sound of the caller's stopped it: their commit or drop is still to come.
      if (event.by === "caller") this.heldAsides.onCallerHeard();
      if (this.active && this.active.replyId === replyId) {
        // Stop transmitting on this dead reply_id, while keeping LLM stream alive in case
        // the interruption turns out to be echo/noise (`turn.dropped`)
        this.active.wireStopped = true;
      }
      return;
    }

    if (etype === "turn.eager") {
      const eagerId = String(event.eager_id ?? "");
      const turnId = String(event.turn_id ?? "");
      const text = String(event.text ?? "").trim();
      if (!text || !eagerId) return;
      this.heldAsides.onCallerHeard();

      this.cancelActive(rt, Boolean(this.active && !this.active.wireStopped));
      this.launchReply(rt, { callerText: text, turnId, eagerId });
      return;
    }

    if (etype === "turn.resumed") {
      const eagerId = String(event.eager_id ?? "");
      this.heldAsides.onCallerHeard();
      if (this.active && this.active.eagerId === eagerId) {
        await this.emit("LLM->", {
          type: "llm.eager_cancelled",
          eager_id: eagerId,
          reply_id: this.active.replyId,
        });
        this.cancelActive(rt, !this.active.wireStopped);
      }
      return;
    }

    if (etype === "turn.committed") {
      const turnId = String(event.turn_id ?? "");
      const text = String(event.text ?? "").trim();
      const kind = String(event.kind ?? "turn");
      const approvedEager = event.approved_eager_id ? String(event.approved_eager_id) : null;
      this.heldAsides.onCallerDone();
      if (!text) return;

      if (kind === "aside") {
        // Spec: an `aside` stops nothing itself—never cancel an already-committed reply!
        const overReply = this.replyInFlight();
        if (this.active && !this.active.commitGate.isOpen) {
          this.cancelActive(rt, !this.active.wireStopped);
        }
        if ((overReply || this.heldAsides.pending) && HAS_WORDS.test(text)) {
          // Said over a reply: it can be the guest talking over the agent. Hold it until the reply
          // ends, then the LLM gets it as the guest's words (behind words held before it, in order).
          this.heldAsides.hold(text);
          await this.emit("LLM->", { type: "llm.aside_held", turn_id: turnId, text });
          return;
        }
        this.history.push({ role: "user", text: `[Guest spoke to passenger: ${text}]` });
        if (
          (!this.active || this.active.wireStopped) &&
          this.recoverableCut &&
          Date.now() - this.recoverableCut.createdAt < 6000 &&
          rt.isLive
        ) {
          await this.resendRecoverableCut(rt, "aside");
        }
        return;
      }

      // Real caller turn -> discard any pending cut-recovery from the prior turn
      this.recoverableCut = null;
      // The guest kept talking after a goodbye: a hangup still waiting on a reply would cut the answer.
      if (this.pendingHangup) this.dropHangup(this.pendingHangup, "caller_turn");
      // Asides held over a reply go right before the turn that takes them, with no request of their own.
      const held = this.heldAsides.take();
      if (held) this.history.push({ role: "user", text: held });
      this.history.push({ role: "user", text });

      if (approvedEager && this.active && this.active.eagerId === approvedEager && !this.active.cancelled) {
        if (this.active.stagedHistory.length > 0) {
          this.history.push(...this.active.stagedHistory);
          this.active.stagedHistory = [];
        }
        this.active.commitGate.open();
        if (this.active.firstSent) this.liveReplies.add(this.active.replyId);
        await this.emit("LLM->", {
          type: "llm.eager_approved",
          approved_eager_id: approvedEager,
          reply_id: this.active.replyId,
          lead_ms: event.lead_ms ?? null,
        });
        return;
      }

      this.cancelActive(rt, Boolean(this.active && !this.active.wireStopped));
      this.launchReply(rt, { callerText: null, turnId, eagerId: null });
      return;
    }

    if (etype === "reply.done") {
      const replyId = String(event.reply_id ?? "");
      const heard = String(event.heard_text ?? "").trim();
      const unheard = String(event.unheard_text ?? "").trim();
      const status = String(event.status ?? "");
      const by = event.by ? String(event.by) : "";
      this.liveReplies.delete(replyId);
      this.stoppedReplies.delete(replyId);

      if (heard) {
        this.history.push({ role: "assistant", text: heard });
      }
      if (unheard && (status === "interrupted" || status === "partial")) {
        this.history.push({ role: "user", text: `[Speaker note: guest interrupted before hearing: ${unheard}]` });
      }

      const matchingRun = this.active && this.active.replyId === replyId ? this.active : null;
      let extraTail = "";
      if (matchingRun) {
        matchingRun.wireStopped = true;
        extraTail = matchingRun.unsentTail;
      }

      const hangupForThisReply =
        this.pendingHangup && this.pendingHangup.replyId === replyId ? this.pendingHangup : null;
      if (hangupForThisReply) {
        this.pendingHangup = null;
      }

      const remainder = joinSpokenChunks(unheard, extraTail);

      if (
        status === "partial" &&
        remainder &&
        rt.isLive &&
        !this.partialRetriedReplies.has(replyId)
      ) {
        const retryId = this.nextReplyId("r-cont");
        this.partialRetriedReplies.add(retryId);
        if (hangupForThisReply) {
          this.pendingHangup = { replyId: retryId, reason: hangupForThisReply.reason };
        }
        rt.replyText(retryId, remainder, { last: true });
        this.liveReplies.add(retryId);
        await this.emit("LLM->", {
          type: "llm.resumed_after_partial",
          reply_id: retryId,
          reason: String(event.reason ?? "partial"),
          text: remainder,
        });
        return;
      }

      if (status === "interrupted" && by === "caller" && (remainder || matchingRun)) {
        this.recoverableCut = {
          text: remainder,
          createdAt: Date.now(),
          sourceRun: matchingRun,
          hangupReason: hangupForThisReply?.reason,
        };
        return;
      }

      if (hangupForThisReply && status === "replaced") {
        // A newer reply of ours took its place: the guest kept talking, and the call closing now would cut it.
        this.dropHangup(hangupForThisReply, "replaced");
      } else if (hangupForThisReply && status !== "interrupted") {
        this.scheduleHangup(rt, hangupForThisReply.reason);
      }
      return;
    }

    if (etype === "turn.dropped") {
      const reason = String(event.reason ?? "dropped");
      this.heldAsides.onCallerDone();
      if (
        this.recoverableCut &&
        Date.now() - this.recoverableCut.createdAt < 6000 &&
        rt.isLive
      ) {
        if (this.active && !this.active.commitGate.isOpen) {
          // Drop any unapproved speculative run sparked by the false-barge sound
          this.cancelActive(rt, !this.active.wireStopped);
        }
        await this.resendRecoverableCut(rt, reason);
      }
    }
  }

  private async resendRecoverableCut(rt: FishRealtimeClient, reason: string): Promise<void> {
    const cut = this.recoverableCut;
    this.recoverableCut = null;
    if (!cut || !rt.isLive) return;

    const newReplyId = this.nextReplyId("r-resume");

    // Case 1: The LLM stream for that reply is STILL generating tokens -> seamlessly redirect it!
    if (cut.sourceRun && this.active === cut.sourceRun && !cut.sourceRun.cancelled) {
      const oldId = cut.sourceRun.replyId;
      cut.sourceRun.replyId = newReplyId;
      cut.sourceRun.wireStopped = false;
      cut.sourceRun.unsentTail = "";
      cut.sourceRun.firstSent = true;
      cut.sourceRun.commitGate.open();

      if (cut.hangupReason) {
        this.pendingHangup = { replyId: newReplyId, reason: cut.hangupReason };
      } else if (this.pendingHangup && this.pendingHangup.replyId === oldId) {
        this.pendingHangup.replyId = newReplyId;
      }

      if (cut.text) {
        rt.replyText(newReplyId, `${cut.text} `, { last: false });
        this.liveReplies.add(newReplyId);
      } else {
        cut.sourceRun.firstSent = false;
      }

      await this.emit("LLM->", {
        type: "llm.resumed_after_false_barge",
        reply_id: newReplyId,
        reason,
        text: cut.text,
        streaming_continued: true,
      });
      return;
    }

    // Case 2: The LLM stream already finished -> replay the complete unspoken remainder at once
    if (!cut.text) return;
    if (cut.hangupReason) {
      this.pendingHangup = { replyId: newReplyId, reason: cut.hangupReason };
    }
    rt.replyText(newReplyId, cut.text, { last: true });
    this.liveReplies.add(newReplyId);
    await this.emit("LLM->", {
      type: "llm.resumed_after_false_barge",
      reply_id: newReplyId,
      reason,
      text: cut.text,
      streaming_continued: false,
    });
  }

  /** A reply of ours is in flight: the caller hears it or is about to, or the LLM is still writing it for a committed turn. */
  private replyInFlight(): boolean {
    const run = this.active;
    const writing = run !== null && run.commitGate.isOpen && !run.cancelled && !run.wireStopped;
    return writing || this.liveReplies.size > 0;
  }

  /** A reply of ours was stopped and its `reply.done`, which says what the guest heard, is still to come. */
  private receiptAwaited(): boolean {
    const now = Date.now();
    for (const [replyId, stoppedAt] of this.stoppedReplies) {
      if (now - stoppedAt < RECEIPT_WAIT_MS) return true;
      this.stoppedReplies.delete(replyId);
    }
    return false;
  }

  /**
   * The call is ending: the line closes in a moment, or a farewell cut by a sound of the caller's waits
   * to be resumed. (A farewell still being written or said is a reply in flight.)
   */
  private hangupPending(): boolean {
    return this.hangingUp || Boolean(this.recoverableCut?.hangupReason);
  }

  /** Graceful hangup: close once ~500 ms of jitter-buffer playout of the farewell has gone by (once a call). */
  private scheduleHangup(rt: FishRealtimeClient, reason: string): void {
    if (this.hangingUp) return;
    this.hangingUp = true;
    this.hangupTimer = setTimeout(() => {
      this.hangupTimer = undefined;
      if (rt.isLive && this.onHangupRequested) {
        void this.onHangupRequested(reason);
      }
    }, 500);
  }

  /**
   * The guest kept talking after the goodbye, and the answer to them replaces the reply the hangup waits
   * on: the hangup is dropped so that answer is not cut. The LLM calls `end_call` again if the call should end.
   */
  private dropHangup(hangup: { replyId: string; reason: string }, why: "caller_turn" | "replaced"): void {
    if (this.pendingHangup === hangup) this.pendingHangup = null;
    void this.emit("LLM->", { type: "llm.hangup_dropped", reply_id: hangup.replyId, reason: hangup.reason, why });
  }

  /**
   * `end_call` came in a run that said no words (the farewell was said before): no `reply.done` of the
   * run will close the call, so it closes after the reply still being said, or now.
   */
  private hangUpWithoutReply(rt: FishRealtimeClient, replyId: string): void {
    const hangup = this.pendingHangup;
    if (!hangup || hangup.replyId !== replyId) return;
    const beingSaid = [...this.liveReplies].at(-1);
    if (beingSaid) {
      this.pendingHangup = { replyId: beingSaid, reason: hangup.reason };
      return;
    }
    this.pendingHangup = null;
    this.scheduleHangup(rt, hangup.reason);
  }

  /** The reply the held asides were said over has ended: the LLM gets them as the guest's words, after it. */
  private releaseHeldAsides(text: string): void {
    const rt = this.rt;
    if (!rt?.isLive) return;
    if (this.hangupPending()) {
      // The call is ending: an answer would be cut off by the hangup. The words stay in the history.
      this.history.push({ role: "user", text });
      void this.emit("LLM->", { type: "llm.aside_unanswered", reason: "hangup", text });
      return;
    }
    // The LLM answers the words, told by the speaker note what the guest did not hear: no cut is resumed on its own.
    this.recoverableCut = null;
    this.history.push({ role: "user", text });
    void this.emit("LLM->", { type: "llm.aside_released", text });
    this.cancelActive(rt, Boolean(this.active && !this.active.wireStopped));
    this.launchReply(rt, { callerText: null, turnId: "", eagerId: null });
  }

  private cancelActive(rt: FishRealtimeClient, sendCancel: boolean): void {
    const cur = this.active;
    if (!cur) return;
    cur.cancelled = true;
    cur.commitGate.open();
    cur.abort.abort();
    if (this.recoverableCut?.sourceRun === cur) {
      this.recoverableCut.sourceRun = null;
    }
    if (sendCancel && rt.isLive) {
      rt.replyCancel(cur.replyId);
    }
    this.active = null;
  }

  private launchReply(
    rt: FishRealtimeClient,
    params: { callerText: string | null; turnId: string; eagerId: string | null },
  ): void {
    const replyId = this.nextReplyId("r");
    const gate = new AsyncGate();
    if (!params.eagerId) gate.open();

    const run: InFlightRun = {
      replyId,
      turnId: params.turnId,
      eagerId: params.eagerId,
      cancelled: false,
      wireStopped: false,
      firstSent: false,
      unsentTail: "",
      commitGate: gate,
      stagedHistory: [],
      abort: new AbortController(),
    };
    this.active = run;

    const workingMessages: ChatMessage[] = [...this.history];
    if (params.callerText !== null) {
      // Asides still held over a reply come before the words of the turn that will take them.
      const held = this.heldAsides.peek();
      if (held) workingMessages.push({ role: "user", text: held });
      workingMessages.push({ role: "user", text: params.callerText });
    }

    void this.executeHops(rt, run, workingMessages);
  }

  private async executeHops(
    rt: FishRealtimeClient,
    run: InFlightRun,
    workingMessages: ChatMessage[],
  ): Promise<void> {
    let spokenAny = false;
    // The provider of this run. A model changed meanwhile (`config.live`) applies from the next hop, as
    // the provider reads it per request; a new provider (`call.start`) comes after this run is cancelled.
    const llm = this.llm;

    const sendSpeech = (text: string, opts?: { flush?: boolean; last?: boolean }) => {
      if (run.cancelled || !rt.isLive) return;
      if (run.wireStopped) {
        if (text) {
          run.unsentTail += text;
          if (this.recoverableCut?.sourceRun === run) {
            this.recoverableCut.text = joinSpokenChunks(this.recoverableCut.text, text);
          }
        }
        return;
      }
      if (text) spokenAny = true;
      if (!text && !run.firstSent) {
        // The LLM answered with nothing (words not meant for the agent, or a farewell said before
        // `end_call`): no reply is started.
        if (opts?.last) {
          void this.emit("LLM->", { type: "llm.no_reply", reply_id: run.replyId });
          this.hangUpWithoutReply(rt, run.replyId);
        }
        return;
      }

      // Only pass `for: eager_id` while speculative; once committed, omit `for` so Fish says it immediately
      const effectiveForId =
        !run.firstSent && !run.commitGate.isOpen ? (run.eagerId ?? undefined) : undefined;

      rt.replyText(run.replyId, text, {
        forId: effectiveForId,
        flush: opts?.flush,
        last: opts?.last,
      });
      run.firstSent = true;
      if (run.commitGate.isOpen) this.liveReplies.add(run.replyId);
    };

    /** Into the history now if the turn is committed, else when `turn.committed` approves the eager. */
    const keep = (message: ChatMessage) => {
      workingMessages.push(message);
      if (run.commitGate.isOpen) {
        this.history.push(message);
      } else {
        run.stagedHistory.push(message);
      }
    };

    try {
      for (let hop = 1; hop <= 3; hop++) {
        if (run.cancelled || !rt.isLive) return;

        const t0 = performance.now();
        let ttftMs: number | null = null;
        let trafficType: string | undefined;
        let answer: AssistantMessage | null = null;
        const hopText: string[] = [];

        await this.emit("LLM->", {
          type: "llm.request",
          reply_id: run.replyId,
          hop,
          ...llm.describe(),
          mode: run.eagerId ? "eager" : "committed",
          for: run.eagerId ?? (run.turnId || null),
        });

        const stream = llm.stream({
          system: buildDriveThruPrompt(this.textRules, this.orderState.daypart),
          messages: workingMessages,
          tools: DRIVE_THRU_TOOLS,
          maxOutputTokens: 700,
          signal: run.abort.signal,
        });

        for await (const event of stream) {
          if (run.cancelled || !rt.isLive) return;
          if (event.type === "done") {
            answer = event.message;
            trafficType = event.trafficType;
            continue;
          }
          if (ttftMs === null) {
            ttftMs = performance.now() - t0;
            await this.emit("LLM->", {
              type: "llm.first_token",
              reply_id: run.replyId,
              hop,
              ttft_ms: roundMs(ttftMs),
              preview: event.text.slice(0, 60),
            });
          }
          hopText.push(event.text);
          sendSpeech(event.text, { last: false });
        }
        if (run.cancelled || !rt.isLive) return;

        const toolCalls = answer?.toolCalls ?? [];
        const totalMs = performance.now() - t0;
        await this.emit("LLM->", {
          type: "llm.hop_done",
          reply_id: run.replyId,
          hop,
          ...(trafficType ? { traffic_type: trafficType } : {}),
          ttft_ms: roundMs(ttftMs ?? totalMs),
          total_ms: roundMs(totalMs),
          tool_calls: toolCalls.map((call) => call.name),
          text: hopText.join("").trim(),
        });

        if (!answer || toolCalls.length === 0) {
          sendSpeech("", { last: true });
          return;
        }

        // The answer with its tool calls goes into the history as the provider sent it (Gemini's raw parts).
        keep(answer);

        const results: ToolResult[] = [];
        for (const call of toolCalls) {
          const toolName = call.name;
          const rawArgs = { ...call.args };
          let sayLine = String(rawArgs.say ?? "").trim();
          delete rawArgs.say;

          // Flush immediate filler speech while the tool runs (held safely by Fish during eager!)
          if (sayLine && !spokenAny && !run.cancelled) {
            if (!sayLine.endsWith(" ")) sayLine += " ";
            sendSpeech(sayLine, { flush: true, last: false });
          }

          // Write tools MUST wait until `turn.committed` approves `eager_id`
          if (!READ_ONLY_TOOLS.has(toolName) && !run.commitGate.isOpen) {
            await this.emit("TOOL->", {
              type: "tool.awaiting_commit",
              reply_id: run.replyId,
              eager_id: run.eagerId,
              tool: toolName,
            });
            await run.commitGate.wait();
            if (run.cancelled || !rt.isLive) return;
          }

          const tTool = performance.now();
          const result = this.orderState.executeTool(toolName, rawArgs);
          const toolMs = Math.round((performance.now() - tTool) * 100) / 100;

          if (toolName === "end_call" && result.ok) {
            this.pendingHangup = {
              replyId: run.replyId,
              reason: String(rawArgs.reason ?? "completed"),
            };
          }

          await this.emit("TOOL->", {
            type: "tool.executed",
            reply_id: run.replyId,
            tool: toolName,
            args: rawArgs,
            say: sayLine.trim() || null,
            latency_ms: toolMs,
            ok: Boolean(result.ok ?? true),
          });
          if (this.onOrderUpdate) {
            await this.onOrderUpdate(this.orderState.snapshot());
          }

          results.push({ callId: call.id, name: toolName, response: result });
        }

        keep({ role: "tool", results });
      }

      sendSpeech("", { last: true });
    } catch (err) {
      if (!run.cancelled) {
        await this.emit("LLM->", {
          type: "llm.error",
          reply_id: run.replyId,
          ...llm.describe(),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (this.recoverableCut?.sourceRun === run) {
        this.recoverableCut.sourceRun = null;
      }
      if (this.active === run) {
        this.active = null;
      }
    }
  }
}
