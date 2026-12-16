# `src/runnerUtility/` — `charness-runner`

The program that turns a machine into a **runner** of a charness hub (`src/runners/` is the hub side; read its README first for the
safety line and the gate protocol). It needs outbound internet to the hub's sshd and nothing else: no inbound port, no admin, no VPN.
Node ≥ 22.12, `ssh`, `tar`; Pueue and rsync it installs or finds itself.

## Shape

```
pasted line (sh) ──ssh bootstrap──► unpacked hub package, NO node_modules
   └► runnerCli.js pair --bootstrap <folder> <code>       builtins only (appInstall.ts, progress.ts, runnerHome.ts)
         └► npm ci --omit=dev --ignore-scripts (the package's own lock) into ~/.charness-runner/app.<id>/, then starts THAT copy: `pair <code>`
               └► runnerCommands.runPair: check screen → redeem over ssh (temp key, pinned hub host key) → config.json,
                  `current` → app.<id>, launcher, tools (Pueue, rsync) → «Paired with charness …»
charness-runner run  (through bin/charness-runner, a sh loop: exit 75 = restart onto an update)
   └► linkLoop: ssh2 client → hub (pinned host key, runner key) → exec('link') → readUntilGateMarker → channel
         └► runnerServers: link server (the gate is its ssh CLIENT) ─direct-tcpip channel─► session server (the hub's stock ssh)
                                                                                              └► exec: bash -c <cmd>, clean env
```

## Files (`~/.charness-runner/`, 0700)

