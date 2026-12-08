import type { LlmProviderId } from "../../src/shared/types.ts";
import { VoiceBrain } from "../../src/server/brain.ts";
import { DriveThruOrderState } from "../../src/server/driveThru.ts";
import type { FishRealtimeClient } from "../../src/server/fishRealtime.ts";
import type { ChatMessage } from "../../src/server/llm/types.ts";
import { scriptedLlm, type Answer } from "./scriptedLlm.ts";

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(check: () => boolean, ms = 2000): Promise<void> {
  for (let waited = 0; !check(); waited += 10) {
    if (waited >= ms) throw new Error("condition not met in time");
    await wait(10);
  }
}

export interface Frame {
  replyId: string;
  text: string;
  forId?: string;
  flush?: boolean;
  last?: boolean;
}

const open: Array<{ close(): Promise<void> | void }> = [];

/** Ends every harness of the test: `afterEach(closeHarnesses)`. */
export async function closeHarnesses(): Promise<void> {
  for (const item of open.splice(0)) await item.close();
}

/**
 * A brain on a fake Fish connection whose LLM (`kind`) answers each request with the next of `answers`,
 * each `delayMs` after it was asked.
 */
export async function harness(kind: LlmProviderId, answers: Answer[], delayMs = 0) {
  const llm = await scriptedLlm(kind, answers, delayMs);
  const frames: Frame[] = [];
  const cancelledIds: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const hangups: string[] = [];
  const rt = {
    isLive: true,
    replyText(replyId: string, text: string, opts?: { forId?: string; flush?: boolean; last?: boolean }) {
      frames.push({ replyId, text, ...opts });
    },
    replyCancel(replyId: string) {
      cancelledIds.push(replyId);
    },
  } as unknown as FishRealtimeClient;
  const orderState = new DriveThruOrderState();
  const brain = new VoiceBrain({
    llm: llm.provider,
    orderState,
    onEvent: (_channel, payload) => {
      events.push(payload);
    },
    onHangupRequested: (reason) => {
      hangups.push(reason);
    },
  });
  open.push({
    close: async () => {
      brain.resetCall();
      await llm.close();
    },
  });
  const send = (event: Record<string, unknown>) => brain.handleRealtimeEvent(event, rt);
  const history = () => (brain as unknown as { history: ChatMessage[] }).history;
  return { brain, llm, orderState, frames, cancelledIds, events, hangups, requests: llm.requests, send, history };
}

export type Harness = Awaited<ReturnType<typeof harness>>;
