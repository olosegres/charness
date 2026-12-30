/**
 * @description OpenCode 1's named accounts as accounts of OpenCode 2, under the same id, name and provider, so that every topic,
 * limit and list keeps naming them. OpenCode 1's folders are only read. An account is its name and provider here; its API key is
 * carried by `carryKeys.ts`, and a browser sign-in is made anew by the person.
 */

import {
  readOpenCodeV1Profiles,
  readOpenCodeV2Profiles,
  removeOpenCodeV2ProfileName,
  writeOpenCodeV2Profile,
  type OpenCodeProfile,
} from '../utils/openCodeProfiles';

/** An id that names accounts of two providers: it cannot be carried over. */
export interface OpenCodeAccountConflict {
  id: string;
  /** The name of the OpenCode 1 account. */
  label: string;
  provider: string;
  openCodeV2Provider: string;
}

export interface CarryOpenCodeAccountsInput {
  dataDirectory: string;
  /** The ids the last switch carried over (`state.openCodeSwitch.carriedAccounts`); none before the first one. */
  carriedAccounts: readonly string[];
}

function findConflicts(accounts: readonly OpenCodeProfile[], openCodeV2Accounts: readonly OpenCodeProfile[]): OpenCodeAccountConflict[] {
  return accounts.flatMap(({ id, label, provider }) => {
    const other = openCodeV2Accounts.find((account) => account.id === id);
    return other === undefined || other.provider === provider ? [] : [{ id, label, provider, openCodeV2Provider: other.provider }];
  });
}

/**
 * @description The accounts a switch to OpenCode 2 cannot carry: OpenCode 2 has another provider's account under the id. Asked
 * before a switch; such an account has to be removed on OpenCode 1 and added under another name.
 */
export function listOpenCodeAccountConflicts(dataDirectory: string): OpenCodeAccountConflict[] {
  return findConflicts(readOpenCodeV1Profiles(dataDirectory).profiles, readOpenCodeV2Profiles(dataDirectory).profiles);
}

/**
 * @description Makes OpenCode 2's accounts follow OpenCode 1's: every OpenCode 1 account is there under its id and name, one the
 * last switch carried and that was removed since loses its name (its store stays), one made on OpenCode 2 stays. Can be run again
 * after any failure. Throws when an account cannot be read or written: a topic whose account is missing would run on the default
 * login, so nothing may go on then. Returns the ids to save as carried.
 */
export function carryOpenCodeAccounts({ dataDirectory, carriedAccounts }: CarryOpenCodeAccountsInput): { carriedAccounts: string[] } {
  const openCodeV1 = readOpenCodeV1Profiles(dataDirectory);
  // A folder that cannot be read is not a removed account.
  if (!openCodeV1.isComplete) throw new Error(`The OpenCode account folders cannot be read: ${openCodeV1.unreadIds.join(', ')}`);
  const openCodeV2 = readOpenCodeV2Profiles(dataDirectory);
  const ids = openCodeV1.profiles.map(({ id }) => id).sort();
  const unreadTargets = openCodeV2.unreadIds.filter((id) => ids.includes(id));
  if (unreadTargets.length > 0) throw new Error(`The OpenCode 2 account folders cannot be read: ${unreadTargets.join(', ')}`);
  const conflicts = findConflicts(openCodeV1.profiles, openCodeV2.profiles);
  if (conflicts.length > 0) {
    throw new Error(conflicts.map(({ label, openCodeV2Provider }) => `The id of «${label}» is an account of ${openCodeV2Provider} on OpenCode 2`).join('; '));
  }

  openCodeV1.profiles.forEach((account) => writeOpenCodeV2Profile(dataDirectory, account));
  carriedAccounts.filter((id) => !ids.includes(id)).forEach((id) => removeOpenCodeV2ProfileName(dataDirectory, id));
  return { carriedAccounts: ids };
}
