/**
 * @description Plan §11 Этап 7 — state-store coverage:
 *
 *   R4. Legacy migration: `~/.telegram-bot-messages.json` → `.bak`.
 *   R5. Concurrent `setBinding` / `setAgentChoice` from two callers
 *       under the same `SessionKey` doesn't lose either write
 *       (per-key async-lock, plan §13.15).
 *   R6. Corrupted `state.json` is archived to
 *       `state.json.corrupted-<ts>` and the store starts fresh
 *       (plan §13.14).
 *
 * Each test creates an isolated `dataDir` under `os.tmpdir()` and overrides
 * `HOME` so the legacy-file check (which reads `os.homedir()`) sees the
 * tmp directory, not the developer's real home. `HOME` is restored in
 * `afterEach`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { StateStore } from '../state';
import { removeStoreFolder } from './stateStoreTestKit';
import type { ScheduleRecord } from '../scheduler/types';
import { topicInviteTtlMs } from '../topicTalkers';
import { getSelfReviewPostPlan } from '../utils/selfReviewPost';
import { keyToString, type SessionKey } from '../sessionKey';
import { getTelegramChatId, makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';

let dataDir: string;
let fakeHome: string;
let originalHome: string | undefined;
/** Every store a test opened: flushed before its folder is removed. */
let openStores: StateStore[] = [];

beforeEach(() => {
  openStores = [];
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-home-'));
  dataDir = path.join(fakeHome, '.charness');
  fs.mkdirSync(dataDir, { recursive: true });
  originalHome = process.env.HOME;
  // Node's `os.homedir()` on POSIX falls back to `process.env.HOME` when
  // the userInfo lookup yields the default. Overriding it here keeps the
  // legacy-migration probe from touching the developer's real homedir.
  process.env.HOME = fakeHome;
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await removeStoreFolder(fakeHome, openStores);
});

/** Open a store over the test's `dataDir`, recorded so the teardown flushes it. */
function createStore(options?: ConstructorParameters<typeof StateStore>[1]): StateStore {
  const store = new StateStore(dataDir, options);
  openStores.push(store);
  return store;
}

const key1: SessionKey = makeTelegramKey(-1001234567890, 42);
const key2: SessionKey = makeTelegramKey(-1001234567890, 99);

test('R4: legacy ~/.telegram-bot-messages.json is renamed to .bak on init', async () => {
  const legacy = path.join(fakeHome, '.telegram-bot-messages.json');
  fs.writeFileSync(legacy, JSON.stringify({ '12345': [1, 2, 3] }));

  const store = createStore({ saveDebounceMs: 20 });
  await store.init();

  assert.equal(fs.existsSync(legacy), false, 'legacy file should be gone');
  assert.equal(fs.existsSync(legacy + '.bak'), true, '.bak should exist');
  assert.equal(store.getLegacyMigrationPath(), legacy + '.bak');
});

test('R4: init is a no-op if there is no legacy file', async () => {
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  assert.equal(store.getLegacyMigrationPath(), null);
});

test('R5: concurrent setBinding under the same key serialises and both writes land', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();

  // Fire two writes for the same key concurrently. Without the per-key
  // lock the second read-modify-write would clobber the first half of
  // the time; with the lock the final state is deterministic.
  await Promise.all([
    store.setBinding(key1, 'alpha'),
    store.setBinding(key1, 'beta'),
  ]);

  // Whichever ran second wins, but the in-memory state must match the
  // on-disk state — that's the actual invariant.
  await store.flush();
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  const persisted = raw.bindings[keyToString(key1)];
  const inMemory = store.getBinding(key1);
  assert.ok(persisted, 'binding must exist on disk');
  assert.equal(persisted.subdir, inMemory?.subdir, 'on-disk and in-memory must agree');
  assert.ok(['alpha', 'beta'].includes(persisted.subdir));
});

test('R5: concurrent setBinding on DIFFERENT keys both land', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();

  await Promise.all([
    store.setBinding(key1, 'alpha'),
    store.setBinding(key2, 'beta'),
  ]);
  await store.flush();

  assert.equal(store.getBinding(key1)?.subdir, 'alpha');
  assert.equal(store.getBinding(key2)?.subdir, 'beta');
});

test('scheduler MCP port: undefined by default, persisted + reloaded across restarts', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.equal(store.getPersistedSchedulerMcpPort(), undefined, 'no port persisted on a fresh store');

  await store.setSchedulerMcpPort(41234);
  assert.equal(store.getPersistedSchedulerMcpPort(), 41234, 'in-memory value updated');

  // A fresh store over the same dataDir must reload the persisted port (the
  // whole point: the next boot reuses it so registrations stay valid).
  const reloaded = createStore({ saveDebounceMs: 5 });
  await reloaded.init();
  assert.equal(reloaded.getPersistedSchedulerMcpPort(), 41234, 'reloaded from disk');
});

test('the install message of the local speech engine keeps its "enable on done" flag across a restart; an unreadable record reads as none', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.equal(store.getSttInstallProgressMessage(), null);

  await store.setSttInstallProgressMessage({ threadKey: '-1001111111111:77', messageId: 321, shouldEnableOnDone: true });
  const reloaded = createStore({ saveDebounceMs: 5 });
  await reloaded.init();
  assert.deepEqual(reloaded.getSttInstallProgressMessage(), { threadKey: '-1001111111111:77', messageId: 321, shouldEnableOnDone: true });

  await reloaded.setSttInstallProgressMessage({ threadKey: '-1001111111111:1', messageId: 5 });
  assert.deepEqual(reloaded.getSttInstallProgressMessage(), { threadKey: '-1001111111111:1', messageId: 5 }, 'an install stt.json asked for carries no flag');

  await reloaded.setSttInstallProgressMessage(null);
  assert.equal(reloaded.getSttInstallProgressMessage(), null);

  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ sttInstallProgress: { threadKey: '-1001111111111:77', messageId: 'not a number' } }));
  const damaged = createStore({ saveDebounceMs: 5 });
  await damaged.init();
  assert.equal(damaged.getSttInstallProgressMessage(), null);
});

test('R6: corrupted state.json is archived and store starts fresh', async () => {
  const statePath = path.join(dataDir, 'state.json');
  fs.writeFileSync(statePath, '{ this is not valid json');

  const store = createStore({ saveDebounceMs: 5 });
  await store.init();

  assert.equal(store.wasCorruptedOnLoad(), true, 'corruption flag must be set');
  const archive = store.getCorruptedArchivePath();
  assert.ok(archive, 'archive path must be exposed');
  assert.match(path.basename(archive!), /^state\.json\.corrupted-/);
  assert.equal(fs.existsSync(archive!), true, 'archive file must exist on disk');
  assert.equal(fs.existsSync(statePath), true, 'fresh state.json must be written');
  assert.equal(store.listBindings().length, 0, 'fresh state has no bindings');
});

test('R6: missing state.json is treated as a fresh start (no archive, no corruption flag)', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.equal(store.wasCorruptedOnLoad(), false);
  assert.equal(store.getCorruptedArchivePath(), null);
  assert.equal(store.listBindings().length, 0);
});

test('R6: valid state.json is loaded and bindings are visible after restart', async () => {
  // Round-trip persistence: write some data, reload from disk in a
  // second store instance, confirm the bindings are intact.
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setBinding(key1, 'alpha');
  await first.setAgent(key1, { name: 'claude' });
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.wasCorruptedOnLoad(), false);
  assert.equal(second.getBinding(key1)?.subdir, 'alpha');
  assert.equal(second.getAgent(key1)?.name, 'claude');
});

test('Forward-compat: state.json with an unknown future field still loads cleanly', async () => {
  // Audit S19: pin forward-compat — if we ever add a new top-level
  // field, an older bot reading the file must NOT treat it as corrupt
  // (we'd lose every binding to "archived to .corrupted"). The shape
  // check in `loadStateFile` only requires the known fields; unknown
  // extras are preserved untouched on the next save.
  const statePath = path.join(dataDir, 'state.json');
  const futureShape = {
    version: 1,
    bindings: { '-1001:42': { subdir: 'alpha', createdAt: new Date().toISOString() } },
    agents: {},
    messages: {},
    futurePrefs: { newFeatureFlag: true }, // unknown top-level field
  };
  fs.writeFileSync(statePath, JSON.stringify(futureShape));

  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.equal(store.wasCorruptedOnLoad(), false, 'unknown field must not trigger corruption');
  assert.equal(store.listBindings().length, 1, 'binding must survive');
  assert.equal(store.getBinding(makeTelegramKey(-1001, 42))?.subdir, 'alpha');
});

test('pinnedStatusText: set → get round-trips on the binding row', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setBinding(key1, 'alpha');
  await store.setBindingPinnedStatusText(key1, 'Claude · idle');
  assert.equal(store.getBinding(key1)?.pinnedStatusText, 'Claude · idle');
});

test('pinnedStatusText: survives a reload from disk (the B8 restart case)', async () => {
  // THE load-bearing case: the in-memory dedup cache is empty on every
  // restart, so the persisted text is the ONLY thing that lets the boot
  // refresh wave skip identical-banner edits. If this doesn't survive a
  // reload, the whole B8 fix is a no-op.
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setBinding(key1, 'alpha');
  await first.setBindingPinnedStatusText(key1, 'Claude · running');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getBinding(key1)?.pinnedStatusText, 'Claude · running');
});

test('pinnedStatusText: passing null clears it on disk', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setBinding(key1, 'alpha');
  await first.setBindingPinnedStatusText(key1, 'Claude · running');
  await first.setBindingPinnedStatusText(key1, null);
  await first.flush();

  // Cleared in memory…
  assert.equal(first.getBinding(key1)?.pinnedStatusText, undefined);
  // …and on disk (so a stale text can never suppress the next real edit).
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.equal('pinnedStatusText' in raw.bindings[keyToString(key1)], false);

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getBinding(key1)?.pinnedStatusText, undefined);
});

test('pinnedStatusText: no-op when binding does not exist (no dangling row)', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setBindingPinnedStatusText(key1, 'orphan');
  assert.equal(store.getBinding(key1), null, 'must not create a binding row');
});

test('pinnedStatusText: setting the same text twice does not re-mark for save', async () => {
  // Mirrors setBindingPinnedStatusMessageId: an unchanged value is a no-op.
  // We assert idempotency via the on-disk round-trip rather than spying on
  // scheduleSave (private), which is enough to prove the value is stable.
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setBinding(key1, 'alpha');
  await store.setBindingPinnedStatusText(key1, 'same');
  await store.setBindingPinnedStatusText(key1, 'same');
  await store.flush();
  assert.equal(store.getBinding(key1)?.pinnedStatusText, 'same');
});

test('pinnedStatusText: persists alongside pinnedStatusMessageId independently', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setBinding(key1, 'alpha');
  await first.setBindingPinnedStatusMessageId(key1, 777);
  await first.setBindingPinnedStatusText(key1, 'Claude · idle');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getBinding(key1)?.pinnedStatusMessageId, 777);
  assert.equal(second.getBinding(key1)?.pinnedStatusText, 'Claude · idle');
});

