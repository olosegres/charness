/**
 * @description The request ledger (`requests/requestLedger.ts`, core plan S2):
 * one open request per request GROUP (conversation + requester) in `state.json`,
 * closed requests in the `requests.jsonl` history, the supersede rule, and the
 * reload at boot.
 *
 * Every test uses a real `StateStore` over a temp `DATA_DIR` (with a fake HOME so
 * the legacy-migration probe never touches the real one) and a real history file,
 * so "survives a restart" is proven by building a SECOND store + ledger over the
 * same files, not by inspecting memory.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StateStore } from '../state';
import { keyToString, type SessionKey } from '../sessionKey';
import {
  RequestLedger,
  RequestLedgerNotLoadedError,
  parseClosedRequestLine,
  requestHistoryMaxBytes,
  requestPromptMaxLength,
  supersededRequestIdsMaxLength,
} from '../requests/requestLedger';
import { requestRequesterAttribute } from '../requests/requestGroup';
import type { ClosedRequestRecord, RequestOrigin } from '../requests/types';
import { RotatingJsonlFile } from '../utils/rotatingJsonlFile';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { makeTestKey, registerTestSessionKeyCodec } from '../connectors/test/sessionKeyCodec';
import { removeStoreFolder } from './stateStoreTestKit';

const topicKey: SessionKey = makeTelegramKey(-1001234567890, 42);
const otherTopicKey: SessionKey = makeTelegramKey(-1001234567890, 99);
const messageOrigin: RequestOrigin = { kind: 'message', attributes: {} };
const operatorOrigin: RequestOrigin = { kind: 'message', attributes: { [requestRequesterAttribute]: '424242' } };
const colleagueOrigin: RequestOrigin = { kind: 'message', attributes: { [requestRequesterAttribute]: '535353' } };
const trackerOrigin: RequestOrigin = { kind: 'trackerEvent', attributes: { issueKey: 'PROJ-123', triggerId: '10001' } };
const requestIdRe = /^req_[A-Za-z0-9_-]{8}$/;
const saveDebounceMs = 5;

let fakeHome: string;
let dataDir: string;
let historyPath: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.HOME;
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-requests-'));
  process.env.HOME = fakeHome;
  dataDir = path.join(fakeHome, 'data');
  historyPath = path.join(dataDir, 'requests.jsonl');
});

/** Every store a test made, flushed before its folder goes: a pending save would otherwise fail on the removed folder. */
let createdStores: StateStore[] = [];

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await removeStoreFolder(fakeHome, createdStores);
  createdStores = [];
});

async function createStore(): Promise<StateStore> {
  const store = new StateStore(dataDir, { saveDebounceMs });
  await store.init();
  createdStores.push(store);
  return store;
}

async function createLoadedLedger(store: StateStore, now: () => number = Date.now): Promise<RequestLedger> {
  const ledger = new RequestLedger({ store, history: new RotatingJsonlFile(historyPath, requestHistoryMaxBytes), now });
  await ledger.load();
  return ledger;
}

function readHistory(): ClosedRequestRecord[] {
  if (!fs.existsSync(historyPath)) return [];
  return fs
    .readFileSync(historyPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const record = parseClosedRequestLine(line);
      assert.ok(record, `history line did not parse: ${line}`);
      return record;
    });
}

