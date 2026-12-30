/**
 * @description A message to a sleeping topic whose agent does not come up: the wake has told why, and that the message is lost, so the
 * hint of an idle topic («the folder is bound, start an agent») does not follow it. The functions of `bot.ts` that take a text, a voice
 * message and a file run as they stand there. The whole way, with a real bot: `openCodeV2LimitHeldMessageE2e.test.ts` › "a wake that
 * breaks off with an internal error".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBotFunctions } from './botSource';
import type { LateWakeResult } from '../utils/promptDelivery';
import type { SessionKey } from '../sessionKey';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '42' };
const operator = { id: 1, first_name: 'Operator' };
const failureText = 'why the agent did not start';
const operatorHint = 'thread.no_agent_with_binding docs';
const talkerHint = 'access.noAgentForTalkerNotice';

const botFunctionNames = [
  'resumeSleepingSessionForPrompt', 'deliverOperatorText', 'deliverTalkerText', 'processVoiceJob', 'checkFileIntakeGatePassed', 'sendNoAgentGuidance',
] as const;

/** A topic with a folder and no live agent; `wake`: how the wake of its conversation ends. */
function createSleepingTopic(wake: LateWakeResult) {
  const told: string[] = [];
  const reached: string[] = [];
  let isClaimed = false;
  /** Handed over once: to the wake that tells of the lost message, or to the hint. */
  const arrival = {
    checkIsLost: () => false,
    claimHandOver: () => { isClaimed = true; return true; },
  };
  const scope: Record<string, unknown> = {
    wakeSleepingSessionForPrompt: async (_key: SessionKey, sendNotice: (text: string) => Promise<unknown>): Promise<LateWakeResult> => {
      if (wake.isFailureTold) {
        arrival.claimHandOver();
        await sendNotice(failureText);
      }
      return wake;
    },
    deliverActivePrompt: async (_key: SessionKey, _adapter: unknown, text: string) => { reached.push(text); },
    getThreadAdapter: () => ({ name: 'opencode', checkIsActive: () => false }),
    getClaudeReplyRoute: () => 'prompt',
    replyToThread: async (_key: SessionKey, text: string) => { told.push(text); },
    t: (name: string, vars: Record<string, string> = {}) => [name, ...Object.values(vars)].join(' '),
    keyToString: () => 'topic',
    getTopicFolder: () => ({ subdir: 'docs' }),
    getFolderLabel: (subdir: string) => subdir,
    getTelegramCommand: () => null,
    getMessageContext: async () => undefined,
    getTelegramReplyTargetId: () => undefined,
    checkIsTelegramForward: () => false,
    checkIsForeignWords: () => false,
    checkIsArrivalRoutedAtWrite: () => false,
    checkIsMessageKeptForOpenCode: () => false,
    checkIsGeneral: () => false,
    checkIsTerminalTopic: () => false,
    conversationEndings: { checkIsRefusingMessages: () => false },
    startupPromptBuffer: { checkIsStarting: () => false },
    awaitingFolderName: new Set<string>(),
    awaitingModelSelection: new Set<string>(),
    awaitingSessionSelection: new Set<string>(),
    answerOpenQuestionByReply: async () => false,
    answerQuestionAboveByPlainWords: async () => false,
    getOpenQuestionReplyCandidate: () => ({}),
    claimReminderTextCapture: () => null,
    getTelegramFileSource: async () => 'voice.oga',
    createPrivateDownloadFolder: async () => '/tmp/voice',
    fetchTelegramFile: async () => {},
    transcribeVoiceFile: async () => ({ ok: true, text: 'the words' }),
    dataDirFs: { promises: { rm: async () => {} } },
    console: { log: () => {}, warn: () => {}, error: (...parts: unknown[]) => { told.push(`error: ${parts.join(' ')}`); } },
  };
  const bot = createBotFunctions<(typeof botFunctionNames)[number], unknown[]>(botFunctionNames, scope);
  const context = { message: { message_id: 7, date: 0, text: 'the words' }, from: operator };
  const waysIn: Record<string, { hint: string; send: () => unknown }> = {
    'a text': { hint: operatorHint, send: () => bot.deliverOperatorText(context, key, 'the words', arrival) },
    'a text of a topic member': { hint: talkerHint, send: () => bot.deliverTalkerText(context, key, 'the words', arrival) },
    'a voice message': { hint: operatorHint, send: () => bot.processVoiceJob(key, 'file', 3, '1', null, { finish: async () => {} }, arrival, { from: operator }, 0, Promise.resolve(undefined)) },
    'a file': { hint: operatorHint, send: () => bot.checkFileIntakeGatePassed(key, arrival, async (text: string) => { told.push(text); }, false) },
  };
  /** What the topic was told about the agent (a voice message is echoed first). */
  const listTold = () => told.filter((text) => !text.startsWith('voice.transcribed'));
  return { checkIsClaimed: () => isClaimed, listTold, reached, waysIn };
}

describe('a message whose sleeping agent does not come up', () => {
  for (const name of ['a text', 'a text of a topic member', 'a voice message', 'a file']) {
    it(`${name}: the topic is told why and nothing after it`, async () => {
      const topic = createSleepingTopic({ isAwake: false, isFailureTold: true });
      await topic.waysIn[name].send();
      assert.deepEqual(topic.listTold(), [failureText]);
      assert.deepEqual(topic.reached, []);
    });

    it(`${name} with nothing to wake: the hint, as before`, async () => {
      const topic = createSleepingTopic({ isAwake: false, isFailureTold: false });
      const { hint, send } = topic.waysIn[name];
      await send();
      assert.deepEqual(topic.listTold(), [hint]);
      assert.ok(topic.checkIsClaimed(), 'a stop of the bot does not tell of it as well');
    });
  }
});