test('pairedGroupId: defaults to null when never paired', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.equal(store.getPairedGroupId(), null);
});

test('pairedGroupId: set → get round-trips and survives a reload from disk', async () => {
  const groupId = -1009876543210;
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setPairedGroupId(groupId);
  assert.equal(first.getPairedGroupId(), groupId);

  // setPairedGroupId flushes immediately — a second store reads it back
  // without an explicit flush, proving the id is durable across restart.
  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getPairedGroupId(), groupId);
});

test('clearAgentSessionIds: removes both session ids but keeps name and model', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'opencode', model: 'anthropic/claude-3-5-sonnet' });
  await store.setClaudeSessionId(key1, 'claude-uuid-1');
  await store.setOpenCodeSessionId(key1, 'oc-id-1');

  // Pre-condition: both ids are present (proves the wipe really changed state,
  // not a vacuous pass on an already-empty record).
  assert.equal(store.getClaudeSessionId(key1), 'claude-uuid-1');
  assert.equal(store.getOpenCodeSessionId(key1), 'oc-id-1');

  await store.clearAgentSessionIds(key1);

  assert.equal(store.getClaudeSessionId(key1), null, 'claudeSessionId must be gone');
  assert.equal(store.getOpenCodeSessionId(key1), null, 'opencodeSessionId must be gone');
  const agent = store.getAgent(key1);
  assert.equal(agent?.name, 'opencode', 'name must survive the wipe');
  assert.equal(agent?.model, 'anthropic/claude-3-5-sonnet', 'model must survive the wipe');
});

/** A worker watch of `key` that `/sleep` made quiet, or not. */
function createWatchRecord(id: string, key: SessionKey, isWakeQuiet: boolean): ScheduleRecord {
  const createdAt = '2026-12-08T10:00:00.000Z';
  return {
    id, threadKey: keyToString(key), name: `watch ${id}`, spec: { kind: 'cron', cronExpr: '*/5 * * * *' }, prompt: 'Read the result.', createdBy: 'agent',
    createdAt, updatedAt: createdAt, nextRunAt: null, deliveryKind: 'check', checkCommand: 'kill -0 4242', ...(isWakeQuiet ? { isWakeQuiet: true } : {}),
  };
}

test('endSleep: the sleep note and the quiet of the conversation\'s own watches go in one step; another topic\'s quiet watch stays quiet', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setSleepNote(key1, { at: 1, removedJobs: [], stoppedWorkers: [], quietWorkers: [] });
  await store.upsertSchedule(createWatchRecord('quiet-1', key1, true));
  await store.upsertSchedule(createWatchRecord('loud-1', key1, false));
  await store.upsertSchedule(createWatchRecord('quiet-2', key2, true));
  await store.endSleep(key1);
  assert.equal(store.getSleepNote(key1), undefined);
  assert.equal(store.getSchedules()['quiet-1']?.isWakeQuiet, undefined, 'it wakes the agent again');
  assert.equal(store.getSchedules()['loud-1']?.isWakeQuiet, undefined);
  assert.equal(store.getSchedules()['quiet-2']?.isWakeQuiet, true, 'another topic\'s sleep is its own');
});

test('clearAgentSessionIds: a released conversation takes its /sleep with it — the note AND the quiet of its watches, so a watch still running wakes the next conversation', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude-json-stream' });
  await store.setClaudeSessionId(key1, 'claude-uuid-1');
  await store.setSleepNote(key1, { at: 1, removedJobs: [], stoppedWorkers: [], quietWorkers: [] });
  await store.upsertSchedule(createWatchRecord('quiet-1', key1, true));
  await store.clearAgentSessionIds(key1);
  assert.equal(store.getSleepNote(key1), undefined);
  assert.equal(store.getSchedules()['quiet-1']?.isWakeQuiet, undefined);
});

test('limitWaitNotices: what told of an armed wait is remembered, added up, and goes with the saved wait', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setApiRetry(key1, { kind: 'usageLimit', attempt: 1, fireAt: 1 });
  await store.addLimitWaitNotice(key1, [501], 'cancelled A');
  await store.addLimitWaitNotice(key1, [502, 501], 'cancelled B');
  await store.addLimitWaitNotice(key2, [601], 'cancelled C');
  assert.deepEqual(store.getLimitWaitNotice(key1), { messageIds: [501, 502], cancelledText: 'cancelled B' }, 'the plain notice and a request\'s answer, once each; the newest text');
  await store.clearApiRetry(key1);
  assert.equal(store.getLimitWaitNotice(key1), undefined, 'a later /sleep has no wait to say it cancelled');
  assert.deepEqual(store.getLimitWaitNotice(key2)?.messageIds, [601], 'another topic\'s stays');
  await store.clearApiRetry(key2);
  assert.equal(store.getLimitWaitNotice(key2), undefined, 'dropped even with no saved retry left');
});


test('clearAgentSessionIds: no-op when the thread has no agent record', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.clearAgentSessionIds(key1);
  assert.equal(store.getAgent(key1), null, 'must not create a dangling agent row');
});

test('setAgentMcpToolDigest: persisted on the agent row, dropped with the session ids (L4)', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgentMcpToolDigest(key1, 'orphan');
  assert.equal(store.getAgent(key1), null, 'merge-only: no row is created for a digest');
  await store.setAgent(key1, { name: 'claude-json-stream' });
  await store.setClaudeSessionId(key1, 'claude-uuid-1');
  await store.setAgentMcpToolDigest(key1, 'digest-1');
  assert.equal(store.getAgent(key1)?.mcpToolDigest, 'digest-1');

  await store.clearAgentSessionIds(key1);

  assert.equal(store.getAgent(key1)?.name, 'claude-json-stream');
  assert.equal(store.getAgent(key1)?.mcpToolDigest, undefined, 'a released session has no process whose tools the digest describes');
});

test('clearAgentSessionIds: also drops the session-start timestamp', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude' });
  await store.setClaudeSessionId(key1, 'claude-uuid-1');
  await store.setAgentStartedAt(key1, '2026-06-27T19:42:10+04:00');
  // Pre-condition: the timestamp is present, so the drop really changes state.
  assert.equal(store.getAgent(key1)?.startedAt, '2026-06-27T19:42:10+04:00');

  await store.clearAgentSessionIds(key1);

  const agent = store.getAgent(key1);
  assert.equal(agent?.name, 'claude', 'name must survive the release');
  assert.equal(agent?.startedAt, undefined, 'startedAt must be dropped with the session');
});

// ── setAgentStartedAt (session-start timestamp for /status) ──

test('setAgentStartedAt: merges onto the agent row without flipping name, coexists with session ids', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude', model: 'sonnet' });
  await store.setClaudeSessionId(key1, 'claude-uuid-1');

  await store.setAgentStartedAt(key1, '2026-06-27T19:42:10+04:00');

  const agent = store.getAgent(key1);
  assert.equal(agent?.name, 'claude', 'name must not flip');
  assert.equal(agent?.model, 'sonnet', 'model must survive');
  assert.equal(agent?.claudeSessionId, 'claude-uuid-1', 'session id must coexist');
  assert.equal(agent?.startedAt, '2026-06-27T19:42:10+04:00');
});

test('setAgentStartedAt: a later setAgent (model change) does NOT wipe startedAt (merge)', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'opencode' });
  await store.setAgentStartedAt(key1, '2026-06-27T19:42:10+04:00');
  // A subsequent partial update (e.g. /model) must preserve the timestamp.
  await store.setAgent(key1, { name: 'opencode', model: 'anthropic/claude-3-5-sonnet' });
  const agent = store.getAgent(key1);
  assert.equal(agent?.startedAt, '2026-06-27T19:42:10+04:00', 'startedAt must survive a merge');
  assert.equal(agent?.model, 'anthropic/claude-3-5-sonnet');
});

test('setAgentStartedAt: no-op when the thread has no agent record (needs a live agent)', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgentStartedAt(key1, '2026-06-27T19:42:10+04:00');
  assert.equal(store.getAgent(key1), null, 'must not create a dangling agent row');
});

test('setAgentStartedAt: persists to disk and survives a reload', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setAgent(key1, { name: 'claude' });
  await first.setClaudeSessionId(key1, 'claude-uuid-1');
  await first.setAgentStartedAt(key1, '2026-06-27T19:42:10+04:00');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getAgent(key1)?.startedAt, '2026-06-27T19:42:10+04:00', 'startedAt must survive a restart');
});

// ── setSeenWatermark (reattach recap watermark) ──

test('setSeenWatermark: merges onto the agent row without flipping name, coexists with session ids', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude', model: 'sonnet' });
  await store.setClaudeSessionId(key1, 'claude-uuid-1');

  await store.setSeenWatermark(key1, { sessionId: 'claude-uuid-1', claudeTranscriptOffset: 4096 });

  const agent = store.getAgent(key1);
  assert.equal(agent?.name, 'claude', 'name must not flip');
  assert.equal(agent?.model, 'sonnet', 'model must survive');
  assert.equal(agent?.claudeSessionId, 'claude-uuid-1', 'session id must coexist');
  assert.deepEqual(agent?.seenWatermark, { sessionId: 'claude-uuid-1', claudeTranscriptOffset: 4096 });
});

test('setSeenWatermark: a later write overwrites the previous watermark', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'opencode' });
  await store.setSeenWatermark(key1, { sessionId: 'oc-id-1', opencodeMessageId: 'msg-1' });
  // Intermediate state proves the first write landed (not a vacuous pass).
  assert.deepEqual(store.getAgent(key1)?.seenWatermark, { sessionId: 'oc-id-1', opencodeMessageId: 'msg-1' });
  await store.setSeenWatermark(key1, { sessionId: 'oc-id-1', opencodeMessageId: 'msg-2' });
  assert.deepEqual(store.getAgent(key1)?.seenWatermark, { sessionId: 'oc-id-1', opencodeMessageId: 'msg-2' });
});

test('setSeenWatermark: no-op when the thread has no agent record (a watermark needs a live agent)', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setSeenWatermark(key1, { sessionId: 'oc-id-1', opencodeMessageId: 'msg-1' });
  assert.equal(store.getAgent(key1), null, 'must not create a dangling agent row');
});

test('setSeenWatermark: persists to disk and survives a reload', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setAgent(key1, { name: 'opencode' });
  await first.setOpenCodeSessionId(key1, 'oc-id-1');
  await first.setSeenWatermark(key1, { sessionId: 'oc-id-1', opencodeMessageId: 'msg-42' });
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getAgent(key1)?.opencodeSessionId, 'oc-id-1', 'session id must survive');
  assert.deepEqual(second.getAgent(key1)?.seenWatermark, { sessionId: 'oc-id-1', opencodeMessageId: 'msg-42' });
});

