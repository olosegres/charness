import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveGlobalConfigEnvPath } from './legacyNames';

/**
 * @description The instance's config directory: where its REAL env file lives (`ENV_FILE` for an isolated instance, else the
 * charness config dir's `.env` — a pre-rename config dir included). A symlinked `.env` (the keys kept on an encrypted volume, the
 * config dir holding only a link) resolves to its TARGET's directory; a plain file, or a link that cannot be resolved (dangling),
 * keeps the directory it was named in. The config-directory files (`settings.json`, `stt.json`) live here, and a running
 * instance records it in its `instance.lock`. Imports nothing that writes: the lock module reads it.
 */
export function getConfigDirectory(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  const envFile = env.ENV_FILE || resolveGlobalConfigEnvPath(homeDir);
  try {
    return path.dirname(fs.realpathSync(envFile));
  } catch {
    return path.dirname(envFile);
  }
}
