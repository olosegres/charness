import type { AgentAdapter } from '../types';
import { getBackendFamily } from './backendSwitchPlan';

/**
 * @description The text typed with a start command (`/claude <text>`, `/opencode <text>`) that the start left to its command, which sends
 * it as the person's message (TGC-55). Only a FRESH start of a backend that takes the text itself (`isStartTextTakenOnFreshStart`) has
 * sent it; a resume, and a session another trigger brought up first, never saw it.
 * @returns The text to send, or `null`: none was typed, it was sent, no session came up (the topic is told why), or the topic runs a
 * raw shell, which would execute it.
 */
export function getUntakenStartText(input: {
  text: string | undefined;
  adapter: Pick<AgentAdapter, 'name' | 'isStartTextTakenOnFreshStart'>;
  isSessionUp: boolean;
  isFreshStart: boolean;
}): string | null {
  const { text, adapter, isSessionUp, isFreshStart } = input;
  if (!text || !isSessionUp || getBackendFamily(adapter.name) === null) return null;
  return isFreshStart && adapter.isStartTextTakenOnFreshStart === true ? null : text;
}
