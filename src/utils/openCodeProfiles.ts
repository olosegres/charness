import fs from 'node:fs';
import path from 'node:path';
import { dataDirFs } from '../dataDirFs';
import { checkIsValidClaudeProfileName } from './claudeProfiles';
import { checkProviderAuthed, getOpenCodeAuthFilePath } from './openCodeAuthLogin';
import { chatGptProviderId } from './openCodeUsage';

export interface OpenCodeProfile {
  id: string;
  label: string;
  dataHome: string;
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
  try {
    const auth = JSON.parse(fs.readFileSync(getOpenCodeAuthFilePath({ XDG_DATA_HOME: profile.dataHome }), 'utf8'));
    return checkProviderAuthed(auth, chatGptProviderId, 'oauth') === true;
  } catch {
    return false;
  }
}

export function getOpenCodeProfileEnv(env: NodeJS.ProcessEnv, profile: OpenCodeProfile): NodeJS.ProcessEnv {
  const profileEnv: NodeJS.ProcessEnv = {
    ...env,
    XDG_DATA_HOME: profile.dataHome,
  };
  delete profileEnv.OPENAI_API_KEY;
  delete profileEnv.OPENCODE_AUTH_CONTENT;
  delete profileEnv.OPENCODE_DB; // Only the profile server needs access to the shared session database.
  return profileEnv;
}
