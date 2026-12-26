/**
 * @description The Claude Agent accounts of OpenCode 2: OpenCode runs Claude Code itself, on the sign-in of one of the bot's Claude
 * accounts. Such an account is a named OpenCode login of the provider `claude-agent` with one more file beside its `label` and
 * `provider`: `claude-account`, the id of that Claude account (`default` = `~/.claude`). The file goes with the account's folder. It names
 * the account that pays now; one that was picked while work ran waits in `claude-account-next` until that work ends. Only the account's
 * adapter writes the two (`openCodeV2/openCodeV2Adapter.ts`), as its server changes. Both go with the Claude account they name too: its id
 * is free then, and a new account may get it.
 *
 * Who is signed in, the email, the plan and the usage are the Claude account's, as the bot's registry knows them: OpenCode keeps only
 * a mark that Claude Code may be used, which says nothing about a login that has ended since.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeJsonFileAtomically, writeTextFileAtomically } from '../configDirFile';
import { dataDirFs } from '../dataDirFs';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import type { ClaudeProfileRecord } from '../state';
import { getClaudeProfileSignedIn, type ClaudeProfileUsability } from './claudeAuthRefusal';
import { checkIsValidClaudeProfileName, defaultClaudeProfileName } from './claudeProfiles';
import type { ClaudeProfileUsageView, ClaudeUsageSnapshot } from './claudeUsage';
import { getCaughtErrnoCode } from './errnoCode';

const claudeAccountFileName = 'claude-account';
const waitingClaudeAccountFileName = 'claude-account-next';
const privateFileMode = 0o600;

/** What a Claude account gives the OpenCode account that runs on it. */
export interface LinkedClaudeAccountState {
  /** `false`: signed out, refused, gone, or paying per use. `null`: the bot cannot tell — never taken as a no. */
  isSignedIn: boolean | null;
  email?: string;
  plan?: string;
  usage?: ClaudeUsageSnapshot;
}

/** Reads the bot's record of a Claude account by its id; `undefined` when it has none. */
export type ClaudeAccountRecordReader = (name: string) => ClaudeProfileRecord | undefined;

let claudeAccountRecordReader: ClaudeAccountRecordReader | null = null;

/** @description Register where {@link getLinkedClaudeAccountState} reads the bot's Claude accounts (once per process). `null`: nowhere, nothing is known. */
export function setClaudeAccountRecordReader(reader: ClaudeAccountRecordReader | null): void {
  claudeAccountRecordReader = reader;
}

/** @description The Claude account the OpenCode login at `dataHome` runs on; `null` when none was chosen or the file cannot be used. */
export function readLinkedClaudeAccount(dataHome: string): string | null {
  try {
    const name = fs.readFileSync(path.join(dataHome, claudeAccountFileName), 'utf8').trim();
    return name === defaultClaudeProfileName || checkIsValidClaudeProfileName(name) ? name : null;
  } catch (error) {
    if (getCaughtErrnoCode(error) !== 'ENOENT') console.warn('[accounts] the Claude account of an OpenCode account cannot be read:', getCaughtErrnoCode(error));
    return null;
  }
}

/** @description Makes the OpenCode login at `dataHome` run on the Claude account `name`. */
export function writeLinkedClaudeAccount(dataHome: string, name: string): void {
  if (name !== defaultClaudeProfileName && !checkIsValidClaudeProfileName(name)) throw new Error('Invalid Claude account id');
  writeTextFileAtomically(path.join(dataHome, claudeAccountFileName), name, privateFileMode);
}

/** @description The OpenCode login at `dataHome` runs on no Claude account, as before the first was chosen. */
export function removeLinkedClaudeAccount(dataHome: string): void {
  dataDirFs.rmSync(path.join(dataHome, claudeAccountFileName), { force: true });
}

/** A Claude account picked for an OpenCode account while work ran on it. */
export interface WaitingClaudeAccount {
  claudeAccount: string;
  /** The topic it was picked in, by `keyToString`: told how the change ended. */
  topic: string;
}

/** @description The change that waits for the work on the OpenCode login at `dataHome` to end; `null`: none does. */
export function readWaitingClaudeAccount(dataHome: string): WaitingClaudeAccount | null {
  try {
    const waiting: Partial<WaitingClaudeAccount> | null = JSON.parse(fs.readFileSync(path.join(dataHome, waitingClaudeAccountFileName), 'utf8'));
    const { claudeAccount, topic } = waiting ?? {};
    if (typeof claudeAccount !== 'string' || typeof topic !== 'string') return null;
    return claudeAccount === defaultClaudeProfileName || checkIsValidClaudeProfileName(claudeAccount) ? { claudeAccount, topic } : null;
  } catch (error) {
    if (getCaughtErrnoCode(error) !== 'ENOENT') console.warn('[accounts] the Claude account that waits for an OpenCode account cannot be read:', getCaughtErrnoCode(error) ?? 'not JSON');
    return null;
  }
}