test('clearSeenWatermark: drops the watermark only, keeps the rest of the row, and the drop survives a reload', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setAgent(key1, { name: 'claude', model: 'sonnet' });
  await first.setClaudeSessionId(key1, 'claude-uuid-1');
  await first.setSeenWatermark(key1, { sessionId: 'claude-uuid-1', claudeTranscriptOffset: 4096 });
  assert.deepEqual(first.getAgent(key1)?.seenWatermark, { sessionId: 'claude-uuid-1', claudeTranscriptOffset: 4096 }, 'precondition: the watermark is set');
  await first.clearSeenWatermark(key1);
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  const agent = second.getAgent(key1);
  assert.equal(agent?.seenWatermark, undefined, 'the watermark is gone');
  assert.equal(agent?.claudeSessionId, 'claude-uuid-1', 'the session id stays');
  assert.equal(agent?.model, 'sonnet', 'the model stays');
});

test('clearAgentSessionIds: the wipe is persisted to disk', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setAgent(key1, { name: 'opencode' });
  await first.setOpenCodeSessionId(key1, 'oc-id-1');
  await first.clearAgentSessionIds(key1);
  await first.flush();

  // Reload from disk: the persisted record must have the name but no ids,
  // so a later bot restart can't auto-reattach the released session.
  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getAgent(key1)?.name, 'opencode');
  assert.equal(second.getOpenCodeSessionId(key1), null);
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  const persistedAgent = raw.agents[keyToString(key1)];
  assert.ok(persistedAgent, 'agent row must still exist on disk');
  assert.equal('opencodeSessionId' in persistedAgent, false, 'id key must be absent on disk');
});

// ── topicName (thread-context preamble) ──

test('topicName: setBinding with topicName persists it and survives a reload', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  // Mirrors the `/new` and pending-name-copy-on-bind paths: the caller knows
  // the topic name at bind time and passes it through `setBinding`.
  await first.setBinding(key1, 'alpha', { topicName: 'Fix login bug' });
  assert.equal(first.getBinding(key1)?.topicName, 'Fix login bug');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getBinding(key1)?.topicName, 'Fix login bug', 'name must survive restart');
  assert.equal(second.getBinding(key1)?.subdir, 'alpha');
});

test('topicName: re-binding WITHOUT a name keeps the previously stored name', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setBinding(key1, 'alpha', { topicName: 'Fix login bug' });
  // A later re-bind that doesn't know the name (e.g. a picker tap) must not
  // wipe the name we already learned — the carry-through branch in setBinding.
  await store.setBinding(key1, 'beta');
  assert.equal(store.getBinding(key1)?.subdir, 'beta', 'subdir must update');
  assert.equal(store.getBinding(key1)?.topicName, 'Fix login bug', 'name must be carried through');
});

test('setBindingTopicNaming: renames an existing binding and persists', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setBinding(key1, 'alpha', { topicName: 'Old name' });
  // The forum_topic_edited (rename) path.
  await first.setBindingTopicNaming(key1, { topicName: 'New name' });
  assert.equal(first.getBinding(key1)?.topicName, 'New name');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getBinding(key1)?.topicName, 'New name', 'rename must survive restart');
});

test('setBindingTopicNaming: no-op when the binding does not exist (no dangling row)', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setBindingTopicNaming(key1, { topicName: 'orphan', topicNameCandidate: 'orphan' });
  assert.equal(store.getBinding(key1), null, 'must not create a binding row');
});

test('setBindingTopicNaming: a field left out stays, null clears it, and a change that changes nothing saves nothing', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setBinding(key1, 'alpha');
  await first.setBindingTopicNaming(key1, { topicNameCandidate: 'Created as', indicatorAppliedName: 'Deploy ⏳', indicatorDroppedMark: '✅' });
  assert.deepEqual(
    { candidate: first.getBinding(key1)?.topicNameCandidate, applied: first.getBinding(key1)?.indicatorAppliedName, dropped: first.getBinding(key1)?.indicatorDroppedMark, name: first.getBinding(key1)?.topicName },
    { candidate: 'Created as', applied: 'Deploy ⏳', dropped: '✅', name: undefined },
  );
  await first.setBindingTopicNaming(key1, { topicName: 'Deploy', topicNameCandidate: null, indicatorDroppedMark: null });
  const binding = first.getBinding(key1);
  assert.equal(binding?.topicName, 'Deploy');
  assert.equal('topicNameCandidate' in (binding ?? {}), false, 'null removes the field from the row');
  assert.equal('indicatorDroppedMark' in (binding ?? {}), false);
  assert.equal(binding?.indicatorAppliedName, 'Deploy ⏳', 'a field left out stays');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getBinding(key1)?.indicatorAppliedName, 'Deploy ⏳', 'it survives a restart: a restart renames only what must change');
  assert.equal(second.getBinding(key1)?.topicName, 'Deploy');
});

test('topic naming: a re-bind to another folder keeps the candidate and the name the bot applied', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setBinding(key1, 'alpha');
  await store.setBindingTopicNaming(key1, { topicNameCandidate: 'Created as', indicatorAppliedName: 'Created as 💤', indicatorDroppedMark: '✅' });
  await store.setBinding(key1, 'beta');
  assert.equal(store.getBinding(key1)?.subdir, 'beta');
  assert.equal(store.getBinding(key1)?.topicNameCandidate, 'Created as');
  assert.equal(store.getBinding(key1)?.indicatorAppliedName, 'Created as 💤');
  assert.equal(store.getBinding(key1)?.indicatorDroppedMark, '✅');
});

test('indicatorRenameRefused: the refusal of a rename is kept with the binding through a re-bind and a restart, and null clears it', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setBinding(key1, 'alpha');
  await first.setBinding(key2, 'alpha');
  await first.setBindingTopicNaming(key1, { indicatorRenameRefused: true });
  await first.setBinding(key1, 'beta');
  assert.equal(first.getBinding(key1)?.indicatorRenameRefused, true, 'a re-bind to another folder leaves it');
  assert.equal(first.getBinding(key2)?.indicatorRenameRefused, undefined, 'another topic is untouched');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getBinding(key1)?.indicatorRenameRefused, true, 'it survives a restart: the restart does not try the topic again');
  await second.setBindingTopicNaming(key1, { indicatorAppliedName: 'Deploy ✅', indicatorRenameRefused: null });
  assert.equal('indicatorRenameRefused' in (second.getBinding(key1) ?? {}), false, 'a written rename clears it, in the same write as the applied name');
  assert.equal(second.getBinding(key1)?.indicatorAppliedName, 'Deploy ✅');
});

test('setAsideQuestions: the status listener hears of a conversation whose set-aside questions changed', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  const changed: string[] = [];
  store.setStatusSourceChangeListener((key) => changed.push(keyToString(key)));
  await store.setSetAsideQuestions(key1, []);
  await store.setSetAsideQuestions(key2, []);
  assert.deepEqual(changed, [keyToString(key1), keyToString(key2)]);
});

// ── the status marks a topic chose for itself (`/topic_status`) ──

test('topicStatusOverrides: a topic\'s own set round-trips through a reload, another topic is untouched, null hands it back to the instance', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  assert.equal(first.getTopicStatusOverride(key1), undefined);
  const own = { question: true, stuck: true, working: false, finished: true, asleep: false, agents: true, queued: false };
  await first.setTopicStatusOverride(key1, own);
  assert.deepEqual(first.getTopicStatusOverride(key1), own);
  assert.equal(first.getTopicStatusOverride(key2), undefined, 'another topic follows the instance');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.deepEqual(second.getTopicStatusOverride(key1), own, 'survives a restart');
  await second.setTopicStatusOverride(key1, null);
  assert.equal(second.getTopicStatusOverride(key1), undefined);
  await second.flush();
  assert.equal('topicStatusOverrides' in JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')), false, 'an emptied map leaves no field');
});

test('topicStatusOverrides: the stored set is a copy — the caller changing its object afterwards, or a reader changing what it got, never changes the topic\'s choice', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  const own = { question: true, stuck: true, working: false, finished: true, asleep: false, agents: true, queued: false };
  await store.setTopicStatusOverride(key1, own);
  own.working = true;
  assert.equal(store.getTopicStatusOverride(key1)?.working, false, 'the caller\'s later edit does not reach the stored set');
  const read = store.getTopicStatusOverride(key1);
  if (read === undefined) throw new Error('the topic\'s set is missing');
  read.queued = true;
  assert.equal(store.getTopicStatusOverride(key1)?.queued, false, 'a reader\'s edit does not reach it either');
});

test('topicStatusOverrides: a set that is not whole booleans (a hand edit) counts as none', async () => {
  fs.mkdirSync(dataDir, { recursive: true });
  const whole = { question: true, stuck: true, working: true, finished: true, asleep: true, agents: false, queued: false };
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ version: 1, bindings: {}, agents: {}, messages: {}, topicStatusOverrides: { [keyToString(key1)]: { ...whole, queued: 'yes' }, [keyToString(key2)]: whole } }));
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.equal(store.getTopicStatusOverride(key1), undefined);
  assert.deepEqual(store.getTopicStatusOverride(key2), whole);
});

// ── output-trace toggle (/trace) ──

test('traceConfig: defaults all-threads ON (always-on observability) on a fresh state file', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.deepEqual(store.getTraceConfig(), { allThreads: true, threadKeys: [] });
});

test('traceConfig: set → get round-trips and survives a reload from disk', async () => {
  const keyStr = keyToString(key1);
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setTraceConfig({ allThreads: false, threadKeys: [keyStr] });
  assert.deepEqual(first.getTraceConfig(), { allThreads: false, threadKeys: [keyStr] });
  await first.flush();

  // The whole point of persisting the toggle: a hot rebuild mid-debug must
  // re-seed the SAME traced threads, or the trace silently turns off.
  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.deepEqual(second.getTraceConfig(), { allThreads: false, threadKeys: [keyStr] });
});

test('traceConfig: the all-flag persists and reloads', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setTraceConfig({ allThreads: true, threadKeys: [] });
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getTraceConfig().allThreads, true);
});

test('traceConfig: `/trace off all` is DURABLE — false persists and reloads (not re-enabled by the ON default)', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  // Turn the always-on default OFF.
  await first.setTraceConfig({ allThreads: false, threadKeys: [] });
  assert.equal(first.getTraceConfig().allThreads, false);
  await first.flush();

  // `false` must be stored EXPLICITLY: dropping it would read back as the ON
  // default on the next boot, silently re-enabling tracing after `/trace off all`.
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.equal(raw.traceAllThreads, false, 'off all-flag stored explicitly as false');

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getTraceConfig().allThreads, false, 'off survives reload');
});

test('traceConfig: dedups + sorts thread keys and drops an empty thread list on disk', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setTraceConfig({ allThreads: true, threadKeys: ['-1:2', '-1:1', '-1:2'] });
  assert.deepEqual(store.getTraceConfig().threadKeys, ['-1:1', '-1:2'], 'deduped + sorted');
  await store.flush();
  const rawOn = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.equal(rawOn.traceAllThreads, true, 'all-flag stored explicitly');

  // Turning the per-thread list off must leave no empty array on disk.
  await store.setTraceConfig({ allThreads: true, threadKeys: [] });
  await store.flush();
  const rawOff = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.equal('tracedThreads' in rawOff, false, 'empty thread list must be absent on disk');
});

// ── prompt-timestamp toggle (/timestamps) ──

test('timestamps: default OFF on a fresh state file', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.equal(store.checkIsTimestampsEnabled(key1), false);
});

