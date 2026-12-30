/**
 * @description A sign-in on the account's own OpenCode 2 server (`agentLogin/agentLogin.ts`): one cancelled before it began starts
 * nothing, and one whose server does not answer for a moment goes on. The attempts are made up here; the whole path:
 * `openCodeV2AccountsE2e.test.ts`, the calls on the real binary: `openCodeV2Harness/openCodeV2SignInLive.test.ts`, the sign-in through
 * the CLI of OpenCode 1: `agentLogin.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getOpenCodeProfileAdapter, removeOpenCodeAccount } from '../adapters/createAdapter';
import { createAgentLogin } from '../agentLogin/agentLogin';
import { getOpenCodeV2BinaryPath } from '../openCodeV2/openCodeV2Server';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import type { ProviderSignInAttempt, ProviderSignInState } from '../utils/openCodeAuthLogin';
import { createOpenCodeProfile, getOpenCodeProfile, type OpenCodeProfile } from '../utils/openCodeProfiles';
import { getTestDataDir } from './testOwnedDirectory';

const key = { platform: 'telegram', space: '-1001111111111', thread: '8' } as const;
const wayId = 'chatgpt-headless';
const waitMs = 20_000;

async function waitUntil(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

describe('a sign-in on the account\'s own OpenCode 2 server', () => {
  const launchMark = path.join(getTestDataDir(), 'launched');
  let profiles: OpenCodeProfile[] = [];
  let lines: string[] = [];
  /** The sign-ins the bot was told of, which retries the topics that wait for the account. */
  let signedIn: string[] = [];
  /** Holds the topic's messages back, as a paced send does. */
  let sending: Promise<void> = Promise.resolve();
  let login: ReturnType<typeof createAgentLogin>;

  function createAccount(id: string, label: string): OpenCodeProfile {
    const profile = createOpenCodeProfile(getTestDataDir(), id, label, 'openai');
    assert.ok(profile);
    profiles.push(profile);
    return profile;
  }

  /** The account's server starts an attempt that stands as `readState` says; returns how often it was asked. */
  function giveAttempt(profile: OpenCodeProfile, readState: (read: number) => ProviderSignInState | Promise<ProviderSignInState>, overrides: Partial<ProviderSignInAttempt> = {}): { reads: number; isCancelled: boolean } {
    const seen = { reads: 0, isCancelled: false };
    const attempt: ProviderSignInAttempt = {
      url: 'https://auth.example.test/authorize',
      deviceCode: 'ABCD-1234',
      isCodePasted: false,
      expiresAt: Number.POSITIVE_INFINITY,
      readState: async () => {
        seen.reads += 1;
        return readState(seen.reads);
      },
      submitCode: async () => {},
      cancel: async () => {
        seen.isCancelled = true;
      },
      ...overrides,
    };
    getOpenCodeProfileAdapter(profile).startProviderSignIn = async () => attempt;
    return seen;
  }

  const start = (profile: OpenCodeProfile) => login.startOpenCodeOAuthLogin(key, 'openai', 'device code', profile, wayId);

  before(() => {
    fs.mkdirSync(path.join(getTestDataDir(), 'opencode2'), { recursive: true });
    fs.writeFileSync(path.join(getTestDataDir(), 'opencode2', 'ACTIVE.json'), JSON.stringify({ gen: 'g1', pin: pinnedOpenCodeV2Version }));
    const binary = getOpenCodeV2BinaryPath(getTestDataDir());
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, `#!/bin/sh\n[ "$1" = --version ] && echo 'opencode v${pinnedOpenCodeV2Version}' && exit 0\necho "$@" >> '${launchMark}'\nexit 1\n`, { mode: 0o755 });
  });

  beforeEach(() => {
    profiles = [];
    lines = [];
    signedIn = [];
    sending = Promise.resolve();
    login = createAgentLogin({
      replyToThread: async (_key, text) => {
        await sending;
        lines.push(text);
        return lines.length;
      },
      deleteThreadMessage: async () => true,
      clearAuthNotice: () => {},
      execFileAsync: async () => ({ stdout: '' }),
      getTopicLabel: () => null,
      onOpenCodeAccountSignedIn: async ({ provider, account }) => {
        signedIn.push(`${provider} ${account}`);
      },
    });
  });

  afterEach(async () => {
    login.cancelPendingLogin(key);
    for (const profile of profiles) await removeOpenCodeAccount(profile);
  });

  test('no login outlives a removal, whether its server does not start or refuses to delete it; the name is free again', async () => {
    for (const refuse of [undefined, () => Promise.reject(new Error('refused'))]) {
      const account = createAccount('work', 'Work');
      if (refuse !== undefined) getOpenCodeProfileAdapter(account).deleteProviderLogins = refuse;
      const secretFile = path.join(account.dataHome, 'opencode.db');
      fs.writeFileSync(secretFile, 'a login');
      await removeOpenCodeAccount(account);
      assert.equal(fs.existsSync(path.dirname(account.dataHome)), false);
      assert.deepEqual(fs.readdirSync(path.join(getTestDataDir(), 'opencode2', 'removed')), []);
      assert.equal(getOpenCodeProfile(getTestDataDir(), account.id), undefined);
      profiles = [];
    }
  });

  test('an account removed while the topic is still told of its earlier sign-in gets no server', async () => {
    const [first, removed] = [createAccount('first', 'First'), createAccount('removed', 'Removed')];
    giveAttempt(first, () => ({ status: 'pending' }));
    await start(first);
    await waitUntil(() => lines.length === 2, 'the first sign-in to wait');
    let goOn = () => {};
    sending = new Promise((resolve) => {
      goOn = resolve;
    });
    const starting = start(removed);
    await sleep(50);
    const cancelled = login.cancelOpenCodeOAuthLoginsOfAccount(removed.id);
    await removeOpenCodeAccount(removed);
    goOn();
    await Promise.all([starting, cancelled]);
    await sleep(300);
    assert.equal(fs.existsSync(launchMark), false, 'no server was started');
    assert.ok(lines.some((line) => line.includes('Removed')), 'the topic is told that the account is gone');
  });

  test('a server that does not answer for a moment ends no sign-in', async () => {
    const profile = createAccount('work', 'Work');
    giveAttempt(profile, (read) => {
      if (read < 3) throw new Error('fetch failed');
      return { status: 'complete' };
    });
    await start(profile);
    await waitUntil(() => lines.length === 3, 'the sign-in to end');
    assert.match(lines[2], /^✅/);
    assert.deepEqual(signedIn, ['openai work']);
  });

  test('a sign-in found complete by two reads at once is told of once', async () => {
    const profile = createAccount('pasted', 'Pasted');
    let answer = (_state: ProviderSignInState) => {};
    const answered = new Promise<ProviderSignInState>((resolve) => {
      answer = resolve;
    });
    // The look every few seconds is under way when the code is refused, which looks again: the server had taken it already.
    const seen = giveAttempt(profile, () => answered, { deviceCode: null, isCodePasted: true, submitCode: async () => Promise.reject(new Error('used already')) });
    await start(profile);
    await waitUntil(() => seen.reads === 1, 'the first look');
    const submitted = login.submitOpenCodeOAuthReply(key, 'abcdef0123456789abcdef', 5);
    await waitUntil(() => seen.reads === 2, 'the second look');
    answer({ status: 'complete' });
    assert.equal(await submitted, true);
    await sleep(100);
    assert.deepEqual(signedIn, ['openai pasted']);
    assert.equal(lines.filter((line) => line.startsWith('✅')).length, 1);
  });

  test('one that failed, and one cancelled in the topic, are not told of as sign-ins', async () => {
    giveAttempt(createAccount('failed', 'Failed'), () => ({ status: 'failed', reason: 'refused' }));
    await start(profiles[0]);
    await waitUntil(() => lines.some((line) => line.includes('refused')), 'the failure');
    const cancelled = giveAttempt(createAccount('cancelled', 'Cancelled'), () => ({ status: 'pending' }));
    await start(profiles[1]);
    login.cancelPendingLogin(key);
    await waitUntil(() => cancelled.isCancelled, 'the cancel');
    assert.deepEqual(signedIn, []);
  });

  test('a server that stays away ends it, with the reason', async () => {
    const profile = createAccount('away', 'Away');
    const away = giveAttempt(profile, () => {
      throw new Error('fetch failed');
    });
    await start(profile);
    await waitUntil(() => lines.length === 3, 'the sign-in to be given up');
    assert.match(lines[2], /fetch failed/);
    assert.ok(away.reads > 1 && away.reads < 10, `asked ${away.reads} times`);
  });
});