describe('RequestLedger before load', () => {
  it('refuses every call until load() resolved, then whenLoaded resolves', async () => {
    const store = await createStore();
    const ledger = new RequestLedger({ store, history: new RotatingJsonlFile(historyPath, requestHistoryMaxBytes) });
    assert.equal(ledger.checkIsLoaded(), false);
    await assert.rejects(ledger.createRequest(topicKey, messageOrigin), RequestLedgerNotLoadedError);
    assert.throws(() => ledger.getRequest('req_AAAAAAAA'), RequestLedgerNotLoadedError);

    let isWhenLoadedResolved = false;
    const whenLoaded = ledger.whenLoaded().then(() => { isWhenLoadedResolved = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(isWhenLoadedResolved, false, 'whenLoaded must wait for load()');

    await ledger.load();
    await whenLoaded;
    assert.equal(ledger.checkIsLoaded(), true);
    assert.equal(ledger.getRequest('req_AAAAAAAA'), null);
  });

  it('an unreadable history rejects load() and leaves the ledger unloaded', async () => {
    const store = await createStore();
    fs.mkdirSync(historyPath, { recursive: true }); // a directory where the file should be
    const ledger = new RequestLedger({ store, history: new RotatingJsonlFile(historyPath, requestHistoryMaxBytes) });
    await assert.rejects(ledger.load());
    assert.equal(ledger.checkIsLoaded(), false);
  });
});

describe('RequestLedger requests', () => {
  it('creates an open request with a fresh id and zeroed counters, persisted per conversation', async () => {
    const createdAt = 1_000;
    const store = await createStore();
    const ledger = await createLoadedLedger(store, () => createdAt);

    const request = await ledger.createRequest(topicKey, trackerOrigin);

    assert.match(request.id, requestIdRe);
    assert.deepEqual(request, {
      id: request.id,
      origin: trackerOrigin,
      createdAt,
      progressAnswerCount: 0,
      silentTurnCount: 0,
      wakeCount: 0,
      isWakeStopped: false,
    });
    assert.deepEqual(store.getOpenRequest({ conversation: topicKey, requester: '' }), request);
    assert.deepEqual(ledger.getRequest(request.id), {
      isOpen: true,
      conversationKey: keyToString(topicKey),
      request,
    });
  });

  it('a new request in the same conversation supersedes the open one; other conversations are untouched', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);
    const first = await ledger.createRequest(topicKey, messageOrigin);
    const elsewhere = await ledger.createRequest(otherTopicKey, messageOrigin);

    const second = await ledger.createRequest(topicKey, messageOrigin);

    assert.notEqual(second.id, first.id);
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.id, second.id);
    assert.equal(ledger.getNewestOpenRequest(otherTopicKey)?.id, elsewhere.id);
    const firstLookup = ledger.getRequest(first.id);
    assert.equal(firstLookup?.isOpen, false);
    assert.equal(firstLookup?.isOpen === false ? firstLookup.request.closeReason : null, 'superseded');
    assert.deepEqual(readHistory().map((record) => [record.id, record.closeReason, record.conversationKey]), [
      [first.id, 'superseded', keyToString(topicKey)],
    ]);
  });

  it('requests created within the same millisecond stay oldest first, a superseding one included', async () => {
    // A frozen clock: every request gets the same millisecond, as two people writing at once can. Sorted by `createdAt`
    // alone, the tie fell back to the store's key order — where the operator's slot sits before the colleague's because
    // the operator's FIRST request claimed it — so the operator's newer request read as the older one.
    const store = await createStore();
    const frozenNowMs = Date.parse('2026-10-23T09:00:00.000Z');
    const ledger = await createLoadedLedger(store, () => frozenNowMs);
    await ledger.createRequest(topicKey, operatorOrigin);
    const colleague = await ledger.createRequest(topicKey, colleagueOrigin);
    const operatorSecond = await ledger.createRequest(topicKey, operatorOrigin);

    assert.deepEqual(ledger.listOpenRequestsOf(topicKey).map((request) => request.id), [colleague.id, operatorSecond.id], 'oldest first');
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.id, operatorSecond.id);
  });

  it('a new request supersedes only the SAME requester\'s open one; another requester\'s stays open beside it', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);
    const operatorFirst = await ledger.createRequest(topicKey, operatorOrigin);
    const colleague = await ledger.createRequest(topicKey, colleagueOrigin);

    const operatorSecond = await ledger.createRequest(topicKey, operatorOrigin);

    assert.deepEqual(ledger.listOpenRequestsOf(topicKey).map((request) => request.id), [colleague.id, operatorSecond.id], 'oldest first, one per requester');
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.id, operatorSecond.id);
    assert.equal(ledger.getRequest(colleague.id)?.isOpen, true, 'the colleague\'s request is untouched');
    assert.deepEqual(operatorSecond.supersededRequestIds, [operatorFirst.id], 'the new request names the one it replaced');
    assert.equal(colleague.supersededRequestIds, undefined);
    const closed = ledger.getRequest(operatorFirst.id);
    assert.equal(closed?.isOpen === false ? closed.request.closeReason : null, 'superseded');
    assert.equal(closed?.isOpen === false ? closed.request.supersededBy : null, operatorSecond.id, 'the history names the successor');
    assert.deepEqual(readHistory().map((record) => [record.id, record.supersededBy]), [[operatorFirst.id, operatorSecond.id]]);
  });

  it('a tracker mention request and a hand-over of the SAME requester share a group: the newer replaces the older; another person\'s stays', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);
    const handOver: RequestOrigin = { kind: 'trackerEvent', attributes: { issueKey: 'PROJ-123', triggerId: '100', [requestRequesterAttribute]: 'person-b' } };
    const mention: RequestOrigin = { kind: 'trackerMention', attributes: { issueKey: 'PROJ-123', triggerId: 'mention:10240', [requestRequesterAttribute]: 'person-b' } };
    const otherMention: RequestOrigin = { kind: 'trackerMention', attributes: { issueKey: 'PROJ-123', triggerId: 'mention:10241', [requestRequesterAttribute]: 'person-c' } };
    const bMention = await ledger.createRequest(topicKey, mention);
    const cMention = await ledger.createRequest(topicKey, otherMention);

    // A hand-over by B while B's mention request is open supersedes the mention request.
    const bHandOver = await ledger.createRequest(topicKey, handOver);
    assert.deepEqual(bHandOver.supersededRequestIds, [bMention.id]);
    assert.equal(ledger.getRequest(cMention.id)?.isOpen, true, 'C\'s mention request is untouched');

    // A second mention by the same person supersedes the older mention request.
    const bMentionAgain = await ledger.createRequest(topicKey, { ...mention, attributes: { ...mention.attributes, triggerId: 'mention:10242' } });
    assert.deepEqual(bMentionAgain.supersededRequestIds, [bMention.id, bHandOver.id], 'the chain of what this requester\'s newest request replaced');
    assert.equal(ledger.getRequest(bHandOver.id)?.isOpen, false);
    assert.deepEqual(ledger.listOpenRequestsOf(topicKey).map((request) => request.origin.kind), ['trackerMention', 'trackerMention']);
  });

  it('a closed mention request is read back from the history; an unknown origin kind is not', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);
    const request = await ledger.createRequest(topicKey, { kind: 'trackerMention', attributes: { issueKey: 'PROJ-123', triggerId: 'mention:10240' } });
    await ledger.closeRequest(request.id, 'final');
    const [closedLine] = readHistory();
    assert.equal(closedLine.origin.kind, 'trackerMention');
    assert.equal(parseClosedRequestLine(JSON.stringify(closedLine))?.origin.kind, 'trackerMention');
    assert.equal(parseClosedRequestLine(JSON.stringify({ ...closedLine, origin: { kind: 'trackerRumour', attributes: {} } })), null);
  });

  it('a requester who keeps writing builds the chain of replaced ids, newest kept up to the bound', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);
    const ids: string[] = [];
    for (let index = 0; index < supersededRequestIdsMaxLength + 2; index += 1) {
      const request = await ledger.createRequest(topicKey, operatorOrigin, { createPrompt: (id, superseded) => `${id}<${superseded.join(',')}` });
      if (index === 2) assert.deepEqual(request.supersededRequestIds, ids.slice(0, 2), 'the third names both earlier ones');
      if (index === 2) assert.equal(request.prompt, `${request.id}<${ids.slice(0, 2).join(',')}`, 'the kept prompt was built from the same ids');
      ids.push(request.id);
    }
    const newest = ledger.getNewestOpenRequest(topicKey);
    assert.deepEqual(newest?.supersededRequestIds, ids.slice(-supersededRequestIdsMaxLength - 1, -1));
    assert.equal(newest?.supersededRequestIds?.length, supersededRequestIdsMaxLength);
  });

  it('the time spans of a conversation\'s requests, with each one\'s origin: the open ones with no end, the closed ones with theirs — only this conversation\'s, and after a restart too', async () => {
    let clockMs = 1_000;
    const store = await createStore();
    const ledger = await createLoadedLedger(store, () => clockMs);
    const answered = await ledger.createRequest(topicKey, operatorOrigin);
    await ledger.createRequest(otherTopicKey, operatorOrigin);
    clockMs = 5_000;
    await ledger.closeRequest(answered.id, 'final');
    clockMs = 6_000;
    const colleague = await ledger.createRequest(topicKey, colleagueOrigin);
    clockMs = 7_000;
    const replacing = await ledger.createRequest(topicKey, colleagueOrigin);
    assert.deepEqual(ledger.listRequestWindowsOf(topicKey), [
      { startedAt: 1_000, endedAt: 5_000, isWakeStopped: false, origin: operatorOrigin },
      { startedAt: 6_000, endedAt: 7_000, isWakeStopped: false, origin: colleagueOrigin },
      { startedAt: 7_000, endedAt: null, isWakeStopped: false, origin: colleagueOrigin },
    ], `${colleague.id} was replaced by ${replacing.id}`);
    assert.deepEqual(ledger.listRequestWindowsOf(makeTelegramKey(-1001234567890, 7)), [], 'a conversation with no request');

    await ledger.updateOpenRequest(replacing.id, { isWakeStopped: true });
    assert.equal(ledger.listRequestWindowsOf(topicKey).at(-1)?.isWakeStopped, true, 'an open request the wake-up engine gave up on says so');

    await store.flush();
    const reloaded = await createLoadedLedger(await createStore(), () => clockMs);
    assert.deepEqual(reloaded.listRequestWindowsOf(topicKey).map((window) => [window.startedAt, window.endedAt]), [[1_000, 5_000], [6_000, 7_000], [7_000, null]]);
  });

  it('requests without a requester share one group — the rule the ledger had before requesters', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);
    const first = await ledger.createRequest(topicKey, messageOrigin);
    const second = await ledger.createRequest(topicKey, messageOrigin);
    assert.deepEqual(ledger.listOpenRequestsOf(topicKey).map((request) => request.id), [second.id]);
    assert.equal(ledger.getRequest(first.id)?.isOpen, false);
  });

  it('a request without a requester — one persisted before requesters existed — is superseded by the conversation\'s next request, whoever raised it', async () => {
    const storeBefore = await createStore();
    const ledgerBefore = await createLoadedLedger(storeBefore);
    const legacy = await ledgerBefore.createRequest(topicKey, messageOrigin);
    await storeBefore.flush();
    assert.ok(storeBefore.getOpenRequest({ conversation: topicKey, requester: '' }), 'persisted under the bare conversation key');

    const ledger = await createLoadedLedger(await createStore());
    const operator = await ledger.createRequest(topicKey, operatorOrigin, { createPrompt: (id, superseded) => `${id}<${superseded.join(',')}` });

    assert.deepEqual(ledger.listOpenRequestsOf(topicKey).map((request) => request.id), [operator.id], 'the requesterless one is gone');
    assert.deepEqual(operator.supersededRequestIds, [legacy.id], 'the new request names it');
    assert.equal(operator.prompt, `${operator.id}<${legacy.id}`, 'the kept prompt was built from the same ids');
    const closed = ledger.getRequest(legacy.id);
    assert.equal(closed?.isOpen === false ? closed.request.closeReason : null, 'superseded');
    assert.equal(closed?.isOpen === false ? closed.request.supersededBy : null, operator.id);
    assert.deepEqual(readHistory().map((record) => [record.id, record.closeReason, record.supersededBy]), [[legacy.id, 'superseded', operator.id]]);

    // A later request of ANOTHER requester finds nothing requesterless left: the operator's stays open beside it.
    const colleague = await ledger.createRequest(topicKey, colleagueOrigin);
    assert.deepEqual(ledger.listOpenRequestsOf(topicKey).map((request) => request.id), [operator.id, colleague.id]);
    assert.equal(colleague.supersededRequestIds, undefined);
  });

  it('concurrent requests in one conversation leave exactly one open and lose none', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);

    const created = await Promise.all([
      ledger.createRequest(topicKey, messageOrigin),
      ledger.createRequest(topicKey, messageOrigin),
      ledger.createRequest(topicKey, messageOrigin),
    ]);

    const openId = ledger.getNewestOpenRequest(topicKey)?.id;
    const supersededIds = readHistory().map((record) => record.id);
    assert.equal(supersededIds.length, 2);
    assert.deepEqual([openId, ...supersededIds].sort(), created.map((request) => request.id).sort());
  });

  it('closes an open request once; a second close and a close of an unknown id change nothing', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);
    const request = await ledger.createRequest(topicKey, messageOrigin);

    const closed = await ledger.closeRequest(request.id, 'final');

    assert.equal(closed?.closeReason, 'final');
    assert.equal(ledger.getNewestOpenRequest(topicKey), undefined);
    assert.equal(await ledger.closeRequest(request.id, 'cancelled'), null);
    assert.equal(await ledger.closeRequest('req_unknown0', 'cancelled'), null);
    assert.deepEqual(readHistory().map((record) => [record.id, record.closeReason]), [[request.id, 'final']]);
    assert.deepEqual(ledger.listOpenRequests(), []);
  });

  it('updates the counters of an open request, and never the successor of a superseded one', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);
    const first = await ledger.createRequest(topicKey, messageOrigin);

    const updated = await ledger.updateOpenRequest(first.id, { progressAnswerCount: 1, nextWakeAt: 5_000 });
    assert.equal(updated?.progressAnswerCount, 1);
    assert.equal(store.getOpenRequest({ conversation: topicKey, requester: '' })?.nextWakeAt, 5_000);

    const second = await ledger.createRequest(topicKey, messageOrigin);
    assert.equal(await ledger.updateOpenRequest(first.id, { silentTurnCount: 2 }), null);
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.silentTurnCount, 0);
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.id, second.id);
  });

  it('keys requests by any platform, not only Telegram', async () => {
    registerTestSessionKeyCodec();
    const trackerKey = makeTestKey('PROJ', 'PROJ-123');
    const store = await createStore();
    const ledger = await createLoadedLedger(store);

    const request = await ledger.createRequest(trackerKey, trackerOrigin);

    assert.deepEqual(ledger.listOpenRequests(), [{ key: trackerKey, group: { conversation: trackerKey, requester: '' }, request }]);
    assert.equal(ledger.getRequest(request.id)?.conversationKey, keyToString(trackerKey));
  });
});

