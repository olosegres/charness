/**
 * @description The move from OpenCode 1 to OpenCode 2 of a bot in HOT mode, at PROCESS level: the real `charness hot` from a checkout copy,
 * whose supervisor starts the OpenCode 1 server and stays, while the bot's restart is a new worker. The same move of a plain bot:
 * `openCodeSwitchE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createCheckoutFixture } from './e2e/checkoutFixture';
import { createSwitchTopic, OpenCodeSwitchFlow } from './openCodeE2e/openCodeSwitchFlowKit';

const home = createSwitchTopic(401, 'HOME', 'default');
const second = createSwitchTopic(402, 'SECOND', 'second');

const tscTimeoutMs = 5 * 60 * 1000;
/** Longer than nodemon takes to replace the worker (its `delay`, then the stop). */
const hotRestartLimitMs = 12 * 1000;

const flow = new OpenCodeSwitchFlow('charness-ochot-', [home, second], { timings: { openCodeSwitchHotRestartLimitMs: hotRestartLimitMs } });

describe('A bot in hot mode moves from OpenCode 1 to OpenCode 2: the real supervisor, fake Bot API, stand-in servers of both', () => {
  before(async () => {
    await flow.setUpFormer();
    const { testRoot, instanceHome } = flow.getLayout();
    const checkout = createCheckoutFixture(testRoot, instanceHome);
    const compiled = spawnSync(process.execPath, [path.join('node_modules', 'typescript', 'bin', 'tsc')], { cwd: checkout.checkoutDir, encoding: 'utf8', timeout: tscTimeoutMs });
    assert.equal(compiled.status, 0, `the checkout compiles: ${compiled.stdout}${compiled.stderr}`);
    flow.setHot(checkout.cliPath);
    await flow.openTopics();
    await flow.keepAsFormer();
  });
  after(() => flow.tearDown());

  it('a worker that is not replaced: the switch is undone, and what was kept is answered on OpenCode 1', async () => {
    await flow.startSwitchWithKept([[home, 'HOME:STAYED.']]);
    flow.setFaults({ port: 'restart', when: 'before', act: 'skip' });
    const { lastFailure } = await flow.waitUntilGivenUp();
    assert.deepEqual(lastFailure, { kind: 'restart' });
    assert.equal(fs.existsSync(flow.getActivationPath()), false);
    await flow.awaitFormerPrompt(home, 'HOME:STAYED.');
    flow.answerFormerPrompt(home, 'HOME:STAYED.');
    await flow.waitFor('the servers of OpenCode 2 to be gone', () => flow.listNewServerPids().length === 0);
    flow.clearFaults();
    await flow.converse(second, 'SECOND:STAYED.');
  });

  it('it goes through under the same supervisor, whose own server of OpenCode 1 is stopped too', async () => {
    const { pid } = flow.getCharness();
    assert.equal(flow.listFormerServerPids().length, 2);
    await flow.startSwitchWithKept([[home, 'HOME:ONE.'], [home, 'HOME:TWO.'], [second, 'SECOND:ONE.']]);
    flow.clearFaults();
    await flow.waitUntilSwitched();
    assert.equal(flow.getCharness().pid, pid);
    assert.equal(flow.getCharness().output.includes('re-executing the supervisor'), false);
    const sessionId = await flow.assertArrived(home, ['HOME:ONE.', 'HOME:TWO.']);
    await flow.assertArrived(second, ['SECOND:ONE.']);
    assert.deepEqual(flow.listFormerServerPids(), []);
    await flow.answer(home, sessionId, ['HOME:ONE.', 'HOME:TWO.']);
  });

  it('ACTIVE.json lost after that: worker and supervisor stay with OpenCode 2', async () => {
    const [sessionId] = flow.listSessionIds(home.folder);
    const former = flow.former.requests.length;
    fs.rmSync(flow.getActivationPath());
    flow.forgetStatus();
    // The supervisor starts the server of OpenCode 1, when that is the version.
    await flow.restart();
    await flow.waitUntilSwitched();
    assert.ok(fs.existsSync(flow.getActivationPath()), 'it is written anew');
    assert.equal(await flow.sendPrompt(home.threadId, 'HOME:LOST.'), sessionId);
    assert.deepEqual(flow.listFormerServerPids(), []);
    assert.equal(flow.former.requests.length, former, 'OpenCode 1 is asked for nothing');
  });

  // The supervisor ends with a worker that crashed; whatever keeps the service up starts both again.
  it('the worker is killed right after the commit: the next start does the rest', async () => {
    await flow.reset();
    await flow.startSwitchWithKept([[home, 'HOME:KILLED.'], [second, 'SECOND:KILLED.']]);
    flow.setFaults({ port: 'restart', when: 'before', act: 'kill' });
    await flow.bootAfterKill();
    await flow.waitUntilSwitched();
    await flow.assertArrived(home, ['HOME:KILLED.']);
    await flow.assertArrived(second, ['SECOND:KILLED.']);
    assert.deepEqual(flow.listFormerServerPids(), []);
  });
});
