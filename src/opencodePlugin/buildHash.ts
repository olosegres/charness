/**
 * @description The identity of a build of the plugin: what tells a stale one apart when the package version did not change.
 * The plugin computes it over the folder it was loaded from, the bot over the build it ships.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** @description The names of the folder's built modules, sorted: what a build consists of. */
export function getBuildFileNames(directory: string): string[] {
  return fs.readdirSync(directory).filter((name) => name.endsWith('.js')).sort();
}

/** @description sha256 over the names and contents of the folder's built modules. */
export function getBuildHash(directory: string): string {
  const hash = createHash('sha256');
  for (const name of getBuildFileNames(directory)) {
    hash.update(`${name}\0`).update(fs.readFileSync(path.join(directory, name))).update('\0');
  }
  return hash.digest('hex');
}