/** @description Keeps the change of the OpenCode login at `dataHome` for when its work ends, in place of one that waits already. */
export function writeWaitingClaudeAccount(dataHome: string, waiting: WaitingClaudeAccount): void {
  writeJsonFileAtomically(path.join(dataHome, waitingClaudeAccountFileName), waiting, privateFileMode);
}

/** @description No change waits for the OpenCode login at `dataHome` any more. */
export function removeWaitingClaudeAccount(dataHome: string): void {
  dataDirFs.rmSync(path.join(dataHome, waitingClaudeAccountFileName), { force: true });
}

/** @description Whether the OpenCode login at `dataHome` runs on the Claude account `name`, or waits to. */
export function checkIsOnClaudeAccount(dataHome: string, name: string): boolean {
  return readLinkedClaudeAccount(dataHome) === name || readWaitingClaudeAccount(dataHome)?.claudeAccount === name;
}

/** @description The Claude account `name` is removed: the OpenCode login at `dataHome` neither runs on it nor waits for it any more. */
export function forgetClaudeAccount(dataHome: string, name: string): void {
  if (readLinkedClaudeAccount(dataHome) === name) removeLinkedClaudeAccount(dataHome);
  if (readWaitingClaudeAccount(dataHome)?.claudeAccount === name) removeWaitingClaudeAccount(dataHome);
}

/**
 * @description The Claude accounts an OpenCode account may be put on: signed in, or not known to be signed out, and paid by a
 * subscription. OpenCode would take one that pays per use without a word.
 */
export function listClaudeAgentChoices(views: readonly ClaudeProfileUsageView[]): ClaudeProfileUsageView[] {
  return views.filter((view) => view.loggedIn !== false && view.billing !== 'api');
}

/** @description The Claude accounts that can work again: unusable in `previous`, usable in `current`. */
export function listClaudeAccountsBack(previous: ReadonlyMap<string, ClaudeProfileUsability>, current: ReadonlyMap<string, ClaudeProfileUsability>): string[] {
  return [...current].filter(([name, usability]) => usability === 'usable' && (previous.get(name) ?? 'usable') !== 'usable').map(([name]) => name);
}

/**
 * @description Can no sign-in bring a topic's model back? Claude Agent belongs to the account made for it: a conversation that came from
 * one to another account, as when its own was removed, needs another model.
 */
export function checkIsModelLeftBehind(provider: string, accountProvider: string | undefined): boolean {
  return provider === claudeAgentProviderId && accountProvider !== claudeAgentProviderId;
}

/** @description Whether an account may pay for Claude Agent: signed in with a subscription. `null` when that is not known. */
function checkIsSubscriptionSignedIn(name: string, record: ClaudeProfileRecord | undefined): boolean | null {
  // Every account but `~/.claude` has a record from the moment it is added.
  if (record === undefined) return name === defaultClaudeProfileName ? null : false;
  if (record.isRemoved === true || record.billing === 'api') return false;
  return getClaudeProfileSignedIn(record) ?? null;
}

/** @description The Claude account `name` as an OpenCode account shows it, off the bot's `record` of it. */
export function buildLinkedClaudeAccountState(name: string, record: ClaudeProfileRecord | undefined): LinkedClaudeAccountState {
  const isSignedIn = checkIsSubscriptionSignedIn(name, record);
  if (isSignedIn === false || record === undefined) return { isSignedIn };
  return {
    isSignedIn,
    ...(record.email === undefined ? {} : { email: record.email }),
    ...(record.subscriptionType === undefined ? {} : { plan: record.subscriptionType }),
    ...(record.usage === undefined ? {} : { usage: record.usage }),
  };
}

/** @description The state of the Claude account behind the Claude Agent login at `dataHome`. A login no Claude account was chosen for is not signed in. */
export function getLinkedClaudeAccountState(dataHome: string): LinkedClaudeAccountState {
  const name = readLinkedClaudeAccount(dataHome);
  if (name === null) return { isSignedIn: false };
  if (claudeAccountRecordReader === null) return { isSignedIn: null };
  return buildLinkedClaudeAccountState(name, claudeAccountRecordReader(name));
}
