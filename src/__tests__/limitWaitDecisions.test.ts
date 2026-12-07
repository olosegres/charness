/**
 * @description The marks of a usage-limit wait that is being DECIDED (`requests/limitWaitDecisions.ts`): what the ledger's create hook
 * tells a request opened while the decision runs and after it ended, and whose wait a mark is. The hook is wired the way the bot wires it
 * (`announceLimitWaitToNewRequest`: it asks `getWaitForNewRequest` and tells through `answerOpenRequestForLimitWait`) over a REAL request
 * ledger. What the process-level flow reaches is NOT repeated here: `jiraFallbackNoticeE2e.test.ts` (the step «the move cannot be made …»)
 * has a decision end in a wait while a second person's request opens, and asserts both requests are told exactly once — the one opened
 * mid-decision included — and none before the decision. Here is what no flow reaches: the hook after the decision ended, and the
 * identity of a mark (two limits in a row, with the wait armed or with «wait for reset» off).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StateStore } from '../state';
import { removeStoreFolder } from './stateStoreTestKit';
import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import { RequestLedger, requestHistoryMaxBytes } from '../requests/requestLedger';
import { answerOpenRequestForLimitWait, type LimitEpisodeState, type LimitWaitAnswerDeps, type UsageLimitWait } from '../requests/limitWaitAnswer';
import { LimitWaitDecisions } from '../requests/limitWaitDecisions';
import type { AnswerSink, RequestAnswerDelivery } from '../platform/answerSink';
import { RotatingJsonlFile } from '../utils/rotatingJsonlFile';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';

const conversationKey: SessionKey = makeTelegramKey(-1001234567890, 42);
const otherConversationKey: SessionKey = makeTelegramKey(-1001234567890, 43);
const answerBody = 'Usage limit reached — the answer will come after 22:50.';
const resetAt = 1_700_000_000_000;
const idle: LimitEpisodeState = { armedLimitWait: null, isAutoResumeOffNoticed: false, isAutoResumeOn: true };
/** What the episode reads while a limit was hit with «wait for reset» off and the operator has not written since. */
const offEpisode: LimitEpisodeState = { ...idle, isAutoResumeOffNoticed: true, isAutoResumeOn: false };
const autoResumeOffWait: UsageLimitWait = { kind: 'autoResumeOff' };
/** The episode ids of two decisions of one conversation, in the order the limits came (the bot passes `Date.now()` for a wait-off decision). */
const firstEpisodeId = 1_700_000_100_000;
const secondEpisodeId = 1_700_000_200_000;

type ArmedWait = Extract<UsageLimitWait, { kind: 'afterReset' }>;

function createArmedWait(fireAt: number): ArmedWait {
  return { kind: 'afterReset', resetAt, fireAt };
}

function createArmedEpisode(wait: ArmedWait): LimitEpisodeState {
  return { ...idle, armedLimitWait: { fireAt: wait.fireAt, wait } };
}

let fakeHome: string;
let originalHome: string | undefined;
let deliveries: RequestAnswerDelivery[];
let openStores: StateStore[];

beforeEach(() => {
  originalHome = process.env.HOME;
  openStores = [];
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-limitdecisions-'));
  process.env.HOME = fakeHome;
  deliveries = [];
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await removeStoreFolder(fakeHome, openStores);
});

describe('LimitWaitDecisions: the create hook around a decision', () => {
  it('the hook stays quiet while the wait is being decided, and tells a request opened after the decision ended', async () => {
    const decisions = new LimitWaitDecisions();
    const wait = createArmedWait(resetAt + 1000);
    const { ledger, hookAnnouncements } = await createWiredLedger((key) => decisions.getWaitForNewRequest(keyToString(key), createArmedEpisode(wait)));
    const endDecision = decisions.begin(keyToString(conversationKey), wait, wait.fireAt);

    // The wait may still be cancelled by a move: it is no fact to tell yet.
    await ledger.createRequest(conversationKey, { kind: 'message', attributes: { requester: 'during' } });
    await Promise.all(hookAnnouncements);
    assert.equal(deliveries.length, 0, 'a request opened mid-decision was told by the hook');

    // The decision tells the requests open when it ends; one opened from then on is told by the hook, once.
    endDecision();
    const after = await ledger.createRequest(conversationKey, { kind: 'message', attributes: { requester: 'after' } });
    await Promise.all(hookAnnouncements);
    assert.equal(deliveries.filter((delivery) => delivery.requestId === after.id).length, 1, 'a request opened after the decision is told once');
  });
});

