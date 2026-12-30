/** The switch to OpenCode 2 as a whole, on a bot that can be killed at every effect. End to end: `openCodeSwitchE2e.test.ts`. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OpenCodeInstallError } from '../opencodeProvision/installBinary';
import { openCodeSwitchIdleLimitMs } from '../opencodeSwitch/switchTiming';
import type { OpenCodeSwitch } from '../opencodeSwitch/openCodeSwitch';
import type { OpenCodeSwitchStart } from '../opencodeSwitch/switchTypes';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { openCodeNotSwitching } from '../openCodeHold';
import { createWorld, getChosenVersion, type Fault, type PortName, type World } from './openCodeSwitchWorld';

const message = { chatId: -1001111111111, messageId: 7 };
const keys = [{ account: null, provider: 'openai' }, { account: 'work', provider: 'openai' }];
/** Begin the switch and see it to its end: a restart, a kill, or a failure. */
async function runJob(world: World, bot: OpenCodeSwitch, withoutSummaries?: OpenCodeSwitchStart['withoutSummaries']): Promise<void> {
  const job = bot.start({ message, withoutSummaries });
  assert.ok(job, 'the switch was begun');
  let isOver = false;
  void job.then(() => { isOver = true; });
  for (let round = 0; round < 50 && !isOver && !world.isGone(); round += 1) await world.settle(5);
  assert.ok(isOver || world.isGone(), 'the job has an end');
}

async function finishStart(world: World, bot: OpenCodeSwitch): Promise<void> {
  void bot.finish();
  await world.settle(80);
}

/** Everything the switch is about has happened, once. */
function assertSwitched({ saved, views }: World): void {
  assert.equal(getChosenVersion(saved), 2);
  assert.ok(saved.record);
  assert.deepEqual(saved.active, { switchId: saved.record.id, signInFirst: saved.record.signInFirst });
  assert.deepEqual(saved.record.signInFirst, ['openai']);
  assert.equal(saved.file, null, 'nothing is left to do');
  assert.equal(saved.carried.length, 1, 'the topics were taken over once');
  assert.deepEqual(saved.carriedAccounts, ['work']);
  assert.deepEqual([...new Set(saved.servers.map(({ version }) => version))], [2], 'no OpenCode 1 server left');
  assert.deepEqual(saved.storedKeys, keys);
  assert.deepEqual(views.at(-1)?.view ?? openCodeNotSwitching, openCodeNotSwitching);
}

/** Nothing has happened: OpenCode 1, its conversations and servers as before, and no trace of the other. */
function assertUnchanged({ saved }: World): void {
  assert.equal(getChosenVersion(saved), 1);
  assert.deepEqual([saved.active, saved.file, saved.record, saved.carried], [null, null, null, []]);
  assert.deepEqual(saved.collected, [], "people's words read for it are gone");
  assert.deepEqual([...new Set(saved.servers.map(({ version }) => version))], [1]);
}

