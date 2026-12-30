/**
 * The turns of an OpenCode 2 account that runs on one of the bot's Claude accounts (`openCodeV2/openCodeV2Adapter.ts`): the model it
 * starts on, a turn Claude Code refuses for the account, and one that is refused while the person has chosen another Claude account.
 * How the bot tells it: `openCodeV2AccountsE2e.test.ts`. The errors as the pin words them, and the whole on it:
 * `openCodeV2Harness/openCodeV2ClaudeAgentLive.test.ts`.
 *
 * Test case: N/A; Charness has no Jira tracker.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { OpenCodeV2Client } from '../openCodeV2/client';
import type { OpenCodeV2AdapterOptions } from '../openCodeV2/openCodeV2Adapter';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { getOpenCodeV2StoreDataHome } from '../openCodeV2/storePaths';
import type { ClaudeProfileRecord } from '../state';
import { setClaudeAccountRecordReader, writeLinkedClaudeAccount } from '../utils/claudeAgentAccounts';
import { createOpenCodeProfile, type OpenCodeProfile } from '../utils/openCodeProfiles';
import {
  adapter,
  countInterruptCalls,
  createAdapter,
  deliver,
  endTurn,
  fake,
  getTexts,
  key,
  password,
  quietMs,
  quota,
  retry,
  seen,
  sleep,
  start,
  step,
  useOpenCodeV2TurnKit,
  waitUntil,
  watchFailures,
} from './openCodeE2e/openCodeV2TurnKit';
import { createServerStub } from './openCodeV2ServerStub';
import { getTestDataDir } from './testOwnedDirectory';

const notLoggedIn = { type: 'provider.unknown', message: 'Claude Code is not logged in. Run `CLAUDE_CONFIG_DIR="/srv/claude/work" claude auth login` in a terminal.' };
const opus = { providerID: claudeAgentProviderId, id: 'opus' };

describe('a turn of an account on a Claude subscription', () => {
  useOpenCodeV2TurnKit({ models: [{ providerID: claudeAgentProviderId, id: 'haiku' }, opus, { providerID: 'openai', id: 'gpt-6.2-sol' }], isSigningIn: true });

  let profile: OpenCodeProfile;
  let records: Record<string, ClaudeProfileRecord>;
  /** The Claude account the server was started on, as far as its record tells. */
  let runningAccount: string | null;

  beforeEach(() => {
    const activation = path.join(getTestDataDir(), 'opencode2');
    fs.mkdirSync(activation, { recursive: true });
    fs.writeFileSync(path.join(activation, 'ACTIVE.json'), JSON.stringify({ gen: 'g1', pin: pinnedOpenCodeV2Version }));
    profile = createOpenCodeProfile(getTestDataDir(), 'agent', 'Claude in OpenCode', claudeAgentProviderId);
    const signedIn: ClaudeProfileRecord = { createdAt: '2026-12-01T00:00:00.000Z', loggedIn: true, billing: 'subscription' };
    records = { work: signedIn, home: signedIn };
    runningAccount = 'work';
    setClaudeAccountRecordReader((name) => records[name]);
    writeLinkedClaudeAccount(profile.dataHome, 'work');
    // The store the bot reads, and the one the fake lists its models by.
    for (const store of [getOpenCodeV2StoreDataHome(getTestDataDir(), profile.id), '']) fake.signIns.addLogin(store, claudeAgentProviderId);
  });

  afterEach(() => {
    setClaudeAccountRecordReader(null);
    fs.rmSync(path.dirname(profile.dataHome), { recursive: true, force: true });
  });

  /** The account's own server, played by the fake. */
  const createServer: OpenCodeV2AdapterOptions['createServer'] = () => createServerStub({
    ensure: async () => ({ baseUrl: fake.url, password, client: new OpenCodeV2Client({ baseUrl: fake.url, password }) }),
    getClaudeAccount: () => runningAccount,
  });

  async function startWork(): Promise<string> {
    createAdapter({ externalUrl: undefined, createServer, profile });
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    // Posted once to learn when the folder is loaded, then started.
    await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
    await deliver(sessionId, 'work');
    step(sessionId, 'msg_a1', 'session.step.started', { model: opus });
    await waitUntil(() => adapter['sessions'].values().next().value?.stepModel === 'claude-agent/opus', 'the turn');
    return sessionId;
  }

  test('nobody picked a model: it starts on Opus, whatever is listed first', async () => {
    await startWork();
    assert.equal(adapter.getCurrentModel(key), 'claude-agent/opus');
  });

  test('a turn Claude Code refuses names the Claude account and why; its command for a terminal is not shown', async () => {
    const sessionId = await startWork();
    const failures = watchFailures();
    endTurn(sessionId, 'failed', { error: notLoggedIn });
    await waitUntil(() => failures.apiErrors.length === 1, 'the refusal');
    assert.deepEqual(failures.apiErrors, [
      { kind: 'auth', signedOutProvider: claudeAgentProviderId, refusedClaudeAccount: 'work', authReason: 'signedOut', authDetail: notLoggedIn.message },
    ]);
    assert.deepEqual(getTexts(), []);
  });

  test('an organization that turned Claude Code off is told apart from a lost sign-in', async () => {
    const sessionId = await startWork();
    const failures = watchFailures();
    endTurn(sessionId, 'failed', { error: { type: 'provider.unknown', message: 'Your organization has disabled Claude subscription access · Run `claude auth login` in a terminal' } });
    await waitUntil(() => failures.apiErrors.length === 1, 'the refusal');
    assert.equal(Reflect.get(Object(failures.apiErrors[0]), 'authReason'), 'orgDisabled');
  });

  for (const { title, error, reason } of [
    { title: 'a login the API does not take', error: { type: 'provider.unknown', message: 'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}' }, reason: 'rejected' },
    { title: 'a login that ended, as OpenCode asks before the turn', error: { type: 'provider.auth', message: 'Claude Code is not logged in. Run `claude auth login` in a terminal.' }, reason: 'signedOut' },
  ]) {
    test(`${title}: refused by Claude Code, so the Claude account is named`, async () => {
      const sessionId = await startWork();
      const failures = watchFailures();
      endTurn(sessionId, 'failed', { error });
      await waitUntil(() => failures.apiErrors.length === 1, 'the refusal');
      assert.deepEqual(failures.apiErrors, [{ kind: 'auth', signedOutProvider: claudeAgentProviderId, refusedClaudeAccount: 'work', authReason: reason, authDetail: error.message }]);
    });
  }

  for (const { title, error, shown } of [
    { title: 'a package that finds no key', error: { type: 'provider.auth', message: 'ANTHROPIC_API_KEY is not set' } },
    { title: 'a package that misses its setting', error: { type: 'provider.auth', message: 'Missing auth credential: apiKey' }, shown: 'Missing auth credential: [redacted]' },
    { title: 'another address that refuses', error: { type: 'provider.auth', message: 'invalid authentication credentials', status: 401 } },
  ]) {
    test(`the project's config puts another package in the place of Claude Code, ${title}: the topic is shown the error, and no Claude account is blamed`, async () => {
      const sessionId = await startWork();
      const failures = watchFailures();
      endTurn(sessionId, 'failed', { error });
      await waitUntil(() => getTexts().length === 1, 'the error');
      await sleep(quietMs);
      assert.deepEqual([getTexts(), failures.apiErrors], [[`OpenCode error: ${shown ?? error.message}`], []]);
      assert.equal(adapter.checkIsBusy(key), false);
    });
  }

  for (const { title, change } of [
    { title: 'on one that is not the account\'s any more', change: () => writeLinkedClaudeAccount(profile.dataHome, 'home') },
    { title: 'by a server whose Claude account is not known', change: () => { runningAccount = null; } },
  ]) {
    test(`refused ${title}: nobody is blamed, and the work goes on`, async () => {
      if (title.startsWith('by')) change();
      const sessionId = await startWork();
      const failures = watchFailures();
      change();
      endTurn(sessionId, 'failed', { error: notLoggedIn });
      await waitUntil(() => failures.apiErrors.length === 1, 'the failure');
      assert.deepEqual(failures.apiErrors, [{ kind: 'transient' }]);
    });
  }

  test('a Claude account signed out since: the message starts no turn, is kept, and is read with the next one after the sign-in', async () => {
    const sessionId = await startWork();
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    fake.inbox.length = 0;
    const failures = watchFailures();
    records.work = { ...records.work, loggedIn: false };
    adapter.sendInput(key, 'while signed out');
    await waitUntil(() => failures.apiErrors.length === 1, 'the sign-in to be told');
    await sleep(quietMs);
    assert.deepEqual([failures.apiErrors, fake.inbox], [[{ kind: 'auth', signedOutProvider: claudeAgentProviderId, isNothingSent: true }], []]);
    records.work = { ...records.work, loggedIn: true };
    adapter.sendInput(key, 'after it');
    await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
    assert.deepEqual(fake.inbox.map((item) => item.text), ['while signed out', 'after it']);
  });

  test('a used-up limit is one, with its reset, of the Claude account the turn ran on', async () => {
    const sessionId = await startWork();
    const failures = watchFailures();
    const waitMs = 3 * 60 * 60_000;
    const from = Date.now();
    endTurn(sessionId, 'failed', { error: { type: quota.type, message: "You've hit your session limit · resets 7pm Resets at 12/26/2026, 7:00 PM UTC.", retryAfterMs: waitMs } });
    await waitUntil(() => failures.apiErrors.length === 1, 'the limit');
    const { resetAt, ...limit } = Object(failures.apiErrors[0]);
    assert.deepEqual(limit, { kind: 'usageLimit', limitedClaudeAccount: 'work' });
    assert.ok(resetAt >= from + waitMs && resetAt <= Date.now() + waitMs);
    assert.equal(seen.outputs.length, 1);
  });

  const pause = 'API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited';
  for (const { title, error, expected } of [
    { title: 'a pause of Claude\'s servers, which comes as a used-up quota too, is a short retry', error: { message: pause }, expected: { kind: 'transient' } },
    { title: 'a pause that says how long is one as well', error: { message: pause, retryAfterMs: 40_000 }, expected: { kind: 'transient' } },
    { title: 'a limit that is over in a few minutes is a short retry: the month of its date is no hour',
      error: { message: 'You\'ve hit your session limit · resets 5:19am Resets at 12/27/2026, 5:19:21 AM GMT+4.', retryAfterMs: 200_000 }, expected: { kind: 'transient' } },
    { title: 'a used-up credit is one, of the Claude account the turn ran on', error: { message: 'Credit balance is too low' }, expected: { kind: 'usageLimit', isBalanceExhausted: true, resetAt: undefined, limitedClaudeAccount: 'work' } },
    { title: 'a limit with no reset that names its window is of the Claude account', error: { message: 'Claude Code subscription limit reached (five hour).' }, expected: { kind: 'usageLimit', resetAt: undefined, limitedClaudeAccount: 'work' } },
    ...["You've hit your org's monthly spend limit · visit claude.ai", "You're out of extra usage · resets 3pm (UTC)", 'Claude Code could not finish its reply'].map((message) => (
      { title: `one the bot has no word for is a limit still, of this OpenCode account alone: ${message}`, error: { message }, expected: { kind: 'usageLimit', resetAt: undefined } }
    )),
  ]) {
    test(title, async () => {
      const sessionId = await startWork();
      const failures = watchFailures();
      endTurn(sessionId, 'failed', { error: { type: quota.type, ...error } });
      await waitUntil(() => failures.apiErrors.length === 1, 'the failure');
      assert.deepEqual(failures.apiErrors, [expected]);
    });
  }

  test('a pause OpenCode waits out by itself ends no turn', async () => {
    const sessionId = await startWork();
    const failures = watchFailures();
    retry(sessionId, 2, { type: quota.type, message: pause });
    await waitUntil(() => getTexts().length === 1, 'the retry notice');
    await sleep(quietMs);
    assert.deepEqual([failures.apiErrors, countInterruptCalls(sessionId)], [[], 0]);
  });

  test('a limit of another address a project put in the place of Claude Code is none of the Claude account', async () => {
    const sessionId = await startWork();
    const failures = watchFailures();
    endTurn(sessionId, 'failed', { error: { type: quota.type, message: 'You exceeded your current quota', status: 429 } });
    await waitUntil(() => failures.apiErrors.length === 1, 'the limit');
    assert.equal(Reflect.get(Object(failures.apiErrors[0]), 'kind'), 'usageLimit');
    assert.equal(Reflect.get(Object(failures.apiErrors[0]), 'limitedClaudeAccount'), undefined);
  });
});
