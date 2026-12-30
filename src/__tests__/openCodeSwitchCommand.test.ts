/**
 * @description `/opencode2` (`connectors/telegram/commands/openCodeSwitch.ts`) over the real switch (`openCodeSwitchWorld.ts`) and a real
 * telegraf instance: what a command and a tap do, and that whatever is tapped, by whomever and however often, there is one switch or none.
 * What each state says: `openCodeSwitchScreenPlan.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenCodeSwitchScreen } from '../connectors/telegram/commands/openCodeSwitch';
import { getTelegramChatId, makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { OpenCodeSwitch } from '../opencodeSwitch/openCodeSwitch';
import { openCodeSwitchCallbacks } from '../utils/openCodeSwitchScreenPlan';
import { createCommandHarness, harnessGroup, type CommandHarness } from './commandModuleHarness';
import { createWorld, type Fault, type World } from './openCodeSwitchWorld';

const shop = makeTelegramKey(harnessGroup.id, 11);
const moved = 'The switch to OpenCode 2 is shown in another message now.';
const { start, startAnyway, dismiss, cancel, retry } = openCodeSwitchCallbacks;

let harness: CommandHarness;
let world: World;
let bot: OpenCodeSwitch;

async function startBot(fault?: Fault): Promise<void> {
  bot = await world.start(fault);
  const screen = createOpenCodeSwitchScreen({
    ...harness.core,
    getOpenCodeSwitch: () => bot,
    getGeneralKey: (chatId) => ({ ...harness.generalKey, space: chatId.toString() }),
    readAccounts: async () => ({
      signInAgain: [{ name: 'Work', providerName: 'OpenAI' }],
      notSignedIn: [],
      getKeyTitle: ({ account, provider }) => ({ name: account ?? 'Main', providerName: provider }),
    }),
    getTopicName: (key) => (key === shop ? 'Shop' : key.thread),
    getAccountName: (account) => account,
    formatTime: () => '4 Jan 14:05',
  });
  screen.registerOpenCodeSwitchCommands();
  screen.registerOpenCodeSwitchCallbacks();
  world.redraw.value = screen.redraw;
  await bot.finish();
  await world.settle();
}

/** The operator's `/opencode2` in General; the id of the message it is answered with. */
async function open(): Promise<number> {
  await harness.asGeneral(() => harness.runCommand('opencode2'));
  const { messageId } = harness.replies.at(-1) ?? {};
  assert.ok(typeof messageId === 'number');
  return messageId;
}

const tap = (messageId: number, data: string): Promise<void> => harness.asGeneral(() => harness.tapButton(messageId, data));

/** What stands in a message now. */
function read(messageId: number): { text: string; buttons: string[] } {
  const shown = [...harness.replies, ...harness.edits].filter((message) => message.messageId === messageId).at(-1);
  assert.ok(shown, `message ${messageId} was never drawn`);
  return { text: shown.text, buttons: harness.getKeyboardData(shown).flat() };
}

const countSwitches = (): number => world.calls.filter((port) => port === 'installBinary').length;

beforeEach(async () => {
  harness = await createCommandHarness();
  world = createWorld();
});

afterEach(async () => {
  bot.stop();
  await harness.stop();
});

describe('who may', () => {
  it('outside General the command only says where it works', async () => {
    await startBot();
    await harness.runCommand('opencode2');
    assert.equal(harness.replies.at(-1)?.text, 'ℹ️ Only in General.');
  });

  it('a button tapped by nobody in charge, or in another topic, begins nothing', async () => {
    await startBot();
    const message = await open();
    await harness.tapButton(message, start);
    harness.isAuthorised = false;
    await tap(message, start);
    await world.settle();
    assert.equal(countSwitches(), 0);
    assert.deepEqual(harness.edits, []);
    assert.deepEqual(harness.fakeTelegram.callbackAnswers, ['ℹ️ Only in General.', 'Access denied']);
  });
});

describe('the switch in one message', () => {
  it('the offer becomes the progress, up to the restart', async () => {
    await startBot();
    world.busy.value = { topics: [shop] };
    const message = await open();
    assert.match(read(message).text, /Sign in again afterwards:\n• «Work» \(OpenAI\)/);
    await tap(message, start);
    await world.settle();
    assert.match(read(message).text, /^Switching to OpenCode 2…\n✓ downloaded\n✓ starts on this machine\n⏳ waiting until the agents finish: «Shop»$/);
    assert.deepEqual(read(message).buttons, [cancel]);
    world.busy.value = null;
    await world.settle();
    assert.ok(world.isGone(), 'the bot restarts');
    assert.match(read(message).text, /⏳ restarting the bot$/);
    assert.deepEqual(read(message).buttons, []);

    await startBot();
    assert.match(read(message).text, /^OpenCode 2: on since 4 Jan 14:05\n/);
    assert.equal(harness.replies.length, 1);
  });

  it('a tap is answered before the switch is over', async () => {
    await startBot();
    world.busy.value = { topics: [shop] };
    await tap(await open(), start);
    assert.equal(harness.fakeTelegram.callbackAnswers.length, 1);
    assert.ok(bot.checkIsUnderWay());
  });
});