test('timestamps: on → persists, survives a reload, and is per-thread', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.pickTopicSetting(key1, false, 'timestamps', true);
  assert.equal(first.checkIsTimestampsEnabled(key1), true);
  assert.equal(first.checkIsTimestampsEnabled(key2), false, 'toggle is per-thread');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.checkIsTimestampsEnabled(key1), true, 'on survives reload');
  assert.equal(second.checkIsTimestampsEnabled(key2), false);
});

test('timestamps: an «off» chosen in a topic is kept and holds against General\'s «on»', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.pickTopicSetting(key1, false, 'timestamps', false);
  await store.pickTopicSetting(makeTelegramKey(-1001234567890, 0), true, 'timestamps', true);
  assert.equal(store.checkIsTimestampsEnabled(key1), false);
  assert.equal(store.checkIsTimestampsEnabled(key2), true);
});

// ── compact-on-idle growth threshold (/compact_on_idle) ──

test('compaction choices persist, ignore invalid numbers and reset together for one topic only', async () => {
  const first = createStore();
  await first.init();
  await first.setCompactIdleMinutesOverride(key1, 0);
  await first.setCompactContextCapOverride(key1, 1_000_000);
  await first.setCompactOnIdleOverride(key1, false);
  await first.setCompactSummaryOverride(key1, true);
  await first.setCompactSelfReviewOverride(key1, false);
  await first.setCompactGrowthOverride(key1, 0);
  await first.setCompactIdleMinutesOverride(key2, 120);
  await first.setCompactContextCapOverride(key2, 200_000);
  await first.flush();
  const second = createStore();
  await second.init();
  assert.equal(second.getCompactIdleMinutesOverride(key1), 0);
  assert.equal(second.getCompactContextCapOverride(key1), 1_000_000);
  await second.clearCompactionOverrides(key1);
  assert.deepEqual([second.getCompactIdleMinutesOverride(key1), second.getCompactContextCapOverride(key1),
    second.getCompactOnIdleOverride(key1), second.getCompactGrowthOverride(key1), second.getCompactSummaryOverride(key1),
    second.getCompactSelfReviewOverride(key1)], Array(6).fill(undefined));
  assert.equal(second.getCompactIdleMinutesOverride(key2), 120);
  assert.equal(second.getCompactContextCapOverride(key2), 200_000);
  for (const [minutes, tokens] of [[-1, 0], [241, 1_000_001], [1.5, 200_000.5]]) {
    await second.setCompactIdleMinutesOverride(key2, minutes);
    await second.setCompactContextCapOverride(key2, tokens);
    assert.equal(second.getCompactIdleMinutesOverride(key2), undefined);
    assert.equal(second.getCompactContextCapOverride(key2), undefined);
  }
});

test('compactGrowth: 30 000 on a fresh state file; the General value is the default of every topic, a topic\'s own wins, both survive a reload', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  assert.equal(first.getCompactGrowthGlobalDefault(), 30_000);
  assert.equal(first.getCompactGrowthTokens(key1), 30_000);
  assert.equal(first.getCompactGrowthOverride(key1), undefined);

  await first.setCompactGrowthGlobalDefault(50_000);
  assert.equal(first.getCompactGrowthTokens(key1), 50_000, 'a topic with none of its own follows General');
  await first.setCompactGrowthOverride(key1, 10_000);
  assert.equal(first.getCompactGrowthTokens(key1), 10_000, 'the topic\'s own value wins');
  assert.equal(first.getCompactGrowthTokens(key2), 50_000, 'per topic');
  await first.setCompactGrowthOverride(key2, 0);
  assert.equal(first.getCompactGrowthTokens(key2), 0, '0 is a value, not «unset»');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getCompactGrowthGlobalDefault(), 50_000);
  assert.equal(second.getCompactGrowthTokens(key1), 10_000);
  assert.equal(second.getCompactGrowthTokens(key2), 0);
});

test('the retired idle-compaction latch: its dead key is dropped from an older state file on load', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setAgent(key1, { name: 'claude', claudeSessionId: '11111111-1111-4111-8111-111111111111' });
  await first.flush();
  const statePath = path.join(dataDir, 'state.json');
  const older = { ...JSON.parse(fs.readFileSync(statePath, 'utf8')), compactIdleLatchedThreads: [keyToString(key1)] };
  fs.writeFileSync(statePath, JSON.stringify(older));

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  await second.setCompactGrowthGlobalDefault(40_000);
  await second.flush();
  assert.equal('compactIdleLatchedThreads' in JSON.parse(fs.readFileSync(statePath, 'utf8')), false);
});

// ── compactIdleTracking (the idle COUNTDOWN's restart guard) ──

/** Placeholder session ids — the repo is public, never a real one. */
const sessionIdA = '11111111-1111-4111-8111-111111111111';
const sessionIdB = '22222222-2222-4222-8222-222222222222';
const activityAt = 1_800_000_000_000;
/** What an untracked thread reads back as: every instant 0, no context reading (a context size has no zero). */
const noTracking = { lastActivityAt: 0, lastTurnEndAt: 0, lastCompactionAt: 0, lastHeldMarkAt: 0, lastPersonActivityAt: 0, baselineContextTokens: null, lastContextTokens: null };

test('compactIdleTracking: an untracked thread reads back as all zeros', async () => {
  // `0` is the explicit "no history" value: the arming path takes it as "use the
  // full idle window", the fire guard as "nothing to compress". A pre-feature
  // state file must therefore behave exactly like an untracked thread.
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  assert.deepEqual(store.getCompactIdleTracking(key1), noTracking);
});

test('compactIdleTracking: the instants survive a reload (THE restart guard)', async () => {
  // The reported bug: these lived in a process-local map, so after a restart the
  // fire guard compared `0 > 0`, decided there was nothing to compress, and — D2
  // forbidding a reschedule — the feature stayed dead in every quiet topic.
  const turnEndAt = activityAt + 1_000;
  const compactedAt = activityAt - 60_000;
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  first.noteCompactIdleActivity(key1, activityAt);
  first.noteCompactIdleTurnEnd(key1, turnEndAt);
  await first.setCompactIdleCompactedAt(key1, compactedAt);
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.deepEqual(second.getCompactIdleTracking(key1), {
    lastActivityAt: activityAt,
    lastTurnEndAt: turnEndAt,
    lastCompactionAt: compactedAt,
    lastHeldMarkAt: 0,
    // The entry was made by the first stamp: a session nobody has written to yet counts its person clock from then.
    lastPersonActivityAt: activityAt,
    baselineContextTokens: null,
    lastContextTokens: null,
  });
  assert.ok(
    second.getCompactIdleTracking(key1).lastTurnEndAt >
      second.getCompactIdleTracking(key1).lastCompactionAt,
    'after a restart the "something to compress" evidence still holds',
  );
  assert.deepEqual(second.getCompactIdleTracking(key2), noTracking, 'tracking is per-thread');
});

test('compactIdleTracking: a sub-step bump still updates what a reader sees', async () => {
  // The coarse persist step only throttles the SAVE (the stamps are written on
  // every output chunk and `state.json` is rewritten whole). The in-memory value
  // must stay exact, or the countdown would be measured from a stale instant.
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'opencode', opencodeSessionId: sessionIdA });
  store.noteCompactIdleActivity(key1, activityAt);
  store.noteCompactIdleActivity(key1, activityAt + 1_000);
  assert.equal(store.getCompactIdleTracking(key1).lastActivityAt, activityAt + 1_000);
  store.noteCompactIdleTurnEnd(key1, activityAt + 2_000);
  assert.equal(store.getCompactIdleTracking(key1).lastTurnEndAt, activityAt + 2_000);
});

test('compactIdleTracking: clearing (session teardown) drops the entry and the map', async () => {
  // Teardown clears it so the NEXT session finds no history and gets the FULL idle
  // window — which is why the fresh-start path needs no special case.
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  await store.setAgent(key2, { name: 'claude', claudeSessionId: sessionIdB });
  store.noteCompactIdleActivity(key1, activityAt);
  store.noteCompactIdleActivity(key2, activityAt);
  await store.clearCompactIdleTracking(key1);
  assert.equal(store.getCompactIdleTracking(key1).lastActivityAt, 0, 'entry gone');
  assert.equal(store.getCompactIdleTracking(key2).lastActivityAt, activityAt, 'other thread kept');

  await store.clearCompactIdleTracking(key2);
  await store.flush();
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.equal('compactIdleTracking' in raw, false, 'empty map must be absent on disk');
});

test('compactIdleTracking: a session swap reads as no history (not the old marker)', async () => {
  // The instants mean "THIS session has had a turn since ITS last compaction", so a
  // replaced session (/new, /quit + start, a /sessions resume of an older session)
  // must start from scratch. Binding the entry to the session id makes that true
  // even when no stopped/closed event fired (a killed process emits none).
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  store.noteCompactIdleActivity(key1, activityAt);
  store.noteCompactIdleTurnEnd(key1, activityAt);
  assert.equal(store.getCompactIdleTracking(key1).lastTurnEndAt, activityAt, 'precondition: stamped');

  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdB });
  assert.deepEqual(store.getCompactIdleTracking(key1), noTracking);
});

test('compactIdleTracking: the context baseline is the epoch\'s FIRST call, not the end of the first turn; it survives a reload, is dropped by a shrink and by a compaction', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  const figures = (store: StateStore) => [store.getCompactIdleTracking(key1).baselineContextTokens, store.getCompactIdleTracking(key1).lastContextTokens];

  // The first turn that ends after the compaction (or that the bot reads of a conversation that already had turns): the baseline is
  // what its first call saw — 25 000 — though the turn ended at 120 000.
  first.noteCompactIdleContext(key1, { lastContextTokens: 120_000, firstCallContextTokens: 25_000 });
  assert.deepEqual(figures(first), [25_000, 120_000]);
  // A later turn: the baseline stays, the newest figure moves; a first-call figure offered again changes nothing.
  first.noteCompactIdleContext(key1, { lastContextTokens: 150_000, firstCallContextTokens: 99_999 });
  assert.deepEqual(figures(first), [25_000, 150_000], 'growth moves the newest figure only');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.deepEqual(figures(second), [25_000, 150_000], 'a restart keeps the baseline');

  second.noteCompactIdleContext(key1, { lastContextTokens: 20_000, firstCallContextTokens: null });
  assert.deepEqual(figures(second), [null, 20_000], 'a context below the baseline: the CLI compacted by itself, the baseline is read again from the new epoch');
  second.noteCompactIdleContext(key1, { lastContextTokens: 61_000, firstCallContextTokens: 18_000 });
  assert.deepEqual(figures(second), [18_000, 61_000]);

  await second.setCompactIdleCompactedAt(key1, activityAt);
  const afterCompaction = second.getCompactIdleTracking(key1);
  assert.deepEqual([afterCompaction.baselineContextTokens, afterCompaction.lastContextTokens, afterCompaction.lastCompactionAt], [null, null, activityAt], 'a compaction drops both figures');
  // The history could not be read yet: no baseline, and never the turn\'s end in its place.
  second.noteCompactIdleContext(key1, { lastContextTokens: 52_000, firstCallContextTokens: null });
  assert.deepEqual(figures(second), [null, 52_000]);
  second.noteCompactIdleContext(key1, { lastContextTokens: 70_000, firstCallContextTokens: 22_000 });
  assert.deepEqual(figures(second), [22_000, 70_000], 'read at a later turn\'s end');
  assert.equal(second.getCompactIdleTracking(key1).lastCompactionAt, activityAt, 'the compaction stamp is kept');
});