describe('RequestLedger across a restart', () => {
  it('reloads the open set from state.json and knows closed requests from the history', async () => {
    const storeBefore = await createStore();
    const ledgerBefore = await createLoadedLedger(storeBefore);
    const stillOpen = await ledgerBefore.createRequest(topicKey, trackerOrigin);
    await ledgerBefore.updateOpenRequest(stillOpen.id, { wakeCount: 3, lastTurnActivityAt: 7_000 });
    const answered = await ledgerBefore.createRequest(otherTopicKey, messageOrigin);
    await ledgerBefore.closeRequest(answered.id, 'question');
    await storeBefore.flush();

    const ledgerAfter = await createLoadedLedger(await createStore());

    assert.deepEqual(ledgerAfter.getNewestOpenRequest(topicKey), { ...stillOpen, wakeCount: 3, lastTurnActivityAt: 7_000 });
    const answeredLookup = ledgerAfter.getRequest(answered.id);
    assert.equal(answeredLookup?.isOpen, false);
    assert.equal(answeredLookup?.isOpen === false ? answeredLookup.request.closeReason : null, 'question');
    assert.equal(ledgerAfter.getRequest('req_unknown0'), null);
  });

  it('drops an open entry the history already shows closed (crash between the two writes)', async () => {
    const storeBefore = await createStore();
    const ledgerBefore = await createLoadedLedger(storeBefore);
    const request = await ledgerBefore.createRequest(topicKey, messageOrigin);
    await storeBefore.flush();
    // The history line landed but the process died before state.json dropped the entry.
    const closedLine: ClosedRequestRecord = {
      ...request,
      conversationKey: keyToString(topicKey),
      closedAt: request.createdAt + 1,
      closeReason: 'final',
    };
    fs.appendFileSync(historyPath, `${JSON.stringify(closedLine)}\n`);

    const storeAfter = await createStore();
    assert.equal(storeAfter.getOpenRequest({ conversation: topicKey, requester: '' })?.id, request.id, 'precondition: still open on disk');
    const ledgerAfter = await createLoadedLedger(storeAfter);

    assert.equal(ledgerAfter.getNewestOpenRequest(topicKey), undefined);
    assert.equal(ledgerAfter.getRequest(request.id)?.isOpen, false);
  });

  it('skips unreadable history lines instead of failing the load', async () => {
    const storeBefore = await createStore();
    const ledgerBefore = await createLoadedLedger(storeBefore);
    const request = await ledgerBefore.createRequest(topicKey, messageOrigin);
    await ledgerBefore.closeRequest(request.id, 'final');
    const closedLine = readHistory()[0];
    const nonStringAttributeLine = {
      ...closedLine,
      id: 'req_badAttrs',
      origin: { kind: 'trackerEvent', attributes: { issueKey: 123 } },
    };
    fs.appendFileSync(
      historyPath,
      '{"id":"req_truncat\n{"id":"req_noReason","conversationKey":"x"}\n' +
        `${JSON.stringify(nonStringAttributeLine)}\n`,
    );

    const ledgerAfter = await createLoadedLedger(await createStore());

    assert.equal(ledgerAfter.getRequest(request.id)?.isOpen, false);
    assert.equal(ledgerAfter.getRequest('req_noReason'), null);
    assert.equal(ledgerAfter.getRequest('req_badAttrs'), null);
  });
});

