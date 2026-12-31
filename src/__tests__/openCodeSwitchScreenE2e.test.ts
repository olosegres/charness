/**
 * @description `/opencode2`, the screen that moves a bot from OpenCode 1 to OpenCode 2, as a person uses it: the built bot, fake Bot API,
 * stand-in servers of both (`openCodeE2e/openCodeSwitchFlowKit.ts`). One flow, in order:
 *
 *   → only General answers it, and only an admin's tap counts
 *   → the offer: what becomes of the topics, which accounts to sign in again, that there is no way back
 *   → the download fails: the screen says why, and offers it again
 *   → an agent works: the screen names its topic; asked for again, it goes on in the new message; «Cancel» ends it
 *   → the bot is stopped while the screen waits: the same message says that it was interrupted, and offers the move again
 *   → a conversation cannot be read: its topic is named before anything changes, and the person decides
 *   → a double tap is one move; no «Cancel» is left once the bot restarts, and one from before does nothing
 *   → after the restart the same message goes on: what is not ready, and «Try again», which makes it so
 *   → an old «Switch» button begins nothing; `/doctor` speaks of OpenCode 2
 *   → the same in Russian
 *
 * Every state and both languages: `openCodeSwitchScreenPlan.test.ts`; every tap at every moment: `openCodeSwitchCommand.test.ts`; the move
 * itself: `openCodeSwitchE2e.test.ts`. Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { openCodeSwitchCallbacks } from '../utils/openCodeSwitchScreenPlan';
import { OpenCodeSwitchFlow, type SwitchTopic } from './openCodeE2e/openCodeSwitchFlowKit';
import { generalTopicThreadId, type FakeTelegramMessage, type TelegramUser } from './telegramE2e/fakeTelegram';
import type { TopicDriver } from './telegramE2e/topicDriver';

const home: SwitchTopic = { threadId: 381, folder: 'ocscreen-home', label: 'HOME', store: 'default' };
const second: SwitchTopic = { threadId: 382, folder: 'ocscreen-second', label: 'SECOND', store: 'second' };
const outsider: TelegramUser = { id: 515151, is_bot: false, first_name: 'Outsider' };
const noWayBack = '⚠️ This is for good: there is no way back to OpenCode 1.';
const atRestart = '[flow] hold before restart';
const { start, startAnyway, dismiss, cancel, retry } = openCodeSwitchCallbacks;

const flow = new OpenCodeSwitchFlow('charness-ocscreen-', [home, second]);
let general: TopicDriver;
/** The message the person taps on. */
let screen: FakeTelegramMessage;

/** Type `/opencode2` in General; the screen is the new message from then on. */
async function open(expectedText: string): Promise<void> {
  screen = await general.sendAndAwaitReply('/opencode2', expectedText);
}

function getButtons(message = screen): string[] {
  return general.getKeyboardData(message).flat();
}

async function waitForScreen(expectedText: string, buttons: string[], message = screen): Promise<void> {
  await flow.waitFor(`the screen to say «${expectedText}» with ${buttons.join(', ') || 'no button'}`, () => (
    message.text.includes(expectedText) && getButtons(message).join() === buttons.join()));
}

