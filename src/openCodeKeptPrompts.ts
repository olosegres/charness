/**
 * @description How one prompt kept while OpenCode was not ready (`openCodeHold.ts`) goes to its agent, by what it is: a person's message
 * as if they had just sent it, a scheduled run as a fire of its job, a request's words into their request. Whatever fails leaves the
 * prompt where it is kept, so nothing is lost; whatever landed, or is not wanted any more, is over.
 */

import type { KeptPromptDelivery, OpenCodeHoldPorts } from './openCodeHold';
import { t } from './i18n';
import type { PostToSessionResult } from './postToSession';
import type { OpenRequestState } from './requests/types';
import { keyToString, type SessionKey } from './sessionKey';
import { getErrorText } from './utils/errorText';
import type { HeldScheduledRun, KeptPromptWrite, OpenCodeHeldPrompt, PostedKeptPrompt } from './utils/limitHeldPrompts';

/** Why no agent is up: `isHopeless` when none ever will be for this topic as it stands (no folder, no agent chosen). */
export type KeptPromptStart = { isUp: true } | { isUp: false; isHopeless: boolean; text: string };

/** What the turn a kept prompt starts is to its request (`RequestWakeUpEngine.trackForwardedTurn`). */
export interface KeptPromptTurn {
  isRequestPrompt: boolean;
  isPersonInput?: boolean;
  isScheduledRun?: boolean;
}

export interface KeptPromptDeliveryPorts {
  /** Whether the topic has a conversation a person's words go into: running, on its way up, or asleep. */
  checkHasConversation: (key: SessionKey) => boolean;
  /**
   * Have the agent up, as a person's words do (`isPerson`) or the bot's. What there is to say of a start that went well is said by it; a
   * failed one with no `text` is one there is nobody to tell of.
   */
  startSession: (key: SessionKey, isPerson: boolean) => Promise<KeptPromptStart>;
  /** Write a person's message; settles once it reached the agent, rejects when its write failed. Tells the topic nothing. */
  deliverPersonPrompt: (key: SessionKey, prompt: OpenCodeHeldPrompt, write: KeptPromptWrite) => Promise<'forwarded' | 'noSession' | 'held'>;
  /** The message's request: its turn is watched, or it closes. */
  settleRequest: (key: SessionKey, requestId: string | null, outcome: 'forwarded' | 'noSession') => Promise<void>;
  tellNoSession: (key: SessionKey) => Promise<void>;
  postRun: (key: SessionKey, run: HeldScheduledRun, write: KeptPromptWrite) => Promise<PostToSessionResult>;
  /** Post `text` as the bot, or in a person's word (`isPerson`); `onForwarded` runs once it is written. */
  post: (key: SessionKey, text: string, options: { isPerson: boolean; onForwarded: () => Promise<void> }, write: KeptPromptWrite) => Promise<PostToSessionResult>;
  listOpenRequests: (key: SessionKey) => readonly Pick<OpenRequestState, 'id' | 'prompt'>[];
  trackTurn: (key: SessionKey, requestId: string, turn: KeptPromptTurn) => Promise<void>;
  getAgentLabel: (key: SessionKey) => string;
  /** Save as what the kept prompt `id` is about to be posted. */
  notePosted: (key: SessionKey, id: string, posted: PostedKeptPrompt) => Promise<void>;
  /** Whether the agent has what was `posted`; what went with it is held no more then. Rejects when the agent does not say. */
  settleIfPosted: (key: SessionKey, posted: PostedKeptPrompt) => Promise<boolean>;
}

/** A write that can be asked whether the prompt reached the agent, or another queue that keeps it from here on. */
interface WatchedWrite extends KeptPromptWrite {
  checkHasLanded: () => boolean;
}

const over: KeptPromptDelivery = { isOver: true };

/** Whether a person is behind the prompt: they wrote it, or it is a request of theirs or a comment to one. */
function checkIsInPersonsWord({ kind }: OpenCodeHeldPrompt): boolean {
  return kind === 'person' || kind === 'update' || kind === 'request';
}

