import type { AgentAdapter } from '../types';
import { getBackendFamily } from './backendSwitchPlan';

/**
 * @description What of the text typed with a start command (`/claude <text>`, `/opencode <text>`) a FRESH start is handed, for a backend
 * that sends it itself (`isStartTextTakenOnFreshStart`). A start knows the bare text only, so it is handed none when the message is more
 * than that — it quotes the message it replies to, or opens a request (a view with requests) — or when something is told ahead of it
 * (`isHandoverAhead`: what the agent cannot see of the conversation before, `openCodeHandover.ts`), and the command sends it instead.
 */
export function getFreshStartText(input: { text: string | undefined; hasMessageContext: boolean; isOpeningRequest: boolean; isHandoverAhead: boolean }): string | undefined {
  return input.hasMessageContext || input.isOpeningRequest || input.isHandoverAhead ? undefined : input.text;
}

/**
 * @description The text typed with a start command that nothing took yet: its command sends it as the person's message (TGC-55). Only a
 * FRESH start that was handed the text (`freshStartText`, {@link getFreshStartText}; `undefined` when none was started) on a backend that
 * takes it has sent it; a resume, and a session that was up already, never saw it.
 * @returns The text to send, or `null`: none was typed, it was sent, no session came up ({@link checkIsStartTextLost}), or the topic runs a
 * raw shell, which would execute it.
 */
export function getUntakenStartText(input: {
  text: string | undefined;
  adapter: Pick<AgentAdapter, 'name' | 'isStartTextTakenOnFreshStart'>;
  isSessionUp: boolean;
  freshStartText: string | undefined;
}): string | null {
  const { text, adapter, isSessionUp, freshStartText } = input;
  if (!text || !isSessionUp || getBackendFamily(adapter.name) === null) return null;
  return freshStartText !== undefined && adapter.isStartTextTakenOnFreshStart === true ? null : text;
}

/**
 * @description Is the text typed with a start command lost: no session came up to take it? The person is told so beside why the start
 * failed (TGC-99). A raw shell takes no text, so none is lost there.
 */
export function checkIsStartTextLost(input: { text: string | undefined; adapter: Pick<AgentAdapter, 'name'>; isSessionUp: boolean }): boolean {
  return Boolean(input.text) && !input.isSessionUp && getBackendFamily(input.adapter.name) !== null;
}

/**
 * @description Does the topic have to be told that a start command brought its kept conversation back? A wake is silent because the agent
 * answers the message that caused it; a command typed alone gets no such answer, and the topic heard nothing (TGC-128). A fresh start has
 * its own notice.
 */
export function checkIsWakeAnnounced(input: { text: string | undefined; isSessionUp: boolean; isFresh: boolean }): boolean {
  return !input.text && input.isSessionUp && !input.isFresh;
}
