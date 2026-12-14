/**
 * @description The store's album records (`StateStore.recordMediaGroupItems` / `findMediaGroup`): what a reply to one album item
 * reads its place and the album's caption from. They survive a restart, belong to their conversation, go with its binding, and a
 * hand-edited record that is not well formed is never handed out.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StateStore } from '../state';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { removeStoreFolder } from './stateStoreTestKit';

const threadA: SessionKey = makeTelegramKey(-1001111111111, 11);
const threadB: SessionKey = makeTelegramKey(-1001111111111, 22);

describe('StateStore: the album records', () => {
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
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-mg-'));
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

  it('an album recorded in one conversation is found there after a restart, and nowhere else', async () => {
    const store = await createStore();
    await store.recordMediaGroupItems(threadA, [{ mediaGroupId: 'g1', messageId: 101, caption: 'Mock-ups' }, { mediaGroupId: 'g1', messageId: 102 }]);
    await store.recordMediaGroupItems(threadA, [{ mediaGroupId: 'g1', messageId: 103 }]);
    await store.flush();

    const reloaded = await createStore();
    assert.deepEqual(reloaded.findMediaGroup(threadA, 'g1'), { mediaGroupId: 'g1', messageIds: [101, 102, 103], caption: 'Mock-ups' });
    assert.equal(reloaded.findMediaGroup(threadB, 'g1'), undefined);
    assert.equal(reloaded.findMediaGroup(threadA, 'g2'), undefined);
  });

  it('nothing recorded leaves no map behind; removing the binding drops the conversation\'s albums and, with the last, the map', async () => {
    const store = await createStore();
    await store.recordMediaGroupItems(threadA, []);
    await store.flush();
    assert.equal('mediaGroups' in readStateFile(), false);

    await store.recordMediaGroupItems(threadA, [{ mediaGroupId: 'g1', messageId: 1 }]);
    await store.recordMediaGroupItems(threadB, [{ mediaGroupId: 'g2', messageId: 2 }]);
    await store.removeBinding(threadA);
    assert.equal(store.findMediaGroup(threadA, 'g1'), undefined);
    await store.flush();
    assert.deepEqual(readStateFile().mediaGroups, { [keyToString(threadB)]: [{ mediaGroupId: 'g2', messageIds: [2] }] });

    await store.removeBinding(threadB);
    await store.flush();
    assert.equal('mediaGroups' in readStateFile(), false);
  });

  it('a hand-edited record that is not well formed is never handed out, and the next record writes a clean list', async () => {
    const store = await createStore();
    await store.flush();
    const edited = readStateFile();
    edited.mediaGroups = { [keyToString(threadA)]: [{ mediaGroupId: 'g1', messageIds: 'not a list' }, { mediaGroupId: 'g2', messageIds: [5] }] };
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(edited));

    const reloaded = await createStore();
    assert.equal(reloaded.findMediaGroup(threadA, 'g1'), undefined);
    assert.deepEqual(reloaded.findMediaGroup(threadA, 'g2'), { mediaGroupId: 'g2', messageIds: [5] });
    await reloaded.recordMediaGroupItems(threadA, [{ mediaGroupId: 'g3', messageId: 9 }]);
    await reloaded.flush();
    assert.deepEqual(readStateFile().mediaGroups, { [keyToString(threadA)]: [{ mediaGroupId: 'g2', messageIds: [5] }, { mediaGroupId: 'g3', messageIds: [9] }] });
  });
});
