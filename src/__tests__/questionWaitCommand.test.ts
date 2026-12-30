/**
 * @description `/question_wait` through the REAL module (`connectors/telegram/commands/questionWait.ts`) on a real telegraf instance
 * (`commandModuleHarness.ts`) and the real state store, with a real `settings.json` in a temp folder:
 *
 *   • a topic's screen names the value in force and where it comes from, with ✓ on the topic's own value — or on «as in General» when it
 *     has none; General's screen has no «as in General» and is the value of every topic without its own;
 *   • a tap writes what the button names (a topic: its own value, «as in General» drops it; General: `settings.json`
 *     `questionWithdrawHours`), answers with the value in force, re-renders the screen and says the value changed;
 *   • «My own time»: the screen becomes a prompt, and each row of the input table holds for what comes next.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createQuestionWait, ownTimeInputTimeoutMs, type OwnTimeText } from '../connectors/telegram/commands/questionWait';
import { createQuestionWithdrawSettingsReader, loadInstanceSettings, resetInstanceSettingsCache } from '../instanceSettings';
import { resolveQuestionWithdrawHours } from '../utils/questionWithdrawHours';
import type { SessionKey } from '../sessionKey';
import { enDict } from '../i18n/en';
import { createCommandHarness, harnessOperator, type CommandHarness } from './commandModuleHarness';

const screenMessageId = 4321;
const otherAdmin = { id: 515151, is_bot: false, first_name: 'Second admin' };

let harness: CommandHarness;
let settingsDir = '';
let settingsPath = '';
let questionWait: ReturnType<typeof createQuestionWait>;
/** What the module told the bot about changed values, in order (`null`: General's). */
let changes: Array<SessionKey | null> = [];
let exitedSteps: SessionKey[] = [];
let isOtherStepAwaited = false;

function createModule(): ReturnType<typeof createQuestionWait> {
  const readInstance = createQuestionWithdrawSettingsReader(() => settingsPath, () => {});
  return createQuestionWait({
    ...harness.core,
    readInstanceQuestionWithdrawHours: readInstance,
    readQuestionWithdrawHours: (key) => resolveQuestionWithdrawHours(harness.state.getQuestionWithdrawOverride(key), readInstance() ?? undefined),
    getSettingsPath: () => settingsPath,
    exitOtherInputSteps: async (key) => {
      exitedSteps.push(key);
      await questionWait.endOwnTimeStep(key);
    },
    checkIsOtherInputAwaited: () => isOtherStepAwaited,
    applyWithdrawHoursChange: (key) => { changes.push(key); },
  });
}

function readScreen(sent: ReturnType<CommandHarness['replies']['at']>): { text: string; labels: string[][]; data: string[][] } {
  assert.ok(sent, 'the module put a screen out');
  return { text: sent.text, labels: harness.getKeyboardLabels(sent), data: harness.getKeyboardData(sent) };
}

const getSentScreen = (): ReturnType<typeof readScreen> => readScreen(harness.replies.at(-1));
const getEditedScreen = (): ReturnType<typeof readScreen> => readScreen(harness.edits.at(-1));
const getLastToast = (): string | undefined => harness.fakeTelegram.callbackAnswers.at(-1);
const getReplyTexts = (): string[] => harness.replies.map((reply) => reply.text);
const tap = (data: string, from = harnessOperator): Promise<void> => harness.tapButton(screenMessageId, data, from);
const type = (text: string, overrides: Partial<OwnTimeText> = {}): Promise<boolean> =>
  questionWait.takeOwnTimeText(harness.key, { text, senderId: harnessOperator.id, replyToMessageId: null, isForwarded: false, ...overrides });
const getOwnHours = (): number | undefined => harness.state.getQuestionWithdrawOverride(harness.key);
/** The screen's buttons are back: the last edit is the screen, not the prompt. */
const assertScreenIsBack = (): void => {
  assert.equal(harness.edits.at(-1)?.messageId, screenMessageId);
  assert.deepEqual(getEditedScreen().data[0], ['qwd_h_1', 'qwd_h_3', 'qwd_h_6']);
};

const presetRows = [['1 hr', '3 hr', '6 hr'], ['12 hr', '24 hr']];

