/**
 * @description The start of the bot that makes the move to OpenCode 2 good (`src/opencodeSwitch/README.md` § Every start), at PROCESS level:
 * the bot is killed between any two of its steps, or finds a file lost or damaged. Every case begins on OpenCode 1 again, with the same
 * conversations, and writes to two topics while the bot switches.
 *
 * What fails without a kill: `openCodeSwitchTroubleE2e.test.ts`; the way there: `openCodeSwitchE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { enDict } from '../i18n/en';
import { getOpenCodeV2StoreDataHome } from '../openCodeV2/storePaths';
import { createSwitchTopic, OpenCodeSwitchFlow, type SwitchFault, type SwitchTopic } from './openCodeE2e/openCodeSwitchFlowKit';
import { otherModel, type MoveTopic } from './openCodeE2e/openCodeV2MoveKit';

const home = createSwitchTopic(381, 'HOME', 'default');
const second = createSwitchTopic(382, 'SECOND', 'second');
const work = createSwitchTopic(383, 'WORK', 'work');
const claude: MoveTopic = { threadId: 384, folder: 'ocstart-claude' };

const flow = new OpenCodeSwitchFlow('charness-ocstart-', [home, second, work], { others: [claude] });

const unreadableFileText = '{"format": 2, "openC';

/** The bot runs OpenCode 2 with every account and key there once, no server of OpenCode 1, and both messages have arrived. */
async function assertWentThrough(mark: string, { isToldBefore = true } = {}): Promise<string> {
  await flow.waitUntilSwitched();
  const [sessionId] = await Promise.all([home, second].map((topic) => flow.assertArrived(topic, [`${topic.label}:${mark}.`], { isToldBefore })));
  const { dataDir } = flow.getLayout();
  for (const [id, label] of [['work', 'Work'], ['second', 'Second']]) {
    const folder = getOpenCodeV2StoreDataHome(dataDir, id);
    assert.deepEqual(['label', 'provider'].map((name) => fs.readFileSync(path.join(folder, name), 'utf8')), [label, 'openai']);
  }
  const logins = (['default', 'second', 'work'] as const).map((name) => flow.fake.signIns.listLogins(flow.getDataHome(name)).map(({ provider }) => provider));
  assert.deepEqual(logins, [[otherModel.providerID], ['openai'], []], 'each key is stored once, and nothing else');
  await flow.waitFor('the servers of OpenCode 1 to be gone', () => flow.listFormerServerPids().length === 0);
  return sessionId;
}

/** The next message of the topic goes on in the conversation, which is not told of the former one again. */
async function assertGoesOn(topic: SwitchTopic, sessionId: string, text: string): Promise<void> {
  assert.equal(await flow.sendPrompt(topic.threadId, text), sessionId);
  assert.equal(flow.listPrompts().find((prompt) => prompt.text.includes(text))?.text.includes(flow.getEarlierMark(topic)), false);
  await flow.answer(topic, sessionId, [text]);
}

/** On OpenCode 1 again, then switching, with one message kept in each of the two topics. */
async function switchAgain(mark: string): Promise<void> {
  await flow.reset();
  await flow.startSwitchWithKept([home, second].map((topic) => [topic, `${topic.label}:${mark}.`]));
}

/** Killed between `ACTIVE.json` and the restart: what is done `whileAway` is what the first start on OpenCode 2 finds. */
async function killAfterCommit(whileAway: () => void): Promise<void> {
  flow.setFaults({ port: 'restart', when: 'before', act: 'kill' });
  await flow.bootAfterKill(whileAway);
}

