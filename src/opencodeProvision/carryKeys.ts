/**
 * @description The API keys of OpenCode 1 stored on OpenCode 2, so a key account works there with no sign-in, and the providers
 * whose sign-in must come from OpenCode 2's own store. OpenCode 1's `auth.json` files are only read, at the moment of the call;
 * a key is never logged, kept or quoted in an error. Browser sign-ins cannot be carried.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { OpenCodeV2Client } from '../openCodeV2/client';
import { listOpenCodeV2LoginIds, saveOpenCodeV2ApiKey } from '../openCodeV2/signIn';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { checkIsRecord } from '../utils/checkIsRecord';
import { getCaughtErrnoCode } from '../utils/errnoCode';
import { getOpenCodeAuthFilePath, getOpenCodeStoreDataHome } from '../utils/openCodeAuthLogin';
import { readOpenCodeV1Profiles, readOpenCodeV2Profiles } from '../utils/openCodeProfiles';
import { checkIsValidProviderId } from '../utils/openCodeProviderCatalog';

/** One key to carry: of a named account, or with `account: null` of the login that is no account. */
export interface KeyRef {
  account: string | null;
  provider: string;
}

/**
 * What came of one key; after any of them it is not tried again. `hasLogin`: OpenCode 2 has a sign-in of the provider already,
 * which stays the one in use. `noKeyWay`: the provider takes no key there. `noKey`: there is no such key or account any more.
 */
export type CarriedKeyOutcome = 'stored' | 'hasLogin' | 'noKeyWay' | 'noKey';

export interface CarryOpenCodeKeyInput {
  dataDirectory: string;
  /** Of the server of the account's own store (the default store for `account: null`). */
  client: OpenCodeV2Client;
  key: KeyRef;
}

/**
 * The sign-ins of one OpenCode 1 data home by provider; none without an `auth.json`. Throws for one that cannot be read: taking
 * it for empty would lose a key, and let another key of the environment or config pay.
 */
function readOpenCodeV1SignIns(dataHome: string): Array<[string, Record<string, unknown>]> {
  const file = getOpenCodeAuthFilePath({ XDG_DATA_HOME: dataHome });
  let content: unknown;
  try {
    content = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (getCaughtErrnoCode(error) === 'ENOENT') return [];
    // The parser's message quotes the text, which holds secrets.
    content = null;
  }
  if (!checkIsRecord(content)) throw new Error(`The OpenCode sign-ins in ${file} cannot be read`);
  return Object.entries(content).flatMap(([provider, signIn]): Array<[string, Record<string, unknown>]> =>
    (checkIsValidProviderId(provider) && checkIsRecord(signIn) ? [[provider, signIn]] : []));
}

function readOpenCodeV1ApiKeys(dataHome: string): Map<string, string> {
  return new Map(readOpenCodeV1SignIns(dataHome).flatMap(([provider, signIn]): Array<[string, string]> => {
    const key = signIn.type === 'api' && typeof signIn.key === 'string' ? signIn.key.trim() : '';
    return key === '' ? [] : [[provider, key]];
  }));
}

/** An account is one sign-in of one provider: of what else its folder holds nothing is carried. */
function getOpenCodeV1Key(dataDirectory: string, { account, provider }: KeyRef): string | undefined {
  if (account === null) return readOpenCodeV1ApiKeys(getOpenCodeStoreDataHome()).get(provider);
  const { profiles, unreadIds } = readOpenCodeV1Profiles(dataDirectory);
  // Not the same as a removed account: its key is still to be carried.
  if (unreadIds.includes(account)) throw new Error(`The OpenCode account folder cannot be read: ${account}`);
  const profile = profiles.find(({ id }) => id === account);
  return profile?.provider === provider ? readOpenCodeV1ApiKeys(profile.dataHome).get(provider) : undefined;
}

/** @description Every API key OpenCode 1 holds, one per account and provider: the login that is no account first. */
export function listOpenCodeKeysToCarry(dataDirectory: string): KeyRef[] {
  const defaultKeys = [...readOpenCodeV1ApiKeys(getOpenCodeStoreDataHome()).keys()].sort().map((provider) => ({ account: null, provider }));
  const { profiles, isComplete, unreadIds } = readOpenCodeV1Profiles(dataDirectory);
  if (!isComplete) throw new Error(`The OpenCode account folders cannot be read: ${unreadIds.join(', ')}`);
  const accountKeys = profiles
    .filter(({ dataHome, provider }) => readOpenCodeV1ApiKeys(dataHome).has(provider))
    .map(({ id, provider }) => ({ account: id, provider }))
    .sort((left, right) => left.account.localeCompare(right.account));
  return [...defaultKeys, ...accountKeys];
}

/**
 * @description `signInFirst` of the activation: every provider with any sign-in of its own in OpenCode 1's login that is no
 * account, a key too. Until it is signed in on OpenCode 2, no key of the environment or config pays in its place.
 */
export function listOpenCodeSignInFirstProviders(): string[] {
  return readOpenCodeV1SignIns(getOpenCodeStoreDataHome()).map(([provider]) => provider).sort();
}

/**
 * @description Stores one key on the OpenCode 2 store of its account. A sign-in already there is left in use: a new key would
 * go in front of it. Throws when it could not be tried (the server does not answer, or refuses the call): the key is then to be
 * tried again.
 */
export async function carryOpenCodeKey({ dataDirectory, client, key }: CarryOpenCodeKeyInput): Promise<CarriedKeyOutcome> {
  const { account, provider } = key;
  const apiKey = getOpenCodeV1Key(dataDirectory, key);
  if (apiKey === undefined) return 'noKey';
  const label = account === null ? provider : readOpenCodeV2Profiles(dataDirectory).profiles.find(({ id }) => id === account)?.label;
  if (label === undefined) return 'noKey';
  try {
    const loginIds = await listOpenCodeV2LoginIds(client, provider);
    if (loginIds.length > 0) return 'hasLogin';
    const directory = path.join(getOpenCodeV2Store(dataDirectory, account ?? undefined).config, 'opencode');
    const isStored = await saveOpenCodeV2ApiKey(client, directory, provider, apiKey, label);
    return isStored ? 'stored' : 'noKeyWay';
  } catch (error) {
    // The server's words could quote what it was sent.
    throw new Error((error instanceof Error ? error.message : String(error)).replaceAll(apiKey, '…'));
  }
}
