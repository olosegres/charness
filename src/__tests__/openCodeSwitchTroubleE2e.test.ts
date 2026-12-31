/**
 * @description What goes wrong once a bot has moved to OpenCode 2, at PROCESS level: the topics cannot be taken over, an account's server
 * does not start, a key is not taken. Nobody runs on a wrong account meanwhile, no message is lost, and «Try again» does the rest. Every
 * case begins on OpenCode 1 again.
 *
 * Kills and lost files: `openCodeSwitchStartE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { enDict } from '../i18n/en';
import { getOpenCodeV2StoresRoot } from '../openCodeV2/storePaths';
import { getOpenCodeV1ProfilesRoot } from '../utils/openCodeProfiles';
import { createSwitchTopic, OpenCodeSwitchFlow } from './openCodeE2e/openCodeSwitchFlowKit';
import { otherModel, signInWords, type MoveTopic, type StoreName } from './openCodeE2e/openCodeV2MoveKit';

const home = createSwitchTopic(391, 'HOME', 'default');
const second = createSwitchTopic(392, 'SECOND', 'second');
/** On the same account; first written to once its server is known to be down. */
const late = createSwitchTopic(393, 'LATE', 'second');
const claude: MoveTopic = { threadId: 394, folder: 'octrouble-claude' };

const readWriteMode = 0o700;
const readOnlyMode = 0o500;
const closedMode = 0o000;

const flow = new OpenCodeSwitchFlow('charness-octrouble-', [home, second, late], { others: [claude] });

const listLoginIds = (store: StoreName): string[] => flow.fake.signIns.listLogins(flow.getDataHome(store)).map(({ id }) => id);

/** On OpenCode 1 again, then past the commit, with one message kept in each of the two topics; waits ahead of the restart. */
async function switchAgain(mark: string): Promise<void> {
  await flow.reset();
  await flow.startSwitchWithKept([home, second].map((topic) => [topic, `${topic.label}:${mark}.`]));
  await flow.goOnUpTo('restart');
}

