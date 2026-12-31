/**
 * @description Teardown of a test folder that a `StateStore` writes into. A change schedules a debounced save, and its atomic
 * write (a `.state.json.tmp-*` file renamed onto `state.json`, on the thread pool) can land in the folder while a synchronous
 * `rmSync` walks it: `ENOTEMPTY` on a loaded box. Every store is flushed first, which cancels the timer and awaits the writes
 * already on their way, and saves nothing from then on: work the test did not wait for may be between two saves, and one flush
 * does not cover the save it asks for next. Matches neither runner glob.
 */

import * as fs from 'fs';
import type { StateStore } from '../state';

/**
 * Ask for the store's last save; every later one does nothing, and a later change schedules none: only the real `flush` clears the
 * timers of a scheduled save, and the longer one would keep the test process up for 2 s.
 */
function endSaves(store: StateStore): Promise<void> {
  const lastSave = store.flush();
  store.flush = async () => {};
  store['scheduleSave'] = () => {};
  return lastSave;
}

/** End the saves of every store the test opened over `folder`, then remove the folder. The stores cannot save any more. */
export async function removeStoreFolder(folder: string, stores: readonly StateStore[]): Promise<void> {
  await Promise.all(stores.map(endSaves));
  fs.rmSync(folder, { recursive: true, force: true });
}