describe('RequestLedger durability and the closed-id window', () => {
  it('a new request is on disk before its id is handed out — no flush, no debounce wait', async () => {
    // A long debounce: only an explicit durable save can make the file current.
    const store = new StateStore(dataDir, { saveDebounceMs: 60_000 });
    await store.init();
    const ledger = new RequestLedger({ store, history: new RotatingJsonlFile(historyPath, requestHistoryMaxBytes) });
    await ledger.load();

    const request = await ledger.createRequest(topicKey, messageOrigin);

    const onDisk: { openRequests?: Record<string, { id: string }> } = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'),
    );
    assert.equal(onDisk.openRequests?.[keyToString(topicKey)]?.id, request.id);
  });

  it('keeps only the most recent closed ids, at runtime and after a reload', async () => {
    const closedIndexMaxSize = 2;
    const store = await createStore();
    const ledger = new RequestLedger({
      store,
      history: new RotatingJsonlFile(historyPath, requestHistoryMaxBytes),
      closedIndexMaxSize,
    });
    await ledger.load();
    const closedIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const request = await ledger.createRequest(topicKey, messageOrigin);
      await ledger.closeRequest(request.id, 'final');
      closedIds.push(request.id);
    }

    assert.equal(ledger.getRequest(closedIds[0]), null, 'the oldest fell out of the window');
    assert.equal(ledger.getRequest(closedIds[1])?.isOpen, false);
    assert.equal(ledger.getRequest(closedIds[2])?.isOpen, false);

    const reloaded = new RequestLedger({
      store: await createStore(),
      history: new RotatingJsonlFile(historyPath, requestHistoryMaxBytes),
      closedIndexMaxSize,
    });
    await reloaded.load();
    assert.equal(reloaded.getRequest(closedIds[0]), null);
    assert.equal(reloaded.getRequest(closedIds[2])?.isOpen, false);
  });

  it('a functional update runs on the current request under the lock', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);
    const request = await ledger.createRequest(topicKey, messageOrigin);

    await Promise.all([1, 2, 3].map(() =>
      ledger.updateOpenRequest(request.id, (current) => ({ wakeCount: current.wakeCount + 1 })),
    ));

    assert.equal(ledger.getNewestOpenRequest(topicKey)?.wakeCount, 3);
  });
});

