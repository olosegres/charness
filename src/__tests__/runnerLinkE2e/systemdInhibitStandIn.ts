/**
 * @description A `systemd-inhibit` for a flow that must not depend on the box having a working one (no D-Bus session, a container, a CI image): it takes the options of the real tool
 * (`--what=idle --who=… --why=… --mode=block`) and runs the command after them for as long as the command lasts — the lock being nothing but that process. Put its folder first on a runner's `PATH`
 * and the link's sleep-assertion holder is `systemd-inhibit` everywhere; `--list` prints the locks of its holders that are still alive, in logind's columns, so the link sees a new holder listed before it ends the old one; the process shows as `sh …/systemd-inhibit --what=idle --who=charness-runner …` (what the runner's own check of a recorded holder
 * looks for), and ends with a TERM like the real one. The real tool is exercised by the unit suite (`runnerUtilityKeepAwake.test.ts`) where the box has one. Not a test itself.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

/** The stand-in's own lock list, `--list` prints it the way logind's looks (WHO UID USER PID COMM WHAT WHY MODE): the runner reads it before it ends an older holder. */
function createStandInScript(locksDir: string): string {
  return `#!/bin/sh
locks='${locksDir}'
if [ "$1" = --list ]; then
  echo 'WHO UID USER PID COMM WHAT WHY MODE'
  for lock in "$locks"/*; do
    [ -f "$lock" ] || continue
    kill -0 "\${lock##*/}" 2> /dev/null && cat "$lock"
  done
  exit 0
fi
who=; what=; why=; mode=
while [ $# -gt 0 ]; do
  case "$1" in
    --who=*) who=\${1#--who=}; shift ;;
    --what=*) what=\${1#--what=}; shift ;;
    --why=*) why=\${1#--why=}; shift ;;
    --mode=*) mode=\${1#--mode=}; shift ;;
    --*) shift ;;
    *) break ;;
  esac
done
mkdir -p "$locks"
printf '%s %s %s %s systemd-inhibit %s %s %s\\n' "$who" "$(id -u)" "$(id -un)" "$$" "$what" "$why" "$mode" > "$locks/$$"
"$@" &
child=$!
trap 'kill "$child" 2> /dev/null; rm -f "$locks/$$"; exit 0' TERM INT
wait "$child"
rm -f "$locks/$$"
`;
}

/** @description Create the stand-in under `root`; returns the folder to put first on the runner's `PATH`. */
export function createSystemdInhibitStandIn(root: string): string {
  const binDir = path.join(root, 'systemd-inhibit-standin', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'systemd-inhibit'), createStandInScript(path.join(root, 'systemd-inhibit-standin', 'locks')), { mode: 0o755 });
  return binDir;
}
