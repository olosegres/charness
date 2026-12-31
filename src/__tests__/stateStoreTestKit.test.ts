/**
 * `removeStoreFolder`: a test may end while work it started is still between two saves (the note about a withdrawn question is one:
 * the sweep does not wait for it). Whatever that work saves later, nothing is written into the folder once it is being removed.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StateStore } from '../state';
import { removeStoreFolder } from './stateStoreTestKit';

const saveDebounceMs = 5;

describe('removeStoreFolder', () => {
  let folder = '';
  let store: StateStore;

  beforeEach(async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-store-kit-'));
    store = new StateStore(folder, { saveDebounceMs });
    await store.init();
  });

  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('work that saves once more after the save under way does not write into the folder', async () => {
    const saveTwice = async (): Promise<void> => {
      await store.flush();
      await store.flush();
    };
    const lateWork = saveTwice();
    await removeStoreFolder(folder, [store]);
    await lateWork;
    assert.equal(fs.existsSync(folder), false);
  });

  it('a change made after the removal starts no save', async () => {
    const logError = mock.method(console, 'error', () => {});
    await removeStoreFolder(folder, [store]);
    await store.setBotSkillsGlobalValue(false);
    await new Promise((resolve) => setTimeout(resolve, 10 * saveDebounceMs));
    assert.deepEqual(logError.mock.calls.map((call) => call.arguments), [], 'a background save into the missing folder reports its failure');
    assert.equal(fs.existsSync(folder), false);
  });
});