describe('the switch', () => {
  it('goes through on one restart', async () => {
    const world = createWorld({ formerKeys: keys });
    await runJob(world, await world.start());
    assert.ok(world.isGone(), 'the bot restarts');
    const bot = await world.start();
    await finishStart(world, bot);
    assertSwitched(world);
    assert.equal(world.saved.screen?.status.runs, 2);
    assert.equal(world.saved.screen?.status.setup.isRunning, false);
    assert.equal(world.saved.screen?.status.lastFailure, null);
  });

  it('holds the topics from the tick that finds the bot idle until they are taken over', async () => {
    const world = createWorld({ formerKeys: keys });
    const bot = await world.start();
    world.busy.value = { topics: [makeTelegramKey(message.chatId, 3)] };
    void bot.start({ message });
    await world.settle();
    assert.equal(bot.getStatus().job?.step, 'idle');
    assert.deepEqual(bot.getStatus().job?.busy, world.busy.value);
    assert.equal(world.views.length, 0, 'nobody is held while agents still work');
    world.busy.value = null;
    await world.settle();
    assert.equal(world.views.at(0)?.view.isSwitching, true);
    assert.ok(world.views.length > 0 && world.views.every(({ view }) => view.isSwitching), 'no gap up to the restart');
    await world.start();
    assert.ok(!(world.views.at(-1)?.view.isSwitching ?? false), 'they are let go once they are taken over');
    assert.ok(world.views.every(({ isAtStart }) => isAtStart));
  });

  // Every effect of the job and of the start after it: the two lists below must name all of them, or a new one is not covered.
  const beforeCommit: PortName[] = ['listProblems', 'listDeadAccounts', 'listSignInFirst', 'installBinary', 'startTrialServer', 'collectConversations', 'listKeysToCarry', 'listFormerServers'];
  const afterCommit: PortName[] = ['readFile', 'carryAccounts', 'carryConversations', 'bringServerUp', 'storeKey', 'onKeyStored', 'stopLeftoverServers', 'writeFile', 'deleteFile'];

  it('the kills below cover every effect', async () => {
    const world = createWorld({ formerKeys: keys });
    await runJob(world, await world.start());
    const jobCalls = new Set(world.calls);
    await finishStart(world, await world.start());
    const startCalls = new Set(world.calls);
    assert.deepEqual([...jobCalls].filter((port) => ![...beforeCommit, 'readFile', 'writeFile', 'activate', 'restart'].includes(port)), []);
    assert.deepEqual([...startCalls].filter((port) => !afterCommit.includes(port)), []);
  });

  for (const port of beforeCommit) {
    for (const kind of ['killBefore', 'killAfter'] as const) {
      it(`a ${kind} of ${port} changes nothing, and a new try works`, async () => {
        const world = createWorld({ formerKeys: keys });
        await runJob(world, await world.start({ port, kind }));
        assert.ok(world.isGone());
        const wasFileWritten = world.saved.file !== null;
        const bot = await world.start();
        await finishStart(world, bot);
        assertUnchanged(world);
        if (wasFileWritten) {
          assert.deepEqual(world.saved.screen?.message, message);
          assert.deepEqual(world.saved.screen?.status.lastFailure, { kind: 'interrupted' });
        }
        await runJob(world, bot);
        await finishStart(world, await world.start());
        assertSwitched(world);
      });
    }

    it(`a failure of ${port} changes nothing, and a new try works`, async () => {
      const world = createWorld({ formerKeys: keys });
      const bot = await world.start({ port, kind: 'fail' });
      await runJob(world, bot);
      assertUnchanged(world);
      assert.equal(bot.getStatus().job, null);
      assert.ok(bot.getStatus().lastFailure);
      assert.ok(!(world.views.at(-1)?.view.isSwitching ?? false), 'the topics are let go');
      world.mend();
      await runJob(world, bot);
      assert.equal(world.isGone(), true);
      await finishStart(world, await world.start());
      assertSwitched(world);
    });
  }

  it('a kill between the two files of the commit changes nothing', async () => {
    const world = createWorld({ formerKeys: keys });
    await runJob(world, await world.start({ port: 'activate', kind: 'killBefore' }));
    await finishStart(world, await world.start());
    assertUnchanged(world);
  });

  it('a kill right after the commit is a restart like any other', async () => {
    const world = createWorld({ formerKeys: keys });
    await runJob(world, await world.start({ port: 'activate', kind: 'killAfter' }));
    await finishStart(world, await world.start());
    assertSwitched(world);
  });

  for (const port of afterCommit) {
    for (const kind of ['killBefore', 'killAfter'] as const) {
      it(`after the restart, a ${kind} of ${port}: the next start does the rest, once`, async () => {
        const world = createWorld({ formerKeys: keys });
        await runJob(world, await world.start());
        await finishStart(world, await world.start({ port, kind }));
        assert.ok(world.isGone(), 'the fault was met');
        await finishStart(world, await world.start());
        assertSwitched(world);
      });
    }
  }

  it('a hot worker that is not replaced: everything as before, in a bot that goes on', async () => {
    const world = createWorld({ formerKeys: keys });
    const bot = await world.start();
    world.isWorkerReplaced.value = false;
    await runJob(world, bot);
    assertUnchanged(world);
    assert.deepEqual(bot.getStatus().lastFailure, { kind: 'restart' });
    assert.equal(world.views.at(-1)?.view.isSwitching, false);
  });

  it('a switch that can be neither finished nor undone holds the topics: the next start runs OpenCode 2', async () => {
    const world = createWorld({ formerKeys: keys });
    const bot = await world.start({ port: 'undoActivation', kind: 'fail' });
    world.isWorkerReplaced.value = false;
    await runJob(world, bot);
    assert.ok(bot.getStatus().setup.failure);
    assert.equal(bot.getStatus().setup.isRestartNeeded, true);
    assert.equal(await bot.retry(), false);
    assert.equal(bot.start({ message }), null);
    await finishStart(world, await world.start());
    assertSwitched(world);
  });

  it('Cancel at any step up to the commit changes nothing; past it there is none', async () => {
    for (const step of ['checks', 'binary', 'trial', 'idle', 'collect'] as const) {
      const world = createWorld({ formerKeys: keys });
      const bot = await world.start();
      world.busy.value = step === 'idle' ? { topics: [] } : null;
      const job = bot.start({ message });
      for (let round = 0; round < 50 && bot.getStatus().job?.step !== step; round += 1) await world.settle(1);
      assert.equal(bot.getStatus().job?.step, step);
      assert.equal(bot.cancel(), true);
      assert.equal(bot.cancel(), false, 'a second tap changes nothing');
      assert.equal(bot.getStatus().job?.isCancelling, true);
      await job;
      assertUnchanged(world);
      assert.deepEqual(bot.getStatus().lastFailure, { kind: 'cancelled' });
    }
    const world = createWorld({ formerKeys: keys });
    const bot = await world.start();
    world.isWorkerReplaced.value = false;
    void bot.start({ message });
    for (let round = 0; round < 50 && bot.getStatus().job?.step !== 'restart'; round += 1) await world.settle(1);
    assert.equal(bot.getStatus().job?.isCancellable, false);
    assert.equal(bot.cancel(), false);
  });
});