describe('RequestLedger create hook', () => {
  it('reports a new request once it is on disk, before its id is handed out', async () => {
    const store = new StateStore(dataDir, { saveDebounceMs: 60_000 });
    await store.init();
    const created: Array<{ conversationKey: string; requestId: string; isOnDisk: boolean }> = [];
    const ledger = new RequestLedger({
      store,
      history: new RotatingJsonlFile(historyPath, requestHistoryMaxBytes),
      onRequestCreated: (key, request) => {
        const onDisk: { openRequests?: Record<string, { id: string }> } = JSON.parse(
          fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'),
        );
        created.push({
          conversationKey: keyToString(key),
          requestId: request.id,
          isOnDisk: onDisk.openRequests?.[keyToString(key)]?.id === request.id,
        });
      },
    });
    await ledger.load();

    const request = await ledger.createRequest(topicKey, trackerOrigin);

    assert.deepEqual(created, [{ conversationKey: keyToString(topicKey), requestId: request.id, isOnDisk: true }]);
  });
});

describe('RequestLedger limit fields', () => {
  it('a closed request keeps its limit stop and answered wait in the history', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);
    const request = await ledger.createRequest(topicKey, messageOrigin);
    await ledger.updateOpenRequest(request.id, { isLimitStopped: true, limitWaitAnsweredFor: 'autoResumeOff' });

    await ledger.closeRequest(request.id, 'final');

    const [record] = readHistory();
    assert.equal(record?.isLimitStopped, true);
    assert.equal(record?.limitWaitAnsweredFor, 'autoResumeOff');
  });
});

describe('RequestLedger close history', () => {
  it('records every close exactly once, whatever closed it', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);

    const superseded = await ledger.createRequest(topicKey, messageOrigin);
    const answered = await ledger.createRequest(topicKey, messageOrigin);
    await ledger.closeRequest(answered.id, 'final');
    await ledger.closeRequest(answered.id, 'final');

    assert.deepEqual(
      readHistory().map((record) => [record.id, record.closeReason]),
      [[superseded.id, 'superseded'], [answered.id, 'final']],
    );
  });
});

describe('RequestLedger stored prompt (R21)', () => {
  it('a request keeps the prompt built from its own id — across a restart — and its history line never carries it', async () => {
    const store = await createStore();
    const ledger = await createLoadedLedger(store);
    const request = await ledger.createRequest(topicKey, messageOrigin, { createPrompt: (requestId) => `[Request ${requestId}] do it` });
    assert.equal(request.prompt, `[Request ${request.id}] do it`);
    const reloaded = await createLoadedLedger(await createStore());
    assert.equal(reloaded.getNewestOpenRequest(topicKey)?.prompt, `[Request ${request.id}] do it`);

    await reloaded.closeRequest(request.id, 'final');
    const [line] = fs.readFileSync(historyPath, 'utf8').split('\n');
    assert.ok(!line.includes('do it'), line);
    assert.equal(readHistory()[0].id, request.id);
  });

  it('a prompt over the cap is not kept (a wake-up then reminds)', async () => {
    const ledger = await createLoadedLedger(await createStore());
    const request = await ledger.createRequest(topicKey, messageOrigin, { createPrompt: () => 'x'.repeat(requestPromptMaxLength + 1) });
    assert.equal(request.prompt, undefined);
    const fits = await ledger.createRequest(topicKey, messageOrigin, { createPrompt: () => 'x'.repeat(requestPromptMaxLength) });
    assert.equal(fits.prompt?.length, requestPromptMaxLength);
  });
});