test('compactIdleTracking: a baseline RECHECK replaces the stored baseline with the first call read again, and a read that gave none keeps it', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  const figures = () => [store.getCompactIdleTracking(key1).baselineContextTokens, store.getCompactIdleTracking(key1).lastContextTokens];
  store.noteCompactIdleContext(key1, { lastContextTokens: 24_000, firstCallContextTokens: 20_000 });
  assert.deepEqual(figures(), [20_000, 24_000]);
  // The CLI overflowed while the bot was not watching: the first call of the epoch now saw 60 000.
  store.noteCompactIdleContext(key1, { lastContextTokens: 70_000, firstCallContextTokens: 60_000, isBaselineRecheck: true });
  assert.deepEqual(figures(), [60_000, 70_000]);
  store.noteCompactIdleContext(key1, { lastContextTokens: 75_000, firstCallContextTokens: null, isBaselineRecheck: true });
  assert.deepEqual(figures(), [60_000, 75_000], 'a read that gave none keeps the baseline');
  store.noteCompactIdleContext(key1, { lastContextTokens: 80_000, firstCallContextTokens: 1_234 });
  assert.deepEqual(figures(), [60_000, 80_000], 'a reading that is no recheck never replaces it');
});

test('compactIdleTracking: no session id on the agent record → zeros regardless', async () => {
  // A raw `/terminal` shell has no session id and cannot be compacted anyway, so
  // there is nothing to bind the marker to: reads are zeros and stamps are skipped.
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  store.noteCompactIdleActivity(key1, activityAt);
  await store.removeAgent(key1);
  await store.setAgent(key1, { name: 'terminal' });
  assert.equal(store.getCompactIdleTracking(key1).lastActivityAt, 0);
  store.noteCompactIdleActivity(key1, activityAt + 60_000);
  assert.equal(store.getCompactIdleTracking(key1).lastActivityAt, 0, 'stamping stays a no-op');
});

test('compactIdleTracking: a compaction stamp under a new session starts the entry fresh', async () => {
  // Same session-swap rule as the activity/turn stamps, on the compaction path: the
  // previous session's `lastTurnEndAt` must not ride along, or the fresh session
  // would look like it already had a turn to compress.
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  store.noteCompactIdleActivity(key1, activityAt);
  store.noteCompactIdleTurnEnd(key1, activityAt);

  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdB });
  await store.setCompactIdleCompactedAt(key1, activityAt + 120_000);
  assert.deepEqual(store.getCompactIdleTracking(key1), { ...noTracking, lastCompactionAt: activityAt + 120_000, lastPersonActivityAt: activityAt + 120_000 });
});

test('compactIdleTracking: stamping under a new session overwrites, never merges', async () => {
  // The old session's instants must not survive the swap — a stale `lastTurnEndAt`
  // would claim the fresh session already has something to compress.
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  store.noteCompactIdleActivity(key1, activityAt);
  store.noteCompactIdleTurnEnd(key1, activityAt);

  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdB });
  store.noteCompactIdleActivity(key1, activityAt + 120_000);
  assert.deepEqual(store.getCompactIdleTracking(key1), { ...noTracking, lastActivityAt: activityAt + 120_000, lastPersonActivityAt: activityAt + 120_000 });
});

test('compactIdleTracking: the held idle mark survives a reload, rides beside the other instants, and is reset by a session swap', async () => {
  // The idle mark that found the process working forwent its compaction; a hot reload during the hold must not forget that, or
  // the re-armed (overdue) fire would post its notice again and compact long after the cache went cold.
  const heldAt = activityAt + 55 * 60_000;
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  first.noteCompactIdleActivity(key1, activityAt);
  first.noteCompactIdleTurnEnd(key1, activityAt);
  await first.setCompactIdleMarkHeldAt(key1, heldAt);
  first.noteCompactIdleActivity(key1, heldAt + 1_000);
  assert.deepEqual(first.getCompactIdleTracking(key1), { ...noTracking, lastActivityAt: heldAt + 1_000, lastTurnEndAt: activityAt, lastHeldMarkAt: heldAt, lastPersonActivityAt: activityAt }, 'stamping activity leaves the held mark alone');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getCompactIdleTracking(key1).lastHeldMarkAt, heldAt, 'persisted');
  await second.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdB });
  assert.equal(second.getCompactIdleTracking(key1).lastHeldMarkAt, 0, 'a different session starts without it');
  await second.setCompactIdleMarkHeldAt(key2, heldAt);
  assert.equal(second.getCompactIdleTracking(key2).lastHeldMarkAt, 0, 'a thread with no session id has nothing to bind it to');
});

test('compactIdleTracking: the person clock — stamped by a person only, never moved by the agent\'s activity or turns, kept by a reload', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  first.noteCompactIdlePersonActivity(key1, activityAt);
  first.noteCompactIdleActivity(key1, activityAt + 600_000);
  first.noteCompactIdleTurnEnd(key1, activityAt + 600_000);
  await first.setCompactIdleCompactedAt(key1, activityAt + 700_000);
  assert.equal(first.getCompactIdleTracking(key1).lastPersonActivityAt, activityAt, 'agent output, a turn and a compaction leave it alone');
  first.noteCompactIdlePersonActivity(key1, activityAt + 900_000);
  assert.equal(first.getCompactIdleTracking(key1).lastPersonActivityAt, activityAt + 900_000, 'a person\'s message moves it');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getCompactIdleTracking(key1).lastPersonActivityAt, activityAt + 900_000, 'persisted');
  await second.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdB });
  assert.equal(second.getCompactIdleTracking(key1).lastPersonActivityAt, 0, 'another session has a clock of its own');
  second.noteCompactIdlePersonActivity(key2, activityAt);
  assert.equal(second.getCompactIdleTracking(key2).lastPersonActivityAt, 0, 'a thread with no session id has nothing to bind it to');
});

test('compactIdleTracking: an entry made for a new session starts its person clock at that moment, whichever stamp made it', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdA });
  store.noteCompactIdleTurnEnd(key1, activityAt);
  assert.equal(store.getCompactIdleTracking(key1).lastPersonActivityAt, activityAt, 'a turn end');
  await store.setAgent(key1, { name: 'claude', claudeSessionId: sessionIdB });
  await store.setCompactIdleMarkHeldAt(key1, activityAt + 5_000);
  assert.equal(store.getCompactIdleTracking(key1).lastPersonActivityAt, activityAt + 5_000, 'a held mark');
});

test('compactIdleTracking: the person clock\'s one-time migration gives every existing entry its activity instant (else the boot), once, FROZEN', async () => {
  const statePath = path.join(dataDir, 'state.json');
  const firstSessionAt = activityAt - 3_600_000;
  const before = Date.now();
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({
    version: 1,
    bindings: {},
    messages: {},
    agents: {
      [keyToString(key1)]: { name: 'claude', claudeSessionId: sessionIdA },
      [keyToString(key2)]: { name: 'claude', claudeSessionId: sessionIdB },
    },
    compactIdleTracking: {
      [keyToString(key1)]: { sessionId: sessionIdA, lastActivityAt: firstSessionAt, lastTurnEndAt: firstSessionAt },
      [keyToString(key2)]: { sessionId: sessionIdB, lastTurnEndAt: firstSessionAt },
    },
  }));
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  assert.equal(first.getCompactIdleTracking(key1).lastPersonActivityAt, firstSessionAt, 'its activity instant as of the release');
  const bootStamped = first.getCompactIdleTracking(key2).lastPersonActivityAt;
  assert.ok(bootStamped >= before && bootStamped <= Date.now(), 'no activity instant: the boot itself — due one window later, never at once');
  await first.flush();

  // The agent keeps working after the release: its activity moves, the person clock does not — at the next boot neither.
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(typeof persisted.personActivityTrackingSince, 'number', 'the migration is recorded');
  persisted.compactIdleTracking[keyToString(key1)].lastActivityAt = activityAt;
  delete persisted.compactIdleTracking[keyToString(key2)].lastPersonActivityAt;
  fs.writeFileSync(statePath, JSON.stringify(persisted));
  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getCompactIdleTracking(key1).lastPersonActivityAt, firstSessionAt, 'never derived from the activity instant again');
  assert.equal(second.getCompactIdleTracking(key2).lastPersonActivityAt, 0, 'the migration ran once: a later boot fills in nothing');
});

// ── full-compaction-summary toggle (/compact_summary) ──

test('compactSummary: OFF by default for the instance and for every thread', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.equal(store.getCompactSummaryGlobalDefault(), false, 'unset default means OFF');
  assert.equal(store.getCompactSummaryOverride(key1), undefined, 'no thread has an override yet');
  assert.equal(store.checkIsCompactSummaryEnabled(key1), false, 'a fresh topic posts no summary');
});

test('compactSummary: a General choice is DURABLE — stored explicitly either way and reloads', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setCompactSummaryGlobalDefault(true);
  await first.flush();

  // The failure this pins: dropping the stored value reads back as the OFF default
  // on the next boot, so a summary the operator turned on for every topic would
  // silently stop after a restart.
  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getCompactSummaryGlobalDefault(), true, 'on survives a reload');
  assert.equal(second.checkIsCompactSummaryEnabled(key1), true, 'and the instance default applies to a thread');

  // An explicit off is kept as `false`, not as "never set", so a later change of
  // the shipped default cannot turn it back on.
  await second.setCompactSummaryGlobalDefault(false);
  await second.flush();
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.equal(raw.compactSummaryEnabled, false, 'off stored explicitly as false, not omitted');
});

test('compactSummary: a per-thread override beats the instance default, both ways, and is per-thread', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setCompactSummaryGlobalDefault(false);
  // An ON override over an OFF instance default.
  await first.setCompactSummaryOverride(key1, true);
  assert.equal(first.checkIsCompactSummaryEnabled(key1), true, 'the override wins over the default');
  assert.equal(first.checkIsCompactSummaryEnabled(key2), false, 'an untouched thread still follows the default');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getCompactSummaryOverride(key1), true, 'the override survives a reload');
  assert.equal(second.checkIsCompactSummaryEnabled(key1), true);
  assert.equal(second.checkIsCompactSummaryEnabled(key2), false);

  // The other direction: an OFF override under an ON instance default. An override
  // stored only when it DIFFERS from the shipped OFF default would lose this.
  await second.setCompactSummaryGlobalDefault(true);
  await second.setCompactSummaryOverride(key2, false);
  assert.equal(second.checkIsCompactSummaryEnabled(key2), false, 'an explicit false override is honoured');
  assert.equal(second.checkIsCompactSummaryEnabled(key1), true);
});

// ── self-review-section toggle (/compact_self_review) ──

