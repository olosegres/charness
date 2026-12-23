/**
 * @description Puts the bot's own copy of the OpenCode 2 plugin into its data dir, where the bot's OpenCode servers load it.
 * A copy, because npm replaces the package folder on an update: OpenCode then loses its watch on it and never picks up the
 * update after that. Called before a server is started or adopted.
 *
 * The write order is the whole pick-up: every helper first, `index.js` last. OpenCode reloads a plugin when its `index.js`
 * gets a new modification time and ignores changes of the other files, so it never runs a half-written build.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { dataDirFs } from '../dataDirFs';
import { getBuildFileNames, getBuildHash } from '../opencodePlugin/buildHash';
import { buildMarkerFileName, getBuildMarker, getPluginVersion, type BuildMarker } from '../opencodePlugin/buildMarker';

const entryFileName = 'index.js';

/** The built plugin the running package ships; from `dist/utils` and, under `tsx`, from `src/utils` alike. */
export const shippedOpenCodePluginDirectory = path.resolve(__dirname, '..', '..', 'dist', 'opencodePlugin');

/** @description The folder the bot's OpenCode 2 servers load the plugin from: the path their config names. */
export function getOpenCodePluginDirectory(dataDirectory: string): string {
  return path.join(dataDirectory, 'opencode2', 'plugin');
}

export interface OpenCodePluginInstall {
  /** The build the folder now holds: what `ping` must answer once the server has picked it up. */
  buildHash: string;
  /** Whether anything was written; `false` when the folder held this build already. */
  isWritten: boolean;
}

/** @description Make `targetDirectory` hold the build of `sourceDirectory`. Writes nothing when it does already. */
export function installOpenCodePlugin(input: { sourceDirectory: string; targetDirectory: string }): OpenCodePluginInstall {
  const { sourceDirectory, targetDirectory } = input;
  const sourceNames = fs.existsSync(sourceDirectory) ? getBuildFileNames(sourceDirectory) : [];
  if (!sourceNames.includes(entryFileName)) {
    throw new Error(`no built OpenCode plugin in ${sourceDirectory}: run \`yarn build\``);
  }
  const buildHash = getBuildHash(sourceDirectory);
  if (getBuildMarker(targetDirectory)?.buildHash === buildHash && getBuildHash(targetDirectory) === buildHash) {
    return { buildHash, isWritten: false };
  }

  dataDirFs.mkdirSync(targetDirectory, { recursive: true });
  const markerFile = path.join(targetDirectory, buildMarkerFileName);
  dataDirFs.rmSync(markerFile, { force: true });
  const writeBuildFile = (name: string) => dataDirFs.writeFileSync(path.join(targetDirectory, name), fs.readFileSync(path.join(sourceDirectory, name)));
  sourceNames.filter((name) => name !== entryFileName).forEach(writeBuildFile);
  for (const name of getBuildFileNames(targetDirectory)) {
    if (!sourceNames.includes(name)) dataDirFs.rmSync(path.join(targetDirectory, name), { force: true });
  }
  writeBuildFile(entryFileName);
  const marker: BuildMarker = { version: getPluginVersion(sourceDirectory), buildHash };
  dataDirFs.writeFileSync(markerFile, JSON.stringify(marker));
  return { buildHash, isWritten: true };
}
