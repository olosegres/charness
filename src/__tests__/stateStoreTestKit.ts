/**
 * @description Teardown of a test folder that a `StateStore` writes into. A change schedules a debounced save, and its atomic
 * write (a `.state.json.tmp-*` file renamed onto `state.json`, on the thread pool) can land in the folder while a synchronous
 * `rmSync` walks it: `ENOTEMPTY` on a loaded box. Every store is flushed first — `flush` cancels the timer and awaits a write
 * already on its way — so nothing writes into the folder once it is being removed. Matches neither runner glob.
 */

import * as fs from 'fs';
import type { StateStore } from '../state';

/** Flush every store the test opened over `folder`, then remove the folder. */
export async function removeStoreFolder(folder: string, stores: readonly StateStore[]): Promise<void> {
  for (const store of stores) await store.flush();
  fs.rmSync(folder, { recursive: true, force: true });
}
