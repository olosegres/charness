/**
 * @description The store's record of the messages the agent posted in a topic (`StateStore.recordAgentMessageIds` /
 * `checkIsAgentMessageId`): the only messages a `reply_to` may name. It survives a restart and `/clear_messages`, belongs to its
 * topic, is capped, goes with the topic's binding, and a hand-edited list is never trusted.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StateStore } from '../state';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { agentMessageIdsPerConversationCap } from '../utils/agentMessageIds';
import { removeStoreFolder } from './stateStoreTestKit';

const threadA: SessionKey = makeTelegramKey(-1001111111111, 11);
const threadB: SessionKey = makeTelegramKey(-1001111111111, 22);

describe('StateStore: the ids of the agent\'s messages', () => {
  let dataDir: string;
  let fakeHome: string;
  let originalHome: string | undefined;
  let createdStores: StateStore[] = [];

  async function createStore(): Promise<StateStore> {
    const store = new StateStore(dataDir, { saveDebounceMs: 20 });
    createdStores.push(store);
    await store.init();
    return store;
  }

  function readStateFile(): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  }

  beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-am-'));
    dataDir = path.join(fakeHome, '.charness');
    fs.mkdirSync(dataDir, { recursive: true });
    originalHome = process.env.HOME;
    process.env.HOME = fakeHome;
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await removeStoreFolder(fakeHome, createdStores);
    createdStores = [];
  });

  it('an id recorded in one topic is known there after a restart and after its messages were cleared, and nowhere else', async () => {
    const store = await createStore();
    await store.pushMessageId(threadA, 101);
    await store.recordAgentMessageIds(threadA, [101, 102]);
    await store.takeMessageIds(threadA);
    await store.flush();

    const reloaded = await createStore();
    assert.equal(reloaded.checkIsAgentMessageId(threadA, 101), true);
    assert.equal(reloaded.checkIsAgentMessageId(threadA, 102), true);
    assert.equal(reloaded.checkIsAgentMessageId(threadA, 103), false);
    assert.equal(reloaded.checkIsAgentMessageId(threadB, 101), false);
  });

  it('keeps the newest ids only, past the cap', async () => {
    const store = await createStore();
    const ids = Array.from({ length: agentMessageIdsPerConversationCap + 1 }, (_, index) => index + 1);
    await store.recordAgentMessageIds(threadA, ids);
    assert.equal(store.checkIsAgentMessageId(threadA, 1), false);
    assert.equal(store.checkIsAgentMessageId(threadA, 2), true);
    assert.equal(store.checkIsAgentMessageId(threadA, agentMessageIdsPerConversationCap + 1), true);
  });

  it('nothing recorded leaves no map behind; removing the binding drops the topic\'s ids and, with the last, the map', async () => {
    const store = await createStore();
    await store.recordAgentMessageIds(threadA, []);
    await store.flush();
    assert.equal('agentMessageIds' in readStateFile(), false);

    await store.recordAgentMessageIds(threadA, [1]);
    await store.recordAgentMessageIds(threadB, [2]);
    await store.removeBinding(threadA);
    assert.equal(store.checkIsAgentMessageId(threadA, 1), false);
    await store.flush();
    assert.deepEqual(readStateFile().agentMessageIds, { [keyToString(threadB)]: [2] });

    await store.removeBinding(threadB);
    await store.flush();
    assert.equal('agentMessageIds' in readStateFile(), false);
  });

  it('a hand-edited list that is not well formed is never trusted, and the next record writes a clean one', async () => {
    const store = await createStore();
    await store.flush();
    const edited = readStateFile();
    edited.agentMessageIds = { [keyToString(threadA)]: 'not a list', [keyToString(threadB)]: [5, '6', null] };
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(edited));

    const reloaded = await createStore();
    assert.equal(reloaded.checkIsAgentMessageId(threadA, 5), false);
    assert.equal(reloaded.checkIsAgentMessageId(threadB, 5), true);
    await reloaded.recordAgentMessageIds(threadA, [9]);
    await reloaded.recordAgentMessageIds(threadB, [9]);
    await reloaded.flush();
    assert.deepEqual(readStateFile().agentMessageIds, { [keyToString(threadA)]: [9], [keyToString(threadB)]: [5, 9] });
  });
});
