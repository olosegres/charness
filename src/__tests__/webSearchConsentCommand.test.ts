/**
 * @description The web search consent (`connectors/telegram/commands/webSearchConsent.ts`) over its ports: a real telegraf
 * instance, the real state store, recording topic sends (`commandModuleHarness.ts`) and a recording backend that holds the
 * forms «waiting on the server».
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createWebSearchConsent, type WebSearchConsentPorts } from '../connectors/telegram/commands/webSearchConsent';
import { t } from '../i18n';
import type { SessionKey } from '../sessionKey';
import type { FormRequestAnswerOutcome, WebSearchConsentRequest, WebSearchFormField } from '../types';
import type { FormValue } from '../utils/openCodeFormFlow';
import { createCommandHarness, harnessOperator, type CommandHarness, type RecordedSend } from './commandModuleHarness';

let harness: CommandHarness;
let otherKey: SessionKey;

interface WaitingForm {
  formId: string;
  field: WebSearchFormField;
  key: SessionKey;
}

let waiting: WaitingForm[] = [];
let answers: Array<{ formId: string; answer: Record<string, FormValue> }> = [];
let cancels: string[] = [];
let defaults: Array<string | false> = [];
let pins: number[] = [];
/** The pins that came without a notification. */
let silentPins: number[] = [];
let unpins: number[] = [];
/** What the topics are called, by thread. */
let topicNames: Record<string, string> = {};
let isPluginThere = true;
let answerError: Error | null = null;
let speakerRole: 'admin' | 'talker' = 'admin';
/** The server does not take a cancel: it is made again for as long as it does not. */
let isCancelHanging = false;

/** A message written after every question of these tests. */
const laterMessageId = 1_000_000;

/** How long a search of another topic must go on waiting before the question moves to it. */
const moveDelayMs = 30;

const providers = [{ id: 'exa', name: 'Exa' }, { id: 'parallel', name: 'Parallel' }];
const choiceOptions = [
  { value: 'allow', label: 'Allow web search' },
  { value: 'choose', label: 'Choose another provider' },
  { value: 'disable', label: 'Disable' },
];

function createModule() {
  const ports: WebSearchConsentPorts = {
    ...harness.core,
    authoriseSpeaker: async () => ({ key: harness.key, role: speakerRole }),
    listWebSearchForms: () => waiting,
    getRequestAdapter: () => ({
      answerFormRequest: async (formId, answer): Promise<FormRequestAnswerOutcome> => {
        if (answerError) throw answerError;
        if (!waiting.some((form) => form.formId === formId)) return 'closed';
        waiting = waiting.filter((form) => form.formId !== formId);
        answers.push({ formId, answer });
        return 'sent';
      },
      cancelFormRequest: async (formId) => {
        waiting = waiting.filter((form) => form.formId !== formId);
        cancels.push(formId);
        if (isCancelHanging) await new Promise(() => {});
      },
      getWebSearchForms: () => waiting,
      setWebSearchDefault: async (_directory, selection) => {
        if (!isPluginThere) return false;
        defaults.push(selection);
        return true;
      },
      listWebSearchProviders: async () => providers,
    }),
    checkHasButtons: () => true,
    moveDelayMs,
    landStreamedOutput: async () => {},
    pinMessage: async (_key, messageId, { isSilent }) => {
      pins.push(messageId);
      if (isSilent) silentPins.push(messageId);
    },
    getTopicName: (key) => topicNames[key.thread] ?? null,
    unpinMessage: async (_key, messageId) => {
      unpins.push(messageId);
    },
  };
  return createWebSearchConsent(ports);
}

let consent: ReturnType<typeof createModule>;

