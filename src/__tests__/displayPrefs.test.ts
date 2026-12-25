/**
 * @description The display preferences a topic renders with (thinking / tool-results / sub-agent / view) on the
 * UNIFIED verbosity vocabulary (`minimal | short | full`, plan 2026-06-11 S1): the topic's choice, else General's
 * value, else the built-in default.
 *
 *   - an absent choice and no General value resolve to the locked DEFAULT (`minimal` for all three);
 *   - a choice is stored even when it equals the default, so General's later value leaves the topic alone;
 *   - a choice round-trips across a reload from disk (restart survival);
 *   - preferences saved by an older release (`displayPrefs`) become choices at the first boot, legacy mode
 *     names (`detailed`/`brief`/`hide`/`compact`) resolving to the new vocabulary and an unrecognized value
 *     falling back to the default.
 *
 * Mirrors `state.test.ts`'s isolated-`dataDir` + fake-`HOME` harness so the
 * legacy-migration probe never touches the developer's real home.
 */

import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { StateStore } from '../state';
import { removeStoreFolder } from './stateStoreTestKit';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';

let dataDir: string;
let fakeHome: string;
let originalHome: string | undefined;
/** Every store a test opened: flushed before its folder is removed. */
let openStores: StateStore[] = [];

beforeEach(() => {
  openStores = [];
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-prefs-'));
  dataDir = path.join(fakeHome, '.charness');
  fs.mkdirSync(dataDir, { recursive: true });
  originalHome = process.env.HOME;
  process.env.HOME = fakeHome;
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await removeStoreFolder(fakeHome, openStores);
});

const key1: SessionKey = makeTelegramKey(-1001234567890, 42);
const key2: SessionKey = makeTelegramKey(-1001234567890, 99);

function createStore(): StateStore {
  const store = new StateStore(dataDir, { saveDebounceMs: 5 });
  openStores.push(store);
  return store;
}

function writeRawState(raw: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(raw));
}

test('displayPrefs: absent record resolves to the locked default (minimal everywhere)', async () => {
  const store = createStore();
  await store.init();
  assert.deepEqual(store.getDisplayPrefs(key1), {
    thinking: 'minimal',
    toolResults: 'minimal',
    subagent: 'minimal',
    view: 'stream',
  });
});

const generalKey: SessionKey = makeTelegramKey(-1001234567890, 0);

test('displayPrefs: a set choice is stored and resolved back', async () => {
  const store = createStore();
  await store.init();
  await store.setTopicChoice(key1, 'thinking', 'full');
  await store.setTopicChoice(key1, 'toolResults', 'short');
  await store.setTopicChoice(key1, 'subagent', 'full');
  assert.deepEqual(store.getDisplayPrefs(key1), {
    thinking: 'full',
    toolResults: 'short',
    subagent: 'full',
    view: 'stream',
  });
});

test('displayPrefs: only the set field changes — the rest keep their defaults', async () => {
  const store = createStore();
  await store.init();
  await store.setTopicChoice(key1, 'toolResults', 'full');
  // Load-bearing: prove ONLY toolResults moved off its default; thinking and
  // subagent must still resolve to their own (unset) defaults, not be wiped.
  assert.deepEqual(store.getDisplayPrefs(key1), {
    thinking: 'minimal',
    toolResults: 'full',
    subagent: 'minimal',
    view: 'stream',
  });
});

test('displayPrefs: choices are isolated per thread', async () => {
  const store = createStore();
  await store.init();
  await store.setTopicChoice(key1, 'thinking', 'full');
  assert.equal(store.getDisplayPrefs(key1).thinking, 'full');
  assert.equal(store.getDisplayPrefs(key2).thinking, 'minimal', 'a sibling thread keeps the default');
});

test('displayPrefs: General\'s values reach the topics without a choice; a choice equal to the default holds against them', async () => {
  const store = createStore();
  await store.init();
  await store.setTopicChoice(key1, 'thinking', 'minimal');
  await store.setTopicChoice(key1, 'view', 'stream');
  await store.setTopicDefault(generalKey, 'thinking', 'full');
  await store.setTopicDefault(generalKey, 'view', 'answers');
  assert.equal(store.getDisplayPrefs(key1).thinking, 'minimal');
  assert.equal(store.getDisplayPrefs(key1).view, 'stream');
  assert.equal(store.getDisplayPrefs(key2).thinking, 'full');
  assert.equal(store.getDisplayPrefs(key2).view, 'answers');
  assert.equal(store.getDisplayPrefs(generalKey).thinking, 'full');
});

test('displayPrefs: a choice survives a reload from disk', async () => {
  // THE restart-survival case: a persisted choice must re-resolve to the same
  // value after a fresh store loads state.json (the whole reason prefs live in
  // state.json and not just memory).
  const first = createStore();
  await first.init();
  await first.setTopicChoice(key1, 'thinking', 'short');
  await first.setTopicChoice(key1, 'view', 'answers');
  await first.flush();

  const second = createStore();
  await second.init();
  assert.deepEqual(second.getDisplayPrefs(key1), {
    thinking: 'short',
    toolResults: 'minimal',
    subagent: 'minimal',
    view: 'answers',
  });
  assert.equal(second.getDisplayPrefs(key2).view, 'stream');
});

test('displayPrefs: an older release\'s preferences become choices, legacy names normalized, unknown ones left to the default', async () => {
  // A state.json written BEFORE the vocabulary was unified still holds the old
  // names. They must keep meaning what they meant — no surprise default. An
  // unrecognized value (corrupt / future) → default.
  writeRawState({
    version: 1,
    bindings: {},
    agents: {},
    messages: {},
    displayPrefs: {
      [keyToString(key1)]: {
        thinking: 'detailed', // legacy: keep streamed reasoning
        toolResults: 'hide', //  legacy: nothing permanent
        subagent: 'compact', //  legacy: status-only
      },
      [keyToString(key2)]: {
        thinking: 'brief', //    legacy: collapse to "thought for {N}s"
        toolResults: 'verbose', // unknown → default
        view: 'everything',
      },
    },
  });

  const store = createStore();
  await store.init();
  assert.deepEqual(store.getDisplayPrefs(key1), {
    thinking: 'full',
    toolResults: 'minimal',
    subagent: 'short',
    view: 'stream',
  });
  assert.deepEqual(store.getDisplayPrefs(key2), {
    thinking: 'short',
    toolResults: 'minimal',
    subagent: 'minimal',
    view: 'stream',
  });
  assert.deepEqual(store.getTopicChoices(key2), { thinking: 'short' });
});