describe('RequestLedger alert release', () => {
  const alertRef = '777';

  function createReleasingLedger(store: StateStore, released: string[], isReleaseFailing = false): RequestLedger {
    return new RequestLedger({
      store,
      history: new RotatingJsonlFile(historyPath, requestHistoryMaxBytes),
      releaseAlert: async (alert) => {
        if (isReleaseFailing) throw new Error('telegram is unreachable');
        released.push(`${alert.conversationKey}#${alert.alertRef}`);
      },
    });
  }

  const flushMicrotasks = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const releasedRef = `${keyToString(topicKey)}#${alertRef}`;

  it('a recorded alert is on disk at once — no debounce wait', async () => {
    const store = new StateStore(dataDir, { saveDebounceMs: 60_000 });
    await store.init();
    const ledger = createReleasingLedger(store, []);
    await ledger.load();
    const request = await ledger.createRequest(topicKey, messageOrigin);

    assert.equal(await ledger.recordAlert(topicKey, request.id, alertRef), true);

    const onDisk: { openRequests?: Record<string, { alertRef?: string }> } = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'),
    );
    assert.equal(onDisk.openRequests?.[keyToString(topicKey)]?.alertRef, alertRef);
  });

  it('closing a request releases its alert, and only then forgets it', async () => {
    const store = await createStore();
    const released: string[] = [];
    const ledger = createReleasingLedger(store, released);
    await ledger.load();
    const request = await ledger.createRequest(topicKey, messageOrigin);
    await ledger.recordAlert(topicKey, request.id, alertRef);

    await ledger.closeRequest(request.id, 'final');
    await flushMicrotasks();

    assert.deepEqual(released, [releasedRef]);
    assert.deepEqual(store.getUnreleasedRequestAlerts(), {});
  });

  it('an alert recorded after its request closed is released at once', async () => {
    const store = await createStore();
    const released: string[] = [];
    const ledger = createReleasingLedger(store, released);
    await ledger.load();
    const request = await ledger.createRequest(topicKey, messageOrigin);
    await ledger.closeRequest(request.id, 'final');

    assert.equal(await ledger.recordAlert(topicKey, request.id, alertRef), false);
    await flushMicrotasks();

    assert.deepEqual(released, [releasedRef]);
  });

  it('a release that did not happen before the crash is done at the next load', async () => {
    const storeBefore = await createStore();
    const ledgerBefore = createReleasingLedger(storeBefore, [], true);
    await ledgerBefore.load();
    const request = await ledgerBefore.createRequest(topicKey, messageOrigin);
    await ledgerBefore.recordAlert(topicKey, request.id, alertRef);
    await ledgerBefore.closeRequest(request.id, 'final');
    await flushMicrotasks();
    await storeBefore.flush();
    assert.ok(storeBefore.getUnreleasedRequestAlerts()[request.id], 'precondition: still to release');

    const storeAfter = await createStore();
    const released: string[] = [];
    await createReleasingLedger(storeAfter, released).load();
    await flushMicrotasks();

    assert.deepEqual(released, [releasedRef]);
    assert.deepEqual(storeAfter.getUnreleasedRequestAlerts(), {});
  });

  it('an open entry with an alert that the history shows closed has its alert released at load', async () => {
    const storeBefore = await createStore();
    const ledgerBefore = createReleasingLedger(storeBefore, []);
    await ledgerBefore.load();
    const request = await ledgerBefore.createRequest(topicKey, messageOrigin);
    await ledgerBefore.recordAlert(topicKey, request.id, alertRef);
    // The history line landed but the process died before state.json dropped the entry.
    const closedLine: ClosedRequestRecord = {
      ...request,
      alertRef,
      conversationKey: keyToString(topicKey),
      closedAt: request.createdAt + 1,
      closeReason: 'final',
    };
    fs.appendFileSync(historyPath, `${JSON.stringify(closedLine)}\n`);

    const storeAfter = await createStore();
    const released: string[] = [];
    const ledgerAfter = createReleasingLedger(storeAfter, released);
    await ledgerAfter.load();
    await flushMicrotasks();

    assert.equal(ledgerAfter.getNewestOpenRequest(topicKey), undefined);
    assert.deepEqual(released, [releasedRef]);
    assert.deepEqual(storeAfter.getUnreleasedRequestAlerts(), {});
  });
});

describe('what became of a request\'s prompt (Jira prompt context C4)', () => {
  /** A ledger that records every prompt-settled event as `<request id> <outcome>`. */
  async function createRecordingLedger(events: string[]): Promise<RequestLedger> {
    const ledger = new RequestLedger({
      store: await createStore(),
      history: new RotatingJsonlFile(historyPath, requestHistoryMaxBytes),
      onPromptSettled: (key, requestId, outcome) => events.push(`${keyToString(key)} ${requestId} ${outcome}`),
    });
    await ledger.load();
    return ledger;
  }

  it('taken in when the flag is first set — once, however often it is set again', async () => {
    const events: string[] = [];
    const ledger = await createRecordingLedger(events);
    const request = await ledger.createRequest(topicKey, trackerOrigin, { createPrompt: () => 'the prompt' });
    await ledger.updateOpenRequest(request.id, { silentTurnCount: 1 });
    assert.deepEqual(events, [], 'another change says nothing');
    await ledger.updateOpenRequest(request.id, { isPromptTakenIn: true });
    await ledger.updateOpenRequest(request.id, (current) => ({ isPromptTakenIn: true, wakeCount: current.wakeCount + 1 }));
    assert.deepEqual(events, [`${keyToString(topicKey)} ${request.id} takenIn`]);
    await ledger.closeRequest(request.id, 'final');
    assert.equal(events.length, 1, 'its close changes nothing: it was taken in already');
  });

  it('taken in when its own question or final answer closes it before the flag was set', async () => {
    for (const reason of ['final', 'question'] as const) {
      const events: string[] = [];
      const ledger = await createRecordingLedger(events);
      const request = await ledger.createRequest(topicKey, trackerOrigin, { createPrompt: () => 'p' });
      await ledger.closeRequest(request.id, reason);
      assert.deepEqual(events, [`${keyToString(topicKey)} ${request.id} takenIn`], reason);
    }
  });

  it('dropped when it is cancelled, or superseded by the same requester\'s next request, before it was taken in', async () => {
    const events: string[] = [];
    const ledger = await createRecordingLedger(events);
    const cancelled = await ledger.createRequest(topicKey, trackerOrigin, { createPrompt: () => 'p' });
    await ledger.closeRequest(cancelled.id, 'cancelled');
    const first = await ledger.createRequest(otherTopicKey, operatorOrigin, { createPrompt: () => 'p' });
    const second = await ledger.createRequest(otherTopicKey, operatorOrigin, { createPrompt: () => 'p' });
    assert.deepEqual(events, [`${keyToString(topicKey)} ${cancelled.id} dropped`, `${keyToString(otherTopicKey)} ${first.id} dropped`]);
    assert.notEqual(first.id, second.id);
  });

  it('a requesterless request superseded by a person\'s is dropped too; one already taken in is not', async () => {
    const events: string[] = [];
    const ledger = await createRecordingLedger(events);
    const requesterless = await ledger.createRequest(topicKey, messageOrigin, { createPrompt: () => 'p' });
    await ledger.createRequest(topicKey, operatorOrigin, { createPrompt: () => 'p' });
    assert.deepEqual(events, [`${keyToString(topicKey)} ${requesterless.id} dropped`]);
    const takenIn = await ledger.createRequest(otherTopicKey, colleagueOrigin, { createPrompt: () => 'p' });
    await ledger.updateOpenRequest(takenIn.id, { isPromptTakenIn: true });
    await ledger.createRequest(otherTopicKey, colleagueOrigin, { createPrompt: () => 'p' });
    assert.deepEqual(events.slice(1), [`${keyToString(otherTopicKey)} ${takenIn.id} takenIn`], 'its supersede says nothing more');
  });

  it('a request that is not open says nothing', async () => {
    const events: string[] = [];
    const ledger = await createRecordingLedger(events);
    assert.equal(await ledger.updateOpenRequest('req_unknown1', { isPromptTakenIn: true }), null);
    assert.equal(await ledger.closeRequest('req_unknown1', 'final'), null);
    assert.deepEqual(events, []);
  });
});


