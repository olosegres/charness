import os from 'node:os';
import path from 'node:path';

/** @description The user's cache folder by the XDG rule: `XDG_CACHE_HOME` when set and not empty, else `~/.cache`. */
export function getXdgCacheHome(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  return env.XDG_CACHE_HOME !== undefined && env.XDG_CACHE_HOME !== '' ? env.XDG_CACHE_HOME : path.join(homeDir, '.cache');
}
