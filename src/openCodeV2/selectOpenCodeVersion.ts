/**
 * @description Which OpenCode backend this instance runs: OpenCode 2 only when `DATA_DIR/opencode2/ACTIVE.json` exists and names
 * the pin; OpenCode 1 otherwise. Read once at start. The bot never writes the file here: the move from OpenCode 1 does.
 *
 * Imports only the pin and the data dir resolver: the hot supervisor asks it too, and it records every module it loaded, so an
 * adapter reached from here would turn each change to it into a supervisor change.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveOwnDataDirectory } from '../instanceLock';
import { pinnedOpenCodeV2Version } from './pin';

/** What the activation file says about the server. */
export interface OpenCodeV2Activation {
  /** An operator's own server; absent: the bot runs its own. */
  externalUrl?: string;
  /** The providers the default store must sign in to itself: no key of the bot's environment or config stands in for it. */
  signInFirst: readonly string[];
}

/** @description The activation of `dataDirectory`; `null` (OpenCode 1) when the file is absent, unreadable or for another version. */
export function readOpenCodeV2Activation(dataDirectory: string): OpenCodeV2Activation | null {
  const file = path.join(dataDirectory, 'opencode2', 'ACTIVE.json');
  let content: { pin?: unknown; externalUrl?: unknown; signInFirst?: unknown } | null;
  try {
    content = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      console.warn(`[OpenCode 2] ${file} cannot be read, OpenCode 1 is used:`, error instanceof Error ? error.message : error);
    }
    return null;
  }
  if (content?.pin !== pinnedOpenCodeV2Version) {
    console.warn(`[OpenCode 2] ${file} does not name OpenCode ${pinnedOpenCodeV2Version}, OpenCode 1 is used`);
    return null;
  }
  const signInFirst = Array.isArray(content.signInFirst) ? content.signInFirst.filter((provider): provider is string => typeof provider === 'string') : [];
  return typeof content.externalUrl === 'string' && content.externalUrl ? { externalUrl: content.externalUrl, signInFirst } : { signInFirst };
}

const startActivations = new Map<string, OpenCodeV2Activation | null>();

/** @description The activation of `dataDirectory` as it was when this process first asked about it. */
export function getOpenCodeV2ActivationOf(dataDirectory: string): OpenCodeV2Activation | null {
  const resolved = path.resolve(dataDirectory);
  let activation = startActivations.get(resolved);
  if (activation === undefined) {
    activation = readOpenCodeV2Activation(resolved);
    startActivations.set(resolved, activation);
  }
  return activation;
}

/** @description The activation of this instance. */
export function getOpenCodeV2Activation(): OpenCodeV2Activation | null {
  return getOpenCodeV2ActivationOf(resolveOwnDataDirectory());
}