/** A search of `key` asks: its form waits on the server and the bot is told. */
async function ask(formId: string, field: WebSearchFormField = 'choice', key: SessionKey = harness.key): Promise<void> {
  waiting.push({ formId, field, key });
  const request: WebSearchConsentRequest = field === 'choice'
    ? { formId, directory: '/home/user/proj', field, title: 'Web Search', description: 'The agent wants to search the web.', options: choiceOptions }
    : { formId, directory: '/home/user/proj', field, title: 'Web Search', description: 'Which provider?', options: providers.map(({ id, name }) => ({ value: id, label: name })) };
  await consent.handleConsent(key, request);
}

const lastShown = (): RecordedSend => {
  const shown = harness.edits.at(-1) ?? harness.replies.at(-1);
  assert.ok(shown, 'the module shows something');
  return shown;
};
const readRecord = () => harness.state.getWebSearchConsent();

async function tap(caption: string): Promise<void> {
  const record = readRecord();
  assert.ok(record && record.messageId !== null, 'the question is open');
  const index = record.options.findIndex((option) => option.label === caption);
  assert.ok(index >= 0, `the option «${caption}»`);
  await harness.tapButton(record.messageId, `wsc_${record.id}_${index}`, harnessOperator);
}

describe('webSearchConsent: the web search question over its ports', () => {
  before(async () => {
    harness = await createCommandHarness();
    otherKey = { ...harness.key, thread: '222' };
    consent = createModule();
  });
  after(async () => {
    await harness.stop();
  });
  beforeEach(() => {
    waiting = [];
    answers = [];
    cancels = [];
    defaults = [];
    pins = [];
    silentPins = [];
    topicNames = {};
    unpins = [];
    isPluginThere = true;
    answerError = null;
    speakerRole = 'admin';
    isCancelHanging = false;
    harness.goneMessageIds.clear();
    harness.replies.length = 0;
    harness.edits.length = 0;
    harness.state.setWebSearchConsent(undefined);
  });

  it('asks once for the server, in the topic of the first search, with the server\'s own choices', async () => {
    await ask('frm_1');
    await ask('frm_2', 'choice', otherKey);
    assert.equal(harness.replies.length, 1);
    assert.equal(harness.replies[0].text, `Web Search\nThe agent wants to search the web.\n\n${t('webSearchConsent.forAllTopics')}`);
    assert.deepEqual(harness.getKeyboardLabels(harness.replies[0]), [['Allow web search'], ['Choose another provider'], ['Disable']]);
    assert.deepEqual(pins, [harness.replies[0].messageId]);
  });

  it('refuses a tap of someone who is not an admin, and saves nothing', async () => {
    await ask('frm_1');
    speakerRole = 'talker';
    await tap('Disable');
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), t('cb.access_denied'));
    assert.deepEqual([answers, defaults], [[], []]);
    assert.ok(readRecord());
  });

  it('allowed within the minute: every waiting search is answered, and the question is over', async () => {
    await ask('frm_1');
    await ask('frm_2', 'choice', otherKey);
    await tap('Allow web search');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { choice: 'allow' } }, { formId: 'frm_2', answer: { choice: 'allow' } }]);
    assert.deepEqual(defaults, [], 'the server keeps the choice itself');
    assert.match(lastShown().text, /✅ Allow web search\nSaved for all topics/);
    assert.deepEqual(harness.getKeyboardData(lastShown()), []);
    assert.equal(readRecord(), undefined);
    assert.equal(unpins.length, 1);
  });

  it('«choose another provider» within the minute: the server\'s list in the same message, the picked one sent', async () => {
    await ask('frm_1');
    await tap('Choose another provider');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { choice: 'choose' } }]);
    await ask('frm_2', 'provider');
    assert.equal(harness.replies.length, 1, 'no second message');
    assert.deepEqual(harness.getKeyboardLabels(lastShown()), [['Exa'], ['Parallel'], [t('webSearchConsent.backButton')]]);
    await tap('Parallel');
    assert.deepEqual(answers.at(-1), { formId: 'frm_2', answer: { provider: 'parallel' } });
    assert.equal(readRecord(), undefined);
  });

  it('after the minute the choice becomes the server\'s default, and the buttons still work', async () => {
    await ask('frm_1');
    waiting = [];
    await tap('Allow web search');
    assert.deepEqual(defaults, ['random']);
    assert.deepEqual(answers, []);
    assert.equal(readRecord(), undefined);

    await ask('frm_2');
    waiting = [];
    await tap('Disable');
    assert.deepEqual(defaults, ['random', false]);
  });

  it('after the minute «choose another provider» reads the server\'s list, and the picked one becomes the default', async () => {
    await ask('frm_1');
    waiting = [];
    await tap('Choose another provider');
    assert.deepEqual(harness.getKeyboardLabels(lastShown()), [['Exa'], ['Parallel'], [t('webSearchConsent.backButton')]]);
    assert.deepEqual(defaults, []);
    await tap('Exa');
    assert.deepEqual(defaults, ['exa']);
    assert.equal(readRecord(), undefined);
  });

  it('a picked provider answers a later search that asks the first form again, both forms', async () => {
    isPluginThere = false;
    await ask('frm_1');
    waiting = [];
    await tap('Choose another provider');
    await tap('Exa');
    assert.match(lastShown().text, /✅ Exa\nIt applies at the next web search\./);
    assert.deepEqual(harness.getKeyboardData(lastShown()), []);
    await ask('frm_2');
    assert.deepEqual(answers.at(-1), { formId: 'frm_2', answer: { choice: 'choose' } });
    await ask('frm_3', 'provider');
    assert.deepEqual(answers.at(-1), { formId: 'frm_3', answer: { provider: 'exa' } });
    assert.equal(harness.replies.length, 1, 'never a second question');
    assert.equal(readRecord(), undefined);
  });

  it('without the plugin a late choice is kept and answers the next search at once', async () => {
    isPluginThere = false;
    await ask('frm_1');
    waiting = [];
    await tap('Disable');
    assert.deepEqual(readRecord()?.decision, { selection: false, label: 'Disable' });
    await ask('frm_2');
    assert.deepEqual(answers, [{ formId: 'frm_2', answer: { choice: 'disable' } }]);
    assert.equal(harness.replies.length, 1);
    assert.equal(readRecord(), undefined);
  });

  it('a message within the minute rejects the question; one after it interrupts nothing', async () => {
    await ask('frm_1');
    assert.equal(await consent.rejectByMessage(otherKey, laterMessageId), false, 'another topic\'s message is none of its business');
    assert.equal(await consent.rejectByMessage(harness.key, laterMessageId), true);
    assert.deepEqual(cancels, ['frm_1']);
    assert.match(lastShown().text, /Everything waiting for an answer here was cancelled — your message went to the agent as usual\.$/);
    assert.equal(readRecord(), undefined);

    await ask('frm_2');
    waiting = [];
    assert.equal(await consent.rejectByMessage(harness.key, laterMessageId), false);
    assert.ok(readRecord(), 'the buttons live on');
  });

  it('keeps the question while another topic\'s search still waits for it', async () => {
    await ask('frm_1');
    await ask('frm_2', 'choice', otherKey);
    assert.equal(await consent.rejectByMessage(otherKey, laterMessageId), false, 'its own search waits, but the question is not in its topic');
    assert.equal(await consent.rejectByMessage(harness.key, laterMessageId), true);
    assert.deepEqual(cancels, ['frm_1']);
    assert.ok(readRecord());
    await tap('Allow web search');
    assert.deepEqual(answers, [{ formId: 'frm_2', answer: { choice: 'allow' } }]);
  });

  it('leaves the question as it was when the server did not take the tap', async () => {
    await ask('frm_1');
    answerError = new Error('fetch failed');
    await tap('Allow web search');
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), t('toolRequest.sendFailed'));
    assert.equal(readRecord()?.decision, undefined);
    assert.equal(harness.getKeyboardData(lastShown()).length, 3);
    answerError = null;
    await tap('Allow web search');
    assert.equal(readRecord(), undefined);
  });

  it('a message written before the question was shown leaves it open', async () => {
    await ask('frm_1');
    const messageId = readRecord()?.messageId ?? 0;
    assert.equal(await consent.rejectByMessage(harness.key, messageId - 1), false);
    assert.deepEqual(cancels, []);
    assert.ok(readRecord());
  });

  it('moves to the topic whose search asks once the first one\'s minute is over, and closes the old message', async () => {
    await ask('frm_1');
    const first = harness.replies[0];
    waiting = [];
    await ask('frm_2', 'choice', otherKey);
    const closed = harness.edits.at(-1);
    assert.equal(closed?.messageId, first.messageId);
    assert.ok(closed?.text.endsWith(t('webSearchConsent.moved')));
    assert.deepEqual(harness.getKeyboardData(closed), []);
    assert.deepEqual(unpins, [first.messageId]);
    const second = harness.replies.at(-1);
    assert.deepEqual([harness.replies.length, second?.key.thread], [2, otherKey.thread]);
    assert.deepEqual([readRecord()?.threadKey.endsWith(otherKey.thread), readRecord()?.messageId], [true, second?.messageId]);
    assert.deepEqual(pins, [first.messageId, second?.messageId]);
  });

  it('says in which topic it asks again, by the topic\'s name, but never to another group', async () => {
    topicNames = { [otherKey.thread]: 'Deploy evil.test' };
    await ask('frm_1');
    waiting = [];
    await ask('frm_2', 'choice', otherKey);
    const closed = harness.edits.at(-1);
    assert.ok(closed?.text.endsWith(t('webSearchConsent.movedTo', { topic: 'Deploy evil.test' })));
    const { entities } = closed?.extra as { entities: Array<{ type: string; offset: number; length: number }> };
    const last = entities[entities.length - 1];
    assert.deepEqual([last.type, closed?.text.slice(last.offset, last.offset + last.length)], ['code', 'Deploy evil.test']);

    waiting = [];
    const foreignKey: SessionKey = { ...otherKey, space: '-1002222222222' };
    await ask('frm_3', 'choice', foreignKey);
    assert.ok(harness.edits.at(-1)?.text.endsWith(t('webSearchConsent.moved')), 'a group is not told what another one calls its topics');
  });

  it('notifies of a question that only moves at most once an hour', async () => {
    const now = Date.now();
    mock.timers.enable({ apis: ['Date'], now: now + 24 * 60 * 60_000 });
    try {
      await ask('frm_0');
      for (let index = 1; index < 6; index += 1) {
        waiting = [];
        mock.timers.setTime(Date.now() + 60_000);
        await ask(`frm_${index}`, 'choice', index % 2 === 0 ? harness.key : otherKey);
      }
      assert.equal(pins.length, 6, 'each move is pinned');
      assert.deepEqual(silentPins, pins.slice(1), 'and only the first ask notifies');
      waiting = [];
      mock.timers.setTime(Date.now() + 60 * 60_000);
      await ask('frm_6');
      assert.equal(silentPins.length, 5, 'after an hour it does again');
    } finally {
      mock.timers.reset();
    }
  });

  it('a message after the question was deleted interrupts nothing: the question is asked anew for the search that waits', async () => {
    await ask('frm_1');
    const first = harness.replies[0].messageId ?? 0;
    harness.goneMessageIds.add(first);
    assert.equal(await consent.rejectByMessage(harness.key, laterMessageId), false);
    assert.deepEqual(cancels, []);
    assert.equal(harness.replies.length, 2);
    assert.equal(readRecord()?.messageId, harness.replies[1].messageId);
    assert.deepEqual(silentPins, [harness.replies[1].messageId], 'the person is here');
    await tap('Allow web search');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { choice: 'allow' } }]);
  });

  it('a cleared topic gets the question back at once while a search waits, and only then', async () => {
    await consent.showAgainWhenGone(harness.key);
    await ask('frm_1');
    await consent.showAgainWhenGone(harness.key);
    await consent.showAgainWhenGone(otherKey);
    assert.equal(harness.replies.length, 1);
    harness.goneMessageIds.add(harness.replies[0].messageId ?? 0);
    await consent.showAgainWhenGone(harness.key);
    assert.equal(harness.replies.length, 2);
    waiting = [];
    harness.goneMessageIds.add(harness.replies[1].messageId ?? 0);
    await consent.showAgainWhenGone(harness.key);
    assert.equal(harness.replies.length, 2, 'no search waits: the next one asks');
    await ask('frm_2');
    assert.equal(harness.replies.length, 3);
  });

  it('stays where it is when the other topic\'s search gives up at once: it only waited behind the first one', async () => {
    await ask('frm_1');
    waiting = [];
    const asked = ask('frm_2', 'choice', otherKey);
    waiting = [];
    await asked;
    assert.equal(harness.replies.length, 1);
    assert.deepEqual([harness.edits, unpins], [[], []]);
    assert.ok(readRecord());
  });

  it('a later search of the same topic asks with the message that is there, and anew when it was deleted', async () => {
    await ask('frm_1');
    waiting = [];
    await ask('frm_2');
    assert.equal(harness.replies.length, 1);
    harness.goneMessageIds.add(harness.replies[0].messageId ?? 0);
    waiting = [];
    await ask('frm_3');
    assert.equal(harness.replies.length, 2, 'asked anew');
    await tap('Allow web search');
    assert.deepEqual(answers, [{ formId: 'frm_3', answer: { choice: 'allow' } }]);
  });

  it('shows the server\'s words where nothing in them is tappable', async () => {
    await ask('frm_1');
    const [{ text, extra }] = harness.replies;
    assert.deepEqual(extra && 'entities' in extra ? extra.entities : null, [
      { type: 'code', offset: 0, length: 'Web Search'.length },
      { type: 'pre', offset: 'Web Search\n'.length, length: text.length - `Web Search\n\n\n${t('webSearchConsent.forAllTopics')}`.length },
    ]);
  });

  // Last: a queue it blocked would hold up the others.
  it('a message does not wait for a server that does not take the cancel, and the next search is still asked', { timeout: 2_000 }, async () => {
    isCancelHanging = true;
    await ask('frm_1');
    assert.equal(await consent.rejectByMessage(harness.key, laterMessageId), true);
    assert.equal(readRecord(), undefined);
    await ask('frm_2');
    assert.equal(harness.replies.length, 2);
  });

  it('says before the choice that it is for all topics, and leads back from the list of providers', async () => {
    await ask('frm_1');
    assert.ok(lastShown().text.endsWith(`\n${t('webSearchConsent.forAllTopics')}`));
    await tap('Choose another provider');
    await ask('frm_2', 'provider');
    assert.match(lastShown().text, /Which provider\?/);
    const back = harness.getKeyboardData(lastShown()).flat().at(-1);
    assert.equal(harness.getKeyboardLabels(lastShown()).flat().at(-1), t('webSearchConsent.backButton'));
    const messageId = readRecord()?.messageId;
    assert.ok(back && messageId != null);
    await harness.tapButton(messageId, back, harnessOperator);
    assert.match(lastShown().text, /The agent wants to search the web\./);
    assert.deepEqual(harness.getKeyboardLabels(lastShown()).flat(), choiceOptions.map(({ label }) => label), 'the first list leads nowhere back');
    // The server is past that step: its provider form cannot take the choice, which is saved as the default.
    await tap('Allow web search');
    assert.deepEqual(cancels, ['frm_2']);
    assert.deepEqual(defaults, ['random']);
    assert.equal(readRecord(), undefined);
  });
});
