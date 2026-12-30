/**
 * @description The Claude account profile registry and selection in `state.json` (`StateStore`): records are
 * flushed at once, the instance default and the per-thread picks resolve through `utils/claudeProfiles.ts`
 * (an explicit `default` pick beats a non-default instance default), and removing a profile drops the picks
 * that named it — returning those threads — and the instance default when it was that profile. Reloaded from
 * disk to prove persistence, not just the in-memory view.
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

const topicA = makeTelegramKey(-1001111111111, 11);
const topicB = makeTelegramKey(-1001111111111, 12);

let dataDir: string;
let store: StateStore;
/** Every store the suite opened: flushed before its folder is removed. */
const openStores: StateStore[] = [];

/** Open a store over the test's folder, recorded so the teardown flushes it. */
function createStore(): StateStore {
  const opened = new StateStore(dataDir);
  openStores.push(opened);
  return opened;
}

describe('StateStore: Claude account profiles', () => {
  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-profiles-state-'));
    store = createStore();
    await store.init();
  });

  after(() => removeStoreFolder(dataDir, openStores));

  it('starts with no profiles: everything resolves to default', () => {
    assert.deepEqual(store.getClaudeProfileRecords(), {});
    assert.equal(store.getClaudeProfileGlobalDefault(), 'default');
    assert.equal(store.resolveClaudeProfileName(topicA), 'default');
    assert.equal(store.getClaudeProfileOverride(topicA), undefined);
  });

  it('upsert merges and keeps createdAt; the record is on disk right away', async () => {
    await store.upsertClaudeProfileRecord('work', { createdAt: '2026-10-01T00:00:00.000Z', loggedIn: false });
    await store.upsertClaudeProfileRecord('work', { loggedIn: true, email: 'work@example.com', subscriptionType: 'team' });
    const record = store.getClaudeProfileRecord('work');
    assert.equal(record?.createdAt, '2026-10-01T00:00:00.000Z');
    assert.equal(record?.email, 'work@example.com');
    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
    assert.equal(onDisk.claudeProfiles.work.subscriptionType, 'team');
  });

  it('a topic pick wins over the instance default; an explicit default pick wins too', async () => {
    await store.upsertClaudeProfileRecord('team', { createdAt: '2026-10-02T00:00:00.000Z' });
    await store.setClaudeProfileGlobalDefault('team');
    assert.equal(store.getClaudeProfileGlobalDefault(), 'team');
    assert.equal(store.resolveClaudeProfileName(topicA), 'team');
    await store.setClaudeProfileOverride(topicA, 'work');
    assert.equal(store.resolveClaudeProfileName(topicA), 'work');
    await store.setClaudeProfileOverride(topicB, 'default');
    assert.equal(store.resolveClaudeProfileName(topicB), 'default');
    assert.deepEqual(store.listClaudeProfileOverrideKeys('work').map(keyToString), [keyToString(topicA)]);
  });

  it('a display name is set and dropped under the fixed id, on disk at once; `default` gets its hidden record; an unknown added name is refused', async () => {
    assert.equal(await store.setClaudeProfileLabel('work', 'Alex.Example@work'), true);
    assert.equal(store.getClaudeProfileRecord('work')?.label, 'Alex.Example@work');
    assert.equal(store.getClaudeProfileRecord('work')?.email, 'work@example.com', 'the rest of the record stays');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).claudeProfiles.work.label, 'Alex.Example@work');
    assert.equal(await store.setClaudeProfileLabel('default', 'Personal'), true);
    assert.equal(store.getClaudeProfileInfo('default')?.label, 'Personal');
    assert.equal(store.getClaudeProfileRecord('default'), undefined, '`default` stays out of the added profiles');
    assert.equal(await store.setClaudeProfileLabel('ghost', 'Ghost'), false);
    assert.equal(store.getClaudeProfileInfo('ghost'), undefined);
    await store.setClaudeProfileLabel('work', null);
    await store.setClaudeProfileLabel('default', null);
    assert.equal(store.getClaudeProfileRecord('work')?.label, undefined);
    assert.equal('label' in (JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).claudeProfiles.default ?? {}), false);
  });

  it('clearing a pick returns the topic to the instance default', async () => {
    await store.setClaudeProfileOverride(topicB, null);
    assert.equal(store.getClaudeProfileOverride(topicB), undefined);
    assert.equal(store.resolveClaudeProfileName(topicB), 'team');
  });

  it('removing a profile drops the picks that named it (returned) and the instance default when it was that one', async () => {
    const dropped = await store.removeClaudeProfileRecord('work');
    assert.deepEqual(dropped.map(keyToString), [keyToString(topicA)]);
    assert.equal(store.getClaudeProfileRecord('work'), undefined);
    assert.equal(store.resolveClaudeProfileName(topicA), 'team', 'the topic follows the instance default again');
    await store.removeClaudeProfileRecord('team');
    assert.equal(store.getClaudeProfileGlobalDefault(), 'default');
    assert.equal(store.resolveClaudeProfileName(topicA), 'default');
  });

  it('a pick that names an unknown profile reads as the fallback, and survives a reload as stored', async () => {
    await store.setClaudeProfileOverride(topicA, 'ghost');
    assert.equal(store.getClaudeProfileOverride(topicA), 'ghost');
    assert.equal(store.resolveClaudeProfileName(topicA), 'default');
    await store.flush();
    const reloaded = createStore();
    await reloaded.init();
    assert.equal(reloaded.getClaudeProfileOverride(topicA), 'ghost');
    assert.equal(reloaded.resolveClaudeProfileName(topicA), 'default');
  });

  it('auto-switch on limit: ON everywhere by default; a topic override wins over the instance default; both survive a reload', async () => {
    assert.equal(store.getClaudeAutoSwitchOnLimitGlobalDefault(), true);
    assert.equal(store.checkIsClaudeAutoSwitchOnLimitEnabled(topicA), true);
    await store.setClaudeAutoSwitchOnLimitGlobalDefault(false);
    assert.equal(store.checkIsClaudeAutoSwitchOnLimitEnabled(topicA), false);
    await store.setClaudeAutoSwitchOnLimitOverride(topicA, true);
    assert.equal(store.checkIsClaudeAutoSwitchOnLimitEnabled(topicA), true);
    assert.equal(store.checkIsClaudeAutoSwitchOnLimitEnabled(topicB), false);
    await store.flush();
    const reloaded = createStore();
    await reloaded.init();
    assert.equal(reloaded.getClaudeAutoSwitchOnLimitGlobalDefault(), false, 'an explicit OFF survives a restart and stays off');
    assert.equal(reloaded.getClaudeAutoSwitchOnLimitOverride(topicA), true);
    assert.equal(reloaded.checkIsClaudeAutoSwitchOnLimitEnabled(topicB), false);
  });

  it('auto-switch on limit: a state file written before the default flipped (no stored value) reads ON, a stored false reads OFF', async () => {
    await store.flush();
    const statePath = path.join(dataDir, 'state.json');
    const stored = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    delete stored.claudeAutoSwitchOnLimitEnabled;
    fs.writeFileSync(statePath, JSON.stringify(stored));
    const unset = createStore();
    await unset.init();
    assert.equal(unset.checkIsClaudeAutoSwitchOnLimitEnabled(topicB), true);
    stored.claudeAutoSwitchOnLimitEnabled = false;
    fs.writeFileSync(statePath, JSON.stringify(stored));
    const turnedOff = createStore();
    await turnedOff.init();
    assert.equal(turnedOff.checkIsClaudeAutoSwitchOnLimitEnabled(topicB), false);
  });
});

