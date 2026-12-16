# Running heavy commands on another machine — `charness runners`

An agent edits files on the machine the bot lives on. A test suite, a build or an emulator run can take most of that
machine's CPU and memory for an hour. `charness runners run` sends such a command to a **runner** — another machine — runs it in a
copy of the project there, and brings back its output, its exit code and the result files you declare, as if the command had run
locally. Every agent of the OS user that runs charness can call it: Telegram topics (Claude and OpenCode), Jira agents, and you in a
shell.

A runner is attached in one of two ways:

- **Paired** (the normal way): you copy one line from Telegram (`/runners`) or from `charness runners pair` and run it on the runner
  machine — from an admin account there, or as the runner account itself. No ssh keys, no account setup on the charness host, no Pueue
  or `PATH` work, no open port.
- **Plain ssh** (under [Advanced](#advanced-a-runner-over-plain-ssh)): a machine you reach by ordinary ssh, set up by hand and listed
  in `~/.config/charness/runners.json`. Both kinds can be used together; `charness runners` treats them alike.

## Pair a runner

**What it takes.**

- **The charness host** runs its ordinary ssh server (`sshd`, key login on) and has an address the runner can reach — a public
  address, or one the runner can dial. Nothing else changes there: no root, no extra account, no VPN, no `sshd_config` edit. Pairing
  adds one marked block of key lines to the charness user's `~/.ssh/authorized_keys` and touches no other line. Each key is
  restricted to a single forced command — **no shell, no port or unix-socket forwarding** — so a runner can do nothing on the charness
  host but dial in, fetch charness's own package, hold its link and unpair itself.
- **The runner machine** (Linux or macOS) needs outbound internet to that sshd and to nodejs.org (the pairing installs the runner its own Node.js, see below), `ssh`, `tar` and `curl` or `wget`; it needs no Node.js of its own. The utility
  installs Pueue itself (pinned release, checksum-verified) and uses an `rsync` 3.1 or newer if it finds one — on a Mac without one
  (macOS 15.4 and later ship Apple's `openrsync`, which is not enough) it builds the pinned rsync with the Xcode command line tools, or
  names the one install command. Use **an account of its own** that you do not mind running the agents' code: a standard user, not an
  admin (the utility warns about an admin account, and the admin line below refuses it). Make the account yourself first (System
  Settings → Users & Groups on a Mac, `adduser` on Linux) — nothing here creates one.

**Pairing.**

1. In Telegram, in General, send `/runners` and tap **＋ Pair a new runner** ([`/runners`](commands.md#runners)). The first time the
   bot asks which address runners dial and proposes the public address it finds, after checking that the address answers with this
   machine's own ssh key. Without Telegram (a Jira-only instance): `charness runners pair --host host.example[:port]`.
2. The bot sends **ONE line** in one message — to you, in a private message of the bot (General is read by the whole group; if you never opened a private chat with the
   bot, open one and press Start, or the line is posted in General) — with the words that explain it, valid 10 minutes and good once. It works two ways, by who runs it:
   as an admin with `sudo` (the line as posted), or — without admin rights — in the terminal of the runner account itself, **without the leading
   `sudo`** (below). Either way it fetches charness's own package from the charness host over ssh (so the versions never differ),
   checks the machine and pairs it, saying each step as it goes (checking the account, downloading the package, installing the runner program, checking the machine, pairing, getting Pueue, finding rsync, installing the service — one line each; on a terminal the line's dots cycle while the step runs). The message then turns into «Runner “name” paired …» — or «Pairing code expired.» after 10 minutes, or «This line was used on a machine that was already paired — nothing new was paired.» when the line was pasted for a machine that is already paired (a retry, below). Should the line not fit one Telegram message (an RSA host key of 4096 bits with a long host name or hub account, or any RSA host key larger than 4096 bits of the charness host), the bot sends nothing, closes the code and points at `charness runners pair`, which prints the same line in the terminal.
   - **From an admin account of the runner machine**, the line as posted, `sudo sh -c '…' sh runner` — one paste does everything:
     it checks the account named by the **last word of the line** (`runner` unless you change it) — it must exist, must not be `root`
     or an admin (the account runs the agents' code), and is never created by the line. Then, still as root, it downloads charness's
     package into a folder of its own in `/tmp` (root-owned, readable by the account, removed when the line ends), has the account **pair
     itself from that copy** (`sudo -u <account> -H`: its files belong to it, not to root) and installs its always-on service from the same
     copy: on a Mac the LaunchDaemon that runs as the account, on Linux its systemd user service with lingering switched on
     (`loginctl enable-linger`; the install itself runs as the account). **Everything it runs as the account has no terminal**: a session of its
     own, no standard input, its output passed through the admin's process with the control characters removed, so code the account can change never
     gets the admin's terminal. **Root never runs, reads through or writes into anything the
     account can change** — the account runs the agents' code, so its folder is not trusted: root writes only the LaunchDaemon
     definitions into `/Library/LaunchDaemons` and calls `launchctl` / `loginctl`; everything of the account's own (its Pueue, its record,
     its user service) is done by the account's own program, started with `sudo -u`.
   - **What the admin line trusts.** Pasting it **runs code from this charness host as root on this machine**: the line is text
     the charness host made, and the program root runs from it is the one in the charness host's own install — so whoever can change that
     install (its user, and the agents that run as that user) controls what runs as root here, and what it installs stays after the paste.
     The line run without `sudo` by the runner account itself trusts the charness host only with that account. Paste it with `sudo` only for a charness host you would let run
     code as root on this machine. **Each paste gives that host root on this machine once, at that moment** — one `sudo`, one run: no root
     process stays afterwards (the daemons run as the runner account), and pasting a line again gives the same root again.
   - **Do not paste the admin line again on a machine whose runner account has already run jobs — recreate the account instead — unless your
     charness is the version that runs the account's steps with no terminal attached** (the CHANGELOG entry «Everything the admin line runs as the
     account … runs with no terminal attached»). The runner account's files are the agents' to change: a job, or a package it installed, may have
     planted code there. From that version on, root never runs or reads the account's files and the account's own steps run with no terminal, so a
     second paste (the retry below) is safe in that respect; with an older charness the account's code was started with the admin's terminal, which
     it could write over and type into. If the service has to be reinstalled on an older one, delete the account and make a fresh one first.
   - **The code in the line.** `sudo` asks for the admin's password once and writes the command line — the pairing code with it — to the
     system log. The code is single use and good for 10 minutes: a line that was used is dead, and so is a retry's (see below), which
     closes its own code. A line that was refused (no such account, an admin account…) leaves its code open until it expires — on purpose,
     so you can fix the account and paste it again.
   - **Node.** The runner gets **its own Node.js**, whatever the machine has: a Homebrew or system Node is the admin's to change, and a job that
     runs `corepack enable` or `npm i -g` against it fails for lack of rights. The line installs it with a script of the package it has just fetched
     (`runner-scripts/ensureNode.sh`, run as root from the root-owned copy): the newest LTS release of Node.js from 22.12 up to 24 (the last line that ships
     Corepack) from nodejs.org's list for the machine, downloaded with `curl` or `wget` (a total time limit on each), its SHA-256 checked against the
     release's `SHASUMS256.txt` before it is unpacked (the trust is TLS to nodejs.org), put in place whole as `/usr/local/lib/charness-runner/node/v<version>`.
     Only x86-64 and ARM64 machines, macOS and Linux with glibc can be runners: an Alpine (musl) machine cannot, and nothing offers a system Node instead.
     Root runs it (the root step, and the pairing it starts as the account), so it must stay where the account cannot change it: the script judges the
     folder **before it writes anything into it** (the deepest part of it that exists, then its real path, which every later step uses) and judges every
     install **before root runs any Node of it** — also one that is already there, and one it finds when nodejs.org is out of reach. A Node qualifies only if its
     real path is **outside every home folder** (`/Users/<name>`, `/home/<name>`, root's own; links followed) and the account can run it and **cannot write
     it, nor any folder above it**; if the account can (a `/usr/local` handed to it), the line stops before anything runs. The script unpacks as root without
     taking owners from the archive and takes group and world write away. A second pairing reuses what is there and downloads an archive again only for a
     newer release; with nodejs.org out of reach it uses the newest install it finds and says so; with none, the line stops and says what to check. The
     launcher and the daemons' `PATH` carry this Node, so a runner depends on no package manager and no home. **A root-owned install is refreshed only by
     the next admin line.** The line run by the account itself (without `sudo`) does the same as that account, into `~/.charness-runner/node`. A runner paired
     before this (on a system Node) moves to its own once its link is up, without the admin (see «A runner's Node» below).
   - **Homes the runner account can read.** macOS makes every home `750` with group `staff`, and a standard account is in `staff`, so by default
     the agents' jobs — and the npm packages they install — can read the source code, keys and tokens of the people who use the machine. **Both
     ways** end with a warning naming the homes the runner account can read (the admin line asks as that account, not with root's rights) and the
     one-line fix for each: `sudo chmod 700 /Users/<name>`.
   - **Retry.** If the service step fails, the account stays paired and the line says so: **paste a fresh admin line** (from `/runners`)
     after fixing what it printed. A line pasted for an account that is already paired pairs nothing twice, closes its own code on the
     charness host and only installs the service. That is no failure: its Telegram messages read «This line was used on a machine that was already paired — nothing new was paired.», and `charness runners pair --wait` prints the same and exits 0.
   - **As the runner account itself**, no admin rights: **log in as that account, take the line from the message and drop its leading `sudo`**
     — the last word must be that account's own name (change `runner` to it; the line pairs the account it runs as and refuses another, so a
     main account with a leftover `runner` at the end is never paired by mistake). It then uses a private copy in the account's own `$TMPDIR`,
     installs the runner its own Node in `~/.charness-runner/node`, pairs, and prints how to keep the runner running (the table below). It judges
     nothing about the account (it is the one you chose to be in) and installs no service.
3. The runner appears in `/runners` (and in `charness runners`) with its OS, CPU, memory, disk, load, jobs and what it can
   do. Anyone you give a line to can attach a machine until the code is used or expires — treat them like a password. Without Telegram,
   `charness runners pair --host … [--account <name>]` prints the line and says the same in words.

**Keep it running.** The pairing is permanent; the link has to be up for jobs to arrive.

| Command on the runner | What it does |
|---|---|
| `~/.charness-runner/bin/charness-runner run` | holds the link in this terminal (Ctrl-C stops) |
| `charness-runner service install` | keeps it running in the background, no admin: a systemd user service on Linux (with `loginctl enable-linger`; where polkit asks for an admin, the one `sudo` line is printed), a LaunchAgent on macOS (while that account is logged in) |
| an admin's fresh admin line (above) | always on — a Mac logged out too, across fast user switching: a LaunchDaemon that runs **as the runner account**, with no extra rights (its output goes to `~/.charness-runner/logs/` written by the account itself, never opened by root; each line of `link.log` and `gui-agent.log` starts with the time, in UTC). This is the only way to install it: `service install --system` on the runner is refused, because root must not run the account's own program |
| `charness-runner status` | whose charness it serves, the link state, how it is kept running, paused or not, running jobs |
| `charness-runner pause` / `resume` | takes this machine out of rotation, or back in (the hub has its own pause, set in `/runners`) |
| `charness-runner ios-check` | a Mac: checks the iOS Simulator again now (a failed check is also retried by itself) and prints the new answer |
| `charness-runner unpair` | tells the charness host to forget it, and stops the link and the queue's jobs here (an always-on service is removed first: see below) |

**Removing an always-on service** (a Mac's LaunchDaemons) takes an admin, with plain commands — no charness program runs as root — and **the commands come from the charness host, never from the runner machine's own program**: the agents run as the runner account and can change what `charness-runner` prints, and an admin would run the line with `sudo`. On the charness host, `charness runners remove <name>` prints them after the removal, the `/runners` **Remove** button sends them in a second message, and `charness runners service-removal <name>` prints them for a runner that stays. They are always these three, with the labels the host derives for that machine (`com.charness.runner.<8 hex digits>` for the link, `com.charness.runner.pueued.<8 hex digits>` for the queue):

```
sudo launchctl bootout system/com.charness.runner.<hash>
sudo launchctl bootout system/com.charness.runner.pueued.<hash>
sudo rm /Library/LaunchDaemons/com.charness.runner.<hash>.plist /Library/LaunchDaemons/com.charness.runner.pueued.<hash>.plist
```

If the machine was removed from the host earlier, `ls /Library/LaunchDaemons | grep com.charness.runner` on it lists the daemons by hand. `charness-runner service uninstall` on the runner account only points back here; once the commands have run, running it again forgets the service there, and `unpair` works.

A restart of the link (an update, a crash) never kills queued or running jobs — Pueue is a service of its own. The link reconnects by
itself after a reboot, sleep or network change, and updates itself from the charness host when it is idle.

**Remove.** `/runners` → **Remove** (or `charness runners remove <name>`): the key line and the registry entry are deleted, the link is
cut, the jobs it was running are stopped (through the link, at once, when it is online; a machine that was off stops them itself once the hub has been refusing it for 12 hours), and the runner says «removed by …» and retries at most hourly. `charness runners pause <name>` /
`resume <name>` keeps a machine attached but sends it no jobs.

**What a job sees.** A command runs as the runner account with a clean environment — `HOME`, `USER`, `LANG`, `TMPDIR`, a `PATH` of
`~/.charness-runner/bin`, the `bin` of the jobs' own npm prefix (`~/.charness-runner/npm/bin`), the folder of the `node` that runs the utility, Homebrew and
the system folders, the Android SDK where the usual installers put it, and `NPM_CONFIG_PREFIX` / `COREPACK_HOME` pointing into `~/.charness-runner`
(see «A runner's Node») — and nothing of the charness host's environment. Anything else (`JAVA_HOME`, a token, a `PATH` addition) goes into
`~/.charness-runner/env`, one `KEY=VALUE` per line, read again for every job (and may change any of the above).

**A runner keeps its machine awake — lid open, never asleep; lid closed, asleep as usual.** While the link runs it holds an IDLE-sleep assertion, the way
`caffeinate -i` does: on a Mac `caffeinate -i -t 300`, on Linux `systemd-inhibit --what=idle … sleep 300`. The holder is a TIMED one that OUTLIVES the link, on
purpose: the link restarts itself for every update of the host's package, and a holder that died with it left the Mac with no assertion for a moment. Measured on one Mac (`pmset -g log`, four restarts): each time it
went to sleep five seconds after the old holder died, and stayed away — an assertion cannot wake a sleeping Mac, and its dark wakes every quarter of an hour ended in sleep again — until someone pressed a key. That the
instant without an assertion is what lets an idle Mac sleep is the likely cause, not a proven one (no experiment was run on the Mac). So the link starts a new holder every minute and ends the old one only once the
system LISTS the new one's assertion (`pmset -g assertions` on a Mac, `systemd-inhibit --list` on Linux — read-only): a new `caffeinate` that is already running may take a moment longer to register, and on a loaded
Mac that moment once was enough for it to fall asleep with two jobs on it. A new holder the list does not show within a few seconds is kept anyway and the old one is left to run out by itself — two holders for a
while, never none. On a Mac every job step also holds its own `caffeinate -i -w` for as long as it runs, so the link's holder is never the only one under a job; a restart, an update or a crash
leaves the holder running (it ends by itself after 5 minutes) and the next link starts its own while it still holds and then ends the old one once the system lists the new one, so a machine has one holder (a crash loop piles none up); only a STOP of the runner (`Ctrl-C`, a service stop, `unpair`, a removal) ends the holder
at once, so the machine sleeps normally again. A SIGKILLed or crashed link therefore leaves the machine awake for at most 5 more minutes — no orphan keeps it awake longer. Where there is no way (no `caffeinate` or `systemd-inhibit`
on the PATH, no D-Bus for the latter, another system) the link says so in its log and `charness runners` / `/runners` show `keeps awake: NO — <why>` instead of
`keeps awake: yes (…)`; the link comes up all the same. It never changes `pmset` or any admin power setting (it only reads `pmset -g assertions`), so nothing has to be set on the Mac — though «Prevent automatic sleeping on power adapter when the display is off» (System Settings → Battery → Options) is the strongest guard an owner can add on a Mac that is always plugged in.
- **What it does not do.** Closing the lid is not idleness: a laptop whose lid is closed sleeps as it always did (and the runner goes offline until it wakes; see the next point for the minutes before that).
  The display may still turn off. The assertion is held on battery too, so a laptop left open on battery under a runner drains it — plug it in. Whether a
  Mac with an external display and power in clamshell mode stays awake is Apple's rule, not the runner's. Nor does it hold against **Sleep from the Apple menu, the power button, a battery running out, or a link
  that stays away for more than 5 minutes** (a crash loop, a restart that never came up). A Mac that sleeps anyway cannot be woken from the host: it stays offline until someone uses it. So a runner that is
  **offline** shows what it said when last seen as «keeps awake: it did when last seen (…) — if it is asleep now, nothing can wake it from here: a key press or opening the lid does», never «yes», and `/runners`
  adds the same line under an offline machine that said it kept itself awake. Why not `caffeinate -s` (PreventSystemSleep: «valid only when system is running on AC power», `man caffeinate` — the page says nothing about a lid): not measured here, neither whether it would also keep a closed-lid
  MacBook awake (which the lid rule below depends on not happening) nor whether it keeps a dark wake from ending in sleep; the runner holds the idle assertion only.
- **A MacBook with its lid closed takes no new job.** Measured on a Mac on power: the lid closed with no external display, it sleeps about a minute and a half
  later — and macOS wakes it in the dark for a minute or two every quarter of an hour, in which the runner reconnects and a job that lands there is cut when
  the Mac sleeps again. So a Mac runner looks at its lid every 10 seconds (`ioreg -r -k AppleClamshellState -d 4`) and tells the charness host:
  **closed** means the lid is shut AND closing it sleeps the Mac (`AppleClamshellState` and `AppleClamshellCausesSleep` both Yes) — a lid shut with an external
  display keeping the Mac awake (clamshell mode), a lid that is open, a Mac without a lid and a reading that cannot be made all count as **open**, and the runner
  takes jobs as usual (an unreadable `ioreg` is one line in the runner's log, never a stop). The lid is part of the request that makes the link, so the host knows it
  BEFORE the runner is online: a Mac that wakes for its minute with the lid shut is never, not even for a second, available with the lid of the last time. After that
  the runner reports only a change (a hub that refuses a report is not asked again at every look: 30 s, doubling to 5 minutes). The host treats a lid-closed runner like an
  offline one for NEW jobs:
  `run` and `exec` skip it (a named runner is refused: «has its lid closed»), `--needs` waits for it (`--runner-wait`, as for an offline runner: «waiting for a
  runner with ios (mac has its lid closed)»), and `charness runners` and `/runners` show «lid closed» in place of «online». A job that already runs
  there, and every command about it (`status`, `wait`, `logs`, `kill`), is not touched. Opening the lid makes the Mac available within about 10 seconds (the
  next look), and a waiting job starts. Non-Mac runners never report a lid, and neither does a hand-made one over plain ssh (it has no runner program to tell). Unverified on a
  real Mac in this form: the `ioreg` output of every macOS version (the key names are the registry's own, not documented by Apple).
- **Only verifiable on the real Mac:** that `caffeinate -i` lets a closed lid sleep the machine (NOT yet verified there). Seen on the real Mac (`pmset -g log`, 2026-12-05/06): the link's restarts and
  hand-overs leave no gap (`[System: PrevIdle]` at each, never `No Assertions`). NOT yet seen there: a renewal that waits for the list — after the first update that installs it, `pmset -g log` must show no
  `[System: No Assertions]` while the link runs. On Linux the hand-over is tested
  with the real `systemd-inhibit` (the lock shows in `systemd-inhibit --list`, is still there when the next link's holder takes over, and is gone by itself when its time is up; a stopped link's is gone at once).

**A runner's Node.** A runner runs on its own Node.js (`~/.charness-runner/node/v<version>`, or the root-owned `/usr/local/lib/charness-runner/node/v<version>`
the admin line installs), and **so do its jobs**: a job's `PATH` starts with that Node's folder, ahead of Homebrew and the system. That Node's folder is not
one the account can write, so nothing a job installs goes there: `npm i -g` writes into `~/.charness-runner/npm` (`NPM_CONFIG_PREFIX`; its `bin` is on the
job's `PATH`, after `~/.charness-runner/bin`, so a `yarn` or `pnpm` a job installs globally never replaces Corepack's shims, which follow each project's
`packageManager`), Corepack keeps the package managers it downloads in `~/.charness-runner/corepack` (`COREPACK_HOME`), and a `corepack` wrapper in
`~/.charness-runner/bin` (first on the `PATH`) turns `corepack enable` / `disable` without `--install-directory` — what a project's install step runs — into one
for `~/.charness-runner/bin`, where the shims below live.

*A runner paired on a system or Homebrew Node moves itself.* Once its link is up (the runner is on the hub while it downloads), the account fetches the
newest LTS build into `~/.charness-runner/node` (a self-update runs as the account, not root, so that copy is the account's own — root only ever runs the
one the admin line installed), rewrites its launcher, and the link leaves for the launcher's new start **only when nothing is under way** — no command over
the link, no update of the program being installed, no Pueue task running or queued (or asked for and not answered in time): a service
manager starts the launcher again by itself; **started from a terminal, start `charness-runner run` again**. The log names the Node it leaves, with its
path and version. If the move cannot be made — no network, a full disk, no `curl` or `wget`, a download that does not run here — the runner stays on the Node
it has, says «could not get a Node.js of its own or a newer one: …», writes the failure down (`~/.charness-runner/node-failure.json`), and tries again
**24 hours after the failure or after the next update of the program**, not at every start. A Pueue task that only waits for a person — paused, locked, or
queued in a paused group (Pueue pauses a group that still had queued tasks when its daemon restarted) — is waited for **at most a day in all** (counted from when the restart was asked for, not from when the task became stuck);
after that the link leaves without it and the log names the task (the old Node's folder is kept for a week anyway). A Node an own install is on moves up to the newest release **of its line** (the same major;
a new major would change what every job runs) when its link starts and then daily; the folder of a version it has left is removed **a week after it stopped being the runner's Node** (the
moment is recorded in `~/.charness-runner/node-current.json`) and only while Pueue has no unfinished task (the log names a stuck one) — a job keeps the `PATH` it
was queued with, and a process started through it cannot be told from outside — and so is what a killed install left. The root-owned Node an admin line installed is refreshed only by the next admin line.

*What changes for the jobs of a runner that moves.* They get that Node's `node` and `npm` — a Homebrew Node 25 becomes Node 24, the newest LTS line that ships
Corepack (25 and later do not) —, they no longer find a command that was installed globally into the OLD Node (an nvm Node's `eas` or `firebase`, say: install it
again, it goes to `~/.charness-runner/npm`), and `NPM_CONFIG_PREFIX` is set for them, which nvm refuses to work with («nvm is not compatible with the
"NPM_CONFIG_PREFIX" environment variable»). Everything is undone from `~/.charness-runner/env`, read again for every job:

```
# keep jobs on the old Node: the runner's own bin (its Corepack shims, pueue, rsync), the old Node's folder, then the rest (the file is not expanded: write the whole value)
PATH=/home/runner/.charness-runner/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
# let nvm work in a job: an EMPTY value removes the variable from the job's environment
NPM_CONFIG_PREFIX=
```

**`yarn` and `pnpm` survive a change of Node.** A Node from nvm, Volta or Homebrew has Corepack but not its shims, so `yarn` is on a job's
`PATH` only when somebody enabled it for exactly that Node — and a link restarted under another Node (nvm's default changed, a service
moved) lost it, and every job ended with `yarn: command not found`, exit 127. At every link start, and on `charness-runner check`, the
runner now offers each of `yarn` and `pnpm` that neither the Node's folder nor the system folders have as a Corepack shim in
`~/.charness-runner/bin` (`corepack enable --install-directory`: symlinks, nothing is downloaded before a job first runs it), and removes a
shim it made earlier once the Node itself offers the manager again. A Node without Corepack (25 and later) cannot be helped: the runner says
so in its log, and `charness runners` shows what jobs run with — `jobs run with: Node v24.22.2 · yarn 1.22.22`, or
`yarn: NONE (a job that calls it ends with exit 127)` — so a Node that changed under a restarted link is visible there, not found by a failed job.

**What a job can reach — the machine's own network.** A job runs as the runner account on the runner machine, so it shares that machine's network: the
home or office LAN (the router's admin page, printers, other computers), every VPN or tunnel interface the machine is on (a WireGuard network included), and
the machine's own localhost services — and so does any npm package a job installs. Nothing in charness fences that: on the charness host a job cannot see
your home devices, on the runner machine it can. If that machine sits inside a network you care about, fence the **runner account** with the machine's own
firewall, by account — the link to the charness host keeps working when the charness host is reached by its public address (if it is reached by a private
or VPN address, let that one through first, as in the examples). Replace `runner` with the account's name and `<hub>` with the address the pairing line dials.

macOS (`pf`; its `user` keyword matches the account that owns the socket):

```
# /etc/pf.anchors/charness.runner
pass out quick proto tcp from any to <hub> port 22 user runner
# if the machine's DNS resolver is a device on the LAN (the router), let the runner account reach it, before the block:
# pass out quick proto { tcp udp } from any to <resolver> port 53 user runner
block return out quick proto { tcp udp } from any to { 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 fc00::/7 fe80::/10 } user runner
```

The IPv6 ranges (unique-local `fc00::/7`, link-local `fe80::/10`) matter as much as the IPv4 ones: a LAN device is as reachable over IPv6. `pf` takes `user` only on
`tcp`/`udp` rules, hence `proto`; check the file first with `sudo pfctl -nf /etc/pf.anchors/charness.runner`. **Do not block `lo0`**: a job's own
localhost — the dev server of a project, Metro, the web server a Playwright test starts — is what the e2e jobs run against. Add `anchor "charness.runner"`
and `load anchor "charness.runner" from "/etc/pf.anchors/charness.runner"` to `/etc/pf.conf`, then `sudo pfctl -f /etc/pf.conf` and `sudo pfctl -E`. Check it
before relying on it: as the runner account (a job: `charness runners exec mac curl -m 3 http://<a device on your LAN>/`) a connection to a private address
must fail, and one to the charness host must still work.

Linux (`nftables`; `meta skuid` matches the account that owns the socket):

```
# /etc/nftables.d/charness-runner.nft — load with: sudo nft -f /etc/nftables.d/charness-runner.nft
table inet charness_runner {
  chain output {
    type filter hook output priority 0; policy accept;
    meta skuid "runner" ip daddr <hub> tcp dport 22 accept
    # if /etc/resolv.conf names a resolver inside the private ranges (the router), the rejects below stop the runner account's DNS too: let it through first,
    # meta skuid "runner" ip daddr <resolver> udp dport 53 accept
    # meta skuid "runner" ip daddr <resolver> tcp dport 53 accept
    meta skuid "runner" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16 } reject
    meta skuid "runner" ip6 daddr { fc00::/7, fe80::/10 } reject
  }
}
```

The same check applies, and so does the DNS exception on a Mac (a resolver on the LAN is inside the blocked ranges); a local stub resolver (`127.0.0.53`) needs none. A fence by account protects the network; it does not hide the machine's files from the runner account — see the homes warning above.

**iOS on an always-on Mac: the account's login session.** A LaunchDaemon lives in launchd's System session, and Apple gives neither the iOS Simulator
nor Xcode's nested builds (a package build inside `expo-modules`, SIGTRAP at «Resolve Package Graph») to it. So the admin line also installs a small
**LaunchAgent in the runner account's own login session** (`charness-runner gui-agent`; its definition is the account's own file in `~/Library/LaunchAgents`,
which the admin line loads into the session when there is one and which loads by itself at every login of the account). **While the session exists EVERY
job of an always-on Mac runs its steps — dependencies and command — THERE**, as the same account with the same environment (an iOS build that was not
marked would otherwise crash in the System session without a hint); a runner kept running as a user service or by hand is in a session already and runs
everything where it always did. Without the session, jobs that do not need iOS run in the daemon as before and only `--needs ios` is refused — so an iOS
build or a Simulator test always passes `--needs ios` (the agents' instructions and `charness runners --help` say so). `charness runners exec` runs where the link does. The agent also owns the Mac's Simulator check (it boots and deletes a
Simulator when it starts and when Xcode changes) and keeps every Simulator silent (below).
- **An update installs the agent for you.** A Mac paired before the agent existed — or one whose agent definition a newer charness changed — gets it by itself
  when its runner updates: the runner (which runs as the account) writes the definition into the account's own `~/Library/LaunchAgents` and loads it into the
  account's login session, with no admin and no new paste. It looks again when the runner starts and once an hour. An agent that is already loaded is replaced
  only while the Mac has no job running, paused OR WAITING in its queue (replacing it would cut a build), and the queue is looked at again right before the old agent is
  stopped; otherwise it waits for the next look. Where the account has nobody logged in, the file is written and loads at the account's next login. If that cannot be done
  (the folder cannot be written, `launchctl` refuses), `runners` says so instead of «needs a login»: «ios: no — ios build: the login session's agent could not be loaded
  (<reason>) - log out and back in as runner, or paste a fresh admin line from /runners in an admin account's terminal» when its definition is in place (logging out and in loads
  it), and «… could not be installed (<reason>) - paste a fresh admin line …» when it is not (the admin line finds the account paired and only installs the service).
  *Measured on a real always-on Mac (macOS 26.7.1, 2026-11-05, from inside the service, with the account logged in through Fast User Switching):* the service CAN ask launchd about
  the account's own login domain (`launchctl print gui/<uid>` → exit 0, `session = Aqua`); a domain that does not exist answers «Could not find domain for user gui: <uid>» (exit 112);
  another account's domain answers «Operation not permitted». The service CAN also load an agent into that domain and take it out again: a throwaway agent (another label,
  `RunAtLoad` off, `/usr/bin/true`) was bootstrapped from the service's own context (`launchctl bootstrap gui/<uid> <plist>` → exit 0, no output; `print` → `type = LaunchAgent`;
  `bootout` → exit 0, and it was gone). *Not measured:* what the logged-out account answers — so the runner never takes launchd's «could not find the domain» for «nobody is logged
  in» without also finding none of the session's own processes (`loginwindow`, `Dock`, `Finder`) running as the account; anything else is reported as a failure with launchd's words.
  If the old agent cannot be stopped when it is replaced, the old definition is put back (the next look replaces again) and the way out is the admin line.
- **No session, no iOS — honestly.** With nobody logged in as the account, `runners` says «ios: no — ios build: needs a login of runner», `--needs ios`
  finds no runner for it, and a job that was queued before the session ended is refused with the same words. Nothing logs in by itself: after a reboot,
  log in as the account once at the Mac and switch back to your own account (Fast User Switching keeps its session); the agent starts at that login.
- **The agent stops mid-step** (the session ended, it crashed, an update restarted it): the step ends with 125 and the log says so — never a wait for an
  answer that will not come — and the step's whole process group is ended (TERM, KILL after 10 s) BEFORE the job goes on and its project lock is released,
  so a build the agent left behind never runs on beside the next job; an agent that starts ends the groups of the one before it too. A kill, a timeout or a
  vanished job script ends the step's process group the same way. What an agent finds on disk after a reboot is never trusted: a request folder written before
  the system booted is removed without signalling anything (its recorded ids may name Finder or the Dock by now), and an id is signalled otherwise only while the
  process with that pid still started when it was recorded. A `--needs ios` step with no agent beating is refused at once with the reason.
- **Replacing a loaded service waits for the jobs.** Pasting a fresh admin line over an installed one boots the loaded daemons (and the agent) out and in
  again — `launchctl bootout`, wait until `print` no longer finds them, `bootstrap` (right after a bootout it fails with error 5) — and is refused,
  before anything is touched, while the queue is running a job: let it finish or `charness runners kill <job id>` it, then paste again.
- **Removing it** needs nothing more than the daemons' commands: the agent notices that its daemons' definitions are gone, removes its own definition
  and leaves (no command an admin pastes names the account's folders — what a runner reports about itself never goes into a `sudo` line).
Android emulators (`-no-window`), Jest, Playwright and Docker work from the daemon as before. If the Simulator refuses to boot even in the session,
`runners` shows the reason of the check («the iOS Simulator check failed: …»), and while a fresh start's check runs, «the iOS Simulator is being checked».
A failed check is tried again by itself — 10 minutes later, then 20, 40, … at most every 3 hours while it keeps failing, and at once when simctl
answers again after it could not run at all (Xcode's first-launch install still waiting for an admin's password, for one) — and whenever the link
restarts (on an always-on Mac the restart asks the login session's agent, and its last answer stays shown until the new check replaces it). To
check now, run `charness-runner ios-check` on the Mac (any terminal of the runner account, ssh too: it asks the link or the login session's agent,
which does the check, and prints the answer; it may take up to about 11 minutes when a check is already running).

**Silent jobs.** A Simulator plays through the HOST's audio output, whichever account runs it — on the first real run the owner, in a call in another
account of the same Mac, heard an app's voice preview. So the runner keeps every iOS Simulator silent, by the Simulator's own volume and nothing else:
for each booted device, once its boot has finished (`bootstatus` WITHOUT `-b`, which would boot a device that a job's teardown has just shut down),
`xcrun simctl spawn <udid> notifyutil -s com.apple.springboard.volumestate 0` and `-p` the same notification — never the Mac's output, volume or mute, never
anything of the owner's account. It runs where the Simulators are: in the login session's agent on an always-on Mac, in the link itself when the link runs in a
login session (a user service, `charness-runner run`); `~/.charness-runner/logs/` has the log of either. The device's volume is back at 60 after every boot, so a
device that boots again is silenced again, one whose volume (`sim_volume` in its `audiosettings.plist`) does not read back as 0 is told again a few
times, and a failure is a line in `~/.charness-runner/logs/gui-agent.log`, never a stop of a job. **What is and is not known:** the command is a
third-party measurement (the Simlock project's spike on iOS 26.4 and 27.0, Xcode 27.0), not Apple documentation — Apple's Device Hub has the same
control only as a menu (Device > Sound) — and it takes effect 4–13 s after the command, so the first seconds after a boot are not covered. Look at it
once on the Mac: run an iOS job that speaks and listen from another account; if the preview is still heard, `cat ~/.charness-runner/logs/gui-agent.log`
says what the silencer did. **A known limit:** every login session has its own CoreSimulator service, and what a Simulator booted from the System session
(`charness runners exec`, which runs where the link does, or a job while nobody is logged in as the account) looks like to the agent's `simctl list` has not been
verified — it may not see it, and then that Simulator is not silenced. Jobs of an always-on Mac run in the login session while it exists, so theirs are.

**When Xcode pulls the runtime out from under a simulator.** Xcode 27 shuts a simulator down without warning when the runtime it runs from is remounted
(Apple's known issue 191574717, still open in the Xcode 27.3 release notes) — on a Mac that has just started, and possibly when another account of the Mac starts
Xcode. The app under test may then run on alone at full CPU (measured: 9–10 cores for an hour) while the job's tests wait out their timeouts for an app that no longer
answers. A paired Mac guards against it in four ways:
- **After the Mac starts, iOS jobs wait for the runtimes.** For 20 minutes after a start the step that boots a job's simulator first waits until the runtime that
  simulator runs on (`xcrun simctl runtime list -j`, asked every 15 s) is Ready, mounted, and has stayed on the same mount for 10 minutes of looks — a look that finds it not
  ready, or more than a minute with no look (from the end of one look to the start of the next, so a slow `simctl` never counts), starts the 10 minutes again, and a wait that began in those 20 minutes keeps asking until stable. The runtime is the
  one of the copy's own device (a device kept from job to job stays on its runtime after a newer one is installed), or the one the iOS check picks for a new device. At any
  time it waits for that runtime while it has no image Ready and mounted. It waits 20 minutes at most — then boots anyway and says so — and the wait counts against the
  job's `--timeout`. Meanwhile `runners` and `/runners` put it first in the iOS line, short enough for the 80 characters `/runners` shows: «ios (iOS jobs held up to 14 min:
  Mac restarted 6 min ago; Xcode 27.2, 6 simulators)», or the waiting step's own reason («iOS jobs held: runtime iOS-27-1 mounted 40 s ago, needs 10 min stable»). Only a
  paired Mac whose iOS check names a device type says so: its jobs are the ones that wait. It stays `ios`, not «ios: no»: such a job is held, not refused.
- **A job whose simulator is lost is stopped at once.** While the command runs, the runner looks at the job's simulator every 10 s: the runtime it booted from no longer
  mounted (two looks in a row), or an app it saw running under the device's simulator still running after that simulator is gone, with launchd as its parent (three looks in
  a row). Then it stops the job — exit **125**, «the iOS Simulator of this job (<udid>) was lost: … That is consistent with Xcode's known issue 191574717 … run it again» in its
  log, «simulator lost» in `jobs` and `status` — instead of letting every test time out; the job still shuts its device down and ends what it left running. Run it again.
  A job that shuts its own device down (a cold-start test) is not taken for a lost one: its runtime stays mounted and its app ends with the simulator. An app the runner never
  saw under its simulator is only mentioned in the log, never a reason to stop the job.
- **What a dead simulator leaves running is ended.** After the job's shutdown step, and before the device boots for the next job, every process whose program lies in
  an app folder of that device under the runner account's own device set (`~/Library/Developer/CoreSimulator/Devices/<udid>/data/Containers/Bundle/Application/…`) gets a
  TERM, and the same processes a KILL 3 s later — matched by the device's folder, never by an app's name, so another job's device and the account's own apps are never touched.
- **The wallpaper extensions are turned off (iOS 27).** Right after a device on iOS 27.x has booted, the runner runs `xcrun simctl spawn <udid> launchctl
  disable user/foreground/com.apple.PosterBoard` and `… bootout …`. Measured on a Mac (iOS 27.1, 2026-12-16): PosterBoard pre-rendered its gallery on every boot — 51
  extension processes in the first minutes, each near a full core — while the job built and launched. The calls come after the boot, so they cannot stop the burst of a
  device's first boot; what they are meant to do — stop it for the rest of that boot and keep it off for the device's next boots — is a third-party measurement (a peak of
  31 extensions down to 1 on iOS 27.0), not Apple documentation, and is still to be measured on a Mac. The Lock and Home screens, alerts and the Share sheet still work,
  but the wallpaper may draw black. A device on any other runtime — older, or a later iOS where nobody has measured it yet — is left as it is: the setting persists on the device. A failure is one line in the job's log, never a failed job.

## Advanced: a runner over plain ssh

Pairing replaces everything below for a machine that can dial your charness host. Use plain ssh when it cannot (the charness host has
no sshd or no reachable address — a Docker image, a laptop), or when you already have a machine set up this way. You set it up
yourself and list it in a file.

### What you need on the runner

- A Linux or macOS machine you can `ssh` to with a key, and **an account of its own** for charness. The runner runs your project's
  code (tests are code): give it an unprivileged account with no secrets in its home, and nothing of the main machine's environment
  is sent to it.
- `bash`, `rsync` (3.1.3 or newer: older ones compare file times in whole seconds, so an edit made within a second of the previous
  version of the same length can be missed; on macOS see «Put the tools on the runner's PATH» below) and **[Pueue](https://github.com/Nukesor/pueue) 4**
  (the job queue). Pueue is a single static binary:

  ```bash
  mkdir -p ~/.local/bin && cd ~/.local/bin
  base=https://github.com/Nukesor/pueue/releases/download/v4.0.4
  curl -fsSL -O "$base/pueue-x86_64-unknown-linux-musl" -O "$base/pueued-x86_64-unknown-linux-musl"
  mv pueue-x86_64-unknown-linux-musl pueue && mv pueued-x86_64-unknown-linux-musl pueued && chmod +x pueue pueued
  ```

  Pick the asset for your platform from the release page (`aarch64-apple-darwin` for an Apple-silicon Mac, and so on).
- Whatever the project's commands need: Node and a package manager, an Android SDK, Docker, Playwright's browsers. `charness
  runners` shows what each runner has (below).

#### Put the tools on the runner's PATH

The dependencies step and the command run in the environment of the **non-interactive ssh command** that queued them (Pueue gives a task
the environment of the client that added it, not of its daemon). Such a command does not read `~/.profile`, `~/.zprofile` or the
interactive part of `~/.bashrc`, so its `PATH` is sshd's default, and a Node from nvm, Volta or Homebrew is usually not on it: the first
run then ends with `yarn: command not found` as a failed dependencies step (125). Check what a job will see:

```bash
ssh runner@runner.example 'command -v node yarn rsync pueue'
```

- **bash** (the usual login shell of a Linux runner): on Debian and Ubuntu the bash that sshd starts reads `~/.bashrc` (`man bash`,
  «Invoked by remote shell daemon»; other builds of bash do not read it for ssh at all), but the stock file returns at its top for a
  non-interactive shell (`case $- in *i*) ;; *) return;; esac`), so a `PATH` line an installer appended at the bottom (nvm does) is
  never reached. Put the `export PATH=…` (or nvm's lines) **above** that guard.
- **zsh** (the macOS default): `~/.zshenv` is read by every zsh, ssh commands included (`export PATH=/opt/homebrew/bin:$PATH` there).
- **Any shell**: an absolute path in `install:` (`install: /home/runner/.nvm/versions/node/v22.11.0/bin/yarn install`) covers the
  dependencies step; `-e PATH=…` on the call covers the step and the command (keep the system directories in it:
  `charness runners run box1 -e PATH=/home/runner/.nvm/versions/node/v22.11.0/bin:/usr/bin:/bin yarn test`).

`rsync` is found the same way: the main machine starts it on the runner over ssh, and the runner looks it up on that `PATH`. On macOS
Homebrew's rsync (`brew install rsync`) is not on it, so the system's is used — a 2.6.9-compatible rsync (openrsync since macOS 15),
older than the 3.1.3 needed. Put `/opt/homebrew/bin` (Apple silicon; `/usr/local/bin` on Intel) on the `PATH` as above before relying on a
Mac runner.

`charness runners run` starts Pueue's daemon by itself when it does not answer. To run it as a service with limits, so a runaway test cannot
take the machine, use a systemd user unit (and `loginctl enable-linger <account>` so it survives logout):

```ini
# ~/.config/systemd/user/pueued.service
[Unit]
Description=Pueue daemon for charness runners

[Service]
ExecStart=/home/user/.local/bin/pueued
Restart=on-failure
# Optional limits (cgroup v2 with controllers delegated to user units; check with `systemctl --user show pueued -p CPUQuota`):
CPUQuota=600%
MemoryMax=24G

[Install]
WantedBy=default.target
```

#### Reach it without a prompt, once

`charness runners` never asks anything: ssh runs with `BatchMode=yes`, so a password prompt or an unknown host key is an error. Make
`ssh runner@runner.example true` work from the main machine's user by hand — key login, and the host key accepted once. It
never turns host-key checking off; it uses whatever your ssh config says.

The key must also work **without an ssh-agent and without a passphrase prompt**: agents of a tracker (Jira) start with a minimal
environment that has no `SSH_AUTH_SOCK`, so a key that is only held by an agent works for a Telegram agent and is rejected
(«permission denied») for a Jira one. Use a key file with no passphrase — `"sshOptions": ["-i", "/home/user/.ssh/runner_key"]` in
`runners.json`, or an `IdentityFile` for the host in your ssh config — and make it a key that opens only the runner's account.

### `~/.config/charness/runners.json`

One file per OS user, shared by every charness instance of that user (a Telegram one and an isolated Jira one alike):

```json
{
  "runners": [
    {
      "name": "box1",
      "ssh": "runner@runner.example",
      "workDir": "/home/user/charness-runner",
      "sshOptions": ["-i", "/home/user/.ssh/runner_key"],
      "pueue": { "bin": "/home/user/.local/bin/pueue", "config": "/home/user/.config/pueue/pueue.yml" },
      "groups": { "default": 2, "emulator": 1 }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `name` | Lowercase letters, digits and dashes; unique. Job ids start with it (`box1-k3x9ab`). |
| `ssh` | The ssh destination (`user@host` or a host alias of your ssh config). |
| `sshOptions` | Optional extra `ssh` arguments (`-i`, `-p`, `-J`, …), put before charness's own. |
| `workDir` | Where the runner keeps project copies, job logs and result files: an absolute path on the runner, or `~/…`. Created when missing. |
| `pueue` | Optional `bin` / `config` when Pueue is not on the runner's `PATH` or uses a non-default config. The daemon `pueued` is started from the folder of `bin` when it is there, else from the runner's `PATH`. |
| `groups` | Optional Pueue groups and how many jobs each runs at once (`default` always exists; its number is the runner's «jobs at once», see [Jobs beside each other](#jobs-beside-each-other)). A job joins one with `--group`; two jobs of one *project* never run at the same time whatever the groups say. |
| `minFreeGb` | Optional. The free space the runner keeps on its work disk, in GB; the default is the smaller of 60 GB and 15 % of the disk. `0` turns the free-space upkeep (and the refusal of a submit on a full disk) off; unused copies still go after `copyMaxIdleDays`. See [Queue, limits, cleanup](#queue-limits-cleanup). |
| `copyMaxIdleDays` | Optional. Days a project copy may stay unused before it is removed (default 3). |

A paired runner takes `minFreeGb` and `copyMaxIdleDays` from its entry in the hub's `paired.json` (edit it by hand; `charness runners` has no command for them). How many jobs it runs at once is the entry's
`jobsAtOnce` (1–8, 1 when absent), which `/runners` and `charness runners jobs-at-once` set; it is the parallel limit of the runner's `default` group, and a paired runner has no other group.

The file is checked strictly: an unknown key or a bad value is an error that names the field (never a value). It is read on every
call, so an edit applies at once; agents learn that runners exist when the first one is listed (see [Agents](#agents)).

## The commands

```
charness runners run <runner|any> [--needs <cap>] [--runner-wait <dur>] [--group <g>] [--timeout <dur>]
                     [--with-git] [--send <path>]… [-e NAME=VALUE]… [--bg] <command…>
charness runners exec <runner> <command…>
charness runners jobs [<runner>] [--all]
charness runners status <job id>
charness runners logs <job id> [-f] [--tail N]
charness runners wait <job id>
charness runners kill <job id>
charness runners fetch <job id>
charness runners clean [<copy name>]
charness runners [ls]
charness runners pair … | remove|pause|resume|service-removal <runner> | jobs-at-once <runner> <n> | short-name <runner> <short name>
```

**Running needs the verb `run` and a runner word, then the command — no quoting needed.** The runner word comes right after `run`: a
runner's name or its [short name](#short-names-and-job-ids) (`mac`), or `any` — the first online runner that fits (with `--needs`, one that
can do it). Options go between the runner word and the command; a command that starts with `-` goes after `--`
(`charness runners run mac -- -weird`). Positions decide, so no word is ever mistaken for a command to run: a runner word that names no
runner is refused (exit 2, the runners listed, nothing sent); options before the runner word (`run --bg mac …`) are refused with the line
corrected; and any word after `charness runners` that is no command (`list`, `ps`, `cancel`, a program's name) is refused with «did you
mean …» — never sent as a job. The words of the command are joined with spaces
and run by `bash -c` on the runner, so `charness runners run mac 'yarn build && yarn test'` works. A word that holds a space or an operator is
therefore read again on the runner: `charness runners run mac yarn e2e -t 'a b'` runs `yarn e2e -t a b`, so pass a whole script as ONE quoted
word. The one exception is a shell given a script — `bash -c`, `sh -c`, `zsh -c`, `dash -c`, `ksh -c`, also `-lc` and the like, with the shell's own
options before it (`bash -e -c`, `bash --login -c`, `bash -o pipefail -c`): there the script
(and the words after it, the shell's `$0 $1 …`) is quoted for you, so `charness runners run mac bash -c 'cd app && yarn e2e'` runs the whole
script in `app` (before this, it ran `bash -c cd app` and then `yarn e2e` in the project root). A wrapper (`nice`, `env`, `timeout`, `sudo`, `caffeinate`) or
another interpreter (`python3 -c`, `node -e`) is not guessed at — quote its whole command as one word: `charness runners run mac 'nice -n 19 bash -c "cd app && yarn e2e"'`.
When a word after the first holds a space, a quote or an operator, the command prints one line on stderr before it starts, saying that the words are read again on the runner.

- **Foreground (default)**: syncs the project, runs the dependencies step when needed, runs the command in the same subfolder of the
  runner's copy, streams its output live, and exits with the command's exit code. Interrupting it (Ctrl-C, SIGTERM, an agent tool's
  timeout) or losing the connection kills the whole remote job.
- **`--bg`** (after the runner word): prints the job id at once and returns; the job runs on (an e2e run can take two hours). `wait <job id>` blocks until it
  ends, prints the last 50 log lines, brings the result files back and exits with the job's code — Claude can run it in the
  background and is told when it ends. `jobs` lists this project's jobs (`jobs <runner>`: on that runner only; `--all`: every project of this user),
  `status` shows one, `logs` its output (`-f` follows it), `kill` stops it, `fetch` brings its result files back again. Outside a git project `jobs`
  says that `jobs --all` lists them all.
- **`exec <runner>`**: a one-off command in that runner's copy as the last job left it, without syncing (`ls build/`, `adb logcat -d`). It needs
  the runner named — `any` is refused, naming the runner of this project's last job when this machine knows it (with several runners the first
  one may hold no copy, or an old one). Not for editing. Killed like a foreground job. Its exit code is the command's own, also 255 — only a connection that dropped before the
  runner reported the code ends with 125.
- **`clean [<copy name>]`**: removes a project's copy from every runner and prints what each freed — the copy of the project you run it in, or the one named (the name a runner's disk message gives, `myapp-0a1b2c3d4e`).
  **A copy belongs to a project folder, not to a task:** every task run from one folder uses the same copy on a runner, so run `clean` when the LAST open task of that folder is closed — and before the folder or worktree is removed, since the
  name is lost with it — so that its tens of GB of build output do not wait for the 3-day prune. Refused — exit 125, the copy untouched — while a job of it runs or waits in the queue, an `exec` runs in it, a job is being submitted, or a job
  ended less than an hour ago whose results nobody has fetched (`wait`, `fetch` and a foreground run leave the mark that they have; `fetch <id>` does it too if the owner is gone); the line names the job. The logs and result files of that
  copy's jobs go with it, so `fetch` what you need first. A removal that ran past its time (a very big copy) or was cut off is finished by the next `clean` of the same name. A runner that cannot be reached — offline, its Mac's lid shut, or
  a connection lost while it removed — is said so and does not fail the command: its copy stays (or is finished by the runner as far as it can) until you clean again; a copy that is not there is «nothing to clean».
- **`charness runners`** (or `ls`): ONE view of every runner, hand-made and paired, all probed at once (at most 20 s; a runner that does not answer in time is shown with its last snapshot: **busy** when it is THERE, **offline**
  when nothing says it is — see below). A runner is headed by its name and, when it differs, its short name (`studio-mac (mac)`); a paired one adds when it was paired,
  the trouble of its link (an address that changed, links that fight) and — never probed — what it reported at pairing and its jobs at once; a paired runner that
  cannot be used (its name is also in `runners.json`, or this machine cannot reach it) is still listed, `name — not used: <why>`; then come the pairing codes still open. A short
  name that clashes with another runner's name (a later hand edit of `runners.json`) is set aside — that runner goes by its full name — with a `warning:` line:

  ```
  studio-mac (mac) — online · macOS 15.1 (Darwin 24.1, arm64)
    …
    paired 2026-11-01 14:05
  box1 — online · Ubuntu 24.04 (Linux 6.8, x86_64)
    CPU AMD Ryzen 7 9700X 8-Core Processor, 8 cores / 16 threads, load 2.1 · RAM 63 GB, 41 GB free · disk 180 GB free (work dir) · 3 project copies, 24 GB
    jobs: 1 running, 2 queued, 2 projects · groups: default 2, emulator 1
    can: android (KVM, emulator) · docker · playwright (chromium) · ios: no (Linux)
  ci2 — offline (ssh: connection timed out) · last seen 2026-10-30 14:02 UTC — as it was then: Ubuntu 22.04 (Linux 6.5, x86_64)
    …

  Pairing code open until 2026-12-06 15:10 (hub.example:22)
  ```

  No runner at all: `No runners yet. `charness runners pair --host <address>` makes a pairing line; a machine reached by plain ssh goes into ~/.config/charness/runners.json`.

  A paired runner (it has only the `default` group) reads `jobs at once: N` where this example reads `groups: …`. An offline runner shows its last snapshot.
  **A runner that is busy is not offline:** a paired runner whose link is up (the host's ssh keepalive was answered within the last minute), or any runner whose ssh answered the check of its script, that does not finish its probe in
  20 s reads `studio-mac (mac) — online, busy · no answer within 20 s (its probe did not finish); it is linked, so it is not offline · details as last probed 2026-11-09 07:00 UTC: …`, with the details of the last probe (marked as old),
  and the bot's `/runners` says «online, busy — did not answer the probe in time». It is picked as that snapshot allows (Pueue there, not paused, the capability for `--needs`) and never waited for, so a job in flight — or a Mac
  whose iOS Simulators are booting at load 129 — never makes the next submit wait for, or refuse, a machine that is merely busy; one never probed is not picked (nothing to judge it by) but is still not called offline.
  Jobs already running are reached by their own id and were never cut by an offline reading. A busy runner's script was not looked for (the check was cut off, or the upload of a new version was), so the command looks for it —
  and puts it there — before it stages the job; if the runner does not answer that either (a Mac that fell asleep with its link still up) it counts as offline from then on: a `--needs` job waits for it, any other fails at once saying so. A hand-made runner that does not answer ssh at all, a link that is down and a connection that drops stay **offline**.
  The probe itself no longer waits for what it has no need to: the scheduling safety net it used to run first (it waits up to 30 s for a project's scheduling mutex and asks Pueue with no limit of its own, and was measured at
  25.8 s against 0.4 s when a job was being queued behind a slow Pueue) runs detached, one at a time (`settle-queue`), so the answer is a handful of file reads and questions each bounded at 4 s. `--needs android|ios|docker|playwright` picks the first runner (in file order) that
  answers and has that capability (`run any --needs …`); a named runner that cannot do it is refused. None fits → exit 125 with this view and why.

- **Paired runners** ([attached](#pair-a-runner) with `/runners` or `charness runners pair`, no `runners.json` entry) are listed after the hand-made ones. A paused
  runner is never picked (`charness runners pause <runner>` / `resume <runner>`, or `charness-runner pause` on the machine itself). With `run any --needs`, an
  offline paired runner that had the capability when it was last seen is **waited for**: the command says `waiting for a runner with android (mac
  offline since …)` once, looks again every 10 s and gives up after `--runner-wait` (`15m` by default, `0` = fail at once) with exit 125. A
  capability no runner has, and a hand-made runner that is offline, are not waited for.

`--timeout` (default 3 h, at most 7 days; `90m`, `3h`, `1h30m`, `600` seconds) applies to both modes and counts from the moment the job is
queued on the runner: a job that runs past it is killed and the exit code is 124, and a `--bg` job that waited its whole limit behind a busy
group is over the moment it starts (124) without running its command. `-e NAME=VALUE` passes one environment variable explicitly; **no** variable of the main machine reaches the
runner otherwise.

### Short names and job ids

Every runner has a **short name** — what its job ids start with, and a second word that names it anywhere a runner is named (`run`, `exec`,
`jobs`, `pause`, …): letters and digits, a letter first, at most 12; `any` is reserved. A paired runner gets one when it pairs — from its OS:
`mac`, `linux`, `win`, else the first part of its name — with `2`, `3`… when taken, or when it still begins the ids of another runner's jobs this
machine keeps records of (see below); a runner paired before short names gets its default the first time `charness runners` runs. A hand-made runner's short name is its name unless set. `charness runners short-name <runner> <short name>`
sets one (a bad, taken or reserved one is refused, and so is a word that still begins the ids of another runner's jobs this machine keeps records of:
a job of the new owner could get one of their ids — it is free once those records expire, three days after each job's time limit). They are kept in
`~/.config/charness/runners/short-names.json`; a file there that does not read is never replaced — the runners go by their full names, every
`charness runners` command says so (the machine view in a `warning:` line, the others once on stderr), and you fix or remove it. A runner removed from either
side (`remove` here, `charness-runner unpair` there) frees its short name for runner NAMES at once; as a short name it stays held while this machine keeps
records of the removed runner's jobs — also from a new machine paired under the removed one's name (a replacement of the same model): a record from before
a runner's pairing is never its own. The pairing is answered by a process sshd starts, with an environment of its own: it finds those records where the
job commands last noted their cache folder (`cache-dir` in `~/.config/charness/runners/`, written when a job goes to a paired runner), else by its own
`XDG_CACHE_HOME`. The machine verbs (`remove`, `pause`, …) take a paired runner's id too.

A **job id** is the short name and a number: `mac-223`. The RUNNER numbers its jobs (one counter per work folder, from 1), so every charness
host that shares a runner gets distinct numbers and two submits at the same moment never collide. A job submitted before a short-name change
keeps its id and is still found from the machine that submitted it; ids of the older form (`box1-ab2cde`) still answer `status`, `logs`,
`wait`, `kill` and `fetch`.

### The old form: `charness remote-run`

`charness remote-run …` is the old form of these commands and still works for now, with its old grammar (`charness remote-run [--runner <name>]
[options] <command…>`, `remote-run ls`, `remote-run runners`, …): every call prints one line on stderr naming the same call in the new form
(`remote-run: [deprecated] … the same call now: charness runners run any --bg yarn test`; stdout is untouched, so `--bg` still prints only the
id). It refuses — exit 2, nothing sent — what it was almost surely not meant to run: a first word that looks like a command (`jobs`, `list`,
`cancel`, …) whose first argument is a job id (`cancel mac-223`, `log mac-223 --tail 50`) or that has nothing after it but options and the values of this CLI's own options (`jobs --runner mac`); `run` as the first word; and a command that starts with `any` or a runner's name.
`--` before the command sends it anyway: `charness remote-run -- jobs` runs a program called `jobs`. Each refusal names both ways out as ready lines, quoted,
that keep the call's options (the escape keeps its `--runner` too; in the new-form line the runner word wins): `charness remote-run --runner studio -e A=1 box1 yarn test` is refused with the new-form line
`charness runners run box1 -e A=1 yarn test` and the escape `charness remote-run --runner studio -e A=1 -- box1 yarn test`.

### Exit codes

The command's own code passes through. `charness runners` itself uses **125** when it failed (no runner, ssh, the file sync, the
dependencies step, the job's iOS Simulator lost under it — the message says which), **124** for a timeout, **130 / 143 / 129** when it was interrupted locally (SIGINT /
SIGTERM / SIGHUP), **141** when its stdout was closed — `charness runners run … | head` — and it stopped the job it owned (the line on
stderr says so; to read only a part of a long output, start the job with `--bg` and use `logs <job id> --tail <lines>`), **137** when the
job was killed (`kill`, a lost lease), **2** for a command line it cannot read (`runners:` heads that line). The job machinery's own lines go to stderr prefixed `remote-run:`; the
job's output goes to stdout.

## Files there, and back

The project is the git working tree the command runs in (anything else is refused with a message).

- **Sent**: tracked and untracked files that `.gitignore` does not name, submodules included, deletions mirrored. Files the runner
  keeps for itself (`node_modules`, `build`, `Pods`, caches — everything ignored) are never touched. `.git` is not sent unless
  `--with-git`, and a copy that got one for a run does not keep it for the next plain run.
- **Never sent** unless `.remote-run` opts them in with `send:` (for every call) or the call does with `--send <path>` (for that call
  alone, repeatable, the same patterns relative to the project root — also for a file git ignores): secret-looking files — `.env`,
  `.env.*` (except `.env.example`, `.env.sample`, `.env.template`), `*.pem`, `*.p12`, `*.key`, `.npmrc`. `charness runners run` says which ones it
  held back — **once**: the line comes again only when the list changes (a file added, removed or opted in), not before every run; a file
  sent by `--send` is named on every call that sends it, and a `--send` pattern that matches nothing is said too. A file name with a
  newline is refused (named); drop it with `exclude:`.
- **Dependencies**: the install step runs on the runner only when its key changed since the last successful install in that copy (or
  the last one failed). By lockfile: `yarn.lock` → `yarn install --immutable`, `pnpm-lock.yaml` → `pnpm install --frozen-lockfile`,
  `package-lock.json` → `npm ci`; no lockfile, no step. The key is the lockfile, every `package.json`, `.yarnrc.yml` and `patches/`.
  **A new copy does not install from scratch when a sibling is there.** A project copy belongs to a project folder, so each checkout or worktree of a repository is a copy of its own — and a React Native monorepo's `node_modules` and `Pods`
  are ~13 GB. The first job of a new copy takes them from another copy of the **same repository** — told by its first commit, so a checkout or worktree in a folder of any other name counts, and another project (or another user) whose folder happens
  to share a name does not — whose install finished: the one with the same key first, then the most recently used. They are **clones**: on a Mac copy-on-write (they take no disk until a file changes, and a change in one copy never
  shows in the other), on Linux a reflink — and **only where the disk has them** (btrfs, XFS with reflinks; not ext4): where it cannot clone, nothing is seeded, because a plain copy would cost more disk than the install when the project links its
  packages into a store. Carried: every top-level `node_modules` (the root's and each workspace's) and, for an app that has `ios/Pods`, the whole `ios` folder when the new copy has none of its own (an Expo prebuild app keeps `ios` out of git:
  its native project, its prebuild marker and its Pods come along) or just its `Pods` when it has — with `ios/build/generated`, where `pod install` writes the codegen pods' sources, either way; never Xcode's derived data in `ios/build`, `android/build`, `.cxx` or `.gradle`. With the same key the install step is skipped (the log says `seeded from the copy … the
  dependencies step is skipped`); with another key it still runs, on top of what was carried, and only changes the difference. A sibling a job holds (its install or a build may be running) or an `exec` runs in is passed over, never waited for,
  and a seed that fails for any reason is removed and the install runs as before — it never fails the job. Only the first job of a copy is seeded. A repository with no commit yet is never seeded. The sizes `runners` shows count a clone at full
  size (`du` cannot see that blocks are shared): only the free space on the disk shows what was really saved.
- **Back**: the paths `pull:` lists. After a job, only the matching files the job **created or changed** come back — an untouched
  snapshot never overwrites your edit, and a previous job's leftovers never return. They land at the same paths in the project, so
  updated snapshots show in `git diff`. A foreground run fetches at its end (also on failure); `--bg` jobs by `wait` / `fetch`. The
  files come back into the project the job was submitted from — remembered on the main machine — and nowhere else, and only regular
  files that a `pull:` pattern names; a symlink or a path outside the project is refused. Whatever the patterns say, nothing inside a
  `.git`, nothing inside a folder git takes hooks from (the one `core.hooksPath` names when it is inside the project — husky's
  `.husky/_` brings its parent `.husky` with it — and the conventional `.husky` and `.githooks`), and not the project's own
  `.remote-run` is ever copied in: a hook or a config planted there would run code on the main machine at the next commit. That is
  all `charness runners` can recognise. A pattern is trust in the runner for what it names, and other things also run at commit or install time
  (a `lint-staged` or `lefthook` config, `package.json` scripts), so keep patterns narrow (`test-results`, not `**`).

### `.remote-run`

Optional, in the project root: `key: value` lines, `#` starts a comment, an unknown key or a bad value is an error naming the line.

```
pull: e2e/artifacts test-results **/__snapshots__
install: yarn install --immutable          # replaces the detected command; "install: none" turns the step off
install-key: yarn.lock package.json patches .yarnrc.yml
exclude: fixtures/huge                     # more paths that are never sent
send: .env.test                            # opt a held-back secret-looking file in
clean-after-success: ios/build/Intermediates.noindex   # removed from the runner's copy after a job that SUCCEEDED
```

A failed dependencies step ends with the **first** error lines of its output (up to 8) and, when the tool names a `build.log` («logs can
be found here: …/build.log» — yarn), the first error lines of that file: a tool's own last lines are its summary («couldn't be built
successfully»), and the cause — a missing Python module, a compiler — is far above them, out of reach of `wait`'s last 50 lines. When
the tool has already removed the build log, the line says so and names the way to get the build output into the job's log:
`-e YARN_ENABLE_INLINE_BUILDS=1` on the call. The step's whole output is in `logs <id>`.

Patterns are relative to the project root. `*` is any run of characters inside one path segment, `?` one character, `**` a whole
segment of any depth; a pattern naming a folder brings everything below it. `snapshots` is the folder at the root only —
`**/snapshots` any folder of that name.

**`clean-after-success:` — give the disk back after a job that worked.** A build leaves tens of GB of intermediates in the runner's copy (on a Mac, Xcode's `Intermediates.noindex` under `ios/build`), which the next
build makes again anyway. This key names what the runner removes from its copy when a job **ends with exit 0** — not after a failure, a time limit or a `kill`, when the copy is what you look at to find out why. It is
**off unless the project asks**, and takes patterns like `pull:` (`projects/*/ios/build/**/Intermediates.noindex` for every app of a monorepo). The rules: the paths stay inside the copy (`..`, absolute and `~`
paths are refused, and so is a pattern made of wildcards alone — it would name the whole project); a folder goes with everything in it, a symlink goes as the link and what it points at is never touched; `.git` is
never entered; read-only folders (CocoaPods leaves them) are removed like the prune does; the files the job's `pull:` names are collected first, so a path in both lists still comes back; it happens before the next
job of the project may start. The job's result is recorded **before** the removal starts, so a `kill`, a lost connection or a `wait` meets a job that has ended with its exit 0 — the removal (minutes, for tens of GB)
finishes behind it, **with the project's lock held**: the next job of the project, and `clean`, wait for it (`clean` says the lock is held). A foreground run shows one line saying the removal is under way, and ends with the
result; **how many paths went (`removed 0 paths` when none did) and which were kept or would not go are in the job's log on the runner** (`charness runners logs <job id>`), not in the run's output. **`.git`, `node_modules`
and `Pods` are never entered:** a pattern with such a folder in its path is refused, and the walk skips them — the dependencies step runs again only when the lockfile changes, not when its folder is gone, so a pattern like
`**/build` would otherwise empty the `build` folders of every installed package for good. For the same reason **a folder a pattern names that holds a `node_modules` or a `Pods` anywhere below it is kept whole**, with a
`kept <path>` line in the job's log: `ios` is kept for its `ios/Pods`, and `packages/*` keeps every package that has its own `node_modules`. The other patterns still apply inside a kept folder: with `ios` and
`ios/build/Intermediates.noindex` the intermediates go and the rest of `ios` stays. Name the build folder, not its parent. (A build folder that happens to hold a folder called exactly `node_modules` or `Pods` is kept the same
way.) A `.git` below a named folder does not keep it: the copy holds none there but what a build tool checked out (Xcode's Swift packages in a derived-data folder), which the next build fetches again — `ios/build` goes whole.
Nothing of this is shared between projects: there is no shared DerivedData, and a path outside the project is never touched.

## Queue, limits, cleanup

Two runs of one project queue on the runner: each runs against the tree **as it was when it was submitted**, one after the other. A run that waits for an earlier run of its project
**takes no slot** of its Pueue group while it waits (it is held out of the queue and shows as `queued`), so a job of another project that could run is not kept back behind it; it is let into the queue when the run before
it ends, oldest first, one at a time. A foreground run that waits this way keeps waiting, bounded by its `--timeout`. Other projects run in parallel up to the group limit
([Jobs beside each other](#jobs-beside-each-other)). A job whose Pueue task has been lost (the queue was reset when the runner was removed or unpaired) is ended as killed (137) the next time anything looks — a `probe` or `prepare` of the runner (so `runners` / `/runners` stop counting it), a `wait`, `follow`, `result` or `kill` of it, or a new job of its project — and does not hold its project. Pueue hands a number it has freed out again (from 0 after a reset), so a `kill` acts on a task number only after the task under it is shown to carry the job's own label; when Pueue does not answer the kill fails («Pueue did not answer») and nothing is touched; a foreground run that was interrupted says so, and the runner's lease watcher then tries again every few seconds until Pueue answers (the queued job is removed, it never starts).
Job records, logs and result files on the runner are removed after 3 days.

**A copy nobody has used for a day loses its Xcode derived data.** An iOS build leaves ~8.5 GB per app in the runner's copy (`ios/build`, the derived data a `-derivedDataPath ios/build` or `expo run:ios` writes; also an `ios/DerivedData`), which is the biggest
single item of a copy and cannot be shared between copies. So a copy that has not been used for 24 hours (its last submit, `exec` or end of a job) loses that — and only that: not `ios/build/generated` (where `pod install` writes the sources of the codegen pods; a build with its
`pod install` skipped needs them), never sources, a `node_modules` or `Pods`, an entry that holds a file `charness runners run` sent, nor a copy that is in use. The next iOS job of that copy builds from scratch instead of incrementally (its log says so), the price of the disk. It is done by the same sweep that clears the copies' `TMPDIR`s: after a submit (of any project) at most every
6 hours, and on a short disk before a copy is removed. Use `clean-after-success:` for build output that should go after every successful job instead.

**The runner's disk keeps itself free.** A project copy is a whole checkout with its build output (an iOS build alone is tens of GB), so copies of finished
tasks pile up. On every submit (and, when the disk is short, when `runners` / `/runners` look at it) the runner removes a project copy that was not used for 3 days (`copyMaxIdleDays`), and while the
disk of its work dir has less free space than it keeps (the smaller of 60 GB and 15 % of the disk; `minFreeGb`) it removes the least recently used copies one by
one until it has. When a submit creates a new copy and the disk is short, the copy it would be seeded from is removed last, not first. Never removed: a copy whose project lock is held by a live job, a copy an `exec` is running in, a copy with a queued, running or just-submitted job (a first
upload of a big project counts as long as files keep arriving), a copy whose job ended within the last hour (its result files are about to be fetched), and the copy of the job being
submitted. A copy's «last use» is its last activity: a submit, an `exec` (start and end) or the end of one of its jobs. Each removal is one line of the submit's output (`runner mac: removed the project copy app-1a2b3c (freed 41 GB, the disk was short of free space)`); the result
files of a finished job go with its copy. If the disk is still short after that, the submit fails at once (exit 125) instead of a build failing half-way with «No space left on
device»: `runner mac: only 8 GB free on the work disk, the runner needs 60 GB; biggest project copies: app-1a2b3c 41 GB, …; free space with `charness runners clean <copy name>` …`.
`runners` (and the bot's `/runners`) shows the free space, a **LOW** mark under the target, and how many project copies the runner keeps and what they take (sizes are measured in the
background — by a view of the runners, and by a submit only when the disk is short, since a refusal names the biggest copies; the probe a run makes first starts none — and a copy again only after it was used and its job has ended,
so a figure can lag: `~` / «so far» while some are not measured yet; «clones counted in full» when a copy was seeded from another — `du` cannot see the disk blocks they share, so the total is more than the disk holds, and a clone's removal gives back less than its size; a copy in use that has no figure at all is measured once anyway, so that a refusal can name it).

If a submit has to remove copies first it can take minutes: when the runner's last probe found its disk short, the submit says so before it starts, and a preparation that runs past 15 minutes
says to submit again (the runner carries on with the removal as far as it can, and the next submit continues where it stopped). Prunes do not pile up: a submit whose disk is short waits for the one
already at work (up to 10 minutes, then it goes on), one whose disk is fine does not wait at all, and the prune that `runners` starts in the background leaves the work to the one at it. Only a view of the
runners — `runners` and the bot's `/runners` — starts that background prune: the probe a `run` or an `exec` makes first never does, so the project about to be used (typically the least recently used copy)
is not taken before the job's own submit, which keeps its copy, arrives.

**Simulators on a Mac.** Xcode leaves behind the simulators whose runtime is gone (an updated Xcode, a removed runtime): each is small, but their apps' data runs to GB. On a Mac **whose iOS works** (`ios: yes` — not
while the account has no login session, nor after a failed Simulator check) **and whose runner is not an always-on service** a view of the runners (`runners`, the bot's `/runners`) runs `xcrun simctl delete unavailable` on the runner, **at most once in 24 hours**, in the
background and bounded to 120 s, so a run or an `exec` never waits for it. It asks first for the runtimes the session sees (`simctl list runtimes available`) and **refuses when it sees none** — a CoreSimulator that sees no
runtime calls every device «unavailable» and the call would delete them all; the refusal and what simctl said are in `simctl-cleanup.log` in the runner's work dir. That is **all** the runner ever deletes among the simulators:
no erase of a simulator, no device of a runtime that is installed, no runtime. The simulators of **older runtimes** (an `iOS 26.4` while `iOS 26.5` is installed — same platform and major) are only **listed**, with their
device count, under the runner in `runners` and `/runners`; they are the operator's to remove (Xcode ▸ Settings ▸ Platforms). The cleanup runs in the session the probe runs in. On an always-on Mac that is the service's own session, while every iOS job step goes through the login session's agent, and every
login session has its own CoreSimulator service (see «A known limit» above) — whether the service's `simctl` sees the same devices and runtimes has not been verified. So **on an always-on Mac the cleanup does not run at all**
(the older-runtime list is still shown); it runs on a Mac whose runner is the user's own service or started by hand, where the probe runs in the login session — and even there it refuses where no runtime is visible.

**A Mac's disk may not give the space back.** On APFS, `df` leaves out *purgeable* space, and with Time Machine local snapshots a removed project copy frees nothing until the snapshots are thinned
(`tmutil listlocalsnapshots /` lists them, `tmutil thinlocalsnapshots /` thins them; or turn Time Machine's local snapshots off on that Mac). When two removals in a row give next to nothing back from copies
measured much bigger (a small or never-measured copy between them is not counted), the runner stops removing further copies (it would empty itself for nothing), says so, and the refusal names this cause — and the other one it can have anywhere: a job writing to the same
disk meanwhile eats the space a removal frees.

`kill` sends SIGTERM to the job's whole process group and SIGKILL after 10 s. A process that leaves the group on purpose (`setsid`,
as a Gradle daemon or the adb server do) survives by design — it is the runner's long-lived helper, not the job's.

## Jobs beside each other

A runner runs **one job at a time** until its operator says otherwise. For a paired runner that is **Jobs at once** in [`/runners`](commands.md#runners) (a button under each machine: 1 2 3 4 6 8, with a suggestion made from the cores and memory the machine reports — a
Mac with 10 cores and 32 GB: 2; an iOS end-to-end job peaks at about 12 GB and four cores), a row on the pairing message (1–4, for a machine that is not paired yet), `charness runners jobs-at-once <runner> <n>` and
`charness runners pair … --jobs-at-once <n>`; for a hand-made runner it is `groups.default` of its `runners.json` entry. The number is told to the machine at once when it is online (else at its next job) and applies to jobs that START: **a lower number
never stops a job that runs** — it only keeps the next ones waiting until fewer than the new number run. `runners` / `/runners` show it (`jobs at once: 2`, «2 at once»).

Two jobs of ONE project never run together (they share one copy). Jobs of different projects do, and what they would otherwise share without knowing is given out **per project copy**, once, and kept for as long as the copy lives (an app built for a port stays installed):

| What a step of the job gets | Meaning |
|---|---|
| `REMOTE_RUN_PORT_BASE` | The first of the 100 ports the job owns (`base` … `base + 99`; between 20000 and 29999). Bind a Metro, a Detox server or a stub from there — never a fixed 8081 or 8080: another job may hold it. |
| `TMPDIR` | A folder of this copy alone, `<work dir>/t/<n>` (short on purpose: a unix socket path is capped at 104 bytes on a Mac). Metro's and Jest's caches land here, so one project's `expo start -c` does not wipe another's. Removed with the copy, and swept while it lives: files not modified for 3 days go while no job of the copy runs, read-only folders of a killed `pod install` included (a detached sweep that `prepare` starts every 6 hours at most; a prune on a short disk does it before it removes a copy, at most every 30 minutes), and the copy's size in `runners` includes it. A job's own `-e TMPDIR=…` wins; `REMOTE_RUN_*` can not be overridden. |
| `REMOTE_RUN_IOS_SIMULATOR_UDID` | Only for `--needs ios` on a paired Mac whose iOS check passed: the copy's own Simulator device `charness-<project>`, **booted** before the command (made of the device type and runtime the check booted, kept from job to job so the app installed on it is reused — only while simctl still lists it under that very name: a record that names another copy's device is dropped and that device left alone — shut down when the job ends, also after a kill or a timeout, and never erased). Use it as the target (Detox: `device: { id }`). Unset, with a line in the job's log saying why, when the runner could not make one: the job then runs on the simulators that are there. |

All three reach the dependencies step and the command, in the daemon and, on an always-on Mac, through the login session's agent. **`exec` gets none of them**: it takes no lock and may run beside a job of its own copy. The numbers are at most 100 copies per runner; a copy that gets none (all taken, or the lock of the numbers not had in 30 s) runs
without a port block and a `TMPDIR` of its own, and its log says so (it still gets `REMOTE_RUN_IOS_SIMULATOR_UDID`: the device does not depend on the number; a `TMPDIR` that cannot be made - a full disk - costs only the `TMPDIR`, the port block stays). A removed copy gives its number back at once and takes its `TMPDIR` with it; the device it had is deleted by the next iOS job (only a device named `charness-…`, never one the operator made).

**The `xcrun` guard.** `~/.charness-runner/bin/xcrun`, first on every job's `PATH` on a paired Mac, turns `xcrun simctl [--set <path>] shutdown | erase | delete all` — and any `simctl <command> booted …` (`install`, `launch`, `openurl`, `io`, … : `booted` names whichever device is up, with two jobs up maybe the other job's) — into the same command on the job's own device (a line on stderr says so), or — when the job has no device — for `shutdown | erase | delete` into nothing (exit 0, the same line; another `<command> booted` is left as it is);
`delete unavailable`, `boot <udid>`, `list` (`list devices booted` included) and every other `xcrun` command go to `/usr/bin/xcrun` unchanged. Test tools and agents habitually clear the field with `shutdown all`, which would stop the simulators of every other job. Name the device by `$REMOTE_RUN_IOS_SIMULATOR_UDID`, never `booted`. **It is a guard against that habit, not a wall**, and it does not cover:
`/usr/bin/xcrun …` by its full path, `killall Simulator`, `killall com.apple.CoreSimulator.CoreSimulatorService` (every simulator of the account goes), `xcrun --sdk … simctl …` (options before `simctl`), or anything that talks to CoreSimulator directly. A hand-made runner has no guard and no device of its own.

**Kill only what you started, by its pid.** A job's cleanup, a test's `afterAll` and an agent's `pkill -f node` or `lsof -ti tcp:8081 | xargs kill` reach other projects' jobs the same way `shutdown all` does. Record the pid of the Metro or the emulator you started and stop that;
never stop by name, and never by a port that is not in your block.

Not isolated by the runner: an Android emulator (one AVD and one adb server per runner — keep a runner that runs emulator jobs at 1) and Docker containers and the ports they publish (name them uniquely and publish from your block).
The CocoaPods cache of a Mac is shared and unlocked: two `pod install`s that fetch the same new pod at once can clash (the second fails loudly; submit it again).

## Agents

While `runners.json` lists at least one runner or one is paired, the bot MCP's instructions (Telegram topics and tracker conversations alike) carry
one bullet: what the runners are for, `charness runners` first, `charness runners run <runner|any> …`, `--bg` plus `wait` in the background for anything longer than the tool
timeout, one sentence on jobs side by side (the two variables of a job's ports and its own simulator, never `simctl shutdown all`: [Jobs beside each other](#jobs-beside-each-other)), and `clean` for the runner copy of a folder whose last task is closed (never the copies of others) — with one line under it per runner: its short name, its OS and what it could do when it was last probed (`mac — macOS 15.1, android,
playwright`; `(paused)` after the name of a runner that is held back; a runner nobody has probed yet shows only its name and, if paired,
the OS it reported). Claude Code cuts a server's instructions at 4,096 characters, so the list gets the room that is left after the rest of the
text — every runner when it fits (with the sentence on jobs side by side, two typical lines do), else the first ones and «… and N more» (the bullet itself always stays; `charness runners` is the full list). The lines are a snapshot taken at connect — `charness runners` has the live state. Nobody without a runner
sees any change. A running agent reads the instructions at connect, so it sees the bullet and the list after its next session start or
idle cycle.

A **Jira** agent runs with a minimal environment: it reaches `charness` through the bot's `PATH`. If the bot's `PATH` lacks it (or
the instance's env file sets `PATH`), map it in `jira.json` `agentBinaries` (see [Jira setup](../SETUP.md#jira-setup)) — for example
`"charness": "/home/user/.nvm/versions/node/v22/bin/charness"`. Its environment also lacks `SSH_AUTH_SOCK` (see
[above](#reach-it-without-a-prompt-once)). `XDG_CACHE_HOME` is passed on (a path, no secret — also when the instance's env file sets it, since the bot follows that value), so a
Jira agent uses the same local cache as the bot and the other agents — ssh control sockets, the last probe of each runner, and the record
of which project each job came from — and the runner lines above see the probes it took.

## Troubleshooting

- `charness runners` says **offline (ssh: …)**: run the ssh command by hand. «the host key is not trusted yet — connect once by hand» means
  exactly that; «the key was rejected» is the account's `authorized_keys`.
- A paired runner says **offline (the runner is not connected)**: on that machine, `charness-runner status` shows the link state and the last
  error. Nothing holds the link until you run `charness-runner run` or `service install`; after a reboot a terminal `run` is gone, a service
  is not. «removed by …» means the charness host removed it (`/runners`): pair again with a new line.
- A job stays **queued** with free slots: it waits for an earlier job of its project (it takes no slot while it waits, [above](#queue-limits-cleanup)) — `jobs` shows both. If the earlier job is gone for good the next `prepare`, `probe`, `wait` or `kill` lets it in; a job whose Pueue task was lost is ended as killed.
- **Pueue: MISSING** on a hand-made runner: install it as above or set `pueue.bin` (a paired runner installs its own). **Pueue: present, no answer in time** is not that: Pueue is installed, its version call was cut off by the probe's 4 s limit (a busy machine), and the runner is used as usual. A Pueue that fails at once is MISSING.
- A job «lost the connection» message: the runner stops the job by itself when its heartbeat lease (45 s) runs out; `jobs` shows it.
- Where the files live: the runner's `workDir` (`~/.charness-runner/work/` on a paired one); the main machine keeps ssh control sockets and
  the last probe of each runner in `~/.cache/charness/remote-run/`; the pairing registry is `~/.config/charness/runners/`.