describe('onRequestClosed — what the task-agent slots hear (D10)', () => {
  async function createLedgerRecordingCloses(closed: string[]): Promise<RequestLedger> {
    const ledger = new RequestLedger({
      store: await createStore(),
      history: new RotatingJsonlFile(historyPath, requestHistoryMaxBytes),
      onRequestClosed: (record) => closed.push(`${record.id} ${record.origin.kind} ${record.closeReason}`),
    });
    await ledger.load();
    return ledger;
  }

  it('every way a request leaves the open set is reported once — an answer, a question, a cancel and a supersede', async () => {
    const closed: string[] = [];
    const ledger = await createLedgerRecordingCloses(closed);
    const answered = await ledger.createRequest(topicKey, trackerOrigin, { createPrompt: () => 'p' });
    await ledger.closeRequest(answered.id, 'final');
    const asked = await ledger.createRequest(topicKey, trackerOrigin, { createPrompt: () => 'p' });
    await ledger.closeRequest(asked.id, 'question');
    const cancelled = await ledger.createRequest(topicKey, trackerOrigin, { createPrompt: () => 'p' });
    await ledger.closeRequest(cancelled.id, 'cancelled');
    const replaced = await ledger.createRequest(otherTopicKey, operatorOrigin, { createPrompt: () => 'p' });
    await ledger.createRequest(otherTopicKey, operatorOrigin, { createPrompt: () => 'p' });
    assert.deepEqual(closed, [
      `${answered.id} trackerEvent final`,
      `${asked.id} trackerEvent question`,
      `${cancelled.id} trackerEvent cancelled`,
      `${replaced.id} message superseded`,
    ]);
  });

  it('a request that is not open, and the reload at boot, report nothing', async () => {
    const closed: string[] = [];
    const ledger = await createLedgerRecordingCloses(closed);
    const request = await ledger.createRequest(topicKey, trackerOrigin, { createPrompt: () => 'p' });
    await ledger.closeRequest(request.id, 'final');
    assert.equal(await ledger.closeRequest(request.id, 'final'), null);
    assert.equal(closed.length, 1, 'closed twice, reported once');
    const reloaded: string[] = [];
    await createLedgerRecordingCloses(reloaded);
    assert.deepEqual(reloaded, [], 'indexing the history at boot closes nothing');
  });
});

describe('onRequestWakeStopped — the wake-up engine giving up (D10)', () => {
  async function createLedgerRecordingGiveUps(giveUps: string[]): Promise<RequestLedger> {
    const ledger = new RequestLedger({
      store: await createStore(),
      history: new RotatingJsonlFile(historyPath, requestHistoryMaxBytes),
      onRequestWakeStopped: (key, request) => giveUps.push(`${keyToString(key)} ${request.id} ${request.origin.kind} ${request.isWakeStopped}`),
    });
    await ledger.load();
    return ledger;
  }

  it('reported once, when isWakeStopped turns true — by a patch or by a function — with the request as it now stands; the request stays open', async () => {
    const giveUps: string[] = [];
    const ledger = await createLedgerRecordingGiveUps(giveUps);
    const byPatch = await ledger.createRequest(topicKey, trackerOrigin, { createPrompt: () => 'p' });
    await ledger.updateOpenRequest(byPatch.id, { isWakeStopped: true, nextWakeAt: undefined });
    assert.deepEqual(giveUps, [`${keyToString(topicKey)} ${byPatch.id} trackerEvent true`]);
    assert.ok(ledger.getOpenRequestById(byPatch.id), 'given up, not closed');
    const byFunction = await ledger.createRequest(otherTopicKey, trackerOrigin, { createPrompt: () => 'p' });
    await ledger.updateOpenRequest(byFunction.id, () => ({ isWakeStopped: true }));
    assert.equal(giveUps.length, 2);
  });

  it('other updates, a second give-up of the same request and an update of a closed request report nothing', async () => {
    const giveUps: string[] = [];
    const ledger = await createLedgerRecordingGiveUps(giveUps);
    const request = await ledger.createRequest(topicKey, trackerOrigin, { createPrompt: () => 'p' });
    await ledger.updateOpenRequest(request.id, { silentTurnCount: 1 });
    await ledger.updateOpenRequest(request.id, { isWakeStopped: false });
    assert.deepEqual(giveUps, []);
    await ledger.updateOpenRequest(request.id, { isWakeStopped: true });
    await ledger.updateOpenRequest(request.id, { isWakeStopped: true, wakeCount: 3 });
    assert.equal(giveUps.length, 1, 'only the change reports');
    await ledger.closeRequest(request.id, 'cancelled');
    await ledger.updateOpenRequest(request.id, { isWakeStopped: true });
    assert.equal(giveUps.length, 1);
  });
});

