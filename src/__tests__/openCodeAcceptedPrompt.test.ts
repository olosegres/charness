/**
 * @description A message kept while OpenCode was not ready is gone from where it is kept only once the server took it: what OpenCode 1's
 * `sendInputUntilAccepted` says of each way a prompt can go. Who asks it: `openCodeHoldWiring.test.ts`; what is told of a prompt that was
 * not taken: `openCodeKeptPrompts.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import { OpenCodeAdapter, type OpenCodeSession } from '../adapters/openCodeAdapter';
import { keyToString, type SessionKey } from '../sessionKey';
import { createOpenCodeSessionFixture } from './openCodeSessionFixture';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '42' };

type Outcome = 'waiting' | 'accepted' | 'stopped' | `failed: ${string}`;

interface PostAnswer {
  resolve: () => void;
  reject: (error: Error) => void;
}

function createWorld() {
  const adapter = new OpenCodeAdapter();
  const posts: PostAnswer[] = [];
  const errors: string[] = [];
  const lost: string[][] = [];
  adapter.on('error', (_key: SessionKey, error: Error) => errors.push(error.message));
  adapter.on('messagesLost', (_key: SessionKey, texts: string[]) => lost.push(texts));
  // An abort is answered at once, a prompt when the test says so.
  adapter['apiRequest'] = ((_method: string, path: string) => (path.endsWith('/prompt_async')
    ? new Promise<void>((resolve, reject) => { posts.push({ resolve, reject }); })
    : Promise.resolve())) as OpenCodeAdapter['apiRequest'];
  const putSession = (overrides: Partial<OpenCodeSession> = {}): OpenCodeSession => {
    const session = createOpenCodeSessionFixture({ key, sessionId: 'ses_own', isModelInfoShown: true, ...overrides });
    adapter['sessions'].set(keyToString(key), session);
    return session;
  };
  const send = (): { read: () => Promise<Outcome> } => {
    let outcome: Outcome = 'waiting';
    void adapter.sendInputUntilAccepted(key, 'fix it', { isPersonInput: true }).then(
      (isAccepted) => { outcome = isAccepted ? 'accepted' : 'stopped'; },
      (error: Error) => { outcome = `failed: ${error.message}`; },
    );
    return { read: async () => { await waitForImmediate(); return outcome; } };
  };
  return { adapter, posts, errors, lost, putSession, send };
}

describe('a prompt whose sender must know that OpenCode took it', () => {
  let world: ReturnType<typeof createWorld>;
  beforeEach(() => { world = createWorld(); });

  /** A failed compaction of the bot's is being taken off the history: prompts wait for that. */
  const endingCompaction = { isBotCompactionInFlight: true, botCompactionOutcome: { isCompleted: false, reason: 'refused' } } as const;

  it('is accepted when the server has answered, not when it was sent', async () => {
    world.putSession();
    const sent = world.send();
    assert.equal(await sent.read(), 'waiting');
    assert.equal(world.posts.length, 1);
    world.posts[0]?.resolve();
    assert.equal(await sent.read(), 'accepted');
  });

  it('that the server did not take is a failure for its sender alone; an ordinary one is told in the topic as before', async () => {
    const session = world.putSession();
    const sent = world.send();
    await sent.read();
    world.posts[0]?.reject(new Error('fetch failed'));
    assert.equal(await sent.read(), 'failed: fetch failed');
    assert.deepEqual([world.errors, session.isBusy, session.unconsumedInputCount], [[], false, 0]);

    world.adapter.sendInput(key, 'and this');
    await waitForImmediate();
    world.posts[1]?.reject(new Error('fetch failed'));
    await waitForImmediate();
    assert.deepEqual(world.errors, ['fetch failed']);
  });

  it('stopped by the person ahead of its post is done with, and named to them', async () => {
    world.putSession(endingCompaction);
    const sent = world.send();
    assert.equal(await sent.read(), 'waiting');
    world.adapter.sendEscape(key);
    assert.equal(await sent.read(), 'stopped');
    assert.deepEqual([world.lost, world.posts.length], [[['fix it']], 0]);
  });

  it('waits for a restart of the server, and goes out after it', async () => {
    world.putSession();
    let endRestart = (): void => {};
    world.adapter['serverRestart'] = new Promise<boolean>((resolve) => { endRestart = () => resolve(true); });
    const sent = world.send();
    assert.equal(await sent.read(), 'waiting');
    world.adapter['serverRestart'] = null;
    endRestart();
    await sent.read();
    world.posts[0]?.resolve();
    assert.equal(await sent.read(), 'accepted');
  });

  it('with no conversation to go into was not taken', async () => {
    assert.equal(await world.send().read(), 'failed: the conversation was closed');
  });

  it('that waited for a compaction was not taken when the topic holds another conversation by then', async () => {
    const session = world.putSession(endingCompaction);
    const sent = world.send();
    await sent.read();
    world.putSession({ sessionId: 'ses_other' });
    await world.adapter['followBotCompaction'](session, async () => {});
    assert.equal(await sent.read(), 'failed: the conversation was closed');
    assert.equal(world.posts.length, 0);
  });

  it('that waited for the abort of a provider’s retry was not taken when the topic holds another conversation by then', async () => {
    world.putSession({ providerRetrySignature: 'overloaded' });
    const sent = world.send();
    world.putSession({ sessionId: 'ses_other' });
    assert.equal(await sent.read(), 'failed: the conversation was closed');
    assert.equal(world.posts.length, 0);
  });

  it('that waits for its post is input not taken in yet: a move to OpenCode 2 would hand it to the agent twice', async () => {
    world.putSession();
    world.adapter['serverRestart'] = new Promise<boolean>(() => {});
    assert.equal(world.adapter.checkHasUnconsumedInput(key), false);
    const sent = world.send();
    assert.equal(world.adapter.checkHasUnconsumedInput(key), true);
    world.adapter.sendEscape(key);
    assert.equal(await sent.read(), 'stopped');
    assert.equal(world.adapter.checkHasUnconsumedInput(key), false);
  });
});
