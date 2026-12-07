/**
 * @description What a request opened while a usage limit is being DECIDED is told (`requests/limitWaitDecisions.ts`), over a REAL request
 * ledger whose create hook is wired the way the bot wires it (`announceLimitWaitToNewRequest`): the hook asks `getWaitForNewRequest`, and
 * the decision that ends in a wait tells every open request through `answerOpenRequestForLimitWait`. The process-level flow
 * (`jiraFallbackNoticeE2e.test.ts`) covers the decision that MOVES the conversation; a decision that ends in a wait cannot be raced there
 * (its window is the plan's usage read, tens of milliseconds), so the "none missed, none doubled" half is pinned here.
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

const issueKey: SessionKey = makeTelegramKey(-1001234567890, 42);
const otherIssueKey: SessionKey = makeTelegramKey(-1001234567890, 43);
const answerBody = 'Usage limit reached — the answer will come after 22:50.';
const resetAt = 1_700_000_000_000;
const idle: LimitEpisodeState = { armedLimitWait: null, isAutoResumeOffNoticed: false, isAutoResumeOn: true };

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

describe('LimitWaitDecisions: the create hook while the wait is being decided', () => {
  it('a request opened while the wait is being decided hears nothing from the hook, and exactly once from the decision that ends in a wait — none missed, none doubled', async () => {
    const decisions = new LimitWaitDecisions();
    const wait = createArmedWait(resetAt + 1000);
    let episode: LimitEpisodeState = idle;
    const { ledger, hookAnnouncements, deps } = await createWiredLedger((key) => decisions.getWaitForNewRequest(keyToString(key), episode));

    // A person's request is open when the limit hits: the hook finds no wait yet.
    const first = await ledger.createRequest(issueKey, { kind: 'message', attributes: { requester: 'first' } });
    // The limit is hit: the decision begins, and the wait is armed (the bot arms it right after calling the decision).
    const endDecision = decisions.begin(keyToString(issueKey), wait);
    episode = createArmedEpisode(wait);

    // A second person's request opens while the decision is under way (the move's re-spawn, the plan's usage read).
    const second = await ledger.createRequest(issueKey, { kind: 'message', attributes: { requester: 'second' } });
    await Promise.all(hookAnnouncements);
    assert.equal(deliveries.length, 0, 'the wait may still be cancelled by a move: it is no fact to tell yet');

    // The decision ends in a wait: the mark goes first, then every open request is told.
    endDecision();
    assert.equal(await answerOpenRequestForLimitWait(deps, issueKey, wait, answerBody), 'answered');
    assert.deepEqual(deliveries.map((delivery) => delivery.requestId).sort(), [first.id, second.id].sort(), 'both requests, the one opened mid-decision included');

    // A request opened after the decision is told by the hook, and nobody is told twice.
    const third = await ledger.createRequest(issueKey, { kind: 'message', attributes: { requester: 'third' } });
    await Promise.all(hookAnnouncements);
    assert.deepEqual(deliveries.map((delivery) => delivery.requestId).sort(), [first.id, second.id, third.id].sort());
    assert.equal(await answerOpenRequestForLimitWait(deps, issueKey, wait, answerBody), 'alreadyAnswered');
    assert.equal(deliveries.length, 3, 'each request heard the wait once');
  });

  it('without a decision under way the hook tells a request opened in an armed wait at once (the mark is what keeps it quiet)', async () => {
    const decisions = new LimitWaitDecisions();
    const wait = createArmedWait(resetAt + 1000);
    const { ledger, hookAnnouncements } = await createWiredLedger((key) => decisions.getWaitForNewRequest(keyToString(key), createArmedEpisode(wait)));
    const request = await ledger.createRequest(issueKey, { kind: 'message', attributes: { requester: 'person' } });
    await Promise.all(hookAnnouncements);
    assert.deepEqual(deliveries.map((delivery) => delivery.requestId), [request.id]);
  });
});

describe('LimitWaitDecisions: a mark belongs to one wait of one conversation', () => {
  it('a decision still finishing an earlier wait does not silence the wait a later limit armed (two limits in a row)', () => {
    const decisions = new LimitWaitDecisions();
    const earlier = createArmedWait(resetAt + 1000);
    const later = createArmedWait(resetAt + 9000);
    decisions.begin(keyToString(issueKey), earlier);

    assert.equal(decisions.getWaitForNewRequest(keyToString(issueKey), createArmedEpisode(earlier)), null, 'the earlier wait is under decision');
    assert.deepEqual(decisions.getWaitForNewRequest(keyToString(issueKey), createArmedEpisode(later)), later, 'the later one has no decision left to tell it: the hook does');
  });

  it('the auto-resume-off wait is held back while its decision runs, and told once it ended', () => {
    const decisions = new LimitWaitDecisions();
    const off: UsageLimitWait = { kind: 'autoResumeOff' };
    const offEpisode: LimitEpisodeState = { ...idle, isAutoResumeOffNoticed: true, isAutoResumeOn: false };
    const endDecision = decisions.begin(keyToString(issueKey), off);

    assert.equal(decisions.getWaitForNewRequest(keyToString(issueKey), offEpisode), null);
    endDecision();
    assert.deepEqual(decisions.getWaitForNewRequest(keyToString(issueKey), offEpisode), off);
  });

  it('another conversation\'s wait is not held back, and a wait stays held until every decision of it has ended', () => {
    const decisions = new LimitWaitDecisions();
    const wait = createArmedWait(resetAt + 1000);
    const endFirst = decisions.begin(keyToString(issueKey), wait);
    const endSecond = decisions.begin(keyToString(issueKey), wait);

    assert.deepEqual(decisions.getWaitForNewRequest(keyToString(otherIssueKey), createArmedEpisode(wait)), wait);
    endFirst();
    endFirst();
    assert.equal(decisions.getWaitForNewRequest(keyToString(issueKey), createArmedEpisode(wait)), null, 'the second decision still runs');
    endSecond();
    assert.deepEqual(decisions.getWaitForNewRequest(keyToString(issueKey), createArmedEpisode(wait)), wait);
  });
});

/**
 * A ledger whose create hook tells the new request what `getWaitToTell` answers, through the real answer of the limit wait. Each
 * announcement the hook starts is kept for the test to await.
 */
async function createWiredLedger(
  getWaitToTell: (key: SessionKey) => UsageLimitWait | null,
): Promise<{ ledger: RequestLedger; hookAnnouncements: Array<Promise<unknown>>; deps: LimitWaitAnswerDeps }> {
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
  return { ledger, hookAnnouncements, deps };
}