describe('RequestLedger — the task pause\'s stamps (S4b)', () => {
  const issueKey = makeTestKey('PROJ', 'PROJ-7');
  const handOver = (requester: string, triggerId: string): RequestOrigin => ({ kind: 'trackerEvent', attributes: { issueKey: 'PROJ-7', triggerId, [requestRequesterAttribute]: requester } });
  const answerOnlyMention: RequestOrigin = { kind: 'trackerMention', attributes: { issueKey: 'PROJ-7', triggerId: 'mention:9', [requestRequesterAttribute]: 'carol' } };

  beforeEach(() => { registerTestSessionKeyCodec(); });

  it('a person\'s request stamps the conversation\'s other slot-holding requests, never itself when it is new', async () => {
    let nowMs = 1_000;
    const ledger = await createLoadedLedger(await createStore(), () => nowMs);
    const first = await ledger.createRequest(issueKey, handOver('alice', '100'), { isPersonWord: true });
    assert.equal(first.lastPersonWordAt, undefined, 'its own start never protects it');
    assert.equal(first.startedAt, undefined);
    nowMs = 5_000;
    const mention = await ledger.createRequest(issueKey, answerOnlyMention, { isPersonWord: true });
    const after = ledger.listOpenRequestsOf(issueKey);
    assert.equal(after.find((request) => request.id === first.id)?.lastPersonWordAt, 5_000);
    assert.equal(after.find((request) => request.id === mention.id)?.lastPersonWordAt, undefined);
  });

  it('a newer hand-over by the same requester keeps the start of the one it replaced and stamps its own', async () => {
    let nowMs = 1_000;
    const ledger = await createLoadedLedger(await createStore(), () => nowMs);
    await ledger.createRequest(issueKey, handOver('alice', '100'), { isPersonWord: true });
    nowMs = 9_000;
    const newer = await ledger.createRequest(issueKey, handOver('alice', '200'), { isPersonWord: true });
    assert.equal(newer.startedAt, 1_000);
    assert.equal(newer.lastPersonWordAt, 9_000);
  });

  it('a re-open of the same trigger (a restart before its post settled) keeps the start and stamps nothing', async () => {
    let nowMs = 1_000;
    const ledger = await createLoadedLedger(await createStore(), () => nowMs);
    const other = await ledger.createRequest(issueKey, handOver('bob', '50'), { isPersonWord: true });
    const first = await ledger.createRequest(issueKey, handOver('alice', '100'), { isPersonWord: true });
    const otherStampAfterFirst = ledger.listOpenRequestsOf(issueKey).find((request) => request.id === other.id)?.lastPersonWordAt;
    nowMs = 9_000;
    const reopened = await ledger.createRequest(issueKey, handOver('alice', '100'), { isPersonWord: true });
    assert.equal(reopened.startedAt, first.createdAt);
    assert.equal(reopened.lastPersonWordAt, undefined);
    assert.equal(ledger.listOpenRequestsOf(issueKey).find((request) => request.id === other.id)?.lastPersonWordAt, otherStampAfterFirst, 'the other request is not stamped again');
  });

  it('a request created without a person\'s word stamps nothing; one replacing a marked request carries the resume\'s mark', async () => {
    let nowMs = 1_000;
    const ledger = await createLoadedLedger(await createStore(), () => nowMs);
    const first = await ledger.createRequest(issueKey, handOver('alice', '100'));
    ledger.updateOpenRequestsOfSync(issueKey, () => ({ isResumePromptPending: true, resumedAt: 2_000 }));
    nowMs = 3_000;
    await ledger.createRequest(issueKey, handOver('bob', '300'));
    assert.equal(ledger.listOpenRequestsOf(issueKey).find((request) => request.id === first.id)?.lastPersonWordAt, undefined);
    const replacing = await ledger.createRequest(issueKey, handOver('alice', '400'));
    assert.equal(replacing.isResumePromptPending, true);
    assert.equal(replacing.resumedAt, 2_000);
  });

  it('a replaced request of a tracker\'s queue (S4c: an offer, a reply) is not named by the request that replaces it', async () => {
    const ledger = await createLoadedLedger(await createStore());
    const offer = await ledger.createRequest(issueKey, { kind: 'trackerMention', attributes: { issueKey: 'PROJ-7', triggerId: 'queue:1', [requestRequesterAttribute]: 'alice', queue: 'offer' } });
    const handOverRequest = await ledger.createRequest(issueKey, handOver('alice', '100'), { isPersonWord: true });
    assert.equal(handOverRequest.supersededRequestIds, undefined);
    const closed = ledger.getRequest(offer.id);
    assert.equal(closed?.isOpen === false ? closed.request.closeReason : null, 'superseded', 'still closed as replaced');
  });

  it('updateOpenRequestsOfSync changes every open request of the conversation in one tick, and only those the update names', async () => {
    const ledger = await createLoadedLedger(await createStore());
    const handOverRequest = await ledger.createRequest(issueKey, handOver('alice', '100'));
    const mention = await ledger.createRequest(issueKey, answerOnlyMention);
    const otherConversation = await ledger.createRequest(topicKey, messageOrigin);
    const changed = ledger.updateOpenRequestsOfSync(issueKey, (request) => (request.id === mention.id ? null : { isPriorityPaused: true, pausedAt: 7 }));
    assert.deepEqual(changed.map((request) => request.id), [handOverRequest.id]);
    assert.equal(ledger.getOpenRequestById(handOverRequest.id)?.request.isPriorityPaused, true);
    assert.equal(ledger.getOpenRequestById(mention.id)?.request.isPriorityPaused, undefined);
    assert.equal(ledger.getOpenRequestById(otherConversation.id)?.request.isPriorityPaused, undefined);
    ledger.updateOpenRequestsOfSync(issueKey, () => ({ isPriorityPaused: undefined, pausedAt: undefined }));
    assert.equal(ledger.getOpenRequestById(handOverRequest.id)?.request.isPriorityPaused, undefined);
  });
});