`config.json` (who it serves: hub address, **pinned** host key, the hub's public key — the only key the servers accept — its id and name,
the id of the installed package), `status.json` (link state, written by `run`, read by `status`), `keys/` (the client key, the built-in
server's host key — both from `generateEd25519KeyPair`, which reads every key back), `app.<id>/` + `current` (installed copies of the
hub's package; `current` is a symlink replaced atomically; the previous copy is kept), `bin/` (`charness-runner` launcher, `pueue`,
`pueued`, a built `rsync`, Corepack's `yarn` / `pnpm` shims, the `corepack` wrapper and, on a Mac, the `xcrun` guard of `simctlGuard.ts`: `simctl shutdown|erase|delete all` and `simctl <command> booted` run on the job's own Simulator device only), `node/` (the runner's OWN Node.js, `v<version>/bin/node`; or the root-owned
`/usr/local/lib/charness-runner/node` the admin line installs into), `npm/` and `corepack/` (what a job's `npm i -g` and Corepack write: `NPM_CONFIG_PREFIX`,
`COREPACK_HOME`), `env` (the operator's `KEY=VALUE` lines, read again for every job), `work/` (phase 1's work dir), `pueue/`
(a private Pueue: own directories and unix socket; its daemon is started by `run` if it is not answering — a link restart never touches
the queue), `logs/` (`link.log` and `gui-agent.log`, the services' output: every line of `run` and `gui-agent` starts with the ISO time when it goes to a file — `logTimestamps.ts` —
so it can be lined up with the machine's own logs such as `pmset -g log`; a terminal run keeps plain lines), `build/`.

## Contracts

- **The first step runs without dependencies.** `runnerCli.ts` imports Node built-ins, `appInstall.ts` and `progress.ts` only; everything else is
  loaded lazily after the install. `installDependencies` runs `npm ci --omit=dev --ignore-scripts` (`npmInstallArgs`: exactly what the package's lock records — `runners/runnerLock.ts`) ASYNCHRONOUSLY, so the step line can show that something is happening.
  npm is a `#!/usr/bin/env node` script, so it is started with the folder of the Node that runs the utility FIRST on its PATH (`nodeOnPath.ts`, builtins only; the Corepack step uses it too): the PATH of `sudo -u <account>` (its `secure_path`), of a systemd user service (an update of the running link) and of a machine with no Node of its own holds no `node` for `env` to find (`npm ci failed: env: 'node': No such file or directory`).
- **Every long step is named in one line** (`progress.ts`, builtins only — the root step uses it too): on a terminal the line is redrawn with dots that
  cycle (`.`, `..`, `...`) while the step runs and ends with «— done» / «— failed» (also when the work returns a failure instead of throwing: `checkIsFailure`); the drawn line is cut to the terminal's width less one column, asked at every redraw, and the step names (`stepLabels`) are short enough to fit 80 columns whole — a line that wraps leaves a new row behind at every redraw; on a pipe or a file, or on a terminal whose width is unknown or under 40 columns, it is one plain line when the step starts. The
  shell part of the pasted lines prints its own two or three first (`bootstrapLine.ts`); the work of a step must not block the event loop. The test seam
  `CHARNESS_TEST_RUNNER_NODE_MODULES` (set only by a flow's environment) links a folder as `node_modules` instead — no registry in a flow.
- **The servers accept ONE key** — the hub's, with a real signature check (`createHubAuthenticator`) — and serve nothing but `exec`: no
  shell, pty, subsystem, x11, agent, or forwarding in either direction; `env` requests are accepted and ignored. The link server serves no
  session at all, it only passes `direct-tcpip` channels to the session server.
- **Exec semantics are sshd's.** `bash -c <cmd>` in a clean environment (`execEnv.ts`: HOME, USER, LOGNAME, LANG, TMPDIR, a PATH of
  `~/.charness-runner/bin` + the `bin` of the jobs' npm prefix + the `node` folder + Homebrew + system — `getJobPathDirectories`, the one place that order is written —, `NPM_CONFIG_PREFIX` /
  `COREPACK_HOME` inside `~/.charness-runner` (the Node's own folder is not the account's to write: the shared one is root's), the Android SDK where installers put it, then the `env` file); the
  `yarn` / `pnpm` of that PATH are made sure of at every link start and `check` (`packageManagerShims.ts`: a manager neither the Node's folder nor the
  system offers gets Corepack's shim in `<root>/bin`, a shim the Node now makes unnecessary is removed; a Node without Corepack is reported, never fatal —
  a link restarted under another Node otherwise lost `yarn` for every job, exit 127; the same module keeps a `corepack` WRAPPER in `<root>/bin` that gives a bare
  `corepack enable` / `disable` the `--install-directory <root>/bin` — written by hand against the real Corepack in a read-only Node folder, in its test), and `runner.sh probe` reports `job_node` / `job_yarn` under that same PATH (`runners` shows them); the
  client's EOF is the command's EOF (phase 1's lease relies on it); a CLOSED channel closes the pipes and does not kill the command; the
  exit status or signal goes back. A running command counts as busy until the process really ends.
- **The attempt ends with the `link` CHANNEL.** The hub's gate dying, or the link being cut, closes that channel while the connection
  to sshd stays up and answers keepalives; the loop watches the channel as well as the connection.
- **A lost answer is recoverable.** The hub commits a redemption before the runner has the answer, and the temporary key is spent. So the
  runner writes `pairing.json` (the hub's address and the code's id — no key) BEFORE it redeems; after any failure of the redemption, and at
  the start of `pair` and `run` when it finds that file without a `config.json`, it asks the gate for its `identity` with its own
  permanent key: the hub's answer is the reply `redeem` gave (`pairingRecovery.ts`). A key the hub does not know means nothing was
  committed and the file is dropped; a hub that cannot be reached leaves it for the next try.
- **The recorded package is the one downloaded.** The pasted line passes `--archive` and `--package-id` (the id the hub announced in the
  marker line of `bootstrap`); the first step hashes the archive against it (`packageId.ts`, builtins only) and `config.json` records THAT
  id. The id in the redemption reply is only what is available now — if it differs, the first `link` triggers the update.
- **Reconnect.** Backoff 1 s doubling to 5 min, ±20 % jitter, reset by a link that held 30 s. The hub refusing the key (a removed runner) is
  the `removed` state: `status` says «This runner was removed by <hub>. Pair again with a new line from /runners.» and it asks once an hour.
- **Updates.** The `link` marker names the hub's package id, and a LINKED runner asks again every 5 minutes (`version`, a short exec on
  the connection it already holds; the test seam `CHARNESS_TEST_TIMINGS` `runnerVersionPollMs` may shorten it); a runner whose id
  differs, **idle** (no command over the link), fetches the package (`package` request on its own connection), checks the archive hashes to the announced id, installs it next to the running copy,
  points `current` at it and exits with 75 — the launcher starts the new copy. A busy runner waits until its last command ends; while the
  update installs the link is closed on purpose and that closing does not start another attempt; a failed update is tried again by the
  next poll after a 10-minute cooldown. Pueue jobs are not commands over the link: a queue never blocks an update.
- **The runner's own Node.js (`managedNode.ts`, `nodeUpkeep.ts`, `runner-scripts/ensureNode.sh`).** No runner runs on a shared Node, and its jobs run on the runner's. The package's
  `ensureNode.sh` (plain `sh`: a machine may have no Node at all) picks the newest LTS release from 22.12 up to 24 (the last line that ships Corepack) out of nodejs.org's
  `index.json` — by number, with a `<major>` it keeps to that line instead —, fetches the release's `SHASUMS256.txt` and the archive (curl, or wget under `timeout`: a total limit on
  each; the outer deadline `moveDeadlineMs` is longer than all the script's limits together), checks the SHA-256 before unpacking, unpacks next to the final place and moves
  it whole to `<base>/v<version>`; an install that is there and runs is reused, with nodejs.org out of reach the newest one is used. Only x86-64 / ARM64, macOS and glibc Linux
  (musl cannot be a runner; no system Node is offered instead). `root <account>` mode (the admin line, as root, from its root-owned copy; base `sharedNodeBase`,
  `serviceCommon.ts`) also keeps the Node root requires — unpacked without the archive's owners, no group/world write, real path outside every home, the account can run it and can
  write neither it nor any folder above it (`sudo -u <account> test` only) — judged BEFORE root writes anything (the deepest existing part of the base, then its real path, which
  every later step uses) and before root runs any Node of an install (also a reused one, and one found offline: an unfit one is skipped, never run); `own <base>` mode runs as the
  account (the line run without `sudo`; and the upkeep below). **The upkeep** (`runNodeUpkeep`, started by `runLink` once the link is UP, and every `nodeUpkeepIntervalMs`): a link whose
  `process.execPath` is in neither base (a runner paired on a system or Homebrew Node) asks `ensureOwnNode` for a Node in `paths.ownNodeDir`; a link on an own Node asks for the
  newest release of ITS major; the shared Node is left to the next admin line. A Node in place that the link does not run on gets the launcher rewritten (`ensureLauncher`) and
  `createIdleRestart` makes the link leave with `nodeMovedExitCode` (76) only when `checkIsLinkIdle` says nothing is under way — no command over the link, no update being installed
  (`LinkLoopHandle.isUpdating`, so the loop owns that: leaving then would orphan the download and `npm ci`; `onUpdateSettled` makes the gate look again), no Pueue task running or queued
  (`createPueueActivityCheck` over `readPueueView`: only a client that says there is NO daemon is `idle` — a timeout, any other failure and an unreadable answer are `busy`; a Paused or Locked task, or a Queued one in a
  PAUSED group, is `stuck`, which the restart waits for at most `stuckPueueWaitMs` (a day) IN ALL — counted from the request, not from when the task became stuck — and then leaves behind, naming it; the exec count and the update flag are read again after Pueue answered, and a change that
  arrives during a check makes it run again whatever it answered; it polls, since a task ends without an event for the link): the launcher of this version starts itself again, an older one exits
  and the service manager starts the new file (a terminal run is started again by hand, which the log says). An update that ends the run (75) while a new Node waits returns 76 instead. A failed look is written to `node-failure.json` with the app copy it
  happened under and not repeated until a day has passed or the app copy changed (`checkIsAttemptDue`) — never a download at every start. The looks are scheduled by the END of the one
  before (`startNodeUpkeepSchedule`, `getNextLookDelayMs`): a failure is written when its attempt ends, so a timer set when the look began would find the retry not yet due and the retry would
  come a day late; a failure pending makes the next look due at failedAt + 24 h. `pruneOwnNodes` stamps what is current (the running Node, the launcher's, the new one) in `node-current.json`
  and removes another version folder a week (`nodeVersionGraceMs`) after its stamp — a version seen for the first time starts its week then — and only while Pueue has no unfinished task
  (the same activity check; a stuck one keeps them too, and the log names it); a stamp from the future counts as now; it looks at no process (macOS `ps` shows `node`, not where it lives, and a Pueue job keeps the PATH it was queued with). The `.install.*` folders an hour old go always. `ensureLauncherForRunningNode` keeps the launcher from being rewritten back for an old Node by a link that an old launcher process restarted. A self-update runs as the
  account, so the copy is the account's own — root only ever runs the shared one. The login session's agent (macOS) follows at its next restart. A job's environment takes
  `NPM_CONFIG_PREFIX` / `COREPACK_HOME` out when the operator's `env` line for them is empty. Test seams (flows only): `CHARNESS_TEST_RUNNER_KEEP_NODE=1` skips the upkeep,
  `CHARNESS_TEST_RUNNER_NODE_DIST` names a `file://` mirror of nodejs.org, `CHARNESS_TEST_TIMINGS` `runnerNodeUpkeepMs` shortens the daily look.
- **Tools.** Pueue 4.0.4 from the pinned release binaries, each checked against its sha256 before it is kept (`toolInstall.ts`;
  hashes taken from the v4.0.4 assets). rsync ≥ 3.1 is found (PATH, Homebrew, `/usr/local`, `/usr/bin`; Apple's `openrsync` does not count:
  no `--copy-dest`, no `--modify-window=-1`); otherwise rsync 3.4.1 is built from its pinned source with `cc`/`make`, or the one command to
  run is named. The build step is not exercised by the tests (it needs minutes and a compiler).
- **The account.** An admin account (macOS `admin` group; Linux root, `sudo`, `wheel`, `admin`) gets a warning: the agents' code runs with
  its rights.

## Services (`service install|uninstall`)

Two services per runner — the LINK (`charness-runner run` through the launcher) and PUEUED (the queue, a service of its own: a link restart
or an update never touches a queued or running job). Names carry a hash of the state folder (`serviceUnits.ts`), so a stand-in or a second
account never clashes with this one.

| | Linux | macOS | macOS, always on |
|---|---|---|---|
| command | `service install` | `service install` | the admin pairing line (below), once, by an admin |
| what | two systemd USER units | two LaunchAgents | two LaunchDaemons with `UserName=<account>` |
| runs | at boot and without a login, once lingering is on | while the account is logged in (switched away included) | always, also logged out and across fast user switching; as that account, with no extra rights |
| admin | none; `loginctl enable-linger` is tried by the account itself, and where polkit wants an admin the one `sudo loginctl enable-linger <account>` line is printed (the units are installed anyway); an admin can also do it for the account (below) | none | once |

`KillMode=process` (systemd) and `AbandonProcessGroup` (launchd) keep a stop of the link from killing what it started: the commands it
served see their pipes close and finish by themselves (phase 1's lease watcher kills its job on the closed stream). For that to be
enough the launcher passes TERM / INT / HUP on to the app, and then waits for the app's own exit status (the signal ends its `wait`
early with 143; a launcher that only looked whether the app still ran ended with that 143 when the app was gone first). Pueue runs at `nice`, never `taskpolicy -b` (on Apple Silicon that pins jobs
to the efficiency cores). One kind at a time: installing one while the other's files exist is refused with the command that removes it.

**The admin line** (`runners/bootstrapLine.ts`, `buildAdminBootstrapLine`) does the always-on install, and the guarantee it keeps is: **root never
executes, reads through or writes into anything the runner account can change** (that account runs the agents' code). So root does not run
this program's `service install` from the account's folder, and `--system` on the runner is refused. Instead the line, as root, fetches the
package into a root-owned folder in `/tmp` (readable by the account, `--no-same-owner`), and runs
`node <that copy>/dist/runnerUtility/rootServiceCli.js install <account> --bootstrap <folder> --archive <file> --package-id <id> <code>` —
**Node built-ins only** (`adminService.ts`, `isolatedCommand.ts`, `pairArgs.ts`, `serviceCommon.ts`, `serviceUnits.ts`, `runnerHome.ts`,
`commandRunner.ts`, `progress.ts`), because the copy has no `node_modules`. That one program has the account pair itself from the copy
(`sudo -u <account> -H node <copy>/dist/runnerUtility/runnerCli.js pair … --service-follows`: the pairing prints «the always-on service is installed
next» instead of the «keep it running» commands — `pairArgs.ts`, builtins only because `runnerCli.ts` reads it before any dependency exists) and, only
when that worked, installs the service. The account is looked up in the passwd database, never from its files.

**No step of the account's has a terminal.** The account runs the agents' code, so what it can change must not get the admin's terminal — through
`/dev/tty` a child can write over the screen and, where the system allows it, type into the admin's shell once `sudo` has ended. Every call that
runs AS the account (the pairing, the preparation, the user manager, the service install, the account lookups) goes through ONE runner
(`isolatedCommand.ts`, `runCommandIsolated`): the child starts in a session of its own (`setsid`: no controlling terminal), its standard input is
`/dev/null`, and its output is piped through the root step, which strips the control characters (escape sequences, carriage returns, bells,
bidirectional overrides) before printing or parsing it — what the account says reaches the operator as plain text. A signal to the root step (Ctrl-C)
is passed on to the child's whole group and the root step then dies of it itself (a second signal kills the group outright and ends it at once); a deadline kills the whole group. The
step is settled by the child's EXIT and not only by its pipes closing: a descendant of the account's code that left the group (`setsid`) and keeps the output
open would otherwise hold the paste for ever, so the pipes are cut a short grace after the exit, the deadline or the first signal. (The pairing's own progress
lines come through as plain lines — a terminal-less child draws no dots.) Root's whole part:

- macOS: `sudo -u <account> -H <its launcher> service system-step prepare` — the ACCOUNT's side (`runSystemStep` in `serviceManager.ts`: it is
  paired, no LaunchAgents, Pueue's queue handled, Pueue's configuration and the `system-service` record written; one JSON line back) — then
  root renders the two LaunchDaemon definitions from the account's name and home alone (the answer decides nothing about their text), writes
  them into `/Library/LaunchDaemons` (a folder only root can write), hands them to root:wheel with `lchown`, and loads them with
  `launchctl` (`installLaunchdJobs` in `serviceCommon.ts`, the same rollback the LaunchAgents have). A first install that fails is rolled
  back, and `system-step abandon` (again as the account) forgets the record.
- Linux: `loginctl enable-linger <account>`, then the account's user manager is asked until it answers `running` or `degraded`
  (`sudo -u <account> -H env XDG_RUNTIME_DIR=/run/user/<uid> systemctl --user is-system-running`, once a second, 20 tries), then the plain
  `service install` runs AS the account the same way. The result is the ordinary user service — the account removes it itself.

**Removing an always-on service is not this program's to say.** An admin stops the two LaunchDaemons with plain `launchctl` / `rm`, and the commands come
from the hub (`charness runners service-removal <runner>`, `charness runners remove`, the Remove button of `/runners`; `src/runners/serviceRemoval.ts`) —
`service uninstall` and `unpair` on the runner print only a pointer to them (`systemServiceRemovalPointer`) and, once the daemons are gone, forget the
service's record. The agents run as this account and can change what this program prints, so a command it printed could be anything.

**What the admin line trusts.** Pasting it with `sudo` runs code from the charness host as root on this machine (see `src/runners/README.md`); the same line run
without `sudo` by the runner account trusts the host only with that account. A Mac's launcher and the daemons' `PATH` carry the Node the line INSTALLED for the runner: the package's
`runner-scripts/ensureNode.sh` (run as root from the root-owned copy) puts the official build in `/usr/local/lib/charness-runner/node/v<version>` — a Node root owns, whose
REAL path is outside every home, that the account can run and cannot write (nor a folder above it), ≥ 22.12 — and refuses with the way out when it cannot be made so; the
root step asks the same again before it runs anything (`findPathAccountCanWrite`, `findHomeContaining`), and `service install` as the account refuses a Node in ANOTHER user's home. **Homes the account can read**
(`homeFolders.ts`): the admin line's root step asks AS the account (`sudo -u <account> -H test -r <home> -a -x <home>`) about every folder under `/Users` and
`/home` but its own and says last which it can read, with `sudo chmod 700 <home>` for each; the pairing of the line run by the account itself does the same as the account
itself (and warns about a Node in another user's home). What the account's own program prints is not the admin's source for this. The daemons log through the account's own shell
(`serviceUnits.ts`): launchd is given `/dev/null` for output and no working directory, because it may open them as root before it switches to
`UserName` and the account could have swapped the logs folder for a link; `sh`, already the account, makes the logs folder, enters the home and
opens `logs/<job>.log` itself (so a folder the account cleaned away never leaves a job failing silently into `/dev/null`).

A failed root step is the line's one «`<account>` is paired, but has no service: fix the above and paste a fresh admin line» (the same on both
systems); a fresh line finds the account paired (`runPair` with `--service-follows` says so, CLOSES its own code on the hub with `cancel`, and returns 0) and only installs the service. The
pairing runs with `sudo`'s `PATH`, not the account's login one, so Node must be installed system-wide. **Removing** an always-on service is plain
`launchctl` / `rm` commands for an admin, made by the HUB (`runners/serviceRemoval.ts`: `charness runners remove` / `service-removal <runner>`, the Remove button of
`/runners`); `service uninstall` on the account prints only a pointer to them, and forgets the record once the daemons are gone from `launchctl` and from
`/Library/LaunchDaemons`; `unpair` points there.

**Install order** (`prepareManagedStart`) — nothing is started until all of it is true, and a start that fails is rolled back (the services
stopped, their files and the record removed: nothing half-installed):
1. the Pueue binaries exist (a unit that cannot start would restart in a loop);
2. no foreground `charness-runner run` is linked (two links for one runner fight for the hub's socket) — install refuses and says to stop it;
3. a Pueue daemon that NO service owns is dealt with explicitly: while it runs jobs (Running or Paused) it is left alone and the install is
   refused — Pueue kills the jobs it runs when it stops — and an idle one is shut down so the managed one can take the socket. A
   re-install (the record exists) leaves the service's own daemon alone. A daemon that did NOT answer within the time (`unanswered`, from
   `summarizePueueView`) is refused with its reason and «let the jobs finish» (`charness runners jobs` on the hub) — never «stop the daemon», which would
   cut the build that kept it from answering; «stop it by hand» is only for an answer that came back and is not a status (`unreadable`);
4. Pueue's private configuration is written, and the service record (`~/.charness-runner/service`) is written — so the queue starts WITH
   its configuration, and the link, seeing the record, waits for the service's queue instead of starting a daemon of its own;
5. for a LaunchDaemon (installed by root) the queue's folders and the record are handed to the account.

**Uninstall** stops the units / jobs and CHECKS they stopped (`systemctl show -p ActiveState`, `launchctl print`) before it deletes
anything: a service-manager failure, or a unit still running, is reported as not removed and the definitions and the record stay, so it
can be run again; units that are already absent count as removed. `run` does not start its own Pueue daemon when a service manages it —
it waits for the service's.

## State the probe reads (`runner.sh probe`)

`~/.charness-runner/paused` (an empty file; `pause` / `resume`), `~/.charness-runner/service` (one word, `user-service` or
`system-service`, while a service is installed), `~/.charness-runner/ios-check.json` (one line:
`{"status":"pass|fail|skipped","startedAtMs":…,"checkedAtMs":…,"xcode":"16.2 (16C5032a)","reason":…}` — `startedAtMs` absent in an older
runner's record; `"answersRequest":"<request id>"` when the check took a request; a `fail` also `"failures":<n>` and, when its runtimes list failed
(simctl itself could not run), `"isSimctlUnanswered":true`). `~/.charness-runner/ios-check-request` (one line, the request's id `<ms>-<8 hex>`) is not
the probe's: it asks the check's owner for a new check, which takes it by renaming it aside (`takeIosCheckRequest`), so a request written a moment
later stays pending. A request is created whole and exclusively (a temporary file hard-linked into place); an asking that finds one pending JOINS it
(returns its id) instead of replacing it, so a link restart or a second `ios-check` never leaves a waiting `ios-check` without its answer.

## The iOS Simulator (`iosCheck.ts`)

Apple: the Simulator is not available to a LaunchDaemon or to a process started as another user. So the runner does not infer `ios` from
«Xcode is installed»: every time the check's OWNER starts (the link in a login session — a terminal or a LaunchAgent —, or on an always-on Mac the login session's agent; the answer depends on who that is), and again whenever Xcode changes (looked at once an hour), it really tries — create a device,
boot it, wait for `bootstatus`, delete it (bounded, 180 s; the device is deleted whatever happened). `pass` → the probe says `ios`;
`fail` → «ios: no — needs the runner user's login session» when the Simulator itself refused to boot (the reason begins with
`iosBootFailureReasonPrefix`); any other failed check shows its own reason — `simctl <step> failed: <its error>` when a simctl command does
not work at all (CoreSimulator cannot be reached), «no iOS simulator runtime and iPhone device type are installed» only for a list that
worked and came back empty, «the Simulator device could not be created». On an always-on Mac the check is the login session's agent's (below), not the
daemon's link (which would only write «needs the runner user's login session» over it). The previous record is DELETED when the OWNER starts, and a paired Mac with Xcode and no record answers «ios: no
— the iOS Simulator is being checked» until the new one is written (`runner.sh`), so an answer given by another account or kind of service is
never offered meanwhile. A record that cannot be written is logged by `run`, and the Mac then stays «being checked».

**A failure is not final** (TGC-85: one check during Xcode's first-launch CoreSimulator install — simctl missing until an admin typed the password —
kept a Mac off iOS jobs after simctl worked again). The check's owner looks every 2 minutes (`createIosCheckLook`: one check at a time; Xcode's version once an hour; after a record that could not be
written the looks rest 10 minutes, so a full disk never boots a device every look) and
checks again when `planIosRecheck` says so: no record; a request (`ios-check-request`, used up as the check STARTS, so one made while a check runs is
answered by the next); or a `fail` whose wait is over — 10 minutes after the first failure, doubling with each failure in a row (`failures`), at
most 3 hours (`getIosRetryDelayMs`): a boot check boots a device, so never a tight loop. A `fail` because simctl itself could not run
(`isSimctlUnanswered`) is also probed at each look with one `simctl list runtimes` — no device booted — and checked at once when simctl answers; a
boot refusal is not probed (simctl answers there all day), and neither is a failed device-type list after a runtimes list that worked: it follows
the backoff alone. `pass` and `skipped` stay until Xcode changes, as before.

Two kinds of start: the OWNER's start deletes the old record and checks (above). A link restart on an always-on Mac is NOT the owner's start: the
login session's agent outlives it, so the link only writes the request (`startLinkSimulatorWork`, by `planSimulatorWork` `linkAsksForIosCheck`) —
it never deletes the agent's record, which stays visible until the agent's new check replaces it.

`charness-runner ios-check` (`runIosRecheck`) writes the request too, never booting a device itself — who runs the check decides the answer, and a
terminal over ssh is not who runs jobs. It waits in two stages: for the owner to TAKE the request (the file goes as its check starts; up to the
longest check — Xcode's step, the budget, the cleanup's overrun, `iosCheckLongestMs` — plus one look interval, since a check running when asked
covers the tick it overlaps), then for the record that names ITS request id in `answersRequest` (up to `iosCheckLongestMs` after the take) — a check
that was already running is never taken for the answer, not even one that started in the same millisecond as the asking. No pickup seen in time:
exit 1, the request is still PENDING; the command cannot tell a busy owner, one resting after an error and one that is not running apart, so it
says only that, and points at `status` and the owner's log (`~/.charness-runner/logs/`). Taken but no answer in time: exit 1, the check is IN PROGRESS (the request is used up)
and `status` shows its result once it ends. `status` says a non-boot failure as it is, with
«it is tried again by itself — now: charness-runner ios-check»; only a boot refusal says «needs the runner user's login session». A `pass` also names the `deviceTypeId` and `runtimeId` it booted: a job's own Simulator device (`runner.sh ios-device`, `charness-<project>`, one per project copy) is made of that pair, which is known to work on this Mac. The `xcrun` guard (`simctlGuard.ts`, written into `<root>/bin` at every link start and on `check`, Darwin only, over a file of ours only) keeps `simctl shutdown|erase|delete all` of one job from reaching the devices of the others.

## Keeping the machine awake (`keepAwake.ts`)

`runLink` holds an idle-sleep assertion for as long as the link runs (`startKeepAwake`, the first thing after the pairing check — before the tools and Pueue): a TIMED holder that
OUTLIVES the link — on macOS `caffeinate -i -t 300`, on Linux `systemd-inhibit --what=idle --mode=block sleep 300` (`keepAwakeHoldSeconds`, in `remoteRun/probe.ts`). Not `-w <link pid>`: the
link restarts for every update, and a holder that died with it left the Mac with NO assertion for a moment. Measured on a real Mac (four restarts since 11-05): each time it went to sleep five seconds after the old holder
died (`[System: No Assertions]`, then `Entering Sleep state due to 'Idle Sleep'`), although the new link's `caffeinate` is dated the same second, and stayed in dark-wake / maintenance-sleep cycles until a key press (the three
followed: about 1 h, 34 min, 9 h). That the instant without an assertion is what let an idle Mac sleep is the likely cause, not a proven one; since the hand-over below the same Mac's log shows its restarts with
no gap (`[System: PrevIdle]` at each, 2026-12-05/06). So: a **renewal** every minute starts a new holder and ends the old ones only once the OS LISTS the new one's assertion (`checkIsHolderListed` over one
look of `pmset -g assertions` / `systemd-inhibit --list --no-pager`, `readHolderListing`, up to 6 looks 500 ms apart): a process that is merely alive is not enough — on 2026-12-06 a loaded Mac's new `caffeinate`
was alive past the 500 ms settle, the old one was ended, powerd logged `[System: No Assertions]` and dated the new assertion a second later, and the Mac idle-slept 45 s after with two jobs on it. A new holder
the list never shows is kept all the same (it is the one on record) and the old one is left to run out by itself — two holders for a while, never none; the next listed renewal or a stop ends every older one,
and a stop or a hand-over reaches a renewal's holder that is still waiting for the list at once. A link's START does not wait for the list: its first holder takes over once settled and the previous
link's goes in the background once the list shows it — the stop of a link in its first seconds finds no handle before `startKeepAwake` resolves, and the process leaves 3 s after the signal
(a renewal that fails leaves the old one and is retried every 30 s); a **hand-over** (`KeepAwake.handOver`: the link left for an update, a Node move,
a crash — anything but a stop) leaves the holder running — it is released (`unref`, its stderr destroyed, `detached` so a service manager that ends the link's process group does not take it) and ends by itself within
5 minutes — so the next link's holder takes over while it still holds — and then ends it once the OS lists its own (`readPredecessorPid` / `endPredecessor`: the pid in `<state>/awake`, ended only if `ps` shows it is still one of our holders: `checkIsHolderCommand`, never a recycled pid), so there is one holder per machine and a crash loop piles none up; a **stop** (`KeepAwake.stop`: `isStopRequested`, set by the link's stop signals, so Ctrl-C, a service stop, `unpair`) ends it at once and removes the file; the stop signals are heard from BEFORE the holder starts (a stop while the link is still looking after Pueue and the tools used to take Node's default action, which runs no `exit` handler, and left the holder for its five minutes).
A holder that ends within 500 ms is no lock (no D-Bus for `systemd-inhibit`): the state is `none <reason>`; one that ends later is noted and tried again every 30 s. The state is `<state>/awake` — `caffeinate 123`,
`systemd-inhibit 123` or `none <reason>` — which `runner.sh probe` turns into `awake=` / `awake_detail=` (a holder that is gone is `no` whatever the file says) and `runners` shows as `keeps awake: …`
(for an OFFLINE runner as what it said when last seen, with «nothing can wake it from here»). No power setting is changed (`pmset` only lists), nothing needs an admin; the display may still turn off; a closed lid still sleeps the machine
(verify on the Mac). On an always-on Mac the daemon link holds it (the login session's agent does not), and every job step holds its own besides (`runner.sh` `keep_awake_while`, `src/remoteRun/README.md`). What it cannot hold against: the Apple menu's Sleep, the power button, an empty battery, a link away for over 5 minutes.
A stop reaches the app twice (the launcher forwards the TERM it got, a terminal's Ctrl-C or a group kill hands the app its own, milliseconds apart): `onStopSignals`
(`stopSignals.ts`) keeps its handlers installed and stops at the first signal only — a `once` handler let the second take the default action and kill the process
under its own clean-up (no `finally`, no `exit` handlers: the state file stayed). The login-session agent stops the same way.

## The lid (`lidState.ts`)

A Mac runner's link looks at its lid and tells the hub, so that the hub gives a MacBook with a closed lid no NEW job (it sleeps within about a minute and a half, and wakes in
the dark for a minute or two every so often on power — a job landing then is cut): `ioreg -r -k AppleClamshellState -d 4` → `"AppleClamshellState" = Yes` AND
`"AppleClamshellCausesSleep" = Yes` is **closed**; anything else — open, a lid shut with an external display keeping the Mac awake, a Mac without the key, a reading that cannot be
made — is **open** (never out of use on a guess; the key names are the I/O Registry's own, not documented API). `checkCanReadLid`: a Mac reports, and so does a runner that has an
executable `ioreg` on its PATH (a Mac's own tool, which no other system ships — how a flow on another system plays a Mac); any other runner never does.

- **The lid goes IN the request that makes the link.** The link reads the lid (`look()`) before it asks for the link and runs `link lid=closed|open` (`formatLinkCommand`; the
  forced command of the runner's key matches exactly that text and nothing else — `parseLinkLidArgument`). The hub's gate records it BEFORE it prints the marker and binds the
  link's socket, so the hub never counts the runner online with a lid it has not heard about: a Mac that wakes in the dark for a minute with its lid shut says «closed» in the
  request that brings it online. The marker of the answer says whether the hub recorded it (`lid=recorded`); without that the first look reports the lid itself, so the runner never believes the hub has what
  it did not take. A hub that refuses that text is asked again with the plain `link`; the argument is given up for the process only when THAT answer's marker names no epoch (a hub that
  does not know the argument) — a one-off refusal by a hub that does, or one that refuses the runner altogether, changes nothing, and the next link carries the lid again.
- **Then only a change.** `createLidWatcher`, every `lidPollMs` (10 s — as often as the hub's gate takes its heartbeat; the test seam `CHARNESS_TEST_TIMINGS` key `runnerLidPollMs`
  may only shorten it, `lidPollTiming.ts`): reads, compares with what the hub was told, and reports through `sendLidReport` — the `lid` request over the connection the link already
  holds, naming the link it is made on (`epoch`, from the `link` marker). The answer is `taken`, `refused` (the hub answered and would not: a gate that does not know the word has no
  marker) or `failed` (the connection). `failed` is tried again at the next look; `refused` after 30 s, 60 s, doubling to 5 min — a hub that does not know the word gets no ssh exec and
  no process at every look — until the hub takes one or a new link begins.
- **A report on its way when a link ends touches nothing of the next link**: `startLink` opens a new generation, so the guard against two looks at once is per link, an old report's
  answer neither marks the hub as told nor starts a run of refusals, and the new link's own first look is never held back. On the hub a report from an EARLIER link than the one on
  record is dropped (its epoch is smaller), which covers one that is delivered late.
- A read that fails (ioreg gone, no answer in 5 s) is one line in the log per run of failures and an open lid; a report the hub did not take is one line per run too — neither ever holds
  the link back. A link that is updating reports nothing. The hub's side is in `src/runners/README.md` («The lid»).

## The login session's agent (`guiAgent.ts`)

An always-on Mac's link and queue are LaunchDaemons in the System session, where Xcode's nested builds crash and the Simulator will not boot. The admin
line therefore also loads a LaunchAgent into the account's own GUI session (`com.charness.runner.gui.<hash>`, `LimitLoadToSessionType` Aqua, restarted only
after a crash, no `AbandonProcessGroup`, which ends what the agent itself left in its own group — NOT its steps, each a process group of its own): `charness-runner gui-agent`. Its definition is the account's own file in
`~/Library/LaunchAgents` (written by `service system-step prepare`, run as the account; root never writes in the account's tree) — the root step only
`launchctl bootstrap gui/<uid>`s it when `print gui/<uid>` says there is a session (booting a loaded one out and waiting until `print` no longer finds it
first: `bootstrap` right after `bootout` fails with error 5), and says in a line, never as a failure, when there is none (it then loads at the account's next
login). `prepare` also refuses a RE-install while Pueue runs a job (the bootouts would cut it).
- **The protocol** (`<state>/gui/`): `agent.json` is the heartbeat (pid, uid, `startedAtMs`, `beatAtMs`, every 5 s; `runner.sh` calls it gone after 20 s or
  when the pid is not alive; `stop` removes it at once). On a runner whose `service` is `system-service`, EVERY job's steps go through the agent while it beats
  (`gui_step_uses_agent`; a job marked `needs-ios` — written for `--needs ios` — does even when it cannot, and is cut, never run in the System session), each step
  (`run_step`) as `requests/<job>.<n>/`: `cwd`, `command`, `locale`, `log`, `env` (the job's `-e` lines), `owner`
  (the job script's pid), then `go`. The agent starts `bash -c <command>` in a process group of its own — the environment of an ssh exec (`readExecEnv`),
  `LC_ALL`, then the job's lines — with the job's log opened for append, and writes `exit` (a signal is 128 + its number; a folder that is gone is 126).
  `kill` ends the group (TERM, KILL after 10 s); a dead `owner` ends it too and removes the folder; a started request is never started twice (`started`).
  The script cuts a step with 125 when the heartbeat is gone or another `startedAtMs` answers — and ENDS its process group first (`pgid` in the request folder,
  written by the agent: TERM, KILL after the runner's grace, then a bounded wait of 2 s until no member is left: SIGKILL lands when a process is next scheduled, and a busy machine still has the group when `kill` returns), because a step is a `setsid` group that a dying agent does not take along: without it an `xcodebuild`
  would run on in the tree while the job's lock went to the next job. An agent that starts ends the groups of the instance before it the same way
  (`reapStepsOfEarlierInstances`) and answers a waiting script 125 with a `cut` marker — which makes the script end the group before it goes on, as on its own cut
  path; a vanished script's folder is removed with its group ended.
- **A recorded pid is never trusted by itself.** The folders live on disk, pids restart after a boot, and an old number can name an unrelated group of the account
  (Finder, the Dock, the new agent). A folder written before the system booted (`Date.now() - os.uptime()`: its `started`, else its `go`) is removed with NOTHING
  signalled and no step run. Otherwise a group is signalled only while the process with that pid still has the start recorded beside the id (`pgid-start`, written
  FIRST, from `ps -o lstart=` in the C locale, whitespace squeezed — the agent and `runner.sh` read it the same way), or while no process has it but the group still
  has members (a pid is not handed out while a group carries it); no recorded start, a `ps` that cannot be asked, a damaged id (empty, text, 0, 1): not signalled.
  The job script's pid is the same (`owner`, `owner-start`): a live pid with another start is a script that is gone — compared on the first look at a request, not
  on every one (a live pid is not handed out again). A group that cannot be recorded — its leader's start cannot be read included — is ended at once and answered
  126; a request folder that is gone is no error anywhere (files are written without making folders). A request that cannot be handled at all (an environment that
  cannot be read, a write that fails for want of space) is told ONCE and answered 126, again on every look until the answer is written — the script keeps seeing the
  agent beat, so an unanswered request would hang its job — and never takes the agent down. A step that RAN and only its end could not be written down is answered
  with its own code, never 126. What is remembered of the requests (the failed ones, the job scripts whose start was checked) goes only with their folders: a look at a
  folder that cannot be listed forgets nothing. A `needs-ios` step with no agent beating is refused at the step (no request is written).
- **No session** → a job that does not need iOS runs in the daemon as before; `submit` / `lease` refuse a `needs-ios` job with `ios build: needs a login of <account>`, a queued one refuses at its start, `probe` says
  `cap_ios=no` with the same words (ahead of the boot check's own answer). A runner kept running as a user service, or by hand, is in a session already: none of this applies.
- **The link puts the agent in place itself** (`guiAgentHeal.ts`): a Mac paired before the agent existed, or one whose definition a newer version changed, needs no admin line just for
  that — the agent's definition is the ACCOUNT's own file and its domain is the account's own `gui/<uid>`, so neither writing nor loading it needs root. For a runner whose record
  says `system-service` (a kind written on macOS only), the link looks when it starts — an update restarts it too — and once an hour (`guiAgentHealIntervalMs`), in the background:
  a missing or different definition is written (the same text `service system-step prepare` renders) and, when the account has a login session, loaded into it; a current one the
  session does not have loaded is loaded; no session → the file stays, launchd loads it at the next login, and `runners` keeps saying a login is needed. A LOADED older agent is
  replaced (`bootout`, wait, `bootstrap`) only while Pueue holds no job that runs, is paused OR WAITS in its queue (a queued job starts the moment the old agent is gone), or whose
  state cannot be read or that does not answer in time (`readQueue` is `readPueueView`, classified by `classifyPueueView`: a timeout is never "no daemon", and stopping the queue reads it the same way): its steps are the jobs', so a busy queue leaves the file AND the agent alone and the next look tries again. The queue is looked at twice — to decide, and
  right before the old agent is stopped, after the new file is written: a job that turned up between puts the old definition back (the next look sees the difference again) and
  stops nothing. What is left is the second or so between the stop and the new agent's first heartbeat: a job that STARTS then is refused («needs a login») or runs in the
  daemon, as without a session — never cut in the middle of a step, because no step runs through the old agent.
  **What launchd answers was MEASURED** on the owner's always-on Mac (2026-11-05, macOS 26.7.1, through `charness runners exec` (then `remote-run exec`), which runs where the link does: `launchctl managername` →
  `System`, the account's uid, not root; the account logged in through Fast User Switching): `print gui/<uid>` → exit 0 (`type = login`, `session = Aqua`, `creator =
  loginwindow[…]`), `print gui/<uid>/<agent label>` → exit 0 (`type = LaunchAgent`, `state = running`, `path = ~/Library/LaunchAgents/…`), `print gui/<uid>/no.such.label` → exit 113
  («Could not find service … in domain for user gui: <uid>»), `print gui/99999` → exit 112 («Bad request. / Could not find domain for user gui: 99999»), `print gui/<another
  account>` → exit 1 («Could not print domain: 1: Operation not permitted»), `print user/<uid>` → exit 0 with `gui asid = …`, and `pgrep -u <uid> -lx 'loginwindow|Dock|Finder'` finds the
  three of the session. So a System-session process of the account CAN ask about its own GUI domain. It CAN also load into it: a throwaway agent (another label, `LimitLoadToSessionType`
  Aqua, `RunAtLoad` false, `/usr/bin/true`, its plist in a temporary folder) was bootstrapped from that context — `launchctl bootstrap gui/<uid> <plist>` → exit 0, no output; `print` → `type =
  LaunchAgent`, `state = not running`; `bootout gui/<uid>/<label>` → exit 0, and `print` then → exit 113 — and nothing was left behind. Not measured: any answer for an account that is LOGGED OUT
  (a live check with the owner). Hence the rule: **«no login session» is never read off launchd's word alone** — it needs
  «Could not find domain for user gui: <uid>» AND none of `loginwindow` / `Dock` / `Finder` running as the account; every other text, a refusal, a domain launchd calls unknown
  while those processes run, or a `pgrep` that cannot be asked is a FAILURE with the text. A failure — that, the file cannot be written, a `bootstrap` that is refused — is kept as ONE line
  `<cure> <reason>` in `<state>/gui/install-failure` (control characters stripped, 160 characters). The cure is `login` when the definition is in place (a refused `bootstrap`, a session that
  cannot be asked about while a current file waits): logging out and in as the account loads it, so `runner.sh` says «ios build: the login session's agent
  could not be loaded (<reason>) - log out and back in as <account>, or paste a fresh admin line from /runners in an admin account's terminal»; and `admin` when it is not (a file that
  cannot be written, or an old agent that does not stop when it is replaced — its OLD definition is put back then, so the next look replaces again instead of finding a current file beside a
  loaded agent): «… could not be installed (<reason>) - paste a fresh admin line …» (the admin line loads it as root). Any other look forgets the record, and so does an agent that
  starts and `service system-step prepare`.
- **The link of an always-on Mac runs no Simulator check** (`checkIsLoginSessionAgentRunner`): the agent does, from the session where the Simulator can boot.
- **It leaves** with the restart code when an update replaced the package and no step runs (launchd starts it again on the new program), and for good —
  removing its own definition — when its daemons' definitions are gone from `/Library/LaunchDaemons`, which is how it goes away with them.
- **Not verifiable on Linux**: what launchd does with the definition (the `bootstrap` into `gui/<uid>`, `LimitLoadToSessionType`, the session ending
  under the agent) and whether Xcode's nested build then really passes in that session — the real run's own finding (it passed from a transient LaunchAgent in
  `gui/<uid>`); the protocol, the script's routing and every command line are tested with real bash on Linux.

## Silent Simulators (`simulatorSilencer.ts`)

A Simulator plays through the HOST's audio output, so an iOS job on a Mac would be heard by whoever sits at it. The login session's agent (below) — or the
link itself, when the link runs in a login session (`planSimulatorWork`: a user service, `charness-runner run`) — runs `createSimulatorSilencer` every 2 s
(`createSilencerLook`: never two ticks at once): each booted device gets `xcrun simctl spawn <udid> notifyutil -s com.apple.springboard.volumestate 0` and `-p`
once `bootstatus` has returned — never `bootstatus -b`, which BOOTS a device that is not booted (one a job's teardown, or the iOS check's `delete`, shut down
since the list was read) — per-device state, nothing of the Mac's own volume, output or mute. The volume is 60 again after every boot (also
`erase`, `clone`), so a device that is no longer booted is forgotten and its next boot is new; `sim_volume` in
`<device data>/var/run/simulatoraudio/audiosettings.plist` (`plutil -extract sim_volume raw`) is read back after 30 s and the command repeated, three
times in all, then one warning in `gui-agent.log` and no more for that boot; a failing command waits 10 s before the next try. The commands run are
exactly the five of the allowlist the test pins (no shell, a device id that is not a UUID is dropped). The mechanism is a third-party measurement, not
Apple's documentation, and its effect lags the command by 4–13 s: what a real Simulator then plays is for the first real run on a Mac to confirm. Unverified too: a
Simulator booted from the System session (an `exec` on an always-on Mac) may not be listed by the agent's `simctl` (each session has its own CoreSimulator service).

## `pause`, `resume`, `unpair`

`pause` writes the flag, `resume` removes it (the hub has a pause of its own, set from `/runners`). **`unpair` makes «unpaired» true.** In
order: (1) a system service (installed by an admin) is not touched from the account — unpair stops there with the admin command and changes
nothing, because a pairing cannot be forgotten under a running daemon that holds it; (2) the hub is told (`unpair` request: it removes the key
line and cuts the link), unless `--local`; (3) the link on this machine is STOPPED and checked to be gone — the user service removed
(verified, see above), a foreground `run` sent TERM and then KILL until its pid is really gone (`localLinkStop.ts`; a pid that now belongs
to another program is recognised by its command line and left alone) — because a running link keeps the keys in memory and goes on serving
the hub's commands and reconnecting whatever the files say; (4) the queue's jobs are stopped (`pueue reset --force`); (5) only then
`config.json`, the keys, the status, the pause and the iOS result are deleted. The installed program, the tools, the work folder and the
queue (now empty) stay. A step that fails stops the command with exit 1 and says what is left; a hub that cannot be reached leaves
everything as it was, and `unpair --local` forgets the pairing here only.

## When the hub removes the runner

Pueue outlives the link by design (a link restart must never kill a job), so a removal has to end the work the hub's agents left running
here — and a refused key alone is not proof of a removal: a hub whose home folder is locked (a volume not yet unlocked after a reboot), whose
file modes changed or whose sshd setting was edited refuses the key the same way, for hours. So the jobs are stopped on evidence only
(`stopAllPueueJobs`: the running ones are killed, the queued ones removed, and it waits until the queue is empty; only the client saying
there is NO daemon skips the reset — a daemon too busy to answer in time, as under a heavy build, still runs its jobs and gets it):

- **The hub does it itself** when it removes a runner that is online: `runners/runnerRemoval.ts` pauses the runner and runs
  `pueue reset --force` over the link WHILE IT IS STILL PAIRED (the gate ends a link as soon as its runner has left the registry, which
  would cut the reset off), then removes it and cuts the link. This is the normal case (`/runners` → Remove, `charness runners remove`);
  a stop that fails is logged and said so (the CLI's last line, never «stopped» when it was not), and the removal goes through anyway.
- **The hub's own answer.** A key line that outlived the registry entry makes the gate refuse `link`; the runner then asks `identity`,
  which the gate answers for a runner that is not paired (`{ok:false}`). That is certain: the runner records `removed` and stops its jobs at once.
- **A refused key and nothing more** (the machine was off when it was removed, and the key line was deleted): after two refusals 15 s apart
  (one could be a key file being rewritten) the status says `removed` and the runner asks again every hour, but its jobs are left alone
  until the hub has been refusing for 12 hours (`unconfirmedRemovalStopAfterMs` in `runners/removalTiming.ts`, which the `/runners` removal texts name too) without ever answering, or any other outcome — a network
  failure, a connection — starts the count again. A restart of the utility starts it again too.

## Tests

`src/__tests__/runnerUtility*.test.ts` (env, home/launcher/config/keys, tools, machine report and admin check, the servers driven
the way the hub drives them, the link loop's backoff / removed state / update decision) and the process-level flow
`runnerAdminLineE2e.test.ts` (stand-ins for `sudo` / `id` / `getent` / `loginctl` / `systemctl` in `runnerAdminLineE2e/`; root is `fakeroot`): the
admin line's refusals (no sudo, where the last word names another account than the one running the line; a missing, admin or root account; an edited name) before anything is fetched or runs as the account, then
pair-as-account from root's own copy → the root step (no dependencies) → the account's service, with the code unspent until then, a trap
in the account's launcher that fails the flow if ROOT ever starts it, a used line refused, and a failing service manager followed by a fresh
line that only installs the service. The Node the line installs carries a stand-in `npm` (a `#!/usr/bin/env node` script, `renderNpmStandIn`) and the line's PATH holds no Node, so the install of the runner program really starts npm — the flow is red without `nodeOnPath.ts` — instead of linking `node_modules` by the test seam. The line's Node install is the REAL script there (`placeRootNodeInstallerWrapper` gives it the flow's own shared folder and a local mirror of
nodejs.org — a copy of the Node running the flow — as its test seams): the machine has no Node on the line's PATH, and the pairing, the root step and the launcher run on the
downloaded one; the retry finds it already there. `runnerNodeMoveE2e.test.ts`: a runner paired on a system Node moves to its own (a mirror with a wrong checksum moves nothing, says why and waits a day; the link is up first;
a day later: the launcher names the Node, the link comes back running on it and the failure record is gone; a job sees it first on its PATH and the npm / Corepack folders in `~/.charness-runner`;
a newer release of the line is moved up to — not the newer major — and the old one removed; with a command held over the link the new release is put in place but the link leaves only when the command ends).
`runnersEnsureNode.test.ts` is the script itself against a local mirror (selection, checksum, reuse, offline, wget under `timeout`, root-mode refusals and ordering); `runnerUtilityManagedNode.test.ts` the install's logic,
`runnerUtilityNodeUpkeep.test.ts` the upkeep (the failure record and its day, the log lines, pruning, the idle hand-over). Unit tests: `runnersBootstrapLine.test.ts` (the line against a real `sh` with stand-ins),
`runnerUtilityAdminService.test.ts` (root's step: every call that names the account's tree goes through `sudo -u`),
`runnerUtilityService.test.ts` (the account's `system-step`, the removal commands). `runnerLinkE2e.test.ts` (kit: `runnerLinkE2e/runnerLinkFlowKit.ts`): the real pasted line, `charness-runner run`, plain ssh through
`runner-proxy`, restart, gate killed, the runner key's refusals (each against an endpoint the test owns, with the session kept up), an expired
line, a line aimed at a server with another host key, a runner whose hub changes its host key, a package change found by polling, a lost
redemption answer, remove.
`charness runners run` through a paired runner is `remoteRunPairedE2e.test.ts` (kit `remoteRunE2e/remoteRunFlowKit.ts`), and `/runners` from Telegram end to
end is `runnersScreenE2e.test.ts`.