describe('/question_wait, through the module', () => {
  before(async () => {
    harness = await createCommandHarness();
    settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-wait-'));
    settingsPath = path.join(settingsDir, 'settings.json');
    questionWait = createModule();
    questionWait.registerQuestionWaitCommands();
    questionWait.registerQuestionWaitCallbacks();
  });

  after(async () => {
    await harness.stop();
    fs.rmSync(settingsDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    isOtherStepAwaited = false;
    harness.isGeneral = false;
    harness.isAuthorised = true;
    harness.failingEdits = 0;
    await questionWait.endOwnTimeStep(harness.key);
    fs.rmSync(settingsPath, { force: true, recursive: true });
    resetInstanceSettingsCache();
    await harness.state.setQuestionWithdrawOverride(harness.key, null);
    harness.replies.length = 0;
    harness.edits.length = 0;
    harness.fakeTelegram.callbackAnswers.length = 0;
    changes = [];
    exitedSteps = [];
  });

  describe('the screen', () => {
    it('in a topic without a value of its own: General\'s value, what becomes of a question, the buttons, ✓ on «as in General»', async () => {
      await harness.runCommand('question_wait');

      const screen = getSentScreen();
      assert.equal(screen.text, [
        "⏳ When the agent's unanswered question loses its buttons and pin (is withdrawn) — this topic: as in General — after 24 hr",
        enDict['questionWait.goesOnText'],
        enDict['questionWait.howToAnswerText'],
        enDict['questionWait.afterwardsText'],
      ].join('\n\n'));
      assert.deepEqual(screen.data, [['qwd_h_1', 'qwd_h_3', 'qwd_h_6'], ['qwd_h_12', 'qwd_h_24'], ['qwd_h_0', 'qwd_own'], ['qwd_same']]);
      assert.deepEqual(screen.labels, [...presetRows, ['Never withdraw', 'My own time'], ['As in General (after 24 hr) ✓']]);
    });

    it('✓ stands on the topic\'s own value: a button of hours, «never», or the own time, which takes a row with its value', async () => {
      await harness.state.setQuestionWithdrawOverride(harness.key, 6);
      await harness.runCommand('question_wait');
      assert.deepEqual(getSentScreen().labels, [['1 hr', '3 hr', '6 hr ✓'], ['12 hr', '24 hr'], ['Never withdraw', 'My own time'], ['As in General (after 24 hr)']]);
      assert.ok(getSentScreen().text.includes('— this topic: after 6 hr'));

      await harness.state.setQuestionWithdrawOverride(harness.key, 0);
      await harness.runCommand('question_wait');
      assert.deepEqual(getSentScreen().labels[2], ['Never withdraw ✓', 'My own time']);
      assert.ok(getSentScreen().text.includes('— this topic: never'));

      await harness.state.setQuestionWithdrawOverride(harness.key, 36);
      await harness.runCommand('question_wait');
      assert.deepEqual(getSentScreen().labels, [...presetRows, ['Never withdraw'], ['My own time: 1 day 12 hr ✓'], ['As in General (after 24 hr)']]);
      assert.ok(getSentScreen().text.includes('— this topic: after 1 day 12 hr'));
    });

    it('in General: the value of every topic without its own, ✓ on it, no «as in General», and the note of its scope', async () => {
      harness.isGeneral = true;
      await harness.runCommand('question_wait');

      const screen = getSentScreen();
      assert.ok(screen.text.startsWith("⏳ When an agent's unanswered question loses its buttons and pin (is withdrawn) — ALL topics: after 24 hr\n\n"), screen.text);
      assert.ok(screen.text.endsWith(enDict['questionWait.generalScopeNote']));
      assert.deepEqual(screen.labels, [['1 hr', '3 hr', '6 hr'], ['12 hr', '24 hr ✓'], ['Never withdraw', 'My own time']]);
    });
  });

  describe('a tap on a value', () => {
    it('in a topic: its own value is stored, the toast names it, the screen follows, and the change is told', async () => {
      await tap('qwd_h_3');

      assert.equal(getOwnHours(), 3);
      assert.equal(getLastToast(), '✅ after 3 hr');
      assert.equal(harness.edits.at(-1)?.messageId, screenMessageId, 're-rendered in place');
      assert.deepEqual(getEditedScreen().labels[0], ['1 hr', '3 hr ✓', '6 hr']);
      assert.deepEqual(changes, [harness.key]);
    });

    it('«Never withdraw» is a value like the others, and «as in General» drops the topic\'s own', async () => {
      await tap('qwd_h_0');
      assert.equal(getOwnHours(), 0);
      assert.equal(getLastToast(), '✅ never');

      await tap('qwd_same');
      assert.equal(getOwnHours(), undefined);
      assert.equal(getLastToast(), '✅ as in General — after 24 hr');
      assert.deepEqual(getEditedScreen().labels.at(-1), ['As in General (after 24 hr) ✓']);
    });

    it('in General: settings.json holds it, a topic without its own follows, and the change is told for all topics', async () => {
      fs.writeFileSync(settingsPath, JSON.stringify({ autoUpdate: 'off', questionWait: 'untilAnswered' }));
      harness.isGeneral = true;
      await tap('qwd_h_12');

      assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { autoUpdate: 'off', questionWithdrawHours: 12 });
      assert.equal(loadInstanceSettings(settingsPath).status, 'ok');
      assert.equal(getOwnHours(), undefined, 'General\'s value is no topic\'s own');
      assert.deepEqual(changes, [null]);

      harness.isGeneral = false;
      await harness.runCommand('question_wait');
      assert.ok(getSentScreen().text.includes('this topic: as in General — after 12 hr'));
      assert.deepEqual(getSentScreen().labels.at(-1), ['As in General (after 12 hr) ✓']);
    });

    it('a button of the retired screen changes nothing and draws the screen as it stands', async () => {
      for (const data of ['qw_dontWait', 'qw_thirtyMinutes', 'qw_untilAnswered', 'qw_same']) {
        await tap(data);
        assertScreenIsBack();
      }
      assert.equal(getOwnHours(), undefined);
      assert.equal(fs.existsSync(settingsPath), false);
      assert.deepEqual(changes, []);
    });

    it('General\'s settings file that cannot be written: the toast says so and nothing changes', async () => {
      fs.mkdirSync(settingsPath);
      harness.isGeneral = true;
      await tap('qwd_h_1');

      assert.match(getLastToast() ?? '', /could not be saved/);
      assert.deepEqual(harness.edits, []);
      assert.deepEqual(changes, []);
    });

    it('a refused tap (not an admin) changes nothing', async () => {
      harness.isAuthorised = false;
      for (const data of ['qwd_h_1', 'qwd_own', 'qwd_cancel']) {
        await tap(data);
        assert.equal(getLastToast(), enDict['cb.access_denied']);
      }
      assert.equal(getOwnHours(), undefined);
      assert.equal(questionWait.checkIsOwnTimeAwaited(), false);
      assert.deepEqual(harness.edits, []);
    });
  });

  describe('«My own time»', () => {
    beforeEach(async () => {
      await tap('qwd_own');
    });

    it('turns the screen into the prompt with Cancel, ends the other typed steps and waits', () => {
      const prompt = getEditedScreen();
      assert.equal(harness.edits.at(-1)?.messageId, screenMessageId);
      assert.equal(prompt.text, enDict['questionWait.inputPrompt']);
      assert.deepEqual(prompt.data, [['qwd_cancel']]);
      assert.deepEqual(exitedSteps, [harness.key]);
      assert.equal(questionWait.checkIsOwnTimeAwaited(), true);
    });

    it('a time within the limits is saved: the screen shows it, one short reply says it', async () => {
      assert.equal(await type('1d 12h'), true);

      assert.equal(getOwnHours(), 36);
      assertScreenIsBack();
      assert.deepEqual(getEditedScreen().labels.at(-2), ['My own time: 1 day 12 hr ✓']);
      assert.deepEqual(getReplyTexts(), ['✅ after 1 day 12 hr. The agent did not get your message.']);
      assert.deepEqual(changes, [harness.key]);
      assert.equal(questionWait.checkIsOwnTimeAwaited(), false);
      assert.equal(await type('6'), false, 'the step is over: the next number is the agent\'s');
    });

    it('in General the typed time is every topic\'s', async () => {
      harness.isGeneral = true;
      assert.equal(await type('2d'), true);

      assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { questionWithdrawHours: 48 });
      assert.deepEqual(changes, [null]);
    });

    it('an attempt that is no time, or out of the limits, gets the matching hint and the bot waits on', async () => {
      for (const [text, key] of [['6 hrz', 'questionWait.inputUnclear'], ['0', 'questionWait.inputTooShort'], ['31d', 'questionWait.inputTooLong']] as const) {
        harness.replies.length = 0;
        assert.equal(await type(text), true, text);
        assert.deepEqual(getReplyTexts(), [enDict[key]], text);
        assert.equal(questionWait.checkIsOwnTimeAwaited(), true, text);
      }
      harness.replies.length = 0;
      assert.equal(await type('some day', { replyToMessageId: screenMessageId }), true, 'a reply to the prompt is an attempt');
      assert.deepEqual(getReplyTexts(), [enDict['questionWait.inputUnclear']]);
      assert.equal(getOwnHours(), undefined);
      assert.deepEqual(changes, []);
    });

    it('any other text of that person goes on to the agent; the step ends and the buttons are back', async () => {
      assert.equal(await type('now fix the failing test'), false);

      assert.equal(questionWait.checkIsOwnTimeAwaited(), false);
      await new Promise(setImmediate);
      assertScreenIsBack();
      assert.deepEqual(getReplyTexts(), []);
    });

    it('another person\'s message and a forward go their usual way, the step stays', async () => {
      assert.equal(await type('6h', { senderId: otherAdmin.id }), false);
      assert.equal(await type('6h', { isForwarded: true }), false);

      assert.equal(questionWait.checkIsOwnTimeAwaited(), true);
      assert.equal(getOwnHours(), undefined);
    });

    it('another typed step armed meanwhile takes the text: this one ends', async () => {
      isOtherStepAwaited = true;
      assert.equal(await type('6h'), false);

      assert.equal(questionWait.checkIsOwnTimeAwaited(), false);
      assert.equal(getOwnHours(), undefined);
    });

    it('Cancel ends the step and gives the buttons back', async () => {
      await tap('qwd_cancel');

      assertScreenIsBack();
      assert.equal(questionWait.checkIsOwnTimeAwaited(), false);
      assert.equal(await type('6'), false);
    });

    it('/esc, a command or a new question of the agent end it, the buttons back', async () => {
      questionWait.endOwnTimeStepInBackground(harness.key);

      assert.equal(questionWait.checkIsOwnTimeAwaited(), false, 'gone at once, before the screen is redrawn');
      await new Promise(setImmediate);
      assertScreenIsBack();
    });

    it('a tap on a value of another screen ends it too and redraws both', async () => {
      await harness.tapButton(screenMessageId + 1, 'qwd_h_1');

      assert.equal(questionWait.checkIsOwnTimeAwaited(), false);
      assert.deepEqual(harness.edits.slice(-2).map((edit) => edit.messageId), [screenMessageId, screenMessageId + 1]);
    });

    it('another admin who taps «My own time» is the one waited for', async () => {
      await harness.tapButton(screenMessageId + 1, 'qwd_own', otherAdmin);

      assert.equal(await type('6h'), false, 'the first asker is no longer waited for');
      assert.equal(await type('6h', { senderId: otherAdmin.id }), true);
      assert.equal(getOwnHours(), 6);
    });

    it('a text the bot\'s stop has already told as lost is taken and saves nothing', async () => {
      const lost = { checkIsLost: () => true, claimHandOver: () => false, noteRequest: () => {}, keepPastHandling: () => {}, settle: () => {} };
      assert.equal(await questionWait.takeOwnTimeText(harness.key, { text: '6h', senderId: harnessOperator.id, replyToMessageId: null, isForwarded: false }, lost), true);

      assert.equal(getOwnHours(), undefined);
    });

    it('after a restart the step is gone, and Cancel still redraws the screen', async () => {
      const restarted = createModule();
      assert.equal(await restarted.takeOwnTimeText(harness.key, { text: '6h', senderId: harnessOperator.id, replyToMessageId: null, isForwarded: false }), false);
      await questionWait.endOwnTimeStep(harness.key, screenMessageId);
      harness.edits.length = 0;
      await tap('qwd_cancel');
      assertScreenIsBack();
    });
  });

  describe('the ten minutes of «My own time»', () => {
    it('end the step and give the buttons back', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      try {
        await tap('qwd_own');
        mock.timers.tick(ownTimeInputTimeoutMs - 1);
        assert.equal(questionWait.checkIsOwnTimeAwaited(), true);
        mock.timers.tick(1);
        assert.equal(questionWait.checkIsOwnTimeAwaited(), false);
      } finally {
        mock.timers.reset();
      }
      await new Promise(setImmediate);
      assertScreenIsBack();
    });
  });

  it('a screen message that takes no edit: the prompt is sent, and the typed time still lands on it', async () => {
    harness.failingEdits = 1;
    await tap('qwd_own');
    const promptId = harness.replies.at(-1)?.messageId;
    assert.equal(harness.replies.at(-1)?.text, enDict['questionWait.inputPrompt']);

    assert.equal(await type('3h'), true);
    assert.equal(harness.edits.at(-1)?.messageId, promptId);
    assert.equal(getOwnHours(), 3);
  });
});
