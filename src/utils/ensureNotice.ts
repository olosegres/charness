/**
 * @description What the topic is told after the bot tried to bring its agent up for a person: the outcome's own text (why the start
 * failed, or that a fresh session was started), and — when a start failed while words of the person's waited for it — that these did not
 * reach the agent, in the same message. Without that line the person reads why the start failed and takes their words for delivered (TGC-99).
 */

import { t } from '../i18n';

/** The part of an ensure's outcome the notice is made of (`EnsureAgentSessionResult` in `bot.ts`). */
export interface EnsureOutcomeText {
  ok: boolean;
  reason?: string;
  message: string;
}

/**
 * @description The notice for `ensured`; empty when there is nothing to say. `isMessageWaiting`: the person typed, spoke or sent something
 * that is gone when the agent does not start — not a tapped button, which stays, nor a bare command. `label`: the agent's name.
 */
export function buildEnsureNotice(ensured: EnsureOutcomeText, options: { isMessageWaiting: boolean; label: string }): string {
  const isMessageLost = options.isMessageWaiting && !ensured.ok && ensured.reason === 'start-failed';
  return [ensured.message, isMessageLost ? t('agent.queued_prompt_dropped', { label: options.label }) : ''].filter(Boolean).join('\n');
}
