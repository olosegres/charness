/**
 * @description Which wording the reminder of a mid-turn message gets, and when a refusal of Telegram asks for the answer once more
 * (`utils/midTurnPlainText.ts`). Then the bot's functions as they stand in `bot.ts`, run with a real one: what they tell it of shown, hidden
 * and refused text, of a private chat's draft and of a session that ends. The whole way with an agent: `midTurnAnswerReminderE2e.test.ts`
 * (Claude), `midTurnAnswerReminderOpenCodeE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getNewestPendingSeq } from '../connectors/telegram/outputFlushPlan';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { OutboundHints } from '../platform/outbound';
import { checkIsAgentProseOutput } from '../requests/answerTail';
import { keyToString, type SessionKey } from '../sessionKey';
import { createGroupOutputBacklog, drainGroupOutput, waitForGroupOutputSettled, type GroupOutputBacklog, type GroupOutputSendResult } from '../utils/groupOutputBacklog';
import { midTurnAnswerCheckPrompt, midTurnAnswerReminderPrompt } from '../utils/midTurnAnswerWatch';
import { createMidTurnPlainText, type AgentInput, type MidTurnPlainText } from '../utils/midTurnPlainText';
import { createBotFunctions } from './botSource';

const key = makeTelegramKey(-1001111111111, 9);
const otherKey = makeTelegramKey(-1001111111111, 10);
const midTurnMessage: AgentInput = { isMidTurnAnswerWatched: true, isAgentBusy: true };
const inputToIdleAgent: AgentInput = { isMidTurnAnswerWatched: true, isAgentBusy: false };
/** The number of the turn's last text in the topic's backlog. */
const lastTextNumber = 7;

let plainText: MidTurnPlainText<SessionKey>;

beforeEach(() => { plainText = createMidTurnPlainText<SessionKey>(keyToString); });

const takeReminder = (): string => plainText.takeReminderPrompt(key, lastTextNumber);

/** A turn took a message in, the topic shows text written since, and the reminder said so. */
function remindOfShownText(): void {
  plainText.noteInput(key, midTurnMessage);
  plainText.noteShown(key);
  assert.equal(takeReminder(), midTurnAnswerCheckPrompt);
}

describe('which wording: the agent is told that the person has its text only when they do', () => {
  it('text shown after the message → the one that says so; none, or only text shown before the message → the one that asks for the answer', () => {
    plainText.noteShown(key);
    plainText.noteInput(key, midTurnMessage);
    plainText.noteShown(otherKey);
    assert.equal(takeReminder(), midTurnAnswerReminderPrompt);
    remindOfShownText();
  });

  it('some of the text was hidden or refused while the turn ran → asks for the answer, whatever else was shown', () => {
    const losses = [() => plainText.noteHidden(key), () => assert.equal(plainText.noteRefused(key, 1), false, 'no reminder counted on it yet')];
    for (const loseText of losses) {
      plainText.noteInput(key, midTurnMessage);
      plainText.noteShown(key);
      loseText();
      plainText.noteShown(key);
      assert.equal(takeReminder(), midTurnAnswerReminderPrompt);
    }
  });

  it('several messages into one turn: the text since the first of them counts, for the one reminder that stands for them all', () => {
    plainText.noteInput(key, midTurnMessage);
    plainText.noteShown(key);
    plainText.noteInput(key, midTurnMessage);
    assert.equal(takeReminder(), midTurnAnswerCheckPrompt);
  });

  it('the text of a turn that is over says nothing of the next one: its end (Claude), or a prompt to the idle agent (OpenCode)', () => {
    for (const startNextTurn of [() => plainText.noteTurnEnded(key), () => plainText.noteInput(key, inputToIdleAgent)]) {
      plainText.noteInput(key, midTurnMessage);
      plainText.noteShown(key);
      startNextTurn();
      plainText.noteInput(key, midTurnMessage);
      assert.equal(takeReminder(), midTurnAnswerReminderPrompt);
    }
  });
});

describe('Telegram refuses text after the reminder', () => {
  it('text the reminder counted on: the answer must be asked for after all, once', () => {
    for (const textNumber of [lastTextNumber - 1, lastTextNumber]) {
      remindOfShownText();
      plainText.noteTurnEnded(key);
      assert.equal(plainText.noteRefused(key, textNumber), true);
      assert.equal(plainText.noteRefused(key, textNumber), false, 'no loop');
    }
  });

  it('it still counts when the agent was given something else meanwhile, and leaves that turn\'s own text alone', () => {
    remindOfShownText();
    plainText.noteInput(key, inputToIdleAgent);
    plainText.noteInput(key, midTurnMessage);
    plainText.noteShown(key);
    assert.equal(plainText.noteRefused(key, lastTextNumber), true);
    assert.equal(takeReminder(), midTurnAnswerCheckPrompt);
  });

  it('text written later asks for nothing, whatever it is about', () => {
    remindOfShownText();
    assert.equal(plainText.noteRefused(key, lastTextNumber + 1), false);
    assert.equal(plainText.noteRefused(otherKey, 1), false, 'another topic');
  });

  it('nor does anything once the session is over', () => {
    remindOfShownText();
    plainText.forget(key);
    assert.equal(plainText.noteRefused(key, lastTextNumber), false);
  });
});