test('compactSelfReview: ON by default for the instance and for every thread — the section shipped enabled, so nothing changes until somebody turns it off', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.equal(store.getCompactSelfReviewGlobalDefault(), true, 'unset default means ON');
  assert.equal(store.getCompactSelfReviewOverride(key1), undefined, 'no thread has an override yet');
  assert.equal(store.checkIsCompactSelfReviewEnabled(key1), true, 'a fresh topic is asked for the section and posts it');
});

test('compactSelfReview: a General choice is DURABLE — an explicit off is stored as false and reloads', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setCompactSelfReviewGlobalDefault(false);
  await first.flush();

  // The failure this pins: dropping the stored value reads back as the ON default on the next boot, so a section the
  // operator switched off for every topic would silently come back after a restart.
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.equal(raw.compactSelfReviewEnabled, false, 'off stored explicitly as false, not omitted');
  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getCompactSelfReviewGlobalDefault(), false, 'off survives a reload');
  assert.equal(second.checkIsCompactSelfReviewEnabled(key1), false, 'and the instance default applies to a thread');

  await second.setCompactSelfReviewGlobalDefault(true);
  assert.equal(second.getCompactSelfReviewGlobalDefault(), true);
  assert.equal(second.checkIsCompactSelfReviewEnabled(key1), true, 'switched back on');
});

test('compactSelfReview: a per-thread override beats the instance default, both ways, and is per-thread', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  // An OFF override under the shipped ON default.
  await first.setCompactSelfReviewOverride(key1, false);
  assert.equal(first.checkIsCompactSelfReviewEnabled(key1), false, 'the override wins over the default');
  assert.equal(first.checkIsCompactSelfReviewEnabled(key2), true, 'an untouched thread still follows the default');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getCompactSelfReviewOverride(key1), false, 'the override survives a reload');
  assert.equal(second.checkIsCompactSelfReviewEnabled(key1), false);
  assert.equal(second.checkIsCompactSelfReviewEnabled(key2), true);

  // The other direction: an ON override over an OFF instance default.
  await second.setCompactSelfReviewGlobalDefault(false);
  await second.setCompactSelfReviewOverride(key2, true);
  assert.equal(second.checkIsCompactSelfReviewEnabled(key2), true, 'an explicit true override is honoured');
  assert.equal(second.checkIsCompactSelfReviewEnabled(key1), false);
});

test('postedSelfReviewItems: what a topic was shown survives a restart, is per-thread, and an empty list leaves no record', async () => {
  const section = '1. Mistake: skipped the lint step. Change: a lint line in the commit skill.';
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  assert.deepEqual(first.getPostedSelfReviewItems(key1), []);
  await first.setPostedSelfReviewItems(key1, getSelfReviewPostPlan(section, first.getPostedSelfReviewItems(key1)).postedItems);
  await first.flush();
  assert.ok(!fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8').includes('lint'), 'the text itself is not stored');

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(getSelfReviewPostPlan(section, second.getPostedSelfReviewItems(key1)).text, null, 'nothing new after the restart');
  assert.equal(getSelfReviewPostPlan(section, second.getPostedSelfReviewItems(key2)).text, section, 'another topic was not shown it');

  await second.setPostedSelfReviewItems(key1, []);
  await second.flush();
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).postedSelfReviewItems, undefined);
});

test('getAgentSessionIds / listAgentSessionIds: the ids of both backends a thread holds, the PARKED ones too, once each', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.deepEqual(store.listAgentSessionIds(), []);
  assert.deepEqual(store.getAgentSessionIds(key1), { claudeSessionIds: [], opencodeSessionIds: [] }, 'a thread with nothing holds no ids');
  await store.setClaudeSessionId(key1, 'claude-uuid-1');
  await store.setOpenCodeSessionId(key1, 'ses_1');
  await store.setOpenCodeSessionId(key2, 'ses_2');
  assert.deepEqual(store.getAgentSessionIds(key1), { claudeSessionIds: ['claude-uuid-1'], opencodeSessionIds: ['ses_1'] });

  // A thread that left OpenCode for Claude parks the OpenCode id; one that left Claude parks the Claude id.
  await store.setParkedSession(key1, { adapterName: 'opencode', opencodeSessionId: 'ses_parked', parkedAt: '2026-11-09T00:00:00.000Z' });
  await store.setParkedSession(key2, { adapterName: 'claude', claudeSessionId: 'claude-parked-2', opencodeSessionId: 'ses_2', parkedAt: '2026-11-09T00:00:00.000Z' });
  assert.deepEqual(store.getAgentSessionIds(key1), { claudeSessionIds: ['claude-uuid-1'], opencodeSessionIds: ['ses_1', 'ses_parked'] }, 'current, then parked');
  assert.deepEqual(store.getAgentSessionIds(key2), { claudeSessionIds: ['claude-parked-2'], opencodeSessionIds: ['ses_2'] }, 'an id that is both current and parked is listed once');

  const byKey = new Map(store.listAgentSessionIds().map((entry) => [keyToString(entry.key), entry]));
  assert.deepEqual(byKey.get(keyToString(key1)), { key: key1, claudeSessionIds: ['claude-uuid-1'], opencodeSessionIds: ['ses_1', 'ses_parked'] });
  assert.equal(byKey.size, 2);

  // A thread whose agent record is gone but whose parked id remains is still listed: its flag must follow the setting.
  const third = makeTelegramKey(getTelegramChatId(key1), 333);
  await store.setParkedSession(third, { adapterName: 'claude', claudeSessionId: 'claude-parked-3', parkedAt: '2026-11-09T00:00:00.000Z' });
  assert.deepEqual(store.listAgentSessionIds().find((entry) => keyToString(entry.key) === keyToString(third)), { key: third, claudeSessionIds: ['claude-parked-3'], opencodeSessionIds: [] });
});

// ── setTransientFrames (transient status-frame ids — restart cleanup, S2) ──

test('setTransientFrames: set → get round-trips the id list for a thread', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setTransientFrames(key1, [101, 202, 303]);
  assert.deepEqual(store.getTransientFrames(), { [keyToString(key1)]: [101, 202, 303] });
});

test('setTransientFrames: an empty list clears the key (clean state.json)', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setTransientFrames(key1, [101]);
  // Intermediate state proves the first write landed (not a vacuous pass).
  assert.equal(Object.keys(store.getTransientFrames()).length, 1, 'precondition: one key present');
  await store.setTransientFrames(key1, []);
  assert.deepEqual(store.getTransientFrames(), {}, 'empty list must drop the key');
});

test('setTransientFrames: survives a save/load round-trip from disk', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setTransientFrames(key1, [55, 66]);
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.deepEqual(second.getTransientFrames(), { [keyToString(key1)]: [55, 66] });
});

test('setTransientFrames: the empty-list clear is persisted to disk (no dangling key)', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setTransientFrames(key1, [7, 8]);
  await first.setTransientFrames(key1, []);
  await first.flush();
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.equal('transientFrames' in raw, false, 'empty map must be absent on disk');
});

test('setTransientFrames: does not touch agents or bindings', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setBinding(key1, 'proj');
  await store.setAgent(key1, { name: 'claude', model: 'sonnet' });
  await store.setTransientFrames(key1, [7]);
  assert.equal(store.getBinding(key1)?.subdir, 'proj', 'binding untouched');
  assert.equal(store.getAgent(key1)?.name, 'claude', 'agent name untouched');
  assert.equal(store.getAgent(key1)?.model, 'sonnet', 'agent model untouched');
});

test('setTransientFrames: two threads are independent', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setTransientFrames(key1, [1, 2]);
  await store.setTransientFrames(key2, [3]);
  await store.setTransientFrames(key1, []);
  assert.deepEqual(store.getTransientFrames(), { [keyToString(key2)]: [3] });
});

// The boot-reconcile crash-recovery guard (S2): `startBot` captures
// `getTransientFrames()` BEFORE reattach, then a reattached session's first frame
// setter clobbers the LIVE set. The captured snapshot must survive that clobber,
// otherwise the orphaned frame is never deleted (the bug found in live testing).
// This holds because `getTransientFrames` returns a shallow copy and
// `setTransientFrames` never mutates an existing array in place — it deletes the
// key or assigns a fresh `.slice()`.

test('getTransientFrames: a captured snapshot survives a later CLEAR clobber', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setTransientFrames(key1, [101]);
  const snapshot = store.getTransientFrames(); // captured "before reattach"
  await store.setTransientFrames(key1, []); // reattach clears the live set
  assert.deepEqual(
    snapshot,
    { [keyToString(key1)]: [101] },
    'snapshot must still carry the stale id for boot reconcile to delete',
  );
  assert.deepEqual(store.getTransientFrames(), {}, 'live set is now empty');
});

test('getTransientFrames: a captured snapshot survives a later REPLACE clobber', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setTransientFrames(key1, [101]);
  const snapshot = store.getTransientFrames();
  await store.setTransientFrames(key1, [999]); // reattach repaints → new id
  assert.deepEqual(
    snapshot,
    { [keyToString(key1)]: [101] },
    'replace assigns a fresh array, never mutates the snapshot in place',
  );
  assert.deepEqual(store.getTransientFrames(), { [keyToString(key1)]: [999] });
});

test('chatLocaleOverride: set → reload → clear drops the persisted map', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setChatLocaleOverride(getTelegramChatId(key1), 'de');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getChatLocaleOverride(getTelegramChatId(key1)), 'de');

  await second.setChatLocaleOverride(getTelegramChatId(key1), null);
  await second.flush();
  assert.equal(second.getChatLocaleOverride(getTelegramChatId(key1)), null);
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.equal('chatLocaleOverrides' in raw, false, 'empty override map must be absent on disk');
});

test('chatTelegramLocale: persists separately from an explicit override', async () => {
  const first = createStore({ saveDebounceMs: 5 });
  await first.init();
  await first.setChatTelegramLocale(getTelegramChatId(key1), 'pt');
  await first.setChatLocaleOverride(getTelegramChatId(key1), 'ru');
  await first.flush();

  const second = createStore({ saveDebounceMs: 5 });
  await second.init();
  assert.equal(second.getChatTelegramLocale(getTelegramChatId(key1)), 'pt');
  assert.equal(second.getChatLocaleOverride(getTelegramChatId(key1)), 'ru');
});

test('pushMessageIds and pushMessageId append in response order through the same bounded ring', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();

  await store.pushMessageIds(key1, [101, 102, 103]);
  await store.pushMessageId(key1, 104);
  await store.flush();

  assert.deepEqual(store.getMessageIds(key1), [101, 102, 103, 104]);
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.deepEqual(raw.messages[keyToString(key1)], [101, 102, 103, 104]);
});

test('pushMessageIds persists the complete response batch before it resolves', async () => {
  const store = createStore({ saveDebounceMs: 60_000 });
  await store.init();

  try {
    await store.pushMessageIds(key1, [111, 112, 113]);

    const reloaded = createStore({ saveDebounceMs: 60_000 });
    await reloaded.init();
    assert.deepEqual(
      reloaded.getMessageIds(key1),
      [111, 112, 113],
      'a caller may report delivery only after the whole Telegram response is on disk',
    );
  } finally {
    await store.flush();
  }
});