export function createKeptPromptDelivery(ports: KeptPromptDeliveryPorts): OpenCodeHoldPorts['deliver'] {
  const getFailureText = (key: SessionKey, error: unknown): string => `${ports.getAgentLabel(key)}: ${getErrorText(error)}`;

  /** The request the prompt's turn works on, and as what; `null`: none is open for it. */
  function getTurnOf(key: SessionKey, { kind, requestId, text }: OpenCodeHeldPrompt): { requestId: string; turn: KeptPromptTurn } | null {
    const openRequests = ports.listOpenRequests(key);
    const own = openRequests.find(({ id }) => id === requestId);
    if (kind === 'request' && own !== undefined) return { requestId: own.id, turn: { isRequestPrompt: true } };
    if (kind === 'scheduler' && own !== undefined) return { requestId: own.id, turn: { isRequestPrompt: own.prompt === text, isScheduledRun: true } };
    // A comment to a request that closed meanwhile belongs to the one open now.
    const target = own ?? openRequests.at(-1);
    return kind === 'update' && target !== undefined ? { requestId: target.id, turn: { isRequestPrompt: false, isPersonInput: true } } : null;
  }

  async function watchTurnOf(key: SessionKey, prompt: OpenCodeHeldPrompt): Promise<void> {
    const target = getTurnOf(key, prompt);
    if (target !== null) await ports.trackTurn(key, target.requestId, target.turn);
  }

  /** Nothing will ever take the prompt: a person is told so, and their request closes. */
  async function giveUp(key: SessionKey, { kind, requestId }: OpenCodeHeldPrompt): Promise<KeptPromptDelivery> {
    console.log(`[openCodeHold] ${keyToString(key)}: no agent is there for a kept prompt (${kind}); it is dropped`);
    if (kind === 'person') {
      await ports.settleRequest(key, requestId ?? null, 'noSession');
      await ports.tellNoSession(key);
    }
    return over;
  }

  async function deliverPersonPrompt(key: SessionKey, prompt: OpenCodeHeldPrompt, write: WatchedWrite): Promise<KeptPromptDelivery> {
    const outcome = await ports.deliverPersonPrompt(key, prompt, write);
    if (outcome !== 'forwarded' || !write.checkHasLanded()) return { isOver: false };
    await ports.settleRequest(key, prompt.requestId ?? null, 'forwarded');
    return over;
  }

  function post(key: SessionKey, prompt: OpenCodeHeldPrompt, write: KeptPromptWrite): Promise<PostToSessionResult> {
    if (prompt.run !== undefined) return ports.postRun(key, prompt.run, write);
    return ports.post(key, prompt.text, { isPerson: checkIsInPersonsWord(prompt), onForwarded: () => watchTurnOf(key, prompt) }, write);
  }

  async function deliverBotPrompt(key: SessionKey, prompt: OpenCodeHeldPrompt, write: WatchedWrite): Promise<KeptPromptDelivery> {
    if (prompt.kind === 'request' && getTurnOf(key, prompt) === null) {
      console.log(`[openCodeHold] ${keyToString(key)}: ${prompt.requestId ?? 'a request'} closed while its prompt was kept; it is not posted`);
      return over;
    }
    const posted = await post(key, prompt, write);
    // Held again, or its session went away under the write: it stays.
    if (posted.ok) return write.checkHasLanded() ? over : { isOver: false };
    const { reason } = posted;
    if (reason === 'forward-failed') return { isOver: false, getText: () => getFailureText(key, posted.error) };
    // It was up a moment ago ({@link KeptPromptDeliveryPorts.startSession}).
    if (reason === 'start-failed') return { isOver: false, getText: () => `${ports.getAgentLabel(key)}: ${t('backendSwitch.agentNotStarted')}` };
    if (reason === 'not-served') return { isOver: false };
    console.log(`[openCodeHold] ${keyToString(key)}: a kept prompt (${prompt.kind}) is not posted any more (${reason})`);
    return over;
  }

  return async (key, prompt, onDelivered) => {
    const isPerson = prompt.kind === 'person';
    let hasLanded = false;
    const write: WatchedWrite = {
      sentAtMs: prompt.sentAtMs,
      checkHasLanded: () => hasLanded,
      onBeforePost: (posted) => ports.notePosted(key, prompt.id, posted),
      onDelivered: () => {
        hasLanded = true;
        onDelivered();
      },
    };
    const withMessageKept = (text: string): string => (isPerson ? `${text}\n${t('openCodeSwitch.messageKept')}` : text);
    try {
      if (isPerson && !ports.checkHasConversation(key)) return await giveUp(key, prompt);
      // A bot's post has a start of its own, which tells nobody why it failed; the messages behind the post would wait without a word.
      const start = await ports.startSession(key, checkIsInPersonsWord(prompt));
      if (!start.isUp) {
        if (start.isHopeless) return await giveUp(key, prompt);
        return start.text === '' ? { isOver: false } : { isOver: false, getText: () => withMessageKept(start.text) };
      }
      const hasArrived = prompt.posted === undefined ? false : await ports.settleIfPosted(key, prompt.posted);
      if (hasArrived) {
        console.log(`[openCodeHold] ${keyToString(key)}: a kept prompt (${prompt.kind}) had reached the agent before the bot stopped`);
        write.onDelivered();
        if (isPerson) await ports.settleRequest(key, prompt.requestId ?? null, 'forwarded');
        else await watchTurnOf(key, prompt);
        return over;
      }
      return isPerson ? await deliverPersonPrompt(key, prompt, write) : await deliverBotPrompt(key, prompt, write);
    } catch (error) {
      console.warn(`[openCodeHold] ${keyToString(key)}: a kept prompt (${prompt.kind}) was not handed on:`, getErrorText(error));
      return hasLanded ? over : { isOver: false, getText: () => withMessageKept(getFailureText(key, error)) };
    }
  };
}