describe('The start that makes the move to OpenCode 2 good: built charness, fake Bot API, stand-in servers of both', () => {
  before(async () => {
    await flow.setUpFormer();
    await flow.openTopics();
    await flow.keepAsFormer();
  });
  after(() => flow.tearDown());

  const kills: Array<Omit<SwitchFault, 'act'> & { name: string }> = [
    { name: 'ahead of the restart', port: 'restart', when: 'before' },
    { name: 'between the accounts and the topics', port: 'carryAccounts', when: 'after' },
    { name: 'as the topics are taken over', port: 'carryConversations', when: 'before' },
    { name: 'once the topics are taken over, and the file does not say so', port: 'carryConversations', when: 'after' },
    { name: 'ahead of the first key', port: 'storeKey', when: 'before' },
    { name: 'once a key is stored, and the file does not say so', port: 'storeKey', when: 'after' },
    { name: 'ahead of the stop of the former servers', port: 'stopLeftoverServers', when: 'before' },
    { name: 'once they are stopped, and the file does not say so', port: 'stopLeftoverServers', when: 'after' },
  ];
  for (const [index, { name, port, when }] of kills.entries()) {
    it(`killed ${name}: the next start does the rest, and nothing twice`, async () => {
      const mark = `KILL-${index}`;
      await switchAgain(mark);
      flow.setFaults({ port, when, act: 'kill' });
      await flow.bootAfterKill();
      const sessionId = await assertWentThrough(mark);
      await flow.answer(home, sessionId, [`HOME:${mark}.`]);
      await assertGoesOn(home, sessionId, `HOME:${mark}-LATER.`);
    });
  }

  it('ACTIVE.json lost, then damaged, once the topics are taken over: the bot stays on OpenCode 2 and writes it anew', async () => {
    await switchAgain('LOST');
    flow.clearFaults();
    const sessionId = await assertWentThrough('LOST');
    await flow.answer(home, sessionId, ['HOME:LOST.']);
    const activation = fs.readFileSync(flow.getActivationPath(), 'utf8');
    const losses: Array<[string, () => void]> = [
      ['MISSING', () => fs.rmSync(flow.getActivationPath())],
      ['DAMAGED', () => fs.writeFileSync(flow.getActivationPath(), unreadableFileText)],
    ];
    for (const [mark, lose] of losses) {
      flow.forgetStatus();
      await flow.restart(lose);
      await flow.waitUntilSwitched();
      assert.deepEqual(JSON.parse(fs.readFileSync(flow.getActivationPath(), 'utf8')), JSON.parse(activation));
      await assertGoesOn(home, sessionId, `HOME:${mark}.`);
      assert.deepEqual(flow.listFormerServerPids(), []);
    }
  });

  it('ACTIVE.json lost before that: the bot is on OpenCode 1, as if nothing had been begun', async () => {
    await switchAgain('UNDONE');
    await killAfterCommit(() => fs.rmSync(flow.getActivationPath()));
    const { lastFailure } = await flow.waitForStatus('the start to be over', ({ runs, setup }) => runs === 1 && !setup.isRunning);
    assert.deepEqual(lastFailure, { kind: 'interrupted' });
    await flow.waitFor('the file of the switch to go', () => !fs.existsSync(flow.getSwitchFilePath()));
    for (const topic of [home, second]) await flow.awaitFormerPrompt(topic, `${topic.label}:UNDONE.`);
    assert.equal(flow.checkIsTaken(':UNDONE.'), false);
  });

  it('ACTIVE.json damaged before that: neither version runs, the topics keep their messages and say why, until «Try again» or a mended file', async () => {
    const reason = enDict['openCodeSwitch.activationUnreadableReason'];
    const mends: Array<[string, (activation: string) => Promise<void>]> = [
      ['RETRIED', async () => assert.equal(await flow.command('retry'), true)],
      ['MENDED', (activation) => flow.restart(() => fs.writeFileSync(flow.getActivationPath(), activation))],
    ];
    for (const [mark, mend] of mends) {
      await switchAgain(mark);
      let activation = '';
      await killAfterCommit(() => {
        activation = fs.readFileSync(flow.getActivationPath(), 'utf8');
        fs.writeFileSync(flow.getActivationPath(), unreadableFileText);
      });
      const { setup } = await flow.waitForStatus('the start to give up', ({ runs }) => runs === null);
      assert.deepEqual([setup.failure, setup.isRestartNeeded], [reason, false]);
      await flow.assertHeld(home, `HOME:${mark}-LATER.`, reason);
      const driver = flow.createDriver(claude.threadId);
      await driver.sendAndAwaitReply(`/bind ${claude.folder}`, `Bound to \`${claude.folder}\``);
      await flow.assertClaudeAnswers(claude, `CLAUDE:${mark}.`, { isMoving: true });
      assert.equal(flow.checkIsTaken(`HOME:${mark}`), false);
      assert.deepEqual(flow.listFormerPrompts(`HOME:${mark}`), []);

      await mend(activation);
      await flow.waitUntilSwitched();
      await flow.assertArrived(home, [`HOME:${mark}.`, `HOME:${mark}-LATER.`]);
      await flow.assertArrived(second, [`SECOND:${mark}.`]);
    }
  });

  it('switch.json lost right after the commit: accounts, keys and topics are there; what was read lost with it: the topics begin anew and say so', async () => {
    await switchAgain('NO-FILE');
    await killAfterCommit(() => fs.rmSync(flow.getSwitchFilePath()));
    await assertWentThrough('NO-FILE');

    await switchAgain('UNREAD');
    await killAfterCommit(() => {
      fs.rmSync(flow.getSwitchFilePath());
      fs.rmSync(path.join(flow.getLayout().dataDir, 'opencode2', 'handovers'), { recursive: true });
    });
    const sessionId = await assertWentThrough('UNREAD', { isToldBefore: false });
    assert.equal(flow.listPrompts().some((prompt) => prompt.sessionId === sessionId && prompt.text.includes(flow.getEarlierMark(home))), false);
    for (const topic of [home, second]) {
      await flow.createDriver(topic.threadId).waitForMessage('what became of the conversation', ({ text }) => text.includes(enDict['openCodeSwitch.newConversationUnread']));
    }
  });
});