describe('the job', () => {
  it('waits two hours for the agents, then gives up and names the busy topics', async () => {
    const world = createWorld();
    const bot = await world.start();
    world.busy.value = { topics: [makeTelegramKey(message.chatId, 3)] };
    const begunAt = world.now.value;
    await bot.start({ message });
    assert.deepEqual(bot.getStatus().lastFailure, { kind: 'busy', busy: world.busy.value });
    assert.ok(world.now.value - begunAt >= openCodeSwitchIdleLimitMs);
    assertUnchanged(world);
  });

  it('names what went wrong', async () => {
    const noSpace = Object.assign(new Error('no space'), { code: 'ENOSPC' });
    const cases: Array<[Fault, object]> = [
      [{ port: 'installBinary', kind: 'fail', error: new OpenCodeInstallError('checksum', 'x') }, { kind: 'binary', cause: 'checksum' }],
      [{ port: 'startTrialServer', kind: 'fail' }, { kind: 'trial' }],
      [{ port: 'startTrialServer', kind: 'fail', error: new Error('did not start', { cause: noSpace }) }, { kind: 'noSpace' }],
      [{ port: 'activate', kind: 'fail', error: noSpace }, { kind: 'noSpace' }],
      [{ port: 'activate', kind: 'failAfter' }, { kind: 'unexpected' }],
      [{ port: 'collectConversations', kind: 'fail' }, { kind: 'unexpected' }],
      [{ port: 'collectConversations', kind: 'fail', error: noSpace }, { kind: 'noSpace' }],
    ];
    for (const [fault, failure] of cases) {
      const world = createWorld();
      const bot = await world.start(fault);
      await bot.start({ message });
      assert.deepEqual(bot.getStatus().lastFailure, failure);
      assertUnchanged(world);
    }
  });

  it('is refused with every reason, and nothing is written', async () => {
    const world = createWorld();
    world.problems = [{ kind: 'update' }, { kind: 'noBuild' }];
    const bot = await world.start();
    await bot.start({ message });
    assert.deepEqual(bot.getStatus().lastFailure, { kind: 'refused', problems: world.problems });
    assert.ok(!world.calls.includes('writeFile'));
    assert.deepEqual(await bot.listProblems(), world.problems);
  });

  it('with OpenCode 1 dead it asks, and goes on without summaries when told to', async () => {
    const world = createWorld();
    world.deadAccounts = [null];
    const bot = await world.start();
    const failure = { kind: 'withoutSummaries', accounts: [null], topics: [] };
    await runJob(world, bot);
    assert.deepEqual(bot.getStatus().lastFailure, failure);
    await runJob(world, bot, { accounts: ['work'], topics: [] });
    assert.deepEqual(bot.getStatus().lastFailure, failure, 'agreed to another account');
    await runJob(world, bot, { accounts: [null], topics: [] });
    assert.ok(world.isGone());
  });

  it('with conversations that could not be read it ends before the commit and names their topics, and goes on when told to', async () => {
    const [shop, blog] = [3, 4].map((threadId) => makeTelegramKey(message.chatId, threadId));
    const world = createWorld({ formerKeys: keys });
    const bot = await world.start();
    world.unread = [{ key: shop, account: null }];
    await runJob(world, bot);
    assert.deepEqual(bot.getStatus().lastFailure, { kind: 'withoutSummaries', accounts: [], topics: [shop] });
    assertUnchanged(world);
    assert.equal(world.views.at(-1)?.view.isSwitching, false, 'the topics are let go');

    world.unread.push({ key: blog, account: 'work' });
    await runJob(world, bot, { accounts: [], topics: [shop] });
    assert.deepEqual(bot.getStatus().lastFailure, { kind: 'withoutSummaries', accounts: [], topics: [shop, blog] }, 'nobody agreed to the second one');
    assertUnchanged(world);

    await runJob(world, bot, { accounts: [], topics: [shop, blog] });
    await finishStart(world, await world.start());
    assertSwitched(world);
  });

  it('what was agreed to for a dead account covers its topics, and is asked together with what is new', async () => {
    const [shop, blog] = [3, 4].map((threadId) => makeTelegramKey(message.chatId, threadId));
    const world = createWorld({ formerKeys: keys });
    world.deadAccounts = ['work'];
    world.unread = [{ key: shop, account: 'work' }, { key: blog, account: null }];
    const bot = await world.start();
    await runJob(world, bot, { accounts: ['work'], topics: [] });
    const failure = { kind: 'withoutSummaries', accounts: ['work'], topics: [blog] };
    assert.deepEqual(bot.getStatus().lastFailure, failure);
    world.deadAccounts = ['work', null];
    await runJob(world, bot, { accounts: ['work'], topics: [blog] });
    assert.deepEqual(bot.getStatus().lastFailure, { ...failure, accounts: ['work', null] });
    await runJob(world, bot, { accounts: ['work', null], topics: [blog] });
    assert.ok(world.isGone());
  });

  it('a cancel while the conversations are read is a cancel, whatever could not be read', async () => {
    const world = createWorld();
    world.unread = [{ key: makeTelegramKey(message.chatId, 3), account: null }];
    const bot = await world.start();
    const job = bot.start({ message });
    for (let round = 0; round < 50 && bot.getStatus().job?.step !== 'collect'; round += 1) await world.settle(1);
    assert.equal(bot.cancel(), true);
    await job;
    assert.deepEqual(bot.getStatus().lastFailure, { kind: 'cancelled' });
  });

  it('a stop of the bot while it waits for the agents: no further step begins, and the next start takes it back', async () => {
    const world = createWorld({ formerKeys: keys });
    const bot = await world.start();
    world.busy.value = { topics: [makeTelegramKey(message.chatId, 3)] };
    void bot.start({ message });
    await world.settle();
    assert.equal(bot.getStatus().job?.step, 'idle');
    bot.stop();
    world.busy.value = null;
    await world.settle(80);
    assert.deepEqual(world.calls.filter((port) => ['collectConversations', 'activate', 'restart', 'discardCollected'].includes(port)), []);
    assert.equal(bot.getStatus().job?.step, 'idle', 'it is not over either');
    world.isBinaryHere.value = true;
    const next = await world.start();
    await finishStart(world, next);
    assertUnchanged(world);
    assert.deepEqual(next.getStatus().lastFailure, { kind: 'interrupted' });
  });

  it('a stop of the bot after the commit, before the new worker is there: the topics stay held, and the next start goes on', async () => {
    const world = createWorld({ formerKeys: keys });
    const bot = await world.start();
    world.isWorkerReplaced.value = false;
    void bot.start({ message });
    for (let round = 0; round < 200 && !world.calls.includes('restart'); round += 1) await world.settle(1);
    assert.ok(world.calls.includes('restart'));
    bot.stop();
    await world.settle(80);
    assert.equal(world.views.at(-1)?.view.isSwitching, true, 'nothing kept goes to OpenCode 1 any more');
    assert.ok(!world.calls.includes('undoActivation'));
    await finishStart(world, await world.start());
    assertSwitched(world);
  });

  it('runs once: a second start does nothing, nor does one on OpenCode 2', async () => {
    const world = createWorld();
    const bot = await world.start();
    world.busy.value = { topics: [] };
    assert.ok(bot.start({ message }));
    assert.equal(bot.checkIsUnderWay(), true);
    assert.equal(bot.start({ message }), null);
    assert.equal(await bot.retry(), false);
    const switched = createWorld({ active: 'byHand' });
    assert.equal((await switched.start()).start({ message }), null);
  });

  it('begun while the start still removes what a killed one left, it waits for that', async () => {
    const world = createWorld({ formerKeys: keys });
    await runJob(world, await world.start({ port: 'collectConversations', kind: 'killAfter' }));
    const bot = await world.start();
    void bot.finish();
    await runJob(world, bot);
    await finishStart(world, await world.start());
    assertSwitched(world);
  });
});