describe('What fails after a move to OpenCode 2: built charness, fake Bot API, stand-in servers of both', () => {
  before(async () => {
    await flow.setUpFormer();
    await flow.openTopics();
    await flow.keepAsFormer();
  });
  after(() => flow.tearDown());

  const troubles: Array<{ name: string; mark: string; reason: string; begin: () => void; end: () => void }> = [
    {
      name: 'the disk is full', mark: 'FULL', reason: enDict['openCodeSwitch.noSpaceReason'],
      begin: () => flow.setFaults({ port: 'carryAccounts', when: 'before', act: 'throw', code: 'ENOSPC' }),
      end: () => flow.clearFaults(),
    },
    {
      name: 'the folder of the accounts takes no new one', mark: 'READONLY', reason: enDict['openCodeSwitch.notWritableReason'],
      begin: () => { fs.chmodSync(getOpenCodeV2StoresRoot(flow.getLayout().dataDir), readOnlyMode); flow.clearFaults(); },
      end: () => fs.chmodSync(getOpenCodeV2StoresRoot(flow.getLayout().dataDir), readWriteMode),
    },
    {
      name: 'an account of OpenCode 1 cannot be read', mark: 'UNREADABLE', reason: enDict['openCodeSwitch.accountsUnreadableReason'],
      begin: () => { fs.chmodSync(path.join(getOpenCodeV1ProfilesRoot(flow.getLayout().dataDir), 'work', 'provider'), closedMode); flow.clearFaults(); },
      end: () => fs.chmodSync(path.join(getOpenCodeV1ProfilesRoot(flow.getLayout().dataDir), 'work', 'provider'), readWriteMode),
    },
  ];
  for (const { name, mark, reason, begin, end } of troubles) {
    it(`${name}: no topic of OpenCode runs, each keeps its messages and says why; «Try again» goes on`, async () => {
      await switchAgain(mark);
      begin();
      const { runs, setup } = await flow.waitForStatus('the start to fail', (status) => status.setup.failure !== null && !status.setup.isRunning);
      assert.deepEqual([runs, setup.failure, setup.isRestartNeeded], [2, reason, false]);
      await flow.assertHeld(home, `HOME:${mark}-LATER.`, reason);
      const driver = flow.createDriver(claude.threadId);
      await driver.sendAndAwaitReply(`/bind ${claude.folder}`, `Bound to \`${claude.folder}\``);
      await flow.assertClaudeAnswers(claude, `CLAUDE:${mark}.`, { isMoving: true });
      await flow.command('retry');
      assert.equal(flow.getStatus().setup.failure, reason, 'still so');
      assert.equal(flow.checkIsTaken(`:${mark}`), false);

      end();
      assert.equal(await flow.command('retry'), true);
      await flow.waitUntilSwitched();
      await flow.assertArrived(home, [`HOME:${mark}.`, `HOME:${mark}-LATER.`]);
      await flow.assertArrived(second, [`SECOND:${mark}.`]);
      assert.deepEqual(flow.listFormerServerPids(), []);
    });
  }

  it('the server of the default login does not start: its topics wait, one of an account with a key goes on', async () => {
    await switchAgain('DOWN');
    flow.breakServer();
    // The one that was tried out would serve on.
    const triedPid = flow.findServerPid();
    assert.ok(triedPid);
    flow.killServer(triedPid);
    flow.clearFaults();
    await flow.assertArrived(second, ['SECOND:DOWN.']);
    const reason = enDict['openCodeSwitch.serverDownReason'];
    await flow.assertKept(home, 'HOME:DOWN-LATER.', reason);
    const { setup } = await flow.waitForStatus('the login to be named', ({ setup: { silentAccounts, isRunning } }) => silentAccounts.length > 0 && !isRunning);
    assert.deepEqual([setup.failure, setup.silentAccounts, setup.openKeys], [null, [{ account: null, reason }], [{ account: null, provider: otherModel.providerID }]]);
    assert.equal(flow.checkIsTaken('HOME:DOWN'), false);

    flow.mendServer();
    assert.equal(await flow.command('retry'), true);
    await flow.waitUntilSwitched();
    await flow.assertArrived(home, ['HOME:DOWN.', 'HOME:DOWN-LATER.']);
  });

  it('the binary of OpenCode 2 is lost: it is downloaded again; while that fails every topic says why', async () => {
    await switchAgain('LOST');
    // The one that was tried out would serve on.
    const triedPid = flow.findServerPid();
    assert.ok(triedPid);
    flow.killServer(triedPid);
    const tools = path.join(flow.getLayout().dataDir, 'tools');
    fs.rmSync(tools, { recursive: true });
    flow.setArchiveHost('brokenOff');
    flow.clearFaults();
    const reason = 'The program file of OpenCode 2 is missing or damaged, and it could not be downloaded again: the download broke off';
    const { setup } = await flow.waitForStatus('both servers to be missed', ({ setup: { silentAccounts, isRunning } }) => silentAccounts.length === 2 && !isRunning);
    assert.deepEqual([...new Set(setup.silentAccounts.map((account) => account.reason))], [reason]);
    await flow.assertKept(home, 'HOME:LOST-LATER.', reason);
    assert.equal(flow.checkIsTaken(':LOST'), false);

    flow.setArchiveHost('good');
    assert.equal(await flow.command('retry'), true);
    await flow.waitUntilSwitched();
    await flow.assertArrived(home, ['HOME:LOST.', 'HOME:LOST-LATER.']);
    await flow.assertArrived(second, ['SECOND:LOST.']);
    assert.deepEqual(fs.readdirSync(tools), ['opencode'], 'nothing is left of the download');
  });

  it('the server of one account does not start: only its topics wait; Claude takes one of them over with all that was said', async () => {
    await switchAgain('ONE');
    flow.breakServer('second');
    flow.clearFaults();
    await flow.assertArrived(home, ['HOME:ONE.']);
    const reason = enDict['openCodeSwitch.serverDownReason'];
    await flow.waitForStatus('the account to be named', ({ setup: { silentAccounts, isRunning } }) => silentAccounts.some(({ account }) => account === 'second') && !isRunning);
    await flow.assertKept(late, 'LATE:ONE.', reason);
    await flow.waitFor('the kept message to be told of', () => flow.checkIsTold(second, reason));

    const driver = flow.createDriver(second.threadId);
    const question = await driver.sendAndAwaitReply('/claude SECOND:ON-CLAUDE.', 'Switch this topic from OpenCode to Claude');
    await driver.tapAndAwaitAnswer(question, 'bsw_ok_claude');
    // The switch prompt comes first. The queue opens after the move and saves the removal after delivery.
    await flow.waitForClaude('SECOND:ON-CLAUDE.');
    await flow.waitForClaude('SECOND:ONE.');
    await flow.waitFor('the handover to clear the saved queue of Second', () => flow.countKept(second) === 0);
    const said = flow.listClaudePrompts('SECOND:').join('\n');
    const marks = [flow.getEarlierMark(second), 'SECOND:ONE.', 'SECOND:ON-CLAUDE.'];
    for (const mark of marks) assert.ok(said.includes(mark), `${mark} in: ${said}`);
    assert.equal(said.split('SECOND:ONE.').length, 2, 'Claude gets the held message once');
    assert.equal(flow.countKept(second), 0);

    flow.mendServer('second');
    assert.equal(await flow.command('retry'), true);
    await flow.waitUntilSwitched();
    await flow.assertArrived(late, ['LATE:ONE.']);
    assert.equal(flow.checkIsTaken('SECOND:ONE.'), false, 'Claude has it');
  });

  it('a key that OpenCode 2 does not take: the person signs in by hand, and theirs stays; the other is stored by «Try again»', async () => {
    await switchAgain('REFUSED');
    flow.setFaults({ port: 'storeKey', when: 'before', act: 'throw' });
    await flow.waitForStatus('both keys to be refused', ({ runs, setup }) => runs === 2 && !setup.isRunning && setup.openKeys.length === 2);
    await flow.waitFor('the topic to say that its account needs signing in', () => flow.checkIsTold(second, signInWords));
    assert.equal(flow.checkIsTaken('SECOND:REFUSED.'), false);
    await flow.signInByKey(second);
    await flow.assertArrived(second, ['SECOND:REFUSED.']);
    await flow.waitForStatus('its key to be off the list', ({ setup }) => setup.openKeys.length === 1);
    const ownLoginIds = listLoginIds('second');
    assert.equal(ownLoginIds.length, 1);

    flow.clearFaults();
    assert.equal(await flow.command('retry'), true);
    await flow.waitUntilSwitched();
    await flow.assertArrived(home, ['HOME:REFUSED.']);
    const loginIds = listLoginIds('default');
    assert.equal(loginIds.length, 1);

    flow.forgetStatus();
    await flow.restart();
    await flow.waitUntilSwitched();
    assert.deepEqual([listLoginIds('second'), listLoginIds('default')], [ownLoginIds, loginIds], 'a restart changes nothing');
  });
});