describe('what the bot tells it', () => {
  const prompts: string[] = [];
  const view = { isStreamShown: true };
  let backlog: GroupOutputBacklog;
  /** A private chat's draft: in the backlog only once it is finished. */
  let draft: string | null = null;
  /** What Telegram refuses for good. */
  let refusedTexts: string[] = [];
  let bot: Record<'clearThreadQueues' | 'deliverAgentOutput' | 'flushGroupOutput' | 'getGroupOutputDrainDeps' | 'handleAgentTurnEnded' | 'remindMidTurnAnswerMissing' | 'writeMidTurnReminder', (...args: unknown[]) => void>;
  const say = (text: string, meta?: OutboundHints): void => bot.deliverAgentOutput(key, text, meta);
  const queueText = (output: string): void => { backlog.pendingSegments.push({ output, isContinuation: false, startsNewMessage: false }); };
  /** Send all the topic's text now. */
  const sendAll = async (): Promise<void> => {
    bot.flushGroupOutput(key, backlog);
    await waitForGroupOutputSettled(backlog, getNewestPendingSeq(backlog));
  };

  beforeEach(() => {
    prompts.length = 0;
    view.isStreamShown = true;
    backlog = createGroupOutputBacklog();
    draft = null;
    refusedTexts = [];
    bot = createBotFunctions<keyof typeof bot, unknown[]>(['clearThreadQueues', 'deliverAgentOutput', 'flushGroupOutput', 'getGroupOutputDrainDeps', 'handleAgentTurnEnded', 'remindMidTurnAnswerMissing', 'writeMidTurnReminder'], {
      midTurnPlainText: plainText,
      midTurnAnswerCheckPrompt,
      midTurnAnswerReminderPrompt,
      keyToString,
      checkIsAgentProseOutput,
      getNewestPendingSeq,
      drainGroupOutput,
      sendOutputImmediate: async (_key: SessionKey, text: string): Promise<GroupOutputSendResult> => (refusedTexts.includes(text) ? { unsentRemainder: text, isRetryable: false } : { unsentRemainder: null }),
      getOutputQueueState: () => backlog,
      getOutboundFor: () => ({
        deliver: async (_key: SessionKey, { text }: { text: string }) => { draft = `${draft ?? ''}${text}`; },
        finalize: async () => {
          if (draft !== null) queueText(draft);
          draft = null;
        },
      }),
      shownAnswers: { noteDropped: () => {}, checkIsCutOff: () => false },
      console: { log: () => {}, warn: () => {} },
      checkIsAgentEventShownInTopic: () => view.isStreamShown,
      checkIsProgressChunk: () => false,
      buildSubagentOutputPrefix: () => '[sub-agent]',
      classifyAgentApiError: () => null,
      checkIsJsonStreamBackend: () => true,
      deliverPromptOrBuffer: async (_key: SessionKey, text: string) => { prompts.push(text); return 'forwarded'; },
      requestWakeUpEngine: null,
      taskPause: null,
    });
    plainText.noteInput(key, midTurnMessage);
  });

  it('the agent\'s own text counts as shown; a sub-agent\'s and the bot\'s own notice do not', () => {
    say('a sub-agent\'s', { isSubagent: true });
    say('Request failed: 500', { isBackendNotice: true });
    bot.remindMidTurnAnswerMissing(key);
    plainText.noteInput(key, midTurnMessage);
    say('Yes, on Monday.');
    bot.remindMidTurnAnswerMissing(key);
    assert.deepEqual(prompts, [midTurnAnswerReminderPrompt, midTurnAnswerCheckPrompt]);
  });

  it('a text the topic\'s view hides is lost, so the answer is asked for', () => {
    say('Working on it.');
    view.isStreamShown = false;
    say('Yes, on Monday.');
    bot.remindMidTurnAnswerMissing(key);
    assert.deepEqual(prompts, [midTurnAnswerReminderPrompt]);
  });

  it('Telegram refuses the turn\'s last text, a private chat\'s unfinished draft, after the reminder: the answer is asked for', async () => {
    refusedTexts = ['Yes, on Monday.'];
    say('Yes, on Monday.');
    bot.remindMidTurnAnswerMissing(key);
    bot.handleAgentTurnEnded(key, {});
    bot.clearThreadQueues(key, { isAsleep: true });
    queueText('The build is green.');
    await sendAll();
    assert.deepEqual(prompts, [midTurnAnswerCheckPrompt, midTurnAnswerReminderPrompt]);
  });

  it('it refuses a later text only: nothing is asked for', async () => {
    refusedTexts = ['The build is green.'];
    say('Yes, on Monday.');
    bot.remindMidTurnAnswerMissing(key);
    queueText('The build is green.');
    await sendAll();
    assert.deepEqual(prompts, [midTurnAnswerCheckPrompt]);
  });

  it('a session that is over is asked for nothing more', async () => {
    refusedTexts = ['Yes, on Monday.'];
    say('Yes, on Monday.');
    bot.remindMidTurnAnswerMissing(key);
    bot.clearThreadQueues(key);
    await sendAll();
    assert.deepEqual(prompts, [midTurnAnswerCheckPrompt]);
  });
});
