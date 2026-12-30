/**
 * @description The accounts the screen of `/opencode2` names (`utils/openCodeSwitchScreenPlan.ts`). An OpenCode 1 subscription login
 * cannot be taken over by OpenCode 2, an API key can: so before the move the accounts to sign in again are those whose sign-in is no
 * key, and after it the ones nobody has signed in yet.
 */

import type { OpenCodeAccountTitle } from '../agentLogin/agentLogin';
import type { KeyRef } from '../opencodeProvision/carryKeys';
import { openCodeStoreAccountId, type OpenCodeAccount } from './openCodeProfiles';

type ListedAccount = Pick<OpenCodeAccount, 'id' | 'provider' | 'providerName' | 'label' | 'source' | 'isSignedIn'>;

/** What the screen is told about accounts at one moment. */
export interface OpenCodeSwitchAccounts {
  /** On OpenCode 1: the accounts whose sign-in stays behind. */
  signInAgain: OpenCodeAccountTitle[];
  /** On OpenCode 2: the accounts nobody has signed in yet. */
  notSignedIn: OpenCodeAccountTitle[];
  getKeyTitle: (key: KeyRef) => OpenCodeAccountTitle;
}

interface AccountsNotSignedInInput {
  accounts: readonly ListedAccount[];
  /** The providers OpenCode 1's own login was signed in to when the instance moved. */
  signInFirst: readonly string[];
  /** The providers the default login is signed in to now; `null` when that cannot be read. */
  signedInProviders: ReadonlySet<string> | null;
  /** The keys still to be brought along: the screen says so in a line of their own. */
  openKeys: readonly KeyRef[];
  getStoreTitle: (provider: string) => OpenCodeAccountTitle;
}

function checkIsSameAccount(account: Pick<OpenCodeAccount, 'id' | 'provider'>, key: KeyRef): boolean {
  return account.id === (key.account ?? openCodeStoreAccountId) && account.provider === key.provider;
}

/** @description An account as the sign-in messages call it. */
export function getOpenCodeAccountTitleOf({ label, providerName }: Pick<OpenCodeAccount, 'label' | 'providerName'>): OpenCodeAccountTitle {
  return { name: label, providerName };
}

/** @description On OpenCode 1: the accounts with a sign-in of their own that is no key (`keysToCarry`: the keys that come along). */
export function getAccountsToSignInAgain(accounts: readonly ListedAccount[], keysToCarry: readonly KeyRef[]): OpenCodeAccountTitle[] {
  return accounts
    // A provider of the environment or of `opencode.json` has nothing to sign in to.
    .filter(({ source, isSignedIn }) => (source === 'store' || source === 'named') && isSignedIn)
    .filter((account) => !keysToCarry.some((key) => checkIsSameAccount(account, key)))
    .map(getOpenCodeAccountTitleOf);
}

/** @description On OpenCode 2: the default login's providers of before the move, then the named accounts, that wait for a sign-in. */
export function getAccountsNotSignedIn({ accounts, signInFirst, signedInProviders, openKeys, getStoreTitle }: AccountsNotSignedInInput): OpenCodeAccountTitle[] {
  const checkIsKeyOpen = (account: Pick<OpenCodeAccount, 'id' | 'provider'>): boolean => openKeys.some((key) => checkIsSameAccount(account, key));
  const storeTitles = signedInProviders === null
    ? []
    : signInFirst
      .filter((provider) => !signedInProviders.has(provider) && !checkIsKeyOpen({ id: openCodeStoreAccountId, provider }))
      .map(getStoreTitle);
  const namedTitles = accounts
    .filter((account) => account.source === 'named' && !account.isSignedIn && !checkIsKeyOpen(account))
    .map(getOpenCodeAccountTitleOf);
  return [...storeTitles, ...namedTitles];
}
