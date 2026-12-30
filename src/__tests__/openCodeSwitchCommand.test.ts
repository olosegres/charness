/**
 * @description `/opencode2` (`connectors/telegram/commands/openCodeSwitch.ts`) over the real switch (`openCodeSwitchWorld.ts`) and a real
 * telegraf instance: what a command and a tap do, and that whatever is tapped, by whomever and however often, there is one switch or none.
 * What each state says: `openCodeSwitchScreenPlan.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import type { OpenCodeAccountTitle } from '../agentLogin/agentLogin';
import { createOpenCodeSwitchScreen } from '../connectors/telegram/commands/openCodeSwitch';
import { getTelegramChatId, makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { OpenCodeSwitch } from '../opencodeSwitch/openCodeSwitch';
import { openCodeSwitchCallbacks } from '../utils/openCodeSwitchScreenPlan';
import { createCommandHarness, harnessGroup, type CommandHarness } from './commandModuleHarness';
import { createWorld, type Fault, type PortName, type World } from './openCodeSwitchWorld';

const shop = makeTelegramKey(harnessGroup.id, 11);
const moved = 'The switch to OpenCode 2 is shown in another message now.';
const { start, startAnyway, dismiss, cancel, retry } = openCodeSwitchCallbacks;

let harness: CommandHarness;
let world: World;
let bot: OpenCodeSwitch;
let notSignedIn: OpenCodeAccountTitle[];
/** The server of the accounts is silent: a read of them never ends. */
let areAccountsSilent: boolean;
let accountReadCount: number;

/** The bot's process up to where its start is still at work on OpenCode 2. */
async function beginStart(fault?: Fault): Promise<{ finished: Promise<void> }> {
  bot = await world.start(fault);
  const screen = createOpenCodeSwitchScreen({
    ...harness.core,
    getOpenCodeSwitch: () => bot,
    getGeneralKey: (chatId) => ({ ...harness.generalKey, space: chatId.toString() }),
    readAccounts: async () => {
      accountReadCount += 1;
      if (areAccountsSilent) await new Promise<never>(() => {});
      return {
        signInAgain: [{ name: 'Work', providerName: 'OpenAI' }],
        notSignedIn,
        getKeyTitle: ({ account, provider }) => ({ name: account ?? 'Main', providerName: provider }),
      };
    },
    accountsLimitMs: 5,
    getTopicName: (key) => (key === shop ? 'Shop' : key.thread),
    getAccountName: (account) => account,
    checkIsDownloadNeeded: () => !world.isBinaryHere.value,
    formatTime: () => '4 Jan 14:05',
    sleep: async () => {},
  });
  screen.registerOpenCodeSwitchCommands();
  screen.registerOpenCodeSwitchCallbacks();
  world.redraw.value = screen.redraw;
  const finished = bot.finish();
  await world.settle();
  return { finished };
}

async function startBot(fault?: Fault): Promise<void> {
  const { finished } = await beginStart(fault);
  await finished;
  await world.settle();
}

/** `port` does nothing until the returned function is called. */
function hold(port: PortName): () => Promise<void> {
  let release = (): void => {};
  world.gates.set(port, new Promise((resolve) => { release = resolve; }));
  return async () => {
    release();
    world.gates.delete(port);
    await world.settle(100);
  };
}