test('takeMessageIds atomically hands off tracked plus additional IDs while preserving a concurrent push', async () => {
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.pushMessageIds(key1, [201, 202]);

  const takenPromise = store.takeMessageIds(key1, [203]);
  const concurrentPush = store.pushMessageIds(key1, [204, 205]);

  assert.deepEqual(await takenPromise, [201, 202, 203]);
  await concurrentPush;
  assert.deepEqual(
    store.getMessageIds(key1),
    [204, 205],
    'messages recorded after the handoff must survive for the next clear',
  );
});

// ── pinned answers (request/answer plan S8) ──

test('answerPins: the latest pinned answer is remembered per conversation and survives a reload', async () => {
  const key1: SessionKey = makeTelegramKey(-1001234567890, 42);
  const key2: SessionKey = makeTelegramKey(-1001234567890, 43);
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  assert.equal(store.getAnswerPinMessageId(key1), undefined);
  await store.setAnswerPinMessageId(key1, 501);
  await store.setAnswerPinMessageId(key2, 777);
  await store.flush();

  const reloaded = createStore({ saveDebounceMs: 5 });
  await reloaded.init();
  assert.equal(reloaded.getAnswerPinMessageId(key1), 501, 'an answer after a restart still knows which one to unpin');
  assert.equal(reloaded.getAnswerPinMessageId(key2), 777, 'per conversation');
});

test('answerPins: leaving the folder drops the record of the pinned answer; the map goes with its last entry', async () => {
  const key: SessionKey = makeTelegramKey(-1001234567890, 42);
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  await store.setBinding(key, 'proj');
  await store.setAnswerPinMessageId(key, 501);
  await store.removeBinding(key);
  await store.flush();
  assert.equal(store.getAnswerPinMessageId(key), undefined);
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')) as Record<string, unknown>;
  assert.equal('answerPins' in raw, false, 'an empty map leaves a clean state file');
});

test('the update engine record and the last-run version survive a restart; an old state file reads as empty', async () => {
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  assert.deepEqual(store.getSelfUpdateRecord(), {});
  assert.equal(store.getLastRunVersion(), undefined);

  store.setSelfUpdateRecord({
    lastCheckAt: 1_700_000_000_000,
    firstSeenAt: { '3.5.0': 1_700_000_000_000 },
    failedTargets: ['3.4.1'],
    notifiedTargets: ['3.5.0'],
    lastResult: { at: 1_700_000_000_000, observation: { kind: 'npm', latestVersion: '3.5.0', engines: '>=22.12', isDeprecated: false } },
    isCheckFailing: false,
    isFeatureAnnounced: true,
  });
  await store.setLastRunVersion({ version: '3.4.0', commit: null });
  await store.flush();

  const reopened = createStore({ saveDebounceMs: 20 });
  await reopened.init();
  assert.deepEqual(reopened.getLastRunVersion(), { version: '3.4.0', commit: null });
  assert.deepEqual(reopened.getSelfUpdateRecord().firstSeenAt, { '3.5.0': 1_700_000_000_000 });
  assert.deepEqual(reopened.getSelfUpdateRecord().failedTargets, ['3.4.1']);
  assert.equal(reopened.getSelfUpdateRecord().isFeatureAnnounced, true);
});

test('the task-agent cap: no General value until one is set; 0 (no limit) is a value; it survives a restart', async () => {
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  assert.equal(store.getTaskAgentsMaxConcurrentGlobalValue(), undefined, 'never chose: settings.json and the default decide');
  await store.setTaskAgentsMaxConcurrentGlobalValue(12);
  await store.flush();
  const reloaded = createStore({ saveDebounceMs: 20 });
  await reloaded.init();
  assert.equal(reloaded.getTaskAgentsMaxConcurrentGlobalValue(), 12);
  await reloaded.setTaskAgentsMaxConcurrentGlobalValue(0);
  await reloaded.flush();
  const reloadedAgain = createStore({ saveDebounceMs: 20 });
  await reloadedAgain.init();
  assert.equal(reloadedAgain.getTaskAgentsMaxConcurrentGlobalValue(), 0, 'no limit is kept as chosen, not read as «never chose»');
});

test('the task-agent wait list: empty by default, kept in order across a restart, and dropped from the file when emptied', async () => {
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  assert.deepEqual(store.getTaskAgentWaitList(), []);
  const waitList = [
    { conversationKey: 'jira:PROJ:PROJ-2', triggerId: '100', queuedAt: 10 },
    { conversationKey: 'jira:PROJ:PROJ-3', triggerId: '101', queuedAt: 20 },
  ];
  store.setTaskAgentWaitList(waitList);
  await store.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).taskAgentWaitList, waitList);
  const reloaded = createStore({ saveDebounceMs: 20 });
  await reloaded.init();
  assert.deepEqual(reloaded.getTaskAgentWaitList(), waitList);
  const copy = reloaded.getTaskAgentWaitList();
  copy[0].triggerId = 'changed';
  assert.equal(reloaded.getTaskAgentWaitList()[0].triggerId, '100', 'a read is a copy');
  reloaded.setTaskAgentWaitList([]);
  await reloaded.flush();
  assert.ok(!('taskAgentWaitList' in JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'))), 'an idle bot leaves a clean state.json');
});

test('the tracker priorities: none by default, kept by conversation across a restart, read as a copy, and dropped from the file when emptied', async () => {
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  assert.deepEqual(store.getTrackerPriorities(), {});
  const priorities = { 'jira:PROJ:PROJ-2': { rank: -1, label: 'High', isTop: false, seenAt: 10 } };
  store.setTrackerPriorities(priorities);
  await store.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).trackerPriorities, priorities);
  const reloaded = createStore({ saveDebounceMs: 20 });
  await reloaded.init();
  assert.deepEqual(reloaded.getTrackerPriorities(), priorities);
  reloaded.getTrackerPriorities()['jira:PROJ:PROJ-2'].rank = 2;
  assert.equal(reloaded.getTrackerPriorities()['jira:PROJ:PROJ-2'].rank, -1, 'a read is a copy');
  reloaded.setTrackerPriorities({});
  await reloaded.flush();
  assert.ok(!('trackerPriorities' in JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'))), 'none left: no field');
});

// ─── per-topic talker lists (`/access`) ──────────────────────────────

const talkerAdmin = { userId: '900', name: 'Sam Admin' };
const talkerAlice = { userId: '101', username: 'alice_w', name: 'Alice Smith' };
const talkerBob = { userId: '102', name: 'Bob Stone' };
const talkerGeneralKey: SessionKey = makeTelegramKey(-1001234567890, 1);

function readStateFileJson(): {
  topicTalkers?: Record<string, { revision: number; talkers: { username?: string; name: string }[]; invites: unknown[] }>;
} {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
}

test('talkers: a fresh or pre-feature state file reads as nobody, and the file gets no field until somebody is added', async () => {
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ version: 1, bindings: {}, agents: {}, messages: {} }));
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  assert.deepEqual(store.getTopicTalkers(key1), { revision: 0, talkers: [], invites: [] });
  assert.deepEqual([...store.getEffectiveTalkerIds(key1, talkerGeneralKey)], []);
  assert.equal(store.getTalkerScope(key1, talkerGeneralKey, '101'), null);
  assert.deepEqual(store.getTopicTalkerCounts(), []);
  assert.equal(await store.removeTopicTalker(key1, '101'), false);
  assert.deepEqual(await store.removeUserFromAllTopics(talkerAlice), []);
  await store.flush();
  assert.ok(!('topicTalkers' in readStateFileJson()), 'reading and refused writes leave the file alone');
});

test('talkers: an add and a revoke reach the disk BEFORE the call returns (a crash cannot undo a revoke)', async () => {
  // A debounce far longer than the test proves the write is the call's own flush, not the background timer.
  const store = createStore({ saveDebounceMs: 600_000 });
  await store.init();
  assert.equal(await store.addTopicTalker(key1, talkerAlice, talkerAdmin), 'added');
  assert.equal(readStateFileJson().topicTalkers?.[keyToString(key1)]?.talkers.length, 1);
  assert.equal(await store.addTopicTalker(key1, talkerAlice, talkerAdmin), 'already');
  assert.equal(await store.removeTopicTalker(key1, '101'), true);
  assert.equal(readStateFileJson().topicTalkers?.[keyToString(key1)]?.talkers.length, 0, 'the revoke is on disk');
  assert.equal(await store.addTopicInvite(key1, '@Carol_X', talkerAdmin), 'added');
  assert.equal(readStateFileJson().topicTalkers?.[keyToString(key1)]?.invites.length, 1);
  assert.equal(await store.removeTopicInvite(key1, 'carol_x'), true);
  assert.equal(readStateFileJson().topicTalkers?.[keyToString(key1)]?.invites.length, 0);
});

test('talkers: the lists, their revisions and the waiting invitations survive a restart', async () => {
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  await store.addTopicTalker(key1, talkerAlice, talkerAdmin);
  await store.addTopicTalker(key1, talkerBob, talkerAdmin);
  await store.addTopicInvite(key2, 'carol_x', talkerAdmin);
  const before = store.getTopicTalkers(key1);

  const reloaded = createStore({ saveDebounceMs: 20 });
  await reloaded.init();
  assert.deepEqual(reloaded.getTopicTalkers(key1), before);
  assert.equal(before.revision, 2);
  assert.deepEqual(reloaded.getTopicTalkers(key2).invites.map((invite) => invite.username), ['carol_x']);
  assert.equal(reloaded.getTalkerScope(key1, talkerGeneralKey, '101'), 'own');
  assert.equal(reloaded.getTalkerScope(key2, talkerGeneralKey, '101'), null, 'a list belongs to its topic');
});

test('talkers: a read is a copy', async () => {
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  await store.addTopicTalker(key1, talkerAlice, talkerAdmin);
  const view = store.getTopicTalkers(key1);
  view.talkers[0].name = 'Changed';
  view.talkers.length = 0;
  assert.equal(store.getTopicTalkers(key1).talkers[0].name, 'Alice Smith');
});

test('talkers: General\'s list is group-wide, and the counts summarise the topics that have talkers', async () => {
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  await store.addTopicTalker(talkerGeneralKey, talkerAlice, talkerAdmin);
  await store.addTopicTalker(key1, talkerBob, talkerAdmin);
  await store.addTopicTalker(key2, talkerBob, talkerAdmin);
  await store.removeTopicTalker(key2, '102');
  assert.deepEqual([...store.getEffectiveTalkerIds(key1, talkerGeneralKey)].sort(), ['101', '102']);
  assert.deepEqual([...store.getEffectiveTalkerIds(key2, talkerGeneralKey)], ['101']);
  assert.equal(store.getTalkerScope(key2, talkerGeneralKey, '101'), 'general');
  assert.deepEqual(
    store.getTopicTalkerCounts().map((entry) => [keyToString(entry.key), entry.talkerCount]).sort(),
    [[keyToString(talkerGeneralKey), 1], [keyToString(key1), 1]].sort(),
    'an emptied list is left out',
  );
});

