/**
 * @description Going on after a lost sign-in on the REAL pinned binary: what a turn refused in the middle of its work leaves in the
 * conversation, so that the bot's one "continue" after the sign-in goes on from there. A file of its own: the bot reads once per
 * process whether OpenCode 2 is on, and the sign-in file switches it on for the bot's own server.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SessionKey } from '../../sessionKey';
import { resolveOpenCodeV2Binary } from './binary';
import { fakeAccountAccessLifetimeMs, startFakeAccountRig } from './fakeAccountRig';

const binary = resolveOpenCodeV2Binary();
const commandTimeoutMs = 180_000;
const waitStepMs = 50;
/** An access token that runs out while the command of its turn still runs. */
const shortAccessLifetimeMs = 3_000;
const outlivingCommandSeconds = 6;
const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '7' };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('going on after a lost sign-in of an OpenCode 2 provider on the real binary', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  let rig: Awaited<ReturnType<typeof startFakeAccountRig>>;

  before(async () => {
    rig = await startFakeAccountRig(binary.binaryPath ?? '', key);
  });

  after(async () => {
    await rig?.stop();
  });

  test('a turn refused after a tool finished and a message joined: after the sign-in one "continue" goes on from there, and the tool ran once', async () => {
    const { adapter, model, server, outputs, failures, renewal } = rig;
    const ranFile = path.join(server.projects[0], 'ran.txt');
    // The token of the turn's first call, renewed for it, runs out during the command; the renewal after that is refused.
    await rig.plantExpiredSignIn('about to run out');
    renewal.lifetimeMs = shortAccessLifetimeMs;
    await adapter.startSession(key, server.projects[0]);
    model.enqueue({ kind: 'toolCall', name: 'shell', input: { command: `echo ran >> ran.txt; sleep ${outlivingCommandSeconds}; echo THE-TOOL-RESULT`, description: 'outlive the token' } });
    adapter.sendInput(key, 'the task');
    const commandDeadline = Date.now() + commandTimeoutMs;
    while (!fs.existsSync(ranFile)) {
      assert.ok(Date.now() < commandDeadline, `the command did not start\n${server.log().slice(-2000)}`);
      await sleep(waitStepMs);
    }
    renewal.isRefused = true;
    adapter.sendInput(key, 'a joined message');
    await rig.waitForTurnEnd(() => failures.length > 0, 'the turn is refused');
    assert.deepEqual(failures.map((failure) => [failure.kind, failure.isNothingSent]), [['auth', undefined]], 'a refused turn, not a message held back');

    renewal.isRefused = false;
    renewal.lifetimeMs = fakeAccountAccessLifetimeMs;
    const attempt = await adapter.startProviderSignIn('fakeai', 'fake-oauth');
    await attempt.submitCode('good-code');
    const signInDeadline = Date.now() + commandTimeoutMs;
    while ((await attempt.readState()).status !== 'complete') {
      assert.ok(Date.now() < signInDeadline, 'the sign-in did not complete');
      await sleep(waitStepMs);
    }
    const primaryBefore = model.requests.filter((request) => request.kind === 'primary').length;
    model.enqueue({ kind: 'text', text: 'Finished.' });
    adapter.sendInput(key, 'Continue from where you left off.');
    await rig.waitForTurnEnd(() => outputs.some((output) => output.text.includes('Finished.')), 'the answer');
    const calls = model.requests.filter((request) => request.kind === 'primary').slice(primaryBefore);
    assert.equal(calls.length, 1, 'one turn');
    const input = JSON.stringify(calls[0]?.body.input);
    for (const text of ['the task', 'THE-TOOL-RESULT', 'a joined message', 'Continue from where you left off.']) assert.ok(input.includes(text), text);
    assert.equal(fs.readFileSync(ranFile, 'utf8'), 'ran\n', 'the tool ran once');
    assert.equal(failures.length, 1, 'no new failure');
  });
});
