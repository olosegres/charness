import * as os from 'os';
import * as path from 'path';

/** @description `target` for a message: a path under the home folder starts with `~`. */
export function describeHomePath(target: string, homeDir: string = os.homedir()): string {
  return target.startsWith(`${homeDir}${path.sep}`) ? `~${target.slice(homeDir.length)}` : target;
}
