/**
 * @description What tests that start and watch real processes share. Not a test itself; matches no test glob.
 */

import { spawnSync } from 'child_process';

/** Is `pid` running? A zombie — dead, its parent gone, and no init yet to collect it — is not: `kill(pid, 0)` still finds one, `ps` says `Z`. */
export function checkIsProcessAlive(pid: number): boolean {
  const listing = spawnSync('ps', ['-o', 'stat=', '-p', pid.toString()], { encoding: 'utf8' });
  const state = listing.stdout.trim();
  return state !== '' && !state.startsWith('Z');
}