describe('one switch or none', () => {
  it('a double tap begins one', async () => {
    await startBot();
    world.busy.value = { topics: [shop] };
    const message = await open();
    await Promise.all([tap(message, start), tap(message, start)]);
    await tap(message, start);
    await world.settle();
    assert.equal(countSwitches(), 1);
    assert.match(read(message).text, /waiting until the agents finish/);
  });

  it('a button from before the switch only draws its message anew', async () => {
    await startBot();
    const [older, message] = [await open(), await open()];
    await tap(message, start);
    await world.settle();
    await startBot();
    const { active } = world.saved;
    for (const data of [start, startAnyway, dismiss, cancel, retry]) {
      harness.edits.length = 0;
      await tap(older, data);
      await world.settle();
      assert.match(read(older).text, /^OpenCode 2: on since/, data);
    }
    assert.equal(countSwitches(), 0);
    assert.deepEqual(world.saved.active, active);
  });

  it('a cancel in time leaves the bot as it was', async () => {
    await startBot();
    world.busy.value = { topics: [shop] };
    const message = await open();
    await tap(message, start);
    await world.settle();
    await tap(message, cancel);
    await world.settle();
    assert.match(read(message).text, /^The switch to OpenCode 2 is cancelled\. Nothing changed\./);
    assert.deepEqual(read(message).buttons, [start]);
    assert.equal(world.saved.active, null);
  });

  it('a cancel at any moment ends in one of the two', async () => {
    const ends = new Set<string>();
    for (let wait = 0; wait < 40; wait += 1) {
      world = createWorld();
      await startBot();
      const message = await open();
      await tap(message, start);
      await world.settle(wait);
      await tap(message, cancel);
      await world.settle(100);
      if (world.isGone()) await startBot();
      const { text } = read(message);
      const isOn = world.saved.active !== null;
      assert.match(text, isOn ? /^OpenCode 2: on since/ : /^The switch to OpenCode 2 is cancelled/, `cancelled after ${wait} steps`);
      ends.add(isOn ? 'on' : 'cancelled');
      bot.stop();
    }
    assert.equal(ends.size, 2, 'both were reached');
  });
});

describe('where it is shown', () => {
  it('a new screen takes the progress over, and the older one says so', async () => {
    await startBot();
    world.busy.value = { topics: [shop] };
    const older = await open();
    await tap(older, start);
    await world.settle();
    const newer = await open();
    await world.settle();
    assert.deepEqual(read(older), { text: moved, buttons: [] });
    await tap(newer, cancel);
    await world.settle();
    assert.match(read(newer).text, /is cancelled/);
    assert.equal(read(older).text, moved);
  });

  it('after a restart too', async () => {
    await startBot();
    world.busy.value = { topics: [shop] };
    const older = await open();
    await tap(older, start);
    await world.settle();
    const newer = await open();
    world.busy.value = null;
    await world.settle();
    assert.ok(world.isGone());
    await startBot();
    assert.match(read(newer).text, /^OpenCode 2: on since/);
    assert.equal(world.saved.screen?.message.chatId, getTelegramChatId(harness.generalKey));
  });
});

describe('what went wrong', () => {
  it('a failed step says why, and the same button tries again', async () => {
    await startBot({ port: 'startTrialServer', kind: 'fail' });
    const message = await open();
    await tap(message, start);
    await world.settle();
    assert.match(read(message).text, /^OpenCode 2 was not switched on: OpenCode 2 does not start on this machine/);
    assert.match(read(message).text, /no way back/);
    world.mend();
    await tap(message, start);
    await world.settle();
    assert.ok(world.isGone(), 'it went through');
  });

  it('killed in the middle: the message does not go on saying it is under way', async () => {
    await startBot({ port: 'collectConversations', kind: 'killBefore' });
    const message = await open();
    await tap(message, start);
    await world.settle();
    assert.ok(world.isGone());
    await startBot();
    assert.match(read(message).text, /^OpenCode 2 was not switched on: the bot was stopped in the middle\. Nothing changed\./);
    assert.deepEqual(read(message).buttons, [start]);
  });

  it('OpenCode 1 does not start: without summaries only once the person said so', async () => {
    await startBot();
    world.deadAccounts.push('work');
    const message = await open();
    await tap(message, startAnyway);
    await world.settle();
    assert.equal(countSwitches(), 0, 'nobody was asked yet');
    assert.deepEqual(read(message).buttons, [startAnyway, dismiss]);

    await tap(message, dismiss);
    await world.settle();
    assert.match(read(message).text, /^OpenCode 2: off\n/);
    assert.deepEqual(read(message).buttons, [start]);

    const next = await open();
    await tap(next, startAnyway);
    await world.settle();
    assert.equal(countSwitches(), 1);
  });

  it('not ready after the restart: «Try again» does the rest', async () => {
    await startBot();
    const message = await open();
    await tap(message, start);
    await world.settle();
    await startBot({ port: 'carryConversations', kind: 'fail', error: Object.assign(new Error('full'), { code: 'ENOSPC' }) });
    assert.match(read(message).text, /^OpenCode 2 is on, but not ready: no space left on the disk\./);
    assert.deepEqual(read(message).buttons, [retry]);
    world.mend();
    await tap(message, retry);
    await world.settle();
    assert.match(read(message).text, /^OpenCode 2: on since/);
    assert.equal(world.saved.carried.length, 1);
  });

  it('ACTIVE.json is damaged right after the commit: «Try again» writes it anew and restarts', async () => {
    await startBot();
    const message = await open();
    await tap(message, start);
    await world.settle();
    world.saved.active = 'unreadable';
    await startBot();
    const shown = await open();
    assert.deepEqual(read(shown).buttons, [retry]);
    await tap(shown, retry);
    await world.settle();
    assert.ok(world.isGone());
    await startBot();
    assert.match(read(shown).text, /^OpenCode 2: on since/);
  });
});
