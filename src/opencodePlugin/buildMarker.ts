/**
 * @description The note the bot's installer leaves in its copy of the plugin, written after everything else: which build the
 * folder holds (so an install that was cut off is done again) and which package version it came from.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export const buildMarkerFileName = 'build.json';

export interface BuildMarker {
  version: string;
  buildHash: string;
}

/** @description The folder's marker, or `null` when it has none that can be read. */
export function getBuildMarker(directory: string): BuildMarker | null {
  try {
    const parsed: Partial<BuildMarker> = JSON.parse(fs.readFileSync(path.join(directory, buildMarkerFileName), 'utf8'));
    return typeof parsed.version === 'string' && typeof parsed.buildHash === 'string'
      ? { version: parsed.version, buildHash: parsed.buildHash }
      : null;
  } catch {
    return null;
  }
}

/**
 * @description The Charness version the build in `directory` came from: the marker's in an installed copy, else the package's
 * own (`<package>/dist/opencodePlugin`, the folder workers load); `unknown` when neither is there.
 */
export function getPluginVersion(directory: string): string {
  const marker = getBuildMarker(directory);
  if (marker) return marker.version;
  try {
    const manifest: { version?: unknown } = JSON.parse(fs.readFileSync(path.join(directory, '..', '..', 'package.json'), 'utf8'));
    return typeof manifest.version === 'string' ? manifest.version : 'unknown';
  } catch {
    return 'unknown';
  }
}
