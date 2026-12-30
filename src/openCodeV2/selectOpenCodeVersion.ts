/**
 * @description Which OpenCode backend this instance runs: OpenCode 2 when `DATA_DIR/opencode2/ACTIVE.json` says so, or when `state.json`
 * says that the topics were taken over to it (`openCodeSwitch`): OpenCode 1 does not know their conversations, so a lost or damaged file
 * must not bring it back. OpenCode 1 otherwise. The file has two shapes: `{ format: 2, openCode, switchId, signInFirst }`, written by the switch
 * (`opencodeProvision/activationFile.ts`), means OpenCode 2 whatever version it names; the older `{ pin }` one means it only for
 * the pin of this build. Read once at start.
 *
 * A file that cannot be read, with nothing taken over, says neither: {@link checkIsOpenCodeV2ActivationUnreadableOf}. Whoever starts a
 * server asks that first.
 *
 * Imports only the pin, the data dir resolver and a type check: the hot supervisor asks it too, and it records every module it
 * loaded, so an adapter reached from here would turn each change to it into a supervisor change.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveOwnDataDirectory } from '../instanceLock';
import { checkIsRecord } from '../utils/checkIsRecord';
import { pinnedOpenCodeV2Version } from './pin';

/** What the activation file says about the server. */
export interface OpenCodeV2Activation {
  /** An operator's own server; absent: the bot runs its own. */
  externalUrl?: string;
  /** The providers the default store must sign in to itself: no key of the bot's environment or config stands in for it. */
  signInFirst: readonly string[];
  /** The switch that wrote the file; absent in the older shape. */
  switchId?: string;
}

export const unreadableOpenCodeV2Activation = 'unreadable';

/** `null`: OpenCode 1. */
export type OpenCodeV2ActivationRead = OpenCodeV2Activation | typeof unreadableOpenCodeV2Activation | null;

export function getOpenCodeV2ActivationPath(dataDirectory: string): string {
  return path.join(dataDirectory, 'opencode2', 'ACTIVE.json');
}

function getProviderIds(saved: unknown): string[] {
  return Array.isArray(saved) ? saved.filter((provider): provider is string => typeof provider === 'string') : [];
}

/** @description What the activation file of `dataDirectory` says now, whatever `state.json` says. */
export function readOpenCodeV2Activation(dataDirectory: string): OpenCodeV2ActivationRead {
  const file = getOpenCodeV2ActivationPath(dataDirectory);
  let content: unknown;
  try {
    content = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    console.warn(`[OpenCode 2] ${file} cannot be read:`, error instanceof Error ? error.message : error);
    return unreadableOpenCodeV2Activation;
  }
  // A format this build does not know is a later release's file: what it saved is not OpenCode 1's.
  if (!checkIsRecord(content) || (content.format !== undefined && (content.format !== 2 || typeof content.openCode !== 'string' || !content.openCode))) {
    console.warn(`[OpenCode 2] ${file} is not a file this build understands`);
    return unreadableOpenCodeV2Activation;
  }
  if (content.format === undefined && content.pin !== pinnedOpenCodeV2Version) {
    console.warn(`[OpenCode 2] ${file} does not name OpenCode ${pinnedOpenCodeV2Version}, OpenCode 1 is used`);
    return null;
  }
  const { externalUrl, switchId } = content;
  return {
    signInFirst: getProviderIds(content.signInFirst),
    ...(typeof externalUrl === 'string' && externalUrl ? { externalUrl } : {}),
    ...(typeof switchId === 'string' && switchId ? { switchId } : {}),
  };
}

/** The switch whose conversations `state.json` holds; `null`: none (what cannot be read there, the state store reports). */
function readSavedSwitch(dataDirectory: string): OpenCodeV2Activation | null {
  try {
    const state: unknown = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'state.json'), 'utf8'));
    const saved = checkIsRecord(state) ? state.openCodeSwitch : undefined;
    if (!checkIsRecord(saved) || typeof saved.id !== 'string') return null;
    return { switchId: saved.id, signInFirst: getProviderIds(saved.signInFirst) };
  } catch {
    return null;
  }
}

function readActivationOrSavedSwitch(dataDirectory: string): OpenCodeV2ActivationRead {
  const activation = readOpenCodeV2Activation(dataDirectory);
  return activation === null || activation === unreadableOpenCodeV2Activation ? readSavedSwitch(dataDirectory) ?? activation : activation;
}

const startActivations = new Map<string, OpenCodeV2ActivationRead>();

function getStartActivation(dataDirectory: string): OpenCodeV2ActivationRead {
  const resolved = path.resolve(dataDirectory);
  let activation = startActivations.get(resolved);
  if (activation === undefined) {
    activation = readActivationOrSavedSwitch(resolved);
    startActivations.set(resolved, activation);
  }
  return activation;
}

/** @description The activation of `dataDirectory` as it was when this process first asked about it; `null` for an unreadable file too. */
export function getOpenCodeV2ActivationOf(dataDirectory: string): OpenCodeV2Activation | null {
  const activation = getStartActivation(dataDirectory);
  return activation === unreadableOpenCodeV2Activation ? null : activation;
}

/** @description Was the file unreadable when this process first asked? Then no OpenCode server may be started. */
export function checkIsOpenCodeV2ActivationUnreadableOf(dataDirectory: string): boolean {
  return getStartActivation(dataDirectory) === unreadableOpenCodeV2Activation;
}

/** @description The activation of this instance. */
export function getOpenCodeV2Activation(): OpenCodeV2Activation | null {
  return getOpenCodeV2ActivationOf(resolveOwnDataDirectory());
}
