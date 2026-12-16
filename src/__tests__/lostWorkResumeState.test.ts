/**
 * @description The persisted mark of a lost-work resume in flight (`StateStore` `lostWorkResumesInFlight`, mini-review of S2 rework 2,
 * critical 1): set while the resume runs, listed by the boot from disk, dropped when the resume ends and with a released conversation —
 * reloaded from disk to prove a restart finds it. Also `setLostWork`'s doc block back on its own method (mini-review 2 warning 2).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StateStore } from '../state';
import { removeStoreFolder } from './stateStoreTestKit';
import { keyToString } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';

const topicA = makeTelegramKey(-1001111111111, 21);
const topicB = makeTelegramKey(-1001111111111, 22);

let dataDir: string;
/** Every store the suite opened: flushed before its folder is removed. */
const openStores: StateStore[] = [];

/** Open a store over the test's folder, recorded so the teardown flushes it. */
async function openStore(): Promise<StateStore> {
  const opened = new StateStore(dataDir);
  openStores.push(opened);
  await opened.init();
  return opened;
}

describe('StateStore: a lost-work resume in flight', () => {
  before(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lost-work-resume-state-'));
  });

  after(() => removeStoreFolder(dataDir, openStores));

  it('a mark set while the resume runs is on disk for the next boot; one dropped when it ended is not', async () => {
    const store = await openStore();
    await store.setLostWorkResumeInFlight(topicA, 1_000);
    await store.setLostWorkResumeInFlight(topicB, 2_000);
    await store.setLostWorkResumeInFlight(topicB, null);
    await store.flush();
    const reloaded = await openStore();
    assert.deepEqual(reloaded.listLostWorkResumesInFlight().map(keyToString), [keyToString(topicA)]);
    await reloaded.setLostWorkResumeInFlight(topicA, null);
    assert.deepEqual(reloaded.listLostWorkResumesInFlight(), []);
    await reloaded.flush();
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).lostWorkResumesInFlight, undefined, 'the map goes once empty');
  });

  it('a released conversation drops its mark with its loss: a later boot redoes nothing for it', async () => {
    const store = await openStore();
    await store.setClaudeSessionId(topicA, '00000000-0000-4000-8000-000000000001');
    await store.setLostWorkResumeInFlight(topicA, 3_000);
    await store.clearAgentSessionIds(topicA);
    assert.deepEqual(store.listLostWorkResumesInFlight(), []);
  });

  it('setLostWork carries its own doc block again: no other method sits between them (the boot no longer lists the losses)', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'state.ts'), 'utf8');
    assert.match(source, /\/\*\* @description Keep `key`'s untold loss[^\n]*\*\/\n {2}async setLostWork\(/, 'setLostWork right under its own doc');
    assert.doesNotMatch(source, /\n {2}listLostWork\(/, 'nothing reads every loss any more: no dead accessor');
  });
});
