/**
 * @description The conversations a start of the bot leaves unopened (`openCodeReopening.ts`): no server that is silent holds up the
 * others, nothing put off is lost, and a topic that went another way meanwhile is left alone. The whole of it with a real start of the
 * bot: `openCodeSlowStartE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { createOpenCodeReopening } from '../openCodeReopening';
import { keyToString, type SessionKey } from '../sessionKey';

const topicA = makeTelegramKey(-1001111111111, 11);
const topicB = makeTelegramKey(-1001111111111, 12);
const topicOfWork = makeTelegramKey(-1001111111111, 13);
const names = new Map([[keyToString(topicA), 'A'], [keyToString(topicB), 'B'], [keyToString(topicOfWork), 'work']]);
const getName = (key: SessionKey): string => names.get(keyToString(key)) ?? '?';

const settleTicks = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

function createWorld() {
  const steps: string[] = [];
  const world = {
    steps,
    /** Accounts whose server answers. */
    up: new Set<string | null>([null, 'work']),
    /** Topics that went another way. */
    gone: new Set<string>(),
    reopen: (_key: SessionKey): Promise<void> => Promise.resolve(),
    bringServerUp: null as ((account: string | null) => Promise<void>) | null,
  };
  const reopening = createOpenCodeReopening({
    getAccountOf: (key) => (key === topicOfWork ? 'work' : null),
    checkIsStillDue: (key) => !world.gone.has(getName(key)),
    bringServerUp: async (account) => {
      if (world.bringServerUp !== null) return world.bringServerUp(account);
      if (!world.up.has(account)) throw new Error(`the server of ${account} is silent`);
    },
    setAwaitedSessions: (account, ids) => { steps.push(`awaited ${account}: ${ids.join(' ')}`); },
    runInLine: (_key, run) => run(),
    reopen: async (key) => {
      steps.push(`open ${getName(key)}`);
      await world.reopen(key);
    },
    onSettled: (key, sessionId) => { steps.push(`settled ${getName(key)} ${sessionId}`); },
    onAccountDone: (account) => { steps.push(`done ${account}`); },
    waitLimitMs: 60,
  });
  return { world, reopening };
}

describe('the conversations a start left unopened', () => {
  it('are opened one after another once their server answers, and what was put off follows each', async () => {
    const { world, reopening } = createWorld();
    reopening.leave(topicA, 'ses_a');
    reopening.leave(topicB, 'ses_b');
    assert.deepEqual([reopening.listLeft(), reopening.checkIsLeft(topicA)], [[topicA, topicB], true]);
    await Promise.all([reopening.reopenAccount(null), reopening.reopenAccount(null)]);
    assert.deepEqual(world.steps, ['awaited null: ses_a ses_b', 'open A', 'settled A ses_a', 'open B', 'settled B ses_b', 'awaited null: ', 'done null']);
    assert.deepEqual(reopening.listLeft(), []);
  });

  it('one silent server holds up its own topics only, and they stay for the next try', async () => {
    const { world, reopening } = createWorld();
    reopening.leave(topicA, 'ses_a');
    reopening.leave(topicOfWork, 'ses_w');
    world.up.delete('work');
    await Promise.all([assert.rejects(reopening.reopenAccount('work'), /is silent/), reopening.reopenAccount(null)]);
    assert.deepEqual([reopening.checkIsLeft(topicA), reopening.checkIsLeft(topicOfWork)], [false, true]);
    world.up.add('work');
    await reopening.reopenAccount('work');
    assert.ok(world.steps.includes('settled work ses_w'), `${world.steps}`);
  });

  it('a conversation that cannot be opened is settled all the same; one whose server went away under it stays', async () => {
    const { world, reopening } = createWorld();
    reopening.leave(topicA, 'ses_a');
    reopening.leave(topicB, 'ses_b');
    world.reopen = async (key) => {
      if (key === topicB) world.up.delete(null);
      throw new Error('no');
    };
    await assert.rejects(reopening.reopenAccount(null), /is silent/);
    assert.deepEqual([reopening.checkIsLeft(topicA), reopening.checkIsLeft(topicB)], [false, true]);
    assert.deepEqual(world.steps.filter((step) => step.startsWith('settled')), ['settled A ses_a']);
    assert.equal(world.steps.at(-1), 'awaited null: ', 'forms of others wait for it no longer');
  });

  it('a topic that went another way is not opened over it, and is not held', async () => {
    const { world, reopening } = createWorld();
    reopening.leave(topicA, 'ses_a');
    reopening.leave(topicB, 'ses_b');
    reopening.settleIfGone(topicA);
    assert.equal(reopening.checkIsLeft(topicA), true, 'it still has its conversation');
    world.gone.add('A');
    assert.equal(reopening.checkIsLeft(topicA), false);
    reopening.settleIfGone(topicA);
    assert.deepEqual(world.steps, ['settled A ses_a'], 'at once: its server may stay silent');
    await reopening.reopenAccount(null);
    assert.deepEqual(world.steps.filter((step) => /^(open|settled)/.test(step)), ['settled A ses_a', 'open B', 'settled B ses_b']);
  });

  it('counts as left until its opening is over, though its session is up a little earlier', async () => {
    const { world, reopening } = createWorld();
    reopening.leave(topicA, 'ses_a');
    world.reopen = async () => {
      world.gone.add('A');
      reopening.settleIfGone(topicA);
      assert.equal(reopening.checkIsLeft(topicA), true);
    };
    await reopening.reopenAccount(null);
    assert.equal(world.steps.filter((step) => step.startsWith('settled')).length, 1);
  });

  it('an update of the topic waits for it, a few seconds at most; one of another topic never', async () => {
    const { world, reopening } = createWorld();
    let endServerStart = (): void => {};
    world.bringServerUp = () => new Promise((resolve) => { endServerStart = resolve; });
    reopening.leave(topicA, 'ses_a');
    const round = reopening.reopenAccount(null);
    let isWaitOver = false;
    const wait = reopening.waitBriefly(topicA).then(() => { isWaitOver = true; });
    await reopening.waitBriefly(topicB);
    await settleTicks();
    assert.equal(isWaitOver, false);
    await wait;
    assert.equal(reopening.checkIsLeft(topicA), true, 'the limit ended the wait');
    const begunAt = Date.now();
    await reopening.waitBriefly(topicA);
    assert.ok(Date.now() - begunAt < 40, 'the limit counts from the first try, not from each update');
    world.bringServerUp = null;
    endServerStart();
    await round;
  });

  it('an update that waits goes on the moment the conversation is open', async () => {
    const { reopening } = createWorld();
    reopening.leave(topicA, 'ses_a');
    const begunAt = Date.now();
    const wait = reopening.waitBriefly(topicA);
    await reopening.reopenAccount(null);
    await wait;
    assert.ok(Date.now() - begunAt < 50);
  });
});
