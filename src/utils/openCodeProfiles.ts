import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataDirFs } from '../dataDirFs';
import { checkIsValidClaudeProfileName } from './claudeProfiles';
import type { ClaudeUsageSnapshot } from './claudeUsage';
import { getOpenCodeAuthFilePath, getOpenCodeDataHome } from './openCodeAuthLogin';
import { chatGptProviderId, createOpenCodeUsagePoller, readOpenCodeCredentials, type OpenCodeAuthKind, type OpenCodeProviderCredential, type OpenCodeProviderUsageRecord, type OpenCodeUsageReader } from './openCodeUsage';

export interface OpenCodeProfile {
  id: string;
  label: string;
  dataHome: string;
}

const profileUnsetEnv = ['OPENAI_API_KEY', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'] as const;

export interface OpenCodeWorkerAccount {
  id: string;
  label: string;
  isDefault: boolean;
  provider: typeof chatGptProviderId;
  loggedIn: boolean;
  authKind: OpenCodeAuthKind | null;
  env: { XDG_DATA_HOME: string };
  unsetEnv: readonly string[];
  usage: ClaudeUsageSnapshot | null;
}

function getProfilesRoot(dataDir: string): string {
  return path.join(dataDir, 'opencode-profiles');
}

export function createOpenCodeProfile(dataDir: string, id: string, label: string): OpenCodeProfile {
  if (!checkIsValidClaudeProfileName(id)) throw new Error('Invalid OpenCode profile id');
  const dataHome = path.join(getProfilesRoot(dataDir), id);
  dataDirFs.mkdirSync(getProfilesRoot(dataDir), { recursive: true, mode: 0o700 });
  dataDirFs.mkdirSync(dataHome, { mode: 0o700 });
  dataDirFs.writeFileSync(path.join(dataHome, 'label'), label, { mode: 0o600 });
  return { id, label, dataHome };
}

export function listOpenCodeProfiles(dataDir: string): OpenCodeProfile[] {
  const root = getProfilesRoot(dataDir);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const profile = entry.isDirectory() ? getOpenCodeProfile(dataDir, entry.name) : undefined;
    return profile ? [profile] : [];
  });
}

export function getOpenCodeProfile(dataDir: string, id: string | undefined): OpenCodeProfile | undefined {
  if (!id || !checkIsValidClaudeProfileName(id)) return undefined;
  const dataHome = path.join(getProfilesRoot(dataDir), id);
  try {
    if (!fs.lstatSync(dataHome).isDirectory()) return undefined;
    return { id, label: fs.readFileSync(path.join(dataHome, 'label'), 'utf8'), dataHome };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export function checkIsOpenCodeProfileSignedIn(profile: OpenCodeProfile): boolean {
  return getOpenCodeCredential(profile.dataHome)?.kind === 'subscription';
}

function getOpenCodeCredential(dataHome: string): OpenCodeProviderCredential | undefined {
  return readOpenCodeCredentials(getOpenCodeAuthFilePath({ XDG_DATA_HOME: dataHome }))?.[chatGptProviderId];
}

export function getOpenCodeProfileEnv(env: NodeJS.ProcessEnv, profile: OpenCodeProfile): NodeJS.ProcessEnv {
  const profileEnv: NodeJS.ProcessEnv = {
    ...env,
    XDG_DATA_HOME: profile.dataHome,
  };
  for (const name of profileUnsetEnv) delete profileEnv[name];
  return profileEnv;
}

interface NamedUsageEntry {
  loginKey: string;
  record?: OpenCodeProviderUsageRecord;
}

/** Use the existing usage poller with a separate, in-memory cache for each named login. */
export function createOpenCodeWorkerAccounts(options: {
  getDataDir: () => string;
  getDefaultEnv: () => { XDG_DATA_HOME?: string; HOME?: string };
  getDefaultUsage: () => OpenCodeProviderUsageRecord | undefined;
  readers?: Readonly<Record<string, OpenCodeUsageReader>>;
}) {
  const cachedUsage = new Map<string, NamedUsageEntry>();

  function getNamedProfiles(): OpenCodeProfile[] {
    try {
      return listOpenCodeProfiles(options.getDataDir()).sort((a, b) => a.id.localeCompare(b.id));
    } catch (error) {
      console.warn('[accounts] Could not list named OpenCode logins:', error instanceof Error ? error.message : error);
      return [];
    }
  }

  function getNamedLogins() {
    const profiles = getNamedProfiles();
    const logins = profiles.map((profile) => {
      const credential = getOpenCodeCredential(profile.dataHome);
      if (credential?.kind !== 'subscription') {
        cachedUsage.delete(profile.dataHome);
        return { profile };
      }
      // Discard the old snapshot on a changed login; never retain its access token in the cache.
      const loginKey = createHash('sha256').update(JSON.stringify([credential.accountId, credential.accessToken])).digest('hex');
      const previous = cachedUsage.get(profile.dataHome);
      const entry = previous?.loginKey === loginKey ? previous : { loginKey };
      cachedUsage.set(profile.dataHome, entry);
      return { profile, credential, entry };
    });
    const dataHomes = new Set(profiles.map((profile) => profile.dataHome));
    for (const dataHome of cachedUsage.keys()) if (!dataHomes.has(dataHome)) cachedUsage.delete(dataHome);
    return logins;
  }

  function getNamedPollers() {
    return getNamedLogins().flatMap(({ credential, entry }) => credential === undefined ? [] : [createOpenCodeUsagePoller({
      readCredentials: () => ({ [chatGptProviderId]: credential }),
      getRecord: () => entry.record,
      saveRecord: (_provider, record) => { entry.record = record; },
      readers: options.readers,
    })]);
  }

  function getAccounts(): OpenCodeWorkerAccount[] {
    const defaultDataHome = getOpenCodeDataHome(options.getDefaultEnv());
    const defaultCredential = getOpenCodeCredential(defaultDataHome);
    return [{
      id: 'default', label: 'Default', isDefault: true, provider: chatGptProviderId,
      loggedIn: defaultCredential?.kind === 'subscription' || defaultCredential?.kind === 'apiKey',
      authKind: defaultCredential?.kind ?? null,
      env: { XDG_DATA_HOME: defaultDataHome }, unsetEnv: profileUnsetEnv,
      usage: defaultCredential?.kind === 'subscription' ? options.getDefaultUsage()?.usage ?? null : null,
    }, ...getNamedLogins().map<OpenCodeWorkerAccount>(({ profile, credential, entry }) => ({
      id: profile.id, label: profile.label, isDefault: false, provider: chatGptProviderId,
      loggedIn: credential !== undefined, authKind: credential?.kind ?? null,
      env: { XDG_DATA_HOME: profile.dataHome }, unsetEnv: profileUnsetEnv,
      usage: entry?.record?.usage ?? null,
    }))];
  }

  return {
    getAccounts,
    refreshAll: async (refreshOptions: { maxAgeMs?: number; signal?: AbortSignal }) => {
      await Promise.all(getNamedPollers().map((poller) => poller.refreshAll(refreshOptions)));
    },
    markAllStale: (reason: string) => {
      for (const poller of getNamedPollers()) poller.markAllStale(reason);
    },
  };
}