describe('the start', () => {
  it('a bot that never switched: nothing is read but the file, nothing written, nobody held', async () => {
    const world = createWorld();
    const bot = await world.start();
    await finishStart(world, bot);
    assert.deepEqual(world.calls, ['readFile']);
    assert.deepEqual(world.views, []);
    assert.equal(bot.checkIsUnderWay(), false);
  });

  it('an ACTIVE.json of the older shape: as today', async () => {
    const world = createWorld({ active: 'byHand', servers: [] });
    await finishStart(world, await world.start());
    assert.deepEqual(world.calls, ['readFile']);
    assert.deepEqual(world.views, []);
    assert.equal(world.saved.record, null);
  });

  it('an ACTIVE.json that cannot be read holds every topic, and nothing else happens', async () => {
    const world = createWorld({ active: 'unreadable', file: 'unreadable' });
    const bot = await world.start();
    await finishStart(world, bot);
    assert.deepEqual(world.calls, ['readFile']);
    assert.equal(world.views.length, 1);
    assert.equal(world.views[0].isAtStart, true);
    assert.ok(world.views[0].view.failure);
    assert.equal(await bot.retry(), false);
    assert.deepEqual(await bot.listProblems(), [{ kind: 'activationUnreadable' }]);
    assert.equal(bot.getStatus().setup.isRestartNeeded, true);
  });

  it('damaged right after the commit, «Try again» writes it anew, and the restart does the rest', async () => {
    const world = createWorld({ formerKeys: keys });
    await runJob(world, await world.start());
    world.saved.active = 'unreadable';
    const failing = await world.start({ port: 'activate', kind: 'fail' });
    await finishStart(world, failing);
    assert.deepEqual([failing.getStatus().setup.isRestartNeeded, world.saved.carried], [false, []]);
    assert.equal(await failing.retry(), true);
    assert.ok(failing.getStatus().setup.failure, 'still said why');
    world.mend();
    void failing.retry();
    await world.settle();
    assert.ok(world.isGone(), 'the bot restarts');
    await finishStart(world, await world.start());
    assertSwitched(world);
  });

  it('a bot that cannot restart itself writes it anew all the same, and asks to be restarted by hand', async () => {
    const world = createWorld({ formerKeys: keys });
    await runJob(world, await world.start());
    world.saved.active = 'unreadable';
    world.problems = [{ kind: 'restart' }];
    const bot = await world.start();
    await finishStart(world, bot);
    void bot.retry();
    await world.settle();
    assert.ok(!world.calls.includes('restart'), 'it would end and not come back');
    assert.equal(bot.getStatus().setup.failure, 'restart the bot by hand');
    assert.equal(bot.getStatus().setup.isRestartNeeded, true, '«Try again» would do nothing');
    assert.equal(await bot.retry(), false);
    await finishStart(world, await world.start());
    assertSwitched(world);
  });

  it('lost or damaged once the topics are taken over, it is written anew, and OpenCode 2 runs all along', async () => {
    for (const active of [null, 'unreadable'] as const) {
      const world = createWorld({ formerKeys: keys });
      await runJob(world, await world.start());
      await finishStart(world, await world.start());
      world.saved.active = active;
      const bot = await world.start();
      await finishStart(world, bot);
      assertSwitched(world);
      assert.equal(bot.getStatus().runs, 2);
      assert.deepEqual(world.views, [], 'nobody is held');
      world.saved.active = active;
      await finishStart(world, await world.start({ port: 'mendActivation', kind: 'fail' }));
      assert.deepEqual(world.views, [], 'nor when it cannot be written');
    }
  });

  it('a switch.json that cannot be read goes, and the screen says that the switch was interrupted', async () => {
    const world = createWorld({ file: 'unreadable' });
    const bot = await world.start();
    await finishStart(world, bot);
    assert.equal(world.saved.file, null);
    assertUnchanged(world);
    assert.deepEqual(bot.getStatus().lastFailure, { kind: 'interrupted' });
  });

  it('switch.json lost right after the commit: accounts, topics and keys are taken over all the same', async () => {
    for (const file of [null, 'unreadable'] as const) {
      const world = createWorld({ active: { switchId: 'lost', signInFirst: ['openai'] }, file, formerKeys: keys });
      const bot = await world.start();
      await finishStart(world, bot);
      assertSwitched(world);
      assert.equal(bot.getStatus().lastFailure, null);
    }
  });

  it('taking over fails: everybody waits and is told why, and «Try again» goes on', async () => {
    for (const port of ['carryAccounts', 'carryConversations', 'writeFile'] as const) {
      const world = createWorld({ formerKeys: keys });
      await runJob(world, await world.start());
      const bot = await world.start({ port, kind: 'fail', error: Object.assign(new Error('/home/user/secret-folder'), { code: 'ENOSPC' }) });
      await finishStart(world, bot);
      const { failure } = bot.getStatus().setup;
      assert.ok(failure && !failure.includes('secret-folder'));
      assert.equal(world.views.at(-1)?.view.failure, failure);
      assert.ok(!world.calls.includes('storeKey') && !world.calls.includes('stopLeftoverServers'));
      world.mend();
      assert.equal(await bot.retry(), true);
      assert.equal(world.forgottenFailures.count, 1, 'a program file that could not be downloaded is asked for again');
      await world.settle();
      assertSwitched(world);
      assert.equal(bot.getStatus().setup.failure, null);
    }
  });

  it('a folder of accounts that cannot be read is named as such', async () => {
    const world = createWorld({ formerKeys: keys });
    await runJob(world, await world.start());
    const unreadable = (await world.start({ port: 'carryAccounts', kind: 'fail' })).getStatus().setup.failure;
    const unknown = (await world.start({ port: 'carryConversations', kind: 'fail' })).getStatus().setup.failure;
    assert.ok(unreadable && unknown);
    assert.notEqual(unreadable, unknown);
  });
});