describe('LimitWaitDecisions: a mark belongs to one wait of one conversation', () => {
  it('a decision still finishing an earlier wait does not silence the wait a later limit armed (two limits in a row)', () => {
    const decisions = new LimitWaitDecisions();
    const earlier = createArmedWait(resetAt + 1000);
    const later = createArmedWait(resetAt + 9000);
    decisions.begin(keyToString(conversationKey), earlier, earlier.fireAt);

    assert.equal(decisions.getWaitForNewRequest(keyToString(conversationKey), createArmedEpisode(earlier)), null, 'the earlier wait is under decision');
    assert.deepEqual(decisions.getWaitForNewRequest(keyToString(conversationKey), createArmedEpisode(later)), later, 'the later one has no decision left to tell it: the hook does');
  });

  it('the auto-resume-off wait is held back while its decision runs, and told once it ended', () => {
    const decisions = new LimitWaitDecisions();
    const endDecision = decisions.begin(keyToString(conversationKey), autoResumeOffWait, firstEpisodeId);

    assert.equal(decisions.getWaitForNewRequest(keyToString(conversationKey), offEpisode), null);
    endDecision();
    assert.deepEqual(decisions.getWaitForNewRequest(keyToString(conversationKey), offEpisode), autoResumeOffWait);
  });

  it('with «wait for reset» off, a decision still finishing a move does not silence the wait a later limit left (two limits in a row)', () => {
    const decisions = new LimitWaitDecisions();
    // The first limit's decision moves the conversation and is still resuming it; the other account hits ITS limit at once, and the second
    // decision ends in a wait. A request opened after that has no decision left to tell it but the hook.
    const endFirst = decisions.begin(keyToString(conversationKey), autoResumeOffWait, firstEpisodeId);
    const endSecond = decisions.begin(keyToString(conversationKey), autoResumeOffWait, secondEpisodeId);
    endSecond();

    assert.deepEqual(decisions.getWaitForNewRequest(keyToString(conversationKey), offEpisode), autoResumeOffWait, 'the wait of the second limit is the hook\'s to tell');
    endFirst();
    assert.deepEqual(decisions.getWaitForNewRequest(keyToString(conversationKey), offEpisode), autoResumeOffWait);
  });

  it('with «wait for reset» off, the newest decision keeps the wait quiet until it ended, whichever of two overlapping decisions ended first', () => {
    const decisions = new LimitWaitDecisions();
    const endFirst = decisions.begin(keyToString(conversationKey), autoResumeOffWait, firstEpisodeId);
    const endRepeat = decisions.begin(keyToString(conversationKey), autoResumeOffWait, secondEpisodeId);

    endFirst();
    assert.equal(decisions.getWaitForNewRequest(keyToString(conversationKey), offEpisode), null, 'the newer decision still runs');
    endRepeat();
    assert.deepEqual(decisions.getWaitForNewRequest(keyToString(conversationKey), offEpisode), autoResumeOffWait);
  });

  it('another conversation\'s wait is not held back, and a wait stays held until every decision of it has ended', () => {
    const decisions = new LimitWaitDecisions();
    const wait = createArmedWait(resetAt + 1000);
    const endFirst = decisions.begin(keyToString(conversationKey), wait, wait.fireAt);
    const endSecond = decisions.begin(keyToString(conversationKey), wait, wait.fireAt);

    assert.deepEqual(decisions.getWaitForNewRequest(keyToString(otherConversationKey), createArmedEpisode(wait)), wait);
    endFirst();
    endFirst();
    assert.equal(decisions.getWaitForNewRequest(keyToString(conversationKey), createArmedEpisode(wait)), null, 'the second decision still runs');
    endSecond();
    assert.deepEqual(decisions.getWaitForNewRequest(keyToString(conversationKey), createArmedEpisode(wait)), wait);
  });
});

/**
 * A ledger whose create hook tells the new request what `getWaitToTell` answers, through the real answer of the limit wait. Each
 * announcement the hook starts is kept for the test to await.
 */
async function createWiredLedger(
  getWaitToTell: (key: SessionKey) => UsageLimitWait | null,
): Promise<{ ledger: RequestLedger; hookAnnouncements: Array<Promise<unknown>> }> {
  const dataDir = path.join(fakeHome, 'data');
  const store = new StateStore(dataDir, { saveDebounceMs: 5 });
  openStores.push(store);
  await store.init();
  const sink: AnswerSink = {
    deliverAnswer: async (_key, delivery) => {
      deliveries.push(delivery);
      return { ok: true };
    },
    deliverAlert: async () => ({ ok: true }),
    releaseAlert: async () => {},
  };
  const hookAnnouncements: Array<Promise<unknown>> = [];
  const ledger = new RequestLedger({
    store,
    history: new RotatingJsonlFile(path.join(dataDir, 'requests.jsonl'), requestHistoryMaxBytes),
    onRequestCreated: (key) => {
      const wait = getWaitToTell(key);
      if (wait) hookAnnouncements.push(answerOpenRequestForLimitWait(deps, key, wait, answerBody));
    },
  });
  await ledger.load();
  const deps: LimitWaitAnswerDeps = {
    ledger,
    engine: { stopWakingForLimitWait: async () => {} },
    answerSinks: new Map([['telegram', sink]]),
  };
  return { ledger, hookAnnouncements };
}