/** The bot after its move, with the message it was asked for in. */
async function switchOver(): Promise<number> {
  await startBot();
  const message = await open();
  await tap(message, start);
  await world.settle();
  assert.ok(world.isGone(), 'it went through');
  return message;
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

/** The limit on the read of the accounts runs on the real clock. */
async function waitForText(messageId: number, expected: RegExp): Promise<void> {
  for (let look = 0; look < 200 && !expected.test(read(messageId).text); look += 1) await wait(5);
  assert.match(read(messageId).text, expected);
}

const countSwitches = (): number => world.calls.filter((port) => port === 'installBinary').length;

beforeEach(async () => {
  harness = await createCommandHarness();
  world = createWorld();
  notSignedIn = [];
  areAccountsSilent = false;
  accountReadCount = 0;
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
    assert.match(read(message).text, /After the switch, sign in again to:\n• «Work» \(OpenAI\)/);
    await tap(message, start);
    await world.settle();
    assert.match(read(message).text, /^Switching to OpenCode 2…\n✓ OpenCode 2 is downloaded\n✓ OpenCode 2 starts on this machine\n⏳ waiting until the agents finish: «Shop»$/);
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

describe('OpenCode 2 is on the disk already', () => {
  it('neither the offer nor the steps speak of a download', async () => {
    await startBot({ port: 'startTrialServer', kind: 'fail' });
    const message = await open();
    assert.match(read(message).text, /135 MB/);
    await tap(message, start);
    await world.settle();
    assert.match(read(message).text, /^OpenCode 2 was not switched on: /);
    assert.doesNotMatch(read(message).text, /135 MB|download/i, 'it was downloaded by the first try');

    world.mend();
    world.busy.value = { topics: [shop] };
    harness.edits.length = 0;
    await tap(message, start);
    await world.settle();
    assert.match(read(message).text, /waiting until the agents finish/);
    for (const { text } of harness.edits) assert.doesNotMatch(text, /download/i);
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

describe('after the restart', () => {
  const settingUp = /⏳ Getting the accounts and topics ready…$/;
  const workKey = { account: 'work', provider: 'openai' };

  it('the message says at once that OpenCode 2 is being set up, not that the bot restarts', async () => {
    world.saved.formerKeys = [workKey];
    const message = await switchOver();
    const release = hold('bringServerUp');
    await beginStart();
    assert.match(read(message).text, settingUp);
    await release();
    assert.match(read(message).text, /^OpenCode 2: on since .*\nVersion [^\n]+$/);
  });

  it('asked for again while it is set up: the older message says where to look', async () => {
    world.saved.formerKeys = [workKey];
    const older = await switchOver();
    const release = hold('bringServerUp');
    await beginStart();
    const newer = await open();
    await world.settle();
    assert.match(read(newer).text, settingUp);
    assert.deepEqual(read(older), { text: moved, buttons: [] });
    await release();
    assert.doesNotMatch(read(newer).text, settingUp);
  });

  it('the accounts are not waited for while it is set up: neither the message nor the command stands still', async () => {
    world.saved.formerKeys = [workKey];
    const older = await switchOver();
    const release = hold('bringServerUp');
    areAccountsSilent = true;
    accountReadCount = 0;
    await beginStart();
    assert.match(read(older).text, settingUp);
    const newer = await open();
    await world.settle();
    assert.match(read(newer).text, settingUp);
    assert.deepEqual(read(older), { text: moved, buttons: [] });
    assert.equal(accountReadCount, 0, 'the screen does not name them yet');
    areAccountsSilent = false;
    await release();
  });

  it('a server that never tells the accounts: the message and the command answer without them', async () => {
    const message = await switchOver();
    areAccountsSilent = true;
    notSignedIn = [{ name: 'Work', providerName: 'OpenAI' }];
    await startBot();
    await waitForText(message, /^OpenCode 2: on since .*\nVersion [^\n]+$/);
    assert.match(read(await open()).text, /^OpenCode 2: on since .*\nVersion [^\n]+$/);
  });

  it('«Try again» on two messages: one shows it to its end, the other says so', async () => {
    world.saved.formerKeys = [workKey];
    await switchOver();
    world.downAccounts.add('work');
    await startBot();
    const [first, second] = [await open(), await open()];
    const release = hold('bringServerUp');
    await tap(first, retry);
    await world.settle();
    assert.match(read(first).text, settingUp);
    assert.deepEqual(read(second), { text: moved, buttons: [] });
    await tap(second, retry);
    await world.settle();
    assert.match(read(second).text, settingUp);
    assert.deepEqual(read(first), { text: moved, buttons: [] });
    world.downAccounts.clear();
    await release();
    assert.match(read(second).text, /^OpenCode 2: on since .*\nVersion [^\n]+$/);
    assert.equal(read(first).text, moved);
  });

  it('an account signed in is no longer named, whether it had a key or not', async () => {
    const message = await switchOver();
    notSignedIn = [{ name: 'Work', providerName: 'OpenAI' }];
    await startBot();
    const asked = await open();
    for (const shown of [message, asked]) assert.match(read(shown).text, /Not signed in: «Work» \(OpenAI\)/);
    notSignedIn = [];
    bot.noteSignedIn(workKey);
    await world.settle();
    assert.doesNotMatch(read(asked).text, /Not signed in/);
  });
});

describe('a message that cannot be drawn', () => {
  it('deleted by hand: how it ended is told in a new one, once', async () => {
    await startBot();
    const message = await open();
    await tap(message, start);
    await world.settle();
    harness.goneMessageIds.add(message);
    notSignedIn = [{ name: 'Work', providerName: 'OpenAI' }];
    await startBot();
    assert.equal(harness.replies.length, 2);
    const posted = harness.replies[1].messageId ?? 0;
    assert.match(read(posted).text, /^OpenCode 2: on since .*Not signed in/s);
    assert.equal(world.saved.screen?.message.messageId, posted, 'it is the one that is followed now');

    harness.goneMessageIds.add(posted);
    bot.noteSignedIn({ account: 'work', provider: 'openai' });
    await world.settle();
    assert.equal(harness.replies.length, 2, 'nobody has asked about a sign-in');
    harness.goneMessageIds.add(await open());
    bot.noteSignedIn({ account: 'work', provider: 'openai' });
    await world.settle();
    assert.equal(harness.replies.length, 3, 'nor after a look at the screen');
  });

  it('deleted once its end was seen: no start posts it again, however long something stays open', async () => {
    world.saved.formerKeys = [{ account: 'work', provider: 'openai' }];
    world.downAccounts.add('work');
    const message = await switchOver();
    await startBot();
    assert.match(read(message).text, /The API key could not be brought over/);
    harness.goneMessageIds.add(message);
    for (let count = 0; count < 3; count += 1) await startBot();
    assert.ok(world.saved.file !== null, 'the key is still to be stored');
    assert.equal(harness.replies.length, 1);
  });

  it('deleted before its end: one new message tells it, and that one deleted too is not posted again', async () => {
    world.saved.formerKeys = [{ account: 'work', provider: 'openai' }];
    world.downAccounts.add('work');
    harness.goneMessageIds.add(await switchOver());
    await startBot();
    assert.equal(harness.replies.length, 2);
    harness.goneMessageIds.add(harness.replies[1].messageId ?? 0);
    for (let count = 0; count < 3; count += 1) await startBot();
    assert.equal(harness.replies.length, 2);

    const asked = await open();
    harness.goneMessageIds.add(asked);
    await startBot();
    assert.equal(harness.replies.length, 3, 'nor one the person had asked for');
  });

  it('deleted during «Try again»: the new end is told, though the one before was seen', async () => {
    world.saved.formerKeys = [{ account: 'work', provider: 'openai' }];
    world.downAccounts.add('work');
    const message = await switchOver();
    await startBot();
    const release = hold('bringServerUp');
    await tap(message, retry);
    await world.settle();
    harness.goneMessageIds.add(message);
    // Killed there: the next start has to know that nobody has seen how it ended.
    await beginStart();
    assert.equal(harness.replies.length, 2);
    await release();
  });

  it('deleted while agents are waited for: a new one goes on, with the way to cancel', async () => {
    await startBot();
    world.busy.value = { topics: [shop] };
    const message = await open();
    await tap(message, start);
    await world.settle();
    harness.goneMessageIds.add(message);
    world.busy.value = { topics: [] };
    await world.settle();
    assert.equal(harness.replies.length, 2);
    const posted = harness.replies[1].messageId ?? 0;
    assert.deepEqual(read(posted).buttons, [cancel]);
    await tap(posted, cancel);
    await world.settle();
    assert.match(read(posted).text, /is cancelled/);
  });

  it('an end that Telegram did not take is drawn once more', async () => {
    await startBot();
    world.busy.value = { topics: [shop] };
    const message = await open();
    await tap(message, start);
    await world.settle();
    // «Cancelling…», which the end replaces anyway, and the end.
    harness.failingEdits = 2;
    await tap(message, cancel);
    await world.settle();
    assert.match(read(message).text, /is cancelled/);
    assert.deepEqual(read(message).buttons, [start]);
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

  it('other servers died meanwhile: «Switch anyway» asks again, and names them all', async () => {
    await startBot();
    world.deadAccounts.push('work');
    const older = await open();
    await tap(older, start);
    await world.settle();
    world.deadAccounts.push('second', null);
    const newer = await open();
    await tap(newer, start);
    await world.settle();
    assert.match(read(newer).text, /«work», «second»/);

    await tap(older, startAnyway);
    await world.settle();
    assert.equal(countSwitches(), 0, 'this message has named one of three');
    assert.match(read(older).text, /«work», «second»/);
    await tap(older, startAnyway);
    await world.settle();
    assert.ok(world.isGone(), 'now it has named them all');
  });

  it('conversations could not be read: «Switch anyway» agrees to the topics it has named', async () => {
    await startBot();
    const blog = makeTelegramKey(harnessGroup.id, 12);
    world.unread.push({ key: shop, account: null });
    const message = await open();
    await tap(message, start);
    await world.settle();
    assert.match(read(message).text, /^The last conversation could not be read in «Shop», /);
    assert.deepEqual(read(message).buttons, [startAnyway, dismiss]);
    world.unread.push({ key: blog, account: null });
    await tap(message, startAnyway);
    await world.settle();
    assert.equal(world.isGone(), false, 'the second one was not named yet');
    assert.match(read(message).text, /^The last conversation could not be read in «Shop», «12»,/);
    await tap(message, startAnyway);
    await world.settle();
    assert.ok(world.isGone(), 'now both are');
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

  it('ACTIVE.json is damaged: two taps restart the bot once, and it is seen that it restarts', async () => {
    await startBot();
    const message = await open();
    await tap(message, start);
    await world.settle();
    world.saved.active = 'unreadable';
    await startBot();
    assert.match(read(message).text, /^OpenCode is not ready: /, 'not «restarting the bot» for good');
    world.isWorkerReplaced.value = false;
    const release = hold('restart');
    await tap(message, retry);
    await world.settle();
    assert.deepEqual(read(message), { text: 'Switching to OpenCode 2…\n⏳ restarting the bot', buttons: [] });
    await tap(message, retry);
    await world.settle();
    await release();
    assert.equal(world.calls.filter((port) => port === 'restart').length, 1);
    assert.match(read(message).text, /^OpenCode is not ready: the bot did not restart\./);
    assert.deepEqual(read(message).buttons, [retry]);
  });
});