describe('/opencode2 in General: built charness, fake Bot API, stand-in servers of OpenCode 1 and 2', () => {
  before(async () => {
    await flow.setUpFormer();
    await flow.openTopics();
    general = flow.createDriver(generalTopicThreadId);
  });
  after(() => flow.tearDown());

  it('answers in General alone, and says before the tap what the move means', async () => {
    await flow.createDriver(home.threadId).sendAndAwaitReply('/opencode2', 'Only in General.');
    await open('OpenCode 2: off');
    assert.match(screen.text, /After the switch every OpenCode topic goes on in a new conversation/);
    assert.match(screen.text, /After the switch, sign in again to:\n• «openai» \(OpenAI\)\n• «Work» \(OpenAI\)\n\n/, 'and not «Second», which has an API key');
    assert.match(screen.text, /downloads about 135 MB/);
    assert.ok(screen.text.includes(noWayBack));
    assert.deepEqual(getButtons(), [start]);
  });

  it('a tap of somebody who may not begins nothing', async () => {
    assert.match(await general.tapAndAwaitAnswer(screen, start, outsider), /denied/i);
    assert.equal(flow.getStatus().job, null);
    assert.equal(flow.getStatus().lastFailure, null);
  });

  it('a failed download says why, what it means and what to press', async () => {
    flow.setArchiveHost('brokenOff');
    await general.tapAndAwaitAnswer(screen, start);
    await waitForScreen('the download broke off', [start]);
    assert.ok(screen.text.includes(noWayBack), 'there is no way back from the second try either');
    assert.deepEqual(general.getKeyboardLabels(screen), [['Try again']]);
    flow.setArchiveHost('good');
  });

  it('it names the topic it waits for, goes on in the message asked for last, and is cancelled there', async () => {
    flow.fakeTelegram.pushOperatorMessage(home.threadId, 'HOME:WORKING.');
    await flow.awaitFormerPrompt(home, 'HOME:WORKING.');
    await general.tapAndAwaitAnswer(screen, start);
    await waitForScreen(`waiting until the agents finish: «${home.folder}»`, [cancel]);
    assert.match(screen.text, /✓ OpenCode 2 is downloaded\n/);
    const former = screen;
    await open('waiting until the agents finish');
    await waitForScreen('another message', [], former);
    await general.tapAndAwaitAnswer(screen, cancel);
    await waitForScreen('is cancelled. Nothing changed.', [start]);
    assert.doesNotMatch(screen.text, /135 MB/, 'OpenCode 2 is on the disk by now');
    flow.answerFormerPrompt(home, 'HOME:WORKING.');
    await flow.converse(home, 'HOME:AFTER-CANCEL.');
  });

  it('interrupted by a restart of the bot, it says so in the same message, and offers the move again', async () => {
    flow.fakeTelegram.pushOperatorMessage(home.threadId, 'HOME:INTERRUPTED.');
    await flow.awaitFormerPrompt(home, 'HOME:INTERRUPTED.');
    await general.tapAndAwaitAnswer(screen, start);
    await waitForScreen('waiting until the agents finish', [cancel]);
    flow.forgetStatus();
    await flow.restart();
    await waitForScreen('OpenCode 2 was not switched on: the bot was stopped in the middle. Nothing changed.', [start]);
    assert.deepEqual(general.getKeyboardLabels(screen), [['Try again']]);
    await flow.waitForStatus('the bot to be up again', ({ runs, job }) => runs === 1 && job === null);
    // The message comes first: a kill between the two must not leave the person untold.
    await flow.waitFor('the file of the switch to go', () => !fs.existsSync(flow.getSwitchFilePath()));
    flow.answerFormerPrompt(home, 'HOME:INTERRUPTED.');
    await flow.converse(home, 'HOME:AFTER-RESTART.');
  });

  it('a conversation that cannot be read: its topic is named, and nothing is lost without the person', async () => {
    const [{ sessionId }] = flow.listFormerPrompts(flow.getEarlierMark(second));
    // The first-call context probe also reads this history. Keep it unavailable through both handover attempts.
    flow.former.unreadableHistories.add(sessionId);
    try {
      await general.tapAndAwaitAnswer(screen, start);
      await waitForScreen(`The last conversation could not be read in «${second.folder}», the bot's log says why.`, [startAnyway, dismiss]);
      assert.match(screen.text, /\nNothing changed so far\.\n/);
      assert.equal(fs.existsSync(flow.getActivationPath()), false);
      await general.tapAndAwaitAnswer(screen, dismiss);
      await waitForScreen('OpenCode 2: off', [start]);
    } finally {
      flow.former.unreadableHistories.delete(sessionId);
    }
    await flow.converse(second, 'SECOND:AFTER-UNREAD.');
  });

  it('a double tap is one move, and nothing can be cancelled once the bot restarts', async () => {
    flow.breakServer('second');
    flow.setFaults({ port: 'restart', when: 'before', act: 'hold' });
    await Promise.all([general.tapAndAwaitAnswer(screen, start), general.tapAndAwaitAnswer(screen, start)]);
    await waitForScreen('restarting the bot', []);
    await general.tapAndAwaitAnswer(screen, cancel);
    await flow.waitFor('the bot to be at the restart', () => flow.countLogLines(atRestart) > 0);
    assert.equal(flow.getStatus().job?.isCancelling, false);
    assert.equal(flow.countLogLines(atRestart), 1, 'one move');
    flow.clearFaults();
  });

  it('after the restart the same message says what is not ready, and «Try again» makes it so', async () => {
    await waitForScreen('«Second» is not ready', [retry]);
    assert.ok(screen.text.startsWith('OpenCode 2: on since '), screen.text);
    assert.ok(screen.text.includes(pinnedOpenCodeV2Version));
    flow.mendServer('second');
    await general.tapAndAwaitAnswer(screen, retry);
    await waitForScreen('Not signed in', []);
    assert.doesNotMatch(screen.text, /is not ready/);
    await flow.waitUntilSwitched();
  });

  it('a button from before it begins nothing, and `/doctor` speaks of OpenCode 2', async () => {
    const pid = flow.findServerPid();
    await general.tapAndAwaitAnswer(screen, start);
    await open('OpenCode 2: on since');
    assert.deepEqual([flow.getStatus().runs, flow.getStatus().job, flow.findServerPid()], [2, null, pid]);
    const doctor = await general.sendAndAwaitReply('/doctor', 'OpenCode');
    await flow.waitFor('the line of OpenCode', () => doctor.text.includes(pinnedOpenCodeV2Version));
    assert.match(doctor.text, /plugin/);
  });

  it('speaks the language of General', async () => {
    await general.sendAndAwaitReply('/language ru', 'Язык для этого чата');
    await open('OpenCode 2: включ');
  });
});