test('talkers: a username invitation resolves on the first message of its person, across topics, and the grant is on disk', async () => {
  const store = createStore({ saveDebounceMs: 600_000 });
  await store.init();
  await store.addTopicInvite(key1, 'alice_w', talkerAdmin);
  await store.addTopicInvite(key2, 'Alice_W', talkerAdmin);
  assert.deepEqual(await store.resolveTopicInvites(talkerBob), [], 'a stranger resolves nothing');
  const resolved = await store.resolveTopicInvites(talkerAlice);
  assert.deepEqual(resolved.map((entry) => entry.threadKey).sort(), [keyToString(key1), keyToString(key2)].sort());
  assert.equal(store.getTalkerScope(key1, talkerGeneralKey, '101'), 'own');
  assert.equal(store.getTalkerScope(key2, talkerGeneralKey, '101'), 'own');
  const onDisk = readStateFileJson().topicTalkers;
  assert.equal(onDisk?.[keyToString(key1)]?.talkers.length, 1, 'flushed by the call');
  assert.equal(onDisk?.[keyToString(key1)]?.invites.length, 0);
  assert.deepEqual(await store.resolveTopicInvites(talkerAlice), [], 'nothing waits any more');
});

test('talkers: a waiting invitation expires after 7 days — on read it is gone and the revision moved', async () => {
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  await store.addTopicInvite(key1, 'carol_x', talkerAdmin);
  const fresh = store.getTopicTalkers(key1);
  assert.equal(fresh.invites.length, 1);
  const { addedAt } = fresh.invites[0];
  assert.equal(store.getTopicTalkers(key1, addedAt + topicInviteTtlMs - 1).invites.length, 1);
  const expired = store.getTopicTalkers(key1, addedAt + topicInviteTtlMs);
  assert.equal(expired.invites.length, 0);
  assert.equal(expired.revision, fresh.revision + 1, 'a stale keyboard of the list that still showed the invitation is told apart');
  assert.deepEqual(await store.resolveTopicInvites({ userId: '103', username: 'carol_x', name: 'Carol' }, addedAt + 8 * 24 * 3600_000), []);
});

test('talkers: leaving the group drops the person from every list at once, flushed', async () => {
  const store = createStore({ saveDebounceMs: 600_000 });
  await store.init();
  await store.addTopicTalker(key1, talkerAlice, talkerAdmin);
  await store.addTopicTalker(key2, talkerAlice, talkerAdmin);
  await store.addTopicTalker(key2, talkerBob, talkerAdmin);
  assert.deepEqual((await store.removeUserFromAllTopics(talkerAlice)).sort(), [keyToString(key1), keyToString(key2)].sort());
  const onDisk = readStateFileJson().topicTalkers;
  assert.equal(onDisk?.[keyToString(key1)]?.talkers.length, 0);
  assert.equal(onDisk?.[keyToString(key2)]?.talkers.length, 1);
  assert.equal(store.getTalkerScope(key1, talkerGeneralKey, '101'), null);
});

test('talkers: leaving also cancels the waiting invitation for the person\'s username, so rejoining and writing grants nothing (flushed)', async () => {
  const store = createStore({ saveDebounceMs: 600_000 });
  await store.init();
  await store.addTopicInvite(key1, 'alice_w', talkerAdmin);
  await store.addTopicTalker(key2, talkerAlice, talkerAdmin);
  assert.deepEqual((await store.removeUserFromAllTopics(talkerAlice)).sort(), [keyToString(key1), keyToString(key2)].sort());
  assert.equal(readStateFileJson().topicTalkers?.[keyToString(key1)]?.invites.length, 0, 'the cancellation is on disk');
  assert.deepEqual(await store.resolveTopicInvites(talkerAlice), [], 'she writes after coming back: still nobody');
  assert.equal(store.getTalkerScope(key1, talkerGeneralKey, '101'), null);
});

test('talkers: an expired invitation nobody read does not block a fresh one for the same name', async () => {
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  await store.addTopicInvite(key1, 'carol_x', talkerAdmin);
  const { addedAt } = store.getTopicTalkers(key1).invites[0];
  const afterExpiry = addedAt + topicInviteTtlMs + 1;
  assert.equal(await store.addTopicInvite(key1, 'carol_x', talkerAdmin, afterExpiry), 'added', 'not «already»: the old one is dead');
  const [renewed] = store.getTopicTalkers(key1, afterExpiry).invites;
  assert.equal(renewed.addedAt, afterExpiry);
  assert.deepEqual((await store.resolveTopicInvites({ userId: '103', username: 'carol_x', name: 'Carol' }, afterExpiry + 1)).map((entry) => entry.threadKey), [keyToString(key1)]);
});

test('talkers: a rename or a new @username refreshes the entries, and only a real change schedules a write', async () => {
  const store = createStore({ saveDebounceMs: 20 });
  await store.init();
  await store.addTopicTalker(key1, talkerAlice, talkerAdmin);
  await store.flush();
  const statePath = path.join(dataDir, 'state.json');
  const writtenAt = fs.statSync(statePath).mtimeMs;

  store.updateTalkerIdentity(talkerAlice);
  store.updateTalkerIdentity({ userId: '555', name: 'Nobody' });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(fs.statSync(statePath).mtimeMs, writtenAt, 'an unchanged identity writes nothing');

  store.updateTalkerIdentity({ userId: '101', username: 'alice_new', name: 'Alice Jones' });
  assert.equal(store.getTopicTalkers(key1).talkers[0].name, 'Alice Jones');
  assert.equal(store.getTopicTalkers(key1).revision, 1, 'a name never moves the revision');
  await store.flush();
  assert.equal(readStateFileJson().topicTalkers?.[keyToString(key1)]?.talkers[0].username, 'alice_new');
});

test('talkers: a re-pair empties the lists of the old group, flushed; the revisions stay so a later pair back never reuses one', async () => {
  const store = createStore({ saveDebounceMs: 600_000 });
  await store.init();
  const otherGroupKey = makeTelegramKey(-1009999999999, 5);
  await store.addTopicTalker(key1, talkerAlice, talkerAdmin);
  await store.addTopicTalker(otherGroupKey, talkerBob, talkerAdmin);
  const revisionOfTheOldKeyboard = store.getTopicTalkers(otherGroupKey).revision;

  await store.dropTopicTalkersOfOtherChats(getTelegramChatId(key1));
  assert.equal(store.getTalkerScope(otherGroupKey, talkerGeneralKey, '102'), null);
  assert.equal(readStateFileJson().topicTalkers?.[keyToString(otherGroupKey)]?.talkers.length, 0, 'the emptying is on disk');
  assert.equal(readStateFileJson().topicTalkers?.[keyToString(key1)]?.talkers.length, 1, 'the served group is untouched');

  await store.dropTopicTalkersOfOtherChats(getTelegramChatId(otherGroupKey)); // paired to the other group...
  await store.dropTopicTalkersOfOtherChats(getTelegramChatId(key1)); // ...and back
  await store.addTopicTalker(otherGroupKey, talkerAlice, talkerAdmin);
  assert.ok(store.getTopicTalkers(otherGroupKey).revision > revisionOfTheOldKeyboard + 1, 'an old keyboard of that group stays stale');
  await store.dropTopicTalkersOfOtherChats(getTelegramChatId(key1));
});

test('idle failure and held announcement survive a restart; later stamps replace them', async () => {
  const first = createStore();
  await first.init();
  await first.setAgent(key1, { name: 'claude-json-stream', claudeSessionId: sessionIdA });
  await first.setCompactIdleCompactedAt(key1, activityAt);
  first.noteCompactIdleFailure(key1, activityAt);
  await first.setCompactIdleMarkHeldAt(key1, activityAt + 1, true);
  await first.flush();
  const second = createStore();
  await second.init();
  assert.equal(second.getCompactIdleTracking(key1).isLastCompactionFailed, true);
  assert.equal(second.getCompactIdleTracking(key1).isHeldMarkAnnounced, true);
  await second.noteHeldNoticeFailure(key1, sessionIdA, activityAt);
  await second.noteHeldNoticeFailure(key1, sessionIdB, activityAt + 1);
  assert.equal(second.getCompactIdleTracking(key1).isHeldMarkAnnounced, true, 'a refusal for another pause or session cannot clear this notice');
  await second.setCompactIdleMarkHeldAt(key1, activityAt + 2, false);
  assert.ok(!second.getCompactIdleTracking(key1).isHeldMarkAnnounced);
  await second.setCompactIdleCompactedAt(key1, activityAt + 3);
  second.noteCompactIdleFailure(key1, activityAt);
  assert.ok(!second.getCompactIdleTracking(key1).isLastCompactionFailed);
  second.noteCompactIdleFailure(key1, activityAt + 3);
  second.noteCompactIdleContext(key1, { firstCallContextTokens: 100, lastContextTokens: 200, isNewEpoch: true });
  assert.ok(!second.getCompactIdleTracking(key1).isLastCompactionFailed);
});

test('the messages a stop lost survive the restart for the next bot, as copies nobody can change from outside, and leave no field behind', async () => {
  const lost = [
    { threadKey: '-1001111111111:7', kind: 'text' as const, messageId: 11, senderId: 555 },
    { threadKey: '-1001111111111:7', kind: 'album' as const, mediaGroupId: 'album-a' },
  ];
  const store = createStore({ saveDebounceMs: 5 });
  await store.init();
  store.setLostInputs(lost);
  store.getLostInputs()[0].messageId = 99;
  store.getLostInputs().pop();
  await store.flush();

  const nextStore = createStore({ saveDebounceMs: 5 });
  await nextStore.init();
  assert.deepEqual(nextStore.getLostInputs(), lost);
  nextStore.setLostInputs([]);
  await nextStore.flush();
  assert.ok(!('lostInputs' in JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'))));
});

test('changes that never pause are saved within two seconds, again and again: a kill of a busy bot loses only the last ones', async (context) => {
  const store = createStore();
  await store.init();
  await store.flush();
  const changeGapMs = 350; // shorter than the save's own wait, as on a busy bot
  const readHeartbeat = (): number | undefined => (JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')) as { lastHeartbeatAt?: number }).lastHeartbeatAt;
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  for (let round = 0; round < 3; round++) {
    const roundStartedAt = Date.now();
    for (let elapsed = 0; elapsed <= 2_000; elapsed += changeGapMs) {
      store.touchHeartbeat();
      context.mock.timers.tick(changeGapMs);
    }
    // The write itself is real: give it real turns of the loop.
    const writeDeadline = performance.now() + 5_000;
    while ((readHeartbeat() ?? 0) < roundStartedAt && performance.now() < writeDeadline) await new Promise((resolve) => setImmediate(resolve));
    assert.ok((readHeartbeat() ?? 0) >= roundStartedAt, `round ${round + 1}: a change of the last two seconds is on disk while changes go on`);
  }
});

test('one change is written once: the longest wait does not write the same state again', async (context) => {
  const store = createStore();
  await store.init();
  await store.flush();
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const flush = context.mock.method(store, 'flush');
  store.touchHeartbeat();
  context.mock.timers.tick(10_000);
  assert.equal(flush.mock.callCount(), 1);
});