describe('StateStore: who made an account pick, and the waits for an account (the wake queue, plan B)', () => {
  const topicC = makeTelegramKey(-1001111111111, 21);
  const topicD = makeTelegramKey(-1001111111111, 22);

  before(async () => {
    // The first suite's stores are flushed and their folder gone: this suite tears down its own.
    openStores.splice(0);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-profiles-sources-'));
    store = createStore();
    await store.init();
  });

  after(() => removeStoreFolder(dataDir, openStores));

  it('a pick keeps who made it; the same account picked by someone else changes only that; a cleared pick drops it; all survive a reload', async () => {
    await store.upsertClaudeProfileRecord('work', { createdAt: '2026-10-01T00:00:00.000Z' });
    await store.setClaudeProfileOverride(topicC, 'work', 'limit');
    assert.equal(store.getClaudeProfileOverrideSource(topicC), 'limit');
    await store.setClaudeProfileOverride(topicC, 'work', 'operator');
    assert.equal(store.getClaudeProfileOverride(topicC), 'work');
    assert.equal(store.getClaudeProfileOverrideSource(topicC), 'operator', 'the operator\'s pick of the same account pins it now');
    await store.setClaudeProfileOverride(topicD, 'work');
    assert.equal(store.getClaudeProfileOverrideSource(topicD), undefined, 'a pick with no source reads as before the sources were kept');
    await store.flush();
    const reloaded = createStore();
    await reloaded.init();
    assert.equal(reloaded.getClaudeProfileOverrideSource(topicC), 'operator');
    await store.setClaudeProfileOverride(topicC, null);
    assert.equal(store.getClaudeProfileOverrideSource(topicC), undefined);
    await store.setClaudeProfileOverride(topicC, 'work', 'spread');
    await store.removeClaudeProfileRecord('work');
    assert.equal(store.getClaudeProfileOverrideSource(topicC), undefined, 'removing the account drops its picks and their sources');
    await store.flush();
    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
    assert.equal(onDisk.claudeProfileOverrideSources, undefined, 'the empty map goes');
  });

  it('a wait for an account keeps when it began — its place in the queue — across a reload; marking it again keeps the first moment', async () => {
    const before = Date.now();
    await store.setWaitingForClaudeAccount(topicC, true);
    const [first] = store.listClaudeAccountWaits();
    assert.equal(keyToString(first.key), keyToString(topicC));
    assert.ok(first.sinceMs >= before && first.sinceMs <= Date.now());
    await store.setWaitingForClaudeAccount(topicC, true);
    assert.equal(store.listClaudeAccountWaits()[0].sinceMs, first.sinceMs);
    const reloaded = createStore();
    await reloaded.init();
    assert.deepEqual(reloaded.listClaudeAccountWaits().map((wait) => [keyToString(wait.key), wait.sinceMs]), [[keyToString(topicC), first.sinceMs]]);
    assert.equal(reloaded.checkIsWaitingForClaudeAccount(topicC), true);
    await store.setWaitingForClaudeAccount(topicC, false);
    assert.equal(store.checkIsWaitingForClaudeAccount(topicC), false);
    assert.deepEqual(store.listClaudeAccountWaits(), []);
  });

  it('what the end of the wait keeps to is added to the wait, across a reload, and goes with it', async () => {
    await store.setWaitingForClaudeAccount(topicC, true, { stoppedOn: 'refused', isFreeOnly: true, failedStarts: { picked: 1 } });
    const sinceMs = store.getClaudeAccountWait(topicC)?.sinceMs;
    await store.setWaitingForClaudeAccount(topicC, true, { failedStarts: { other: 2 } });
    const wait = { key: keyToString(topicC), sinceMs, stoppedOn: 'refused', isFreeOnly: true, failedStarts: { picked: 1, other: 2 } };
    assert.deepEqual(store.getClaudeAccountWait(topicC), wait);
    const reloaded = createStore();
    await reloaded.init();
    assert.deepEqual(reloaded.getClaudeAccountWait(topicC), wait);
    await store.setWaitingForClaudeAccount(topicC, false);
    await store.setWaitingForClaudeAccount(topicC, true);
    assert.deepEqual(Object.keys(store.getClaudeAccountWait(topicC) ?? {}).sort(), ['key', 'sinceMs'], 'the next wait starts anew');
  });

  it('a wait stored as a bare key (before the moment was kept) reads as begun at this boot, and ends like any', async () => {
    await store.flush();
    const statePath = path.join(dataDir, 'state.json');
    const stored = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    stored.claudeAccountWaits = [keyToString(topicD)];
    fs.writeFileSync(statePath, JSON.stringify(stored));
    const bootAt = Date.now();
    const reloaded = createStore();
    await reloaded.init();
    const [wait] = reloaded.listClaudeAccountWaits();
    assert.equal(keyToString(wait.key), keyToString(topicD));
    assert.ok(wait.sinceMs >= bootAt - 1_000 && wait.sinceMs <= Date.now());
    await reloaded.setWaitingForClaudeAccount(topicD, false);
    assert.deepEqual(reloaded.listClaudeAccountWaits(), []);
  });

  it('a limit mark keeps when it was set; the same mark again keeps that moment; clearing it drops both', async () => {
    await store.upsertClaudeProfileRecord('team', { createdAt: '2026-10-01T00:00:00.000Z' });
    store.setClaudeProfileLimitedUntil('team', '2026-12-16T15:00:00.000Z');
    const setAt = store.getClaudeProfileRecord('team')?.limitedAt;
    assert.ok(setAt !== undefined && Math.abs(Date.parse(setAt) - Date.now()) < 5_000);
    store.setClaudeProfileLimitedUntil('team', '2026-12-16T15:00:00.000Z');
    assert.equal(store.getClaudeProfileRecord('team')?.limitedAt, setAt);
    store.setClaudeProfileLimitedUntil('team', null);
    assert.equal(store.getClaudeProfileRecord('team')?.limitedUntil, undefined);
    assert.equal(store.getClaudeProfileRecord('team')?.limitedAt, undefined);
  });
});
