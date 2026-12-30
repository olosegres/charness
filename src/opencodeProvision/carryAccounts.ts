/**
 * @description OpenCode 1's named accounts as accounts of OpenCode 2, under the same id, name and provider, so that every topic,
 * limit and list keeps naming them. OpenCode 1's folders are only read. An account is its name and provider here; its API key is
 * carried by `carryKeys.ts`, and a browser sign-in is made anew by the person.
 */

import { readOpenCodeV1Profiles, readOpenCodeV2Profiles, writeOpenCodeV2Profile } from '../utils/openCodeProfiles';

/**
 * @description Makes every OpenCode 1 account one of OpenCode 2, under its id and name. Can be run again after any failure. Throws when an
 * account cannot be read or written: a topic whose account is missing would run on the default login, so nothing may go on then.
 */
export function carryOpenCodeAccounts(dataDirectory: string): void {
  const openCodeV1 = readOpenCodeV1Profiles(dataDirectory);
  // A folder that cannot be read is not a removed account.
  if (!openCodeV1.isComplete) throw new Error(`The OpenCode account folders cannot be read: ${openCodeV1.unreadIds.join(', ')}`);
  const { unreadIds } = readOpenCodeV2Profiles(dataDirectory);
  const unreadTargets = openCodeV1.profiles.map(({ id }) => id).filter((id) => unreadIds.includes(id));
  if (unreadTargets.length > 0) throw new Error(`The OpenCode 2 account folders cannot be read: ${unreadTargets.join(', ')}`);
  openCodeV1.profiles.forEach((account) => writeOpenCodeV2Profile(dataDirectory, account));
}
