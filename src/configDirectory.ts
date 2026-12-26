import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveGlobalConfigEnvPath } from './legacyNames';

/**
 * @description The instance's REAL env file: `ENV_FILE` for an isolated instance, else the charness config dir's `.env` (a pre-rename
 * config dir included). A symlinked one resolves to its TARGET; a link that cannot be resolved (dangling) stays the path it was named by.
 */
export function getRealEnvFilePath(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  const envFile = env.ENV_FILE || resolveGlobalConfigEnvPath(homeDir);
  try {
    return fs.realpathSync(envFile);
  } catch {
    return envFile;
  }
}

/**
 * @description The instance's config directory: where its REAL env file lives ({@link getRealEnvFilePath}: with the keys kept on an
 * encrypted volume and only a link in the config dir, it is the TARGET's directory). The config-directory files (`settings.json`,
 * `stt.json`) live here, and a running instance records it in its `instance.lock`. Imports nothing that writes: the lock module reads it.
 */
export function getConfigDirectory(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  return path.dirname(getRealEnvFilePath(env, homeDir));
}