describe('the keys', () => {
  async function startWithKeys(prepare: (world: World) => void): Promise<{ world: World; bot: OpenCodeSwitch }> {
    const world = createWorld({ formerKeys: keys });
    await runJob(world, await world.start());
    prepare(world);
    const bot = await world.start();
    return { world, bot };
  }

  it('the topics of a key wait for its first attempt, and are let go after it', async () => {
    const { world, bot } = await startWithKeys(() => {});
    assert.deepEqual(world.views.at(-1)?.view.untriedKeys, keys);
    await finishStart(world, bot);
    assert.deepEqual(world.views.at(-1)?.view.untriedKeys, []);
    assert.deepEqual(world.announcedKeys, keys, 'the topics that waited for the sign-in go on');
  });

  it('a silent server stops no other account; its key is stored as soon as it answers, ahead of its topics', async () => {
    const { world, bot } = await startWithKeys((prepared) => { prepared.downAccounts.add(null); });
    await finishStart(world, bot);
    assert.deepEqual(world.saved.storedKeys, [keys[1]]);
    assert.deepEqual(world.views.at(-1)?.view.untriedKeys, []);
    assert.deepEqual(bot.getStatus().setup.silentAccounts.map(({ account }) => account), [null]);
    assert.deepEqual(bot.getStatus().setup.openKeys, [keys[0]]);
    world.downAccounts.clear();
    assert.equal(bot.checkHasServerAnswered(null), false, 'the server answers, the key is not there yet');
    assert.equal(bot.checkHasServerAnswered('work'), true);
    await bot.bringServerUp(null);
    assert.equal(bot.checkHasServerAnswered(null), true);
    await world.settle();
    assert.deepEqual(world.saved.storedKeys, [keys[1], keys[0]]);
    assert.equal(world.saved.file, null);
    assert.deepEqual(bot.getStatus().setup.silentAccounts, []);
  });

  it('a server that something else brought up has its key too', async () => {
    const { world, bot } = await startWithKeys((prepared) => { prepared.downAccounts.add(null); });
    await finishStart(world, bot);
    world.downAccounts.clear();
    await world.settle();
    assert.deepEqual(world.saved.storedKeys, [keys[1], keys[0]]);
  });

  it('those let go by a dead server join that attempt', async () => {
    const { world, bot } = await startWithKeys((prepared) => { prepared.downAccounts.add(null); });
    await bot.bringServerUp('work');
    const first = bot.bringServerUp(null);
    await assert.rejects(first);
    await assert.rejects(bot.bringServerUp(null));
    assert.equal(world.calls.filter((port) => port === 'bringServerUp').length, 2);
  });

  it('«Try again» does not join an attempt from before the server was mended', async () => {
    const { world, bot } = await startWithKeys((prepared) => { prepared.downAccounts.add(null); });
    await finishStart(world, bot);
    const early = bot.bringServerUp(null).catch(() => undefined);
    world.downAccounts.clear();
    const retried = bot.retry();
    assert.equal(bot.getStatus().setup.isRunning, true);
    assert.equal(await bot.retry(), false, 'one at a time');
    assert.equal(await retried, true);
    assert.deepEqual(world.saved.storedKeys, [keys[1], keys[0]]);
    await early;
  });

  it('a key that could not be stored stays for «Try again» and the next start', async () => {
    const world = createWorld({ formerKeys: keys });
    await runJob(world, await world.start());
    const bot = await world.start({ port: 'storeKey', kind: 'fail' });
    await finishStart(world, bot);
    assert.deepEqual(world.views.at(-1)?.view.untriedKeys, [], 'its topics ask for the sign-in');
    assert.deepEqual(bot.getStatus().setup.openKeys, keys);
    world.mend();
    await bot.retry();
    await world.settle();
    assert.deepEqual(world.saved.storedKeys, keys);
    assert.equal(world.saved.file, null);
  });

  it("the person's own sign-in is the one in use: the key is not tried beside it nor after it", async () => {
    const { world, bot } = await startWithKeys((prepared) => { prepared.signingIn = [keys[0]]; });
    await finishStart(world, bot);
    assert.deepEqual(world.saved.storedKeys, [keys[1]]);
    bot.noteSignedIn(keys[0]);
    await world.settle();
    assert.equal(world.saved.file, null);
    world.signingIn = [];
    await finishStart(world, await world.start());
    assert.deepEqual(world.saved.storedKeys, [keys[1]]);
  });

  it('a sign-in that begins while a key is being stored waits for it', async () => {
    const { world, bot } = await startWithKeys(() => {});
    void bot.finish();
    let isFree = false;
    const wait = bot.waitForKeys(null).then(() => { isFree = true; });
    assert.equal(isFree, false);
    await wait;
    assert.ok(world.saved.storedKeys.some(({ account }) => account === null));
    await bot.waitForKeys('other');
  });
});
