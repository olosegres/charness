# Setup

How to install, configure and run Charness. The common part comes first — where to run it, install, the
environment, several instances on one host, updating; then follow the surface you use:
[Telegram](#telegram-setup) or [Jira](#jira-setup). The whole bot can also run in a container instead of through
npm — see [Alternatives](#alternatives) at the end. What Charness does is in the [README](README.md).

## Common setup

### Where to run the bot server

The bot runs anywhere the agent CLIs run:

- **Your own working machine** — the simplest start: launch `charness`
  from your projects parent folder and your laptop/desktop becomes the
  backend. The catch: agents are only reachable while the machine is on and
  awake. On Windows that machine runs Charness inside
  WSL2 — see [Windows (WSL2)](#windows-wsl2).
- **A remote server (cloud VPS/VDS or bare metal)** — the more convenient
  setup: organize your working environment there once (git + your repos,
  Claude Code / OpenCode, `charness`) and you get an always-on dev box you
  drive from any device through Telegram — phone, tablet, voice. When picking
  one, a bare-metal server without virtualization beats a virtualized VPS/VDS:
  its NVMe drives are usually much faster, which matters once you also build
  and run a dev server there, not just the agents. Classic terminal access to
  the very same Claude sessions stays available over SSH — run plain `claude`
  in the project folder: it reads the same `~/.claude/projects/<cwd-slug>/`
  session store the bot uses, so a session started in a Telegram thread can
  be picked up in the terminal and vice versa.

### Install the CLI

```bash
npm install -g charness      # needs Node ≥ 22.12
```

This registers the `charness` command; the former `telegramcode` command (and
`telegramCode`) still works as an alias. Coming from the old `telegramcode` npm
package (2.x)? Run `npm uninstall -g telegramcode` first: both install the same
commands. The config, `DATA_DIR` and sessions carry over as they are: a
`~/.config/telegramcode/.env` is still read while `~/.config/charness/.env` does
not exist, and a `~/.telegramCode` data dir is still used while `~/.charness` does
not exist. At a cold start the bot renames those two dirs itself (leaving a symlink
at the old path) and says so; every old name still in use prints one deprecation
line. What it does, its limits and the steps by hand:
[MIGRATION_RENAME_TO_CHARNESS.md](MIGRATION_RENAME_TO_CHARNESS.md).

### Windows (WSL2)

**On Windows run Charness inside WSL2** — a real Linux, where everything works. **Native Windows** (`npm install -g charness`
in PowerShell) stays allowed but is limited: Claude and `/terminal` need tmux, a self-update cannot restart the bot in place
(no `process.execve`; the bot only says that a new version is out), hot mode refuses to start and the local speech engine's
installer is POSIX-only. A native Windows bot says so itself: on the console at start, once in General per cold start, and in
`/doctor`.

#### Install WSL and Charness

1. In an **administrator** PowerShell: `wsl --install`, then restart Windows. It needs Windows 10 2004+ or Windows 11 and
   installs Ubuntu; its first launch asks for a Linux user name and password. `wsl --list --verbose` must show `VERSION 2`
   and `wsl --update` brings WSL itself up to date ([Microsoft: install WSL](https://learn.microsoft.com/en-us/windows/wsl/install)).
2. Inside Ubuntu (Start menu → Ubuntu, or `wsl` in PowerShell):

```bash
sudo apt update && sudo apt install -y tmux git curl
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.8/install.sh | bash   # then open a new Ubuntu window
nvm install 22        # 22.15+ is what a self-update needs to restart the bot in place (check: node -v)
npm install -g charness
```

The bot installs the agents on first use (`/claude`, `/opencode`); to have them up front: `npm install -g @anthropic-ai/claude-code opencode-ai`.

#### Config, projects, topics

- **Config** is `~/.config/charness/.env` **inside Ubuntu** (not the Windows one) — [Telegram setup](#telegram-setup). Coming from a
  native Windows install: stop that bot first (a token has one long-poller), copy the file and fix every Windows path in it
  (`WORK_ROOT`, `DATA_DIR`, `CLAUDE_BIN`, …):

  ```bash
  mkdir -p ~/.config/charness && cp /mnt/c/Users/<name>/.config/charness/.env ~/.config/charness/.env
  ```
- **Projects live in the Linux filesystem** — `~/projects/<repo>`, not under `/mnt/c`. Microsoft: «For the fastest performance
  speed, store your files in the WSL file system» ([Working across file systems](https://learn.microsoft.com/en-us/windows/wsl/filesystems));
  `/mnt/c` is the Windows disk reached through WSL's DrvFs bridge, slower for git and builds. Windows reaches them at
  `\\wsl.localhost\Ubuntu\home\<user>\projects` (type it into Explorer's address bar; `\\wsl$\Ubuntu\…` is the older form),
  and VS Code opens them through its [WSL extension](https://code.visualstudio.com/docs/remote/wsl): `code .` in the project
  folder in Ubuntu. Run the bot from the projects parent: `cd ~/projects && charness`.
- **Topics start over.** The WSL bot has its own `DATA_DIR`, so it knows none of the old topic bindings: run `/bind <folder>`
  in each topic again (the folder must exist under the WSL `WORK_ROOT`: `git clone` the repository there, or
  `cp -r /mnt/c/Users/<name>/projects/<repo> ~/projects/`). Claude conversations of the native install stay
  in Windows' `%USERPROFILE%\.claude` and cannot be resumed from WSL.

#### Windows programs from WSL (interop)

Interop is on by default (`[interop] enabled=true` in `/etc/wsl.conf`). A Windows program starts from Ubuntu by name **with its
extension**, as the active Windows user ([Microsoft: run Windows tools from Linux](https://learn.microsoft.com/en-us/windows/wsl/filesystems#run-windows-tools-from-linux)),
and `wslpath` — a tool that comes with WSL (`wslpath --help` lists its options) — converts paths between the two worlds:

```bash
powershell.exe -NoProfile -Command "Get-Date"
cmd.exe /C dir
wslpath -w ~/projects/app          # WSL path → Windows path, e.g. \\wsl.localhost\Ubuntu\home\…
wslpath -u 'C:\Users\me'           # Windows path → WSL path (/mnt/c/Users/me)
```

Such a program has the rights of the WSL session, not administrator's. To run one elevated, start it through PowerShell:
`powershell.exe -Command "Start-Process <program> -Verb RunAs"` — Windows then asks for confirmation (UAC) on the desktop and
somebody has to click it. That works only when you opened WSL yourself at a logged-in desktop. **On the headless PC below it does not:**
the distro there is started by a scheduled task, nobody is logged in, there is no desktop to show the prompt on and nobody
to click it, so an elevated call from the bot fails or hangs. Do not build on elevated Windows programs there; do such a step by
hand at the PC.

#### A PC with no monitor as an always-on server

The goal: Windows boots, nobody logs in, the Linux that WSL runs (the *distro*, here Ubuntu) starts, systemd — Linux's service
manager — starts the bot, and nothing shuts the distro down. Four parts; the Windows half follows Microsoft's documentation (linked), so check a step against the page when your Windows build
behaves differently.

**1. systemd and the bot as a user service (inside Ubuntu).** The current Ubuntu from `wsl --install` has it on by default
(check with `systemctl status`); any other distro needs `/etc/wsl.conf` — `sudo nano /etc/wsl.conf`:

```ini
[boot]
systemd=true
```

then `wsl --shutdown` in PowerShell and open Ubuntu again. It needs WSL 0.67.6+ (`wsl --version`; `wsl --update`), and Microsoft
lists the `[boot]` section for Windows 11 and Windows Server 2022 ([systemd in WSL](https://learn.microsoft.com/en-us/windows/wsl/systemd),
[wsl.conf](https://learn.microsoft.com/en-us/windows/wsl/wsl-config#boot-settings)). Then write `~/.config/systemd/user/charness.service`:

```ini
[Unit]
Description=Charness

[Service]
WorkingDirectory=%h/projects
ExecStart=/bin/bash -c 'source %h/.nvm/nvm.sh && exec charness'
KillMode=process
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
```

`nvm.sh` puts the nvm Node — and so `charness`, `claude` and `opencode` — on the service's `PATH`, which a service does not
inherit from your shell. `KillMode=process` is the one [Restart behaviour](docs/backends.md#restart-behaviour) asks for: systemd's
default would kill the agents' tmux and `opencode serve` with the bot, and while systemd marks `process` «not recommended»
([systemd.kill](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html)), leaving them running is exactly
what lets a bot restart keep its agents. Enable it and let the user manager start without a login:

```bash
systemctl --user daemon-reload && systemctl --user enable --now charness
sudo loginctl enable-linger "$USER"     # "a user manager is spawned for the user at boot and kept around after logouts"
journalctl --user -u charness -f        # the bot's log
```

([loginctl](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html).)

**2. Keep the distro running.** systemd services do **not** keep a WSL instance alive: «systemd services will NOT keep your WSL
instance alive» ([systemd in WSL](https://learn.microsoft.com/en-us/windows/wsl/systemd#how-does-enabling-systemd-affect-wsl-architecture)),
and an idle distro is shut down (by default 15 s after its last process exits). The documented switches are two idle
timeouts in `%UserProfile%\.wslconfig` of the Windows account that runs the task below (e.g. `C:\Users\<name>\.wslconfig`) — the
file does not exist by default, create it:

```ini
# How long a distro may sit idle before it is shut down, in ms; -1 = never (default 15000)
[general]
instanceIdleTimeout=-1

# The same for the WSL 2 virtual machine (default 60000); Windows 11 only, leave it out on Windows 10
[wsl2]
vmIdleTimeout=-1
```

Both are needed — the maintainers' answer in [microsoft/WSL#13291](https://github.com/microsoft/WSL/issues/13291) —
and `instanceIdleTimeout` exists since WSL 2.5.4 ([release notes](https://github.com/microsoft/WSL/releases/tag/2.5.4);
[wsl-config](https://learn.microsoft.com/en-us/windows/wsl/wsl-config#general-wsl-settings)). Apply with `wsl --shutdown`.
On an older WSL, `wsl --update` first; failing that, the community workaround is a Windows process that never ends, e.g. the
task below running `--exec sleep infinity` instead of `/bin/true`, with its time limit removed
(`New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero)`; the default is three days).

**3. Start the distro at Windows boot, nobody logged in.** A scheduled task with the *At startup* trigger, registered with
the account's password (Task Scheduler's «Run whether user is logged on or not»), starts without anyone logged in. Register it
once from an **administrator** PowerShell, as the Windows account that installed the distro (a WSL distro is registered per
Windows account). `Get-Credential` asks for that account's **password**: if you sign in to Windows with a Microsoft account
(an e-mail address), it is that account's password — not the PIN or the fingerprint. Some setups refuse a stored password
while Settings → Accounts → Sign-in options has «only allow Windows Hello sign-in for Microsoft accounts» switched on; if
registering or running the task fails with a password error, switch it off and register again.

```powershell
$cred = Get-Credential "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute 'C:\Program Files\WSL\wsl.exe' -Argument '--distribution Ubuntu --exec /bin/true'
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'Start WSL' -Action $action -Trigger $trigger -Settings $settings `
  -User $cred.UserName -Password $cred.GetNetworkCredential().Password
```

Use `C:\Program Files\WSL\wsl.exe`, **not** the `wsl.exe` on `PATH` (`C:\Windows\System32`): a task that runs without a
logged-in user has no desktop session («Session 0»), and Microsoft says only the Program Files copy works there since WSL 2.0.0
([microsoft/WSL#9231](https://github.com/microsoft/WSL/issues/9231), still open: the System32 copy waits for a Windows image change). The
password is stored in the task: when the Windows password changes, register the task again. A task registered with a password
launches only if the account has the «Log on as a batch job» right, which Administrators have by default
([Task Scheduler security contexts](https://learn.microsoft.com/en-us/windows/win32/taskschd/security-contexts-for-running-tasks)).
Once the distro is up, systemd, the lingering user manager and
`charness.service` follow by themselves.

**4. Never sleep, and make switching on a real boot.** Two things, both required, from an administrator PowerShell
([powercfg](https://learn.microsoft.com/en-us/windows-hardware/design/device-experiences/powercfg-command-line-options)):

```powershell
powercfg /change standby-timeout-ac 0     # never go to sleep on mains power (minutes; 0 = never)
powercfg /hibernate off                   # no hibernation — and with it no Fast Startup
```

(The screen may still turn off.) Why the second line: Windows' *Fast Startup*, on by default when the PC can hibernate,
makes «Shut down» a hibernation instead of a full shutdown ([Microsoft](https://learn.microsoft.com/en-us/troubleshoot/windows-client/setup-upgrade-and-drivers/updates-not-install-with-fast-startup)),
so the next power-on is a resume, not a boot — and reports say the *At startup* task of part 3 then does not run
([Microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/3254425/scheduled-at-startup-task-that-worked-in-windows-7)).
A «Restart» is a real boot either way. With hibernation off, switching the PC on starts the task.

**Check:** shut Windows down (not only restart), switch it on again, do **not** log in, and message the bot from your phone —
it answers. That proves the whole chain. Then log in once: `wsl --list --running` shows Ubuntu and
`systemctl --user status charness` inside it shows the bot. Reports from WSL 2.0.0 ([microsoft/WSL#9231](https://github.com/microsoft/WSL/issues/9231))
say that once the same user logged in and ran WSL commands, a distro started this way appeared as *Stopped* or actually
stopped; this is not confirmed on current WSL. If the bot stops after you log in, run the task again (Task Scheduler → *Run*), and please
[open an issue](https://github.com/olosegres/charness/issues) with your `wsl --version`.

**Known risks.**

- A Windows restart, a Windows Update reboot or `wsl --shutdown` ends the agents' processes, like a container restart:
  each conversation resumes with its next message ([Restart behaviour](docs/backends.md#restart-behaviour)).
- **If a Windows program that the bot calls fails, run `wsl --update` in PowerShell first** and try again: the known
  failures below were fixed in newer WSL. The details, for whoever helps you: Windows `.exe` interop from a systemd service
  has failed in some WSL versions. WSL 2.0.5–2.0.13 could not run a Windows program stored in the Linux filesystem from a
  process without a live interop session, a systemd service among them
  ([microsoft/WSL#10812](https://github.com/microsoft/WSL/issues/10812), fixed in 2.0.14); and with `mono` installed its
  `binfmt` handler can take over `.exe` files («File does not contain a valid CIL image»,
  [microsoft/WSL#13000](https://github.com/microsoft/WSL/issues/13000); WSL 2.5.8 added a systemd override that protects WSL's
  interop entry). Workarounds: keep Windows tools on the Windows disk and call them by their `/mnt/c/…` path, and with
  `mono` installed run `sudo update-binfmts --disable cli`.
- Starting WSL from a scheduled task is the part Microsoft documents least: if the check above fails, run the task by hand
  (Task Scheduler → *Run*) and read its *Last Run Result*.

### Environment variables

These settings apply to every surface. The Telegram ones — the bot token, the group and the DM, voice — are listed
under [Telegram environment variables](#telegram-environment-variables).

The agents (Claude, OpenCode, a terminal), a scheduled check, git in a bound folder, a sign-in and an install or update
the bot runs get the bot's environment WITHOUT its own secrets — `TELEGRAM_BOT_TOKEN` and `OPENCODE_PASSWORD`: an agent
reaches Telegram only through the bot's tools. Your other variables (provider keys, tool tokens your agents use for their
work) reach them as before. This keeps the two out of what agents print, log and install; it is no barrier against a
process that looks for them, since the agents run as the bot's own user, who can read its config file. Without
`TMUX_SOCKET_NAME` the agents run on your default tmux server, and the bot removes the two from that server's environment
before each agent session: a window or session you open there afterwards no longer inherits them (one already open keeps
what it has).

#### External Optional

| Variable | Default | Description |
|---|---|---|
| `DATA_DIR` | `~/.charness` (an existing `~/.telegramCode` is kept while `~/.charness` does not exist) | Per-instance state. **Mandatory** if you run two bots on the same host — otherwise both share `state.json` and `mcp.json` and corrupt each other |

Agent provider/auth setup is normally done inside the agents themselves:
`claude login` for Claude CLI, and for both backends `/accounts` → ➕ Add in a topic
(any number of Claude and OpenCode accounts; `/connect <provider-id>`, e.g.
`/connect openrouter`, still works) or OpenCode's own config/plugins for OpenCode. No provider
API key env var is required by the bot for text sessions. For OpenCode, install
any third-party provider plugins or authentication resolvers before launch if
your chosen providers need them.

#### Advanced / Not Normally Needed

| Variable | Default | Set only when |
|---|---|---|
| `WORK_ROOT` | `$PWD` | You cannot control the process cwd; normal launch uses `cd <projects-parent> && charness`. A topic can work in a folder under it, or in `WORK_ROOT` itself ([`/bind`](docs/commands.md#bind)) |
| `OPENCODE_URL` | `http://localhost:4096` | You use a custom OpenCode port or external server; the port must differ per instance |
| `OPENCODE_USERNAME` | `opencode` | `OPENCODE_PASSWORD` is set and its user is not `opencode` |
| `OPENCODE_PASSWORD` | a random one per server start | You run the OpenCode server yourself with a password, or other tools of yours must reach the server the bot starts: the bot then starts it with this password instead of a random one (a change reaches a server the bot already runs at its next start). Without it the bot's server still requires a password — a new one each start, kept in `DATA_DIR/.opencode-server-credential` (readable by the bot's user only) — so no other account of the machine can drive the agents through it. A password-less `opencode serve` of the bot's user on the bot's port is stopped and replaced once no topic works in it: one an older bot left running, and also one you run yourself (only the bot's topics count, so a turn of yours in its TUI ends with it). To run your own server there, start it with `OPENCODE_SERVER_PASSWORD` and set `OPENCODE_PASSWORD` to the same value |
| `OPENCODE_ALLOW_REMOTE` | — | `OPENCODE_URL` intentionally points outside loopback |
| `OPENCODE_BIN` | (auto) | The `opencode` binary is not on PATH or you use a fork. Auto: the first `opencode` on PATH (on Windows with each `PATHEXT` extension — npm's `opencode.cmd` shim is run as the Node script it wraps, another `.cmd` / `.bat` through `cmd.exe`), else the copy the bot installed in `~/.npm-global` |
| `CLAUDE_BIN` | (auto) | The `claude` binary is not on PATH due to nvm/asdf/systemd PATH differences |
| `TELEGRAM_API_ROOT` | `https://api.telegram.org` | You run your own [Telegram Bot API server](https://github.com/tdlib/telegram-bot-api) (`telegram-bot-api`): its address, like `http://127.0.0.1:8081`. Started with `--local`, the server hands each voice note and file over as a path on its own disk, and the bot reads it from there: the bot must see the server's working folder (`--dir`) at the same path and be allowed to read it — in Docker, mount it into both containers at one path; a server on another machine runs without `--local`. If the bot cannot read it, the answer to the voice note or file says so. The bot still takes files up to 20 MB only, whatever the server allows |
| `ANTHROPIC_API_KEY` | — | A custom MCP/OpenCode plugin/auth resolver explicitly reads it; not needed for normal Claude CLI auth. The json-stream Claude backend strips it from the agent's env (subscription billing), except for a gateway's key (not `sk-ant-…`) that the main account has beside that gateway's `ANTHROPIC_BASE_URL`. Other variables Claude Code signs in with: [docs/backends.md](docs/backends.md#whose-sign-in-claude-uses) |
| `SCHEDULER_MCP_PORT` | an OS-chosen free loopback port | You need a stable, explicitly chosen port; it must differ from this instance's `OPENCODE_URL` port |
| `CLAUDE_SCRAPE_DEBUG` | off | You are debugging Claude tmux scraping (the deprecated tmux backend) and need full RAW/FILTERED chunks |
| `AGENT_IDLE_MINUTES` | `55` | A json-stream Claude topic idle for this long is compacted (when `/compact_on_idle` allows and its context grew enough) and its process stopped; the session sleeps and the next message resumes it — shorten it only for a test; a non-positive or non-numeric value keeps the default |
| `REQUEST_BACKSTOP_MINUTES` | `90` | A request (a Jira hand-over, a message in an answers-only topic) with nothing seen working on it for this long is re-posted to its session — shorten it only for a test; a non-positive or non-numeric value keeps the default. A Jira request whose agent process a restart (or a crash with its own work pending) left behind does not wait for it: it is resumed at once, 30 s apart per issue |
| `TMUX_SOCKET_NAME` | — (the default tmux server) | The instance must run its agents on its OWN tmux server (`tmux -L <name>`; any plain name except `default`). Recommended for a second instance on one host: at boot an instance kills every agent session on its server that its own state does not know |
| `ENV_FILE` | — | Absolute path of the ONLY env file to read — no `~/.config/charness/.env`, no `$PWD/.env`; its values win over the inherited environment. Set it in the launching environment, never inside an env file (the start refuses that). `scripts/run-isolated.sh <env-file>` (in a checkout) starts an instance with a clean environment plus this variable |
| `CONNECTORS` | `telegram` | Experimental: the surfaces this instance serves, as a comma list — see [Jira setup](#jira-setup). An instance that lists `jira` refuses to start on Node below 22.12 and without `ENV_FILE`, `TMUX_SOCKET_NAME` and `DATA_DIR/jira.json`, and — with Telegram off — with a `TELEGRAM_BOT_TOKEN` or any `ATLASSIAN_*` variable in its environment. Any instance refuses to start on a `DATA_DIR` that holds conversations of a surface it does not serve |

> `WORK_DIR` (1.x) is retired. Use the wrapper from the desired parent folder
> instead of carrying the old env forward.

### Two instances on one host

Two host instances, or a host instance next to a container: each pair of variables below must differ to avoid
silent corruption. Two containers need only different tokens and groups (Telegram), `DATA_DIR`s, container names and
hostnames: their ports and tmux servers are their own.

| What | Why it must differ |
|---|---|
| `TELEGRAM_BOT_TOKEN` (Telegram) | Telegram routes updates to a single long-poller per token; sharing → message loss |
| `ALLOWED_GROUP_ID` (Telegram) | The bot gates by group id; sharing → cross-instance leakage |
| `WORK_ROOT` | Each instance manages its subtree; sharing → tmux name collisions |
| `DATA_DIR` | `state.json` / `mcp.json` / `threads/` per instance; sharing → corrupted JSON |
| `OPENCODE_URL` port | OpenCode server binds the port; second start fails with `EADDRINUSE` and you'd silently share sessions |
| `SCHEDULER_MCP_PORT` | Optional stable scheduler-MCP port; if set, it must differ from that instance's `OPENCODE_URL` port |
| `TMUX_SOCKET_NAME` | Optional, recommended: each instance's boot kills the agent sessions on its tmux server that its own state does not know — on one shared server, the other instance's |

### Updating

**The bot updates itself.** With `autoUpdate` on (the default) an instance checks for a new version every hour (the first
check 10 minutes after it starts), installs it when nobody is using the bot, restarts **in place** — the same process id, so
systemd, pm2, `nohup` or a terminal see nothing, and every agent keeps running (what survives:
[Restart behaviour](docs/backends.md#restart-behaviour)) — and says in General what changed:

```
🔄 Charness updated: 3.4.0 → 3.5.0
• Charness now updates itself.
• A reset written in several parts is read whole.
• …and 3 more — CHANGELOG: <link>
```

Control it from **`/update` in General** (Automatic · Notify only · Off, the «what's new» switch, Check now, Update to X
now), or by hand in `settings.json` ([Instance settings](#instance-settings-settingsjson)). **Notify only** says that a new
version is out and puts an «Update to X» button under it; **Off** never looks. In any other topic `/update` is the same
status without the controls.

What it does depends on how this instance is installed — `/update` names the kind:

| Install | What the updater does |
|---|---|
| **npm global** (`npm install -g charness`, a prefix the bot's user can write) | Takes a new version from the registry **4 hours after the bot first saw it**, so a hastily fixed release never reaches you first; installs it with the `npm` beside the running `node` — by the package's `npm-shrinkwrap.json`, so every dependency at the version that release was tested with (npm 12 ignores that file and resolves the ranges) —, runs `charness self-check` on the NEW install before switching, then restarts onto it. Never `sudo`. |
| **git checkout** (a clone, an `npm link`, the one the Docker container mounts) | Fast-forwards through `scripts/self-update.sh`, with no hold — a checkout follows `main` — and rebuilds. In hot mode the watcher reloads the worker by itself (a pull that changes no compiled source — docs, the CHANGELOG, scripts — rebuilds nothing, so the updater asks the worker to reload); when a file the hot supervisor loaded changed, the worker asks the supervisor to re-execute itself (same pid; the OpenCode server and the speech engine are left alone). |
| anything else — a read-only folder (a root-owned npm prefix), pnpm / yarn / bun, a project-local install, a Node without `process.execve` (needs 22.15+, not Windows), `npx` | Says that a new version is out and how to update by hand; `npx` gets nothing to update. |

**When it installs.** Only when no agent is working, no input waits to be consumed, no topic is being moved to
another account, model or agent (one that hangs holds the update for 15 minutes at most), no sign-in or wizard is open and no person has written to the bot for 10 minutes. A tap on «Update to X now» skips the quiet period, never a running turn.
**What it offers instead of installing:** a major version, a version that needs a newer Node than this one, and a
checkout range that adds a [migration guide](MIGRATION_RENAME_TO_CHARNESS.md) — each is announced in General and waits
for your tap. A deprecated version is skipped.

**A version that does not start is put back.** The install is written to `update-pending.json` before the switch; the new
version is confirmed 60 seconds after it launched, and one that fails to boot twice is rolled back to the previous version
(npm reinstalls it, a checkout resets and rebuilds), the target is not retried, and General says so. In hot mode a pull
that has not produced a working worker within 10 minutes is rolled back the same way.

**After the update** General gets «Updated a → b» with the CHANGELOG entries the update brought (each opens with a bold
sentence; `whatsNew: false` leaves the list out). **An update that renames something ships a migration guide** — it is
named in that message; the names renamed from TelegramCode to Charness (environment variables, the data dir, the Docker
names, …) still work for now and print a deprecation line at start; the steps are in
[MIGRATION_RENAME_TO_CHARNESS.md](MIGRATION_RENAME_TO_CHARNESS.md), the summary in the top entry of
[CHANGELOG.md](CHANGELOG.md).

**By hand** nothing changed: `npm install -g charness@latest` (an instance that finds a newer version installed on disk
restarts onto it by itself at its first idle moment), or `scripts/self-update.sh` in a checkout. Two instances of one npm
install on a host take turns — the second finds the version the first installed and restarts onto it.

#### Updating a checkout (`scripts/self-update.sh`, no root)

A checkout — the one the [Docker container](#run-with-docker) runs, or a clone from
[DEVELOPMENT.md](DEVELOPMENT.md#local-development) — updates with `scripts/self-update.sh` (not in the npm package); the
bot's own updater drives it, and it can still be run by hand or from cron (then set `autoUpdate` to `off` so the two do not
race). It refreshes the checkout in place, running as the checkout's owning user — no root, no cross-user copying. It is
safe to run blindly:

- fast-forward only: it skips silently when the tree has tracked changes, a
  merge/rebase is in progress, or local history diverged from the upstream —
  a dev clone that is ahead of origin is never touched;
- `--check` fetches and changes nothing, `--hold-breaking` updates unless the incoming range adds a `MIGRATION_*.md`;
- `yarn install --immutable` runs only when `yarn.lock` / `package.json`
  changed;
- a hot-mode instance (`charness hot`) rebuilds and restarts the worker
  by itself (after a dependency install the script touches `tsconfig.json`
  so `tsc -w` recompiles with the new modules; should the watcher miss the pulled files anyway — its file-system events can
  be dropped under the load of a big pull — the supervisor notices a source newer than its build and restarts the watcher by
  itself); a non-hot instance gets
  `yarn build` — the script never kills processes (the bot's updater restarts it);
- changes to the hot supervisor itself (`src/cli.ts`, `src/cli/hot.ts`,
  `nodemon.json`) are flagged with a warning: with the bot's updater the supervisor
  re-executes itself, run by hand they need a manual `charness hot` restart (nodemon reloads only the worker).

For unattended updates **without** the bot's updater give the deploying user read access to the repo (e.g.
a read-only GitLab deploy key on a passphrase-less SSH key) and add a cron
entry:

```cron
*/10 * * * * /path/to/charness/scripts/self-update.sh >> "$HOME/.local/state/charness/self-update.log" 2>&1
```

(create the log directory once: `mkdir -p ~/.local/state/charness`).

### Runners for heavy commands (`charness runners`)

A test suite, a build or an emulator run can take most of the machine the bot lives on. Attach another machine as a **runner** and
agents can send such commands there with `charness runners run <runner|any> <command…>`: output, exit code and declared result files come back as if the command
had run locally. Without a runner nothing changes for anyone, and agents are not told of the command.

**Pair it (the normal way).** Needs this machine's ordinary `sshd` (key login on) with an address the runner can reach — nothing else is
opened or changed, no root, no VPN — and on the runner machine `ssh`, `tar`, `curl` or `wget`, and a way to reach nodejs.org (no Node.js needed: the pairing installs the runner its own). In General send `/runners` → **＋ Pair a new
runner**; the first time the bot asks which address runners dial (the `runnerHost` row of the [instance settings](#instance-settings-settingsjson)) and
proposes the public address it finds. It sends ONE line (valid 10 minutes, single use) with the words that explain it — to you in a private message of the bot, not into General, which the whole group reads (open a private chat with the bot and press Start first, or the line is posted in General): pasted in an admin account's terminal
on the runner machine it pairs a standard user there (`runner` unless you change the last word of the line) and installs its always-on service
in one go; without admin rights, the same line run from the terminal of that account itself (without its leading `sudo`, its last word being that
account's name) pairs it only, with `charness-runner service install` afterwards to keep it running. An
instance without Telegram uses `charness runners pair --host host.example`. The steps, the services (a Mac that stays on while logged out), removing and the safety
model: [docs/remote-run.md](docs/remote-run.md#pair-a-runner).

**Or by hand over plain ssh** — for a machine that cannot dial this one: list it in `~/.config/charness/runners.json` (one file per OS
user, shared by every instance of that user) after giving it an account of its own, `rsync` and Pueue; see
[docs/remote-run.md](docs/remote-run.md#advanced-a-runner-over-plain-ssh) for that, `.remote-run`, every command and the exit codes.

A **Jira** agent reaches `charness` through the bot's `PATH`; when that `PATH` lacks it, map it in `jira.json` `agentBinaries`
([Jira setup](#jira-setup)).

## Telegram setup

Four steps: create a bot, (optionally) set up a group, launch from your projects folder, bind a topic to an agent.
The CLI is installed first — see [Install the CLI](#install-the-cli). After the steps: the
[required files structure](#required-files-structure) and the
[Telegram environment variables](#telegram-environment-variables).

> **[manual]** tags a step you must do by hand in the Telegram app — an agent
> running on the host can't do it for you. Everything unmarked is a host-side
> command (or file edit) that can be automated.

### 1. Create the bot

**[manual]** In Telegram, with @BotFather:

1. Message [@BotFather](https://t.me/BotFather), send `/newbot`, follow prompts.
2. Save the token (`123456789:ABCdef...`).
3. **Leave privacy mode as it is** if you serve a group: a bot made a group admin
   (step 2 below) receives every message whatever the privacy mode says
   ([Telegram: privacy mode](https://core.telegram.org/bots/features#privacy-mode)). Only a bot
   you do not make an admin needs `/setprivacy` → pick this bot → `Disable` to see free-form text, not just `/commands`.

<p><img src="docs/images/01-botfather.png" width="360" alt="@BotFather: /newbot gives the token (the screenshot also shows /setprivacy, needed only for a bot that is not a group admin)" /></p>

Put the token where the bot reads it — the global config `.env`:

```bash
mkdir -p ~/.config/charness
$EDITOR ~/.config/charness/.env
```

```dotenv
# ~/.config/charness/.env — the bot token and the instance settings
TELEGRAM_BOT_TOKEN=123456789:ABCdef...
# OWNER_USER_ID=...    # set to drive the bot from its DM (step 2)
```

The bot token lives in this file; the voice-recognition keys live next to it, in
[`stt.json`](#voice-input). (Agent provider auth is the exception, and lives
inside the agents themselves: `claude login` for Claude, `/accounts` → ➕ Add for
both backends, or OpenCode's own config for OpenCode — see
[Environment Variables](#environment-variables).) The wrapper loads env
from two locations, in order — a global base and an optional per-project
override:

1. `~/.config/charness/.env` — base, set once, used everywhere.
2. `$PWD/.env` — per-project tweaks (last write wins).

The full annotated template is `.env.example` (shipped with the package and in
the repo).

### 2. Set up a group (optional) or DM

The bot serves a **forum supergroup**, the **owner's private chat (DM)**, or
both at once (`CHAT_MODE`, default `both`). The group is the nicest UX — a
visible topic list, per-topic names/icons, quick agent switching — but it is
**optional**: with `OWNER_USER_ID` set you can run entirely from the bot's DM.

**To use a group (recommended)** — **[manual]**, all in the Telegram client:

1. In a Telegram client: `New Group` → name it → add the bot.
2. Open group settings → enable **Topics** (Forum mode).
3. Promote the bot to admin with these rights:
   - `Manage Topics` (required — bind/create threads)
   - `Delete Messages` (for `/clear_messages`)
   - `Pin Messages` (per-thread status banner + question alerts; `/doctor`
     warns if missing, but the bot still runs without it)

Once the bot is in the group it greets General with these steps and the version it runs; `/doctor` shows what is still
missing. If it does not see free-form text, see
[Troubleshooting → Bot doesn't see text](docs/troubleshooting.md#bot-doesnt-see-text-telegram).

<p>
  <img src="docs/images/02-enable-topics.png" width="360" alt="Group settings → Topics toggle enabled (Forum mode)" />
  <img src="docs/images/03-promote-admin.png" width="360" alt="Bot admin rights: Manage Topics, Delete Messages, Pin Messages ticked" />
</p>

The group **id is automatic** — leave `ALLOWED_GROUP_ID` empty and the bot
auto-pairs with the first forum supergroup it is talked to from (the `-100…` id
is saved to `state.json`; re-point later with `/pair`). Anyone can make a group,
add your bot and be its creator, so who may pair is limited: with
`OWNER_USER_ID` set, **only you** — the bot pairs a group only from your message
there, and `/pair` from anyone else is refused; without it, the first group an
admin talks to the bot from is paired, and after that only the **creator of the
group it serves** can move it with `/pair`. To pin a specific id by hand, set
`ALLOWED_GROUP_ID` to the numeric value (a group **name** is not accepted) —
that also disables auto-pairing (the safest choice when the bot is reachable by
others: BotFather's **Allow Groups** off does the same for every new group).
**Access control:** whoever is a creator/administrator of that group may drive
the bot — there is no separate allow-list.

**To use the DM instead (or as well):** **[manual]** send `/start` to
[@userinfobot](https://t.me/userinfobot) for your numeric user id, then add it
(host-side) to the same `.env`:

```dotenv
OWNER_USER_ID=987654321
```

With the default `CHAT_MODE=both`, an unset `OWNER_USER_ID` just leaves the DM
surface inert (group-only); set it and the DM lights up alongside the group. Use
`CHAT_MODE=dm` to skip the group entirely.

### 3. Launch from your projects folder

```bash
cd ~/projects && charness
```

That `$PWD` — the parent folder holding your repositories — is the folder the
bot works in; each topic binds to a subfolder under it. There's nothing else to
configure for it. A single-instance lockfile (`$DATA_DIR/instance.lock`) stops a
second bot starting under the same user; stale locks (after `kill -9`) are
reclaimed automatically.

### 4. Bind a topic and talk to an agent

This step is **[manual]** — it all happens inside the Telegram app.

**In the group:**

1. Open the group; in the General topic send `/ls` — the bot lists subfolders
   under the work root.
2. Create a topic (the `+` button) — or run `/topic` in any topic of the group
   (General included): it asks for the name and the folder, creates the topic,
   binds it and links to it, and you can skip step 3.
3. In the new topic: `/bind <subdir>` (auto-bound if the topic name matches a
   subdir).
4. `/claude` or `/opencode` → talk to the agent (text or voice).

<p><img src="docs/images/04-bind-and-run.png" width="360" alt="A topic bound with /bind, /claude started, and the agent replying" /></p>

**In the DM:** the same commands, one thread per agent — `/ls`,
`/bind <subdir>`, then `/claude` or `/opencode`.

Then: `/quit` ends the session; bare `/bind` inspects/reconfigures the binding;
`/clear_messages` deletes the topic's bot messages.

> **Continue the same session from a terminal.** No wrapper needed: run
> `claude --dangerously-skip-permissions` in the project folder. It is the same
> binary and the same `~/.claude/projects/<cwd-slug>/` session store the bot
> uses, so a thread started in Telegram can be picked up with `claude --resume`
> and vice versa.

### Voice input

Open **`/stt`** in any topic (General included) to set voice recognition up with buttons: add Groq, OpenAI or your own
OpenAI-compatible server (the key is pasted into the chat and deleted at once), reorder or switch off engines, set each
engine's timeout and the language, and enable the [local engine](#local-speech-recognition-gigaam). Every tap is saved to
the file below and applies to the next voice note. The rest of this section is for hand editing.

Voice notes are transcribed by an **ordered chain of speech engines**: the first available one is tried,
and when it fails (refused connection, timeout, an error answer) the next one answers the same voice note
at once. Only the last engine retries a temporary failure (after 5 s, then 15 s). An empty transcript is
final — silence is never "fixed" by asking another engine.

Everything lives in one file, **`stt.json`**, in the same directory as your real `.env`
(`~/.config/charness/stt.json`; for an isolated instance, beside its `ENV_FILE`). If that `.env` is a symlink — the
keys kept on an encrypted volume, say — `stt.json` goes beside the symlink's **target**, so the API keys stay where
the rest of your secrets are and never land in the directory that only holds the link. **That directory must be
writable and survive a restart** — under Docker, mount the config directory, not only the env file
([Run with Docker](#run-with-docker)); when the file cannot be written, `/stt` says so and names the path, and the boot
log says it once (`[STT] … cannot be written`). It holds the settings and the API keys, is written with mode
`0600`, and is re-read when it changes — an edit applies to the next voice note, no restart. If the file is
invalid, the bot keeps the last good settings, logs a `[STT]` line naming the field (never a value), and
refuses voice with a notice when nothing valid was ever loaded. A voice note that no engine can take gets a notice
that names the cause: nothing set up (or all switched off), the local engine still installing, or engines listed but not
usable right now.

```json
{
  "engines": [
    { "id": "q1", "kind": "groq", "apiKey": "gsk_..." },
    { "id": "o1", "kind": "openai", "apiKey": "sk-...", "timeout": { "baseSeconds": 10, "percentOfDuration": 25 } },
    { "id": "u1", "kind": "url", "url": "http://127.0.0.1:8000/v1/audio/transcriptions", "model": "whisper-1" }
  ],
  "language": "ru"
}
```

| Field | Meaning |
|---|---|
| `engines` | Ordered, at most 6. `kind`: `groq`, `openai`, `url` (any OpenAI-compatible `/audio/transcriptions` endpoint — give the full URL; `apiKey` is optional there) or `gigaam` (the local engine). `id` is 1–8 lowercase letters or digits, unique. `isDisabled: true` keeps an engine listed but unused |
| `timeout` | Per engine: `baseSeconds` + `percentOfDuration` % of the voice's length (default 10 s + 25 %), so a 30 s voice gets 17.5 s and a 5 min voice 85 s |
| `language` | Two-letter code (`ru`, `en`, …) sent to the engines as a hint; leave it out to let the engine detect the language |
| `gigaam` | `idleMinutes` (default 60, `0` = never) and `workers` (1, 2, 4 or 8; default 4) of the local engine. Only values that differ from the defaults are stored — a file without them follows the defaults. (A note beside the file, `stt.defaults-migrated`, records that an idle exit of exactly 15 minutes, the old default that earlier builds wrote themselves, was dropped once; leave it alone.) **A hand-written 15:** write it WITHOUT a default value beside it — `"gigaam": { "idleMinutes": 15 }`, not `{ "idleMinutes": 15, "workers": 4 }` — or it is taken for an older charness's and dropped at the next start, with a line in the log |

An engine without what it needs (no key, no URL) is skipped and logged once. With no usable engine, a voice
note is answered with a pointer to this setup.

**Coming from `GROQ_API_KEY` / `OPENAI_API_KEY` in `.env`?** On the first start without a `stt.json`, the bot
writes one from those keys (Groq first, then OpenAI) and logs
`[deprecated] GROQ_API_KEY/OPENAI_API_KEY in .env is deprecated, voice settings now live in stt.json`. From then
on the env keys are ignored — edit `stt.json` instead.

#### Local speech recognition (GigaAM)

Besides the hosted engines, the bot can recognise Russian voice notes **on your own machine** with GigaAM v3 (an
`onnx-asr` model, int8). It is a `gigaam` engine in `stt.json`, added from `/stt` («➕ Add engine → GigaAM (local)»; when the model is not installed yet, with a confirmation and a live progress message) or
by adding `{ "id": "g", "kind": "gigaam" }` to `stt.json` by hand — in that case the bot installs it by itself at the
next start and shows the progress in General (or in its log).

- **Needs** `uv` (on `PATH` or in `~/.local/bin`), or `python3` ≥ 3.10 with the venv module (`apt install python3-venv`
  on Debian/Ubuntu). The install builds a private venv — your Python is left alone.
- **Disk:** about 500 MB under `<DATA_DIR>/stt` (the model is 216 MB; the rest is the Python packages and their cache — about 100 MB of it is the ffmpeg libraries that read MP3, M4A and joined OGG files).
- **RAM:** nothing while it is not running. The recogniser process starts with the first voice note that needs it (about
  +2–3 s once; on a busy machine the load takes longer and the voice WAITS for it, up to 2 minutes from the engine's own start, instead of failing — the
  engine is asked for as soon as the voice note arrives; with another engine listed after it, the voice moves on to that one after about 15 s while the local engine keeps loading for the next voice), uses about 0.5 GB for short voices and up to about 0.9 GB while a
  5-minute voice is recognised with the default 4 workers, and exits by itself after 60 idle minutes (`gigaam.idleMinutes`,
  `0` = never; a small machine picks less). Idle time, workers, «Try again now» and removing the model files are on the
  engine's card in `/stt`, not on the main screen.
- **Speed** (4 cores, loaded): a short voice in 1–2 s, a 5-minute voice in about 20 s — long voices are cut at pauses and
  recognised in parallel. A hot reload of the bot keeps a running recogniser; stopping or killing the bot takes it down.
- **Russian only.** English words come out in Cyrillic or garbled; with a `language` other than `ru` set, the engine is
  skipped and the next one in the chain answers.
- **Voice message formats:** a voice message is normally OGG/Opus, but Telegram also lets one be an MP3 or an M4A (AAC), and some apps join several OGG files into one — the local engine recognises each of these to its last second. Only *voice messages* are transcribed: an audio file sent as a file or as an audio message goes to the agent, not to speech recognition.
- It listens on `127.0.0.1` only, on a port the OS picks, and answers only a per-start secret token.
- **Docker is not supported yet** (the image has no `python3-venv`).

### Instance settings (`settings.json`)

Settings that belong to the whole instance, not to a topic, live in one file, **`settings.json`**, in the same
directory as your real `.env` and `stt.json` (`~/.config/charness/settings.json`; for an isolated instance, beside its
`ENV_FILE`; a symlinked `.env` is resolved exactly as for `stt.json`). The directory must be writable and survive
restarts — under Docker the mounted config directory covers it ([Run with Docker](#run-with-docker)); when it cannot
be written, the tap that needed it says so and names the path. The file is optional and is re-read when it changes:
a hand edit applies to the next session start, no restart.

```json
{ "defaultEffort": "medium", "autoUpdate": "on", "whatsNew": true, "botSkills": "on", "questionWithdrawHours": 24 }
```

| Field | Meaning |
|---|---|
| `defaultEffort` | The reasoning effort of every topic that has no `/effort` pick of its own: `low`, `medium`, `high`, `xhigh`, `max`, `auto` or `ultracode`. Set it from **`/effort` in the General topic** (a tap writes the file), or by hand. Leave it out and the built-in default, `medium`, applies |
| `autoUpdate` | What the instance does about a new charness version: `on` installs it by itself when the bot is idle, `notify` says it is out and offers a button, `off` never looks. Set it from **`/update` in General**, or by hand. Leave it out and `on` applies ([Updating](#updating)) |
| `whatsNew` | `true` (default): after an update General lists the CHANGELOG entries it brought; `false`: only the «Updated a → b» line. Set from `/update` in General, or by hand |
| `botSkills` | Whether the skills Charness ships with its agents (`charness-orchestration`, `charness-delivery-loop`, the two delegate skills) and the hint to load the orchestration skill reach them ([Commands](docs/commands.md#skills-the-bot-gives-its-agents)): `"on"` or `"off"`. The default of an instance whose **General** never chose — a Jira-only instance, which has no General, sets it here; `/bot_skills` in General overrides it for the instance once used; leave it out and `on` applies. A running agent keeps its skills until its next start |
| `questionWithdrawHours` | After how many hours an agent's question that nobody answered is withdrawn: its buttons and pin go, and the agent decides what becomes of it ([Commands](docs/commands.md#the-agents-questions)). A whole number from 1 to 720 (30 days), `0` = never. The default of every topic that has no `/question_wait` choice of its own; **`/question_wait` in General** writes it (a tap or a typed time), or set it by hand. Leave it out and `24` applies. It replaces `questionWait`, which is ignored now |
| `topicStatus` | The marks written at the end of every topic's name ([Commands](docs/commands.md#topic_status)): `{ "asleep": false, "queued": true }` — only the switches you changed from the defaults (the five marks `question`, `stuck`, `working`, `finished`, `asleep` on; the counts `agents`, `queued` off). Set it from **`/topic_status` in General** (a tap writes the file), or by hand; a topic's own set (`/topic_status` in the topic) is kept in `state.json` |
| `taskAgents` | The cap on tracker task agents ([Jira setup](#jira-setup)): `{ "maxConcurrent": 5 }` — how many conversations of a connected tracker (Jira issues) may work on a hand-over at once, for the whole bot; an issue over it waits in a queue and starts by itself. `0` = no limit, 100 the most. The default of an instance whose **General** never chose — a Jira-only instance, which has no General, sets it here; **`/task_agents` in General** overrides it for the instance once used (a picker, or any number typed after the command). Leave it out and `5` applies. `"projectBalance": true` turns on the per-project balancer (off when left out; **`/task_agents` in General** has an On / Off row): a project with nothing running goes first within its priority, and its first waiting issue offers its requester a slot (see [Jira setup](#jira-setup)) |
| `limitReminders` | How often an agent that launches workers is told where the accounts' limits stand ([Commands](docs/commands.md#limits_reminders)): `{ "everyMinutes": 60 }` — `60`, `120` or `240` minutes, or `0` for off (the change summary too). The default of every topic that has no 🔔 choice of its own — a Jira conversation follows it; the 🔔 setting of **`/limits_autoswitch` in General** writes it (a tap; `/limits_reminders` in General too), or set it by hand. Leave it out and `60` applies. Any other number is refused, naming the field |
| `workerRoles` | The bot's default CLI, model and effort per worker role an agent launches ([Commands](docs/commands.md#workers)): only the roles you changed, e.g. `{ "builder": { "cli": "claude", "model": "sonnet", "effort": "high" }, "reviewer": { "cli": "opencode", "model": "openai/gpt-5", "effort": "medium" } }` — roles `builder`, `storageBuilder`, `investigator`, `reviewer`, `miniReviewer`, `planner`, `testRunner`; a Claude `model` is an alias (`fable`, `opus`, `sonnet`, `haiku`) with an `effort` from `low` to `max`, an OpenCode one is `provider/model` with an optional variant. **`/workers`** writes it (a tap), or set it by hand — the way for a Jira-only instance. Leave a role out and its built-in value applies (Opus; Haiku at `low` for `testRunner`); an invalid field makes every role built-in, naming the field |
| `todo` | The shared todo lists ([Commands](docs/commands.md#shared-todo-lists)): `{ "isEnabled": true, "reminderMinutes": 60 }`. `isEnabled: false` turns the feature off (agents are not offered the tools); `reminderMinutes` is how long an agent may work without updating its list before it is reminded, `0` = never. Set both from **`/todo` in General → Settings**, or by hand — the way for an instance without a General topic (a Jira-only one). Leave it out and on / 60 apply |
| `compaction` | How the bot compacts its conversations ([Commands](docs/commands.md#compact_on_idle)): `{ "idleMinutes": 30, "contextCapTokens": 400000, "skillsGivenTwiceAlert": true }`. `idleMinutes` and `contextCapTokens` are defaults for conversations without their own choices. `idleMinutes` — a live conversation is compacted this long after the last message from a person, whatever its workers and scheduled runs did since (0 to 240; `0` = only the ~55-minute idle mark; 30 when left out). `contextCapTokens` — the `autoCompactWindow` a Claude agent gets by default, so Claude Code compacts by itself when the context nears it (100 000 to 1 000 000; left out = none: the model's full window while idle compaction is on); a running agent gets it at its next start. `skillsGivenTwiceAlert` — `true`: a silent dev warning in the topic when a compaction gave the agent a skill's full text twice (left out = off; it is logged either way). Set them from **`/compact_on_idle` in General** (a tap writes the file), or by hand — the way for a Jira-only instance |
| `accountLoad` | The load the bot lets onto the Claude accounts ([Commands](docs/commands.md#accounts)): `{ "maxPerAccount": 3, "maxWorkersPerConversation": 3 }`. `maxPerAccount` — at most this many places in use at once on one Claude account (a conversation whose turn runs there, a detached `claude` worker under it, a pick held for a worker about to start); new conversations, cold wakes and new workers go to the account with the fewest in use, a person's message is never held. `maxWorkersPerConversation` — at most this many detached workers one topic or issue runs at once (any accounts, either CLI). Whole numbers from 0 to 20, `0` or left out = off. Set them from **`/limits_autoswitch` in General**, or by hand. The bot writes what it counts to `DATA_DIR/account-load.json` every 30 s for `charness claude-profiles` |
| `jiraIssueUpdates` | The guard on one Jira issue's updates from comments ([Jira setup](#jira-setup)): `{ "perHour": 20, "per24h": 100 }` — past either, new comments on that issue wait until that window has room again, then reach the agent together; nothing is lost. It is there for a loop (an account that comments as the agent's own tools), never for busy work. Whole numbers from 1 to 10 000, each optional; set by hand — read at the next poll, so a raised number also releases an issue that is waiting. Leave one out and its default (20, 100) applies |
| `runnerHost` | The address paired runners dial to reach this machine's ssh server: `{ "host": "203.0.113.5", "port": 22 }`. **`/runners` in General** asks for it the first time you pair a machine (proposing this machine's public address when it answers with its own ssh key) and keeps it; it can be edited by hand. Leave it out and `/runners` asks again |
| `openCodeWorkerRoot` | Optional absolute path to the `opencode-worker` directory containing `accounts.json`, e.g. `"/srv/opencode-workers"`. For [ChatGPT limits](docs/commands.md#limits), prefer the registered OpenCode 2 worker with the same ID (`default` or the named login’s folder ID). Requires Node’s built-in SQLite support (on by default from 22.13). Without the setting or a usable worker login, Charness uses the original OpenCode login. |
| `devOnlyTopic` | For a live check of a second instance (a test bot) in a group another instance serves: `{ "chatId": -1001111111111, "topicId": 42 }` (the forum topic's id; General is 1). The instance handles ONLY that topic: it reacts to nothing in General or any other topic, posts nothing there and starts no agent there. Jobs, reminders and unanswered requests elsewhere wait, as under `ignoredTopics`. It is about Telegram only: an instance that also serves Jira keeps serving Jira. Set by hand, applied at the next message or post, no restart. Excludes `ignoredTopics`. Off by default |
| `ignoredTopics` | The other side of such a check, for the everyday instance: `[{ "chatId": -1001111111111, "topicId": 42 }]`. The instance neither reacts to nor posts anything in those topics — no reply, no bind picker, no pins or status lines — and starts, wakes or compacts no agent there; it serves every other topic as usual. An agent already working there finishes its turn, unseen. A scheduled job, a check, a reminder or a resume after a usage limit that falls due there is not lost: it waits, and once the topic is served again it runs once, marked as late, one after another (a change of `/timezone` meanwhile does not drop it). A request an agent there has not answered waits too: nobody reminds the agent of it until the topic is served, then the usual reminders go on. Set by hand, applied at once. Off by default |

What a new Claude session starts with, first that exists: the topic's own `/effort` pick, the platform's default
(a Jira conversation: `effort` in `jira.json`, `high` when absent — Jira never reads `defaultEffort`), `defaultEffort`,
then `medium`. A change applies from each topic's next session start
or wake-up — running sessions are not restarted, and `/status`, the pinned banner and `/effort` show the level a running
session really uses, with the next start's beside it. OpenCode takes the same
level and runs the nearest variant its model offers (`ultracode` is the model's highest variant, `auto` sends no variant). In a topic, `/effort` shows the level and whether it is the topic's own or «as in General», and «As in
General» drops the topic's pick (a live session is brought to the default at once).

Before you go back to an older version of the bot, remove `questionWithdrawHours` from this file: that version does not know the key, so it
would take the whole file as broken and every setting as not set.

The file is checked strictly: an unknown level or a mistyped key is logged once as `[Settings] settings.json
defaultEffort: …` (naming the field, never echoing a value) and the built-in defaults apply until it is fixed — a
stale copy of an earlier valid file is not used. A `/effort` tap in General over a broken file replaces it. The one
exception is `devOnlyTopic` / `ignoredTopics`: while the file is broken, the last valid isolation stays in force — after a
restart too, and a setting saved from Telegram over the broken file keeps it. If the very first `devOnlyTopic` / `ignoredTopics` you
write is broken, there is no earlier one to keep: a running instance goes on as it was (with the line in its log), saves no setting
from Telegram over that file, and does not start again until you fix it (`[startup] settings.json …`).

### Required files structure

Launch `charness` from the parent folder that holds your project repos —
that `$PWD` is the work root, and every topic binds to a subfolder under it:

```
$PWD=/home/user/src                     ← run the bot here ($PWD = work root)
├── projectA/         ← Topic "projectA"        (claude)
├── projectB/         ← Topic "projB-frontend"  (claude)
│                     ← Topic "projB-backend"   (opencode)   ← one folder, two topics
│                     ← Topic "projB-refactor"  (claude)
└── projectC/         ← Topic "projectC"         (opencode)

Telegram forum supergroup
├── Bot is admin with can_manage_topics + can_delete_messages + can_pin_messages
└── Routes each topic by (chatId, threadId) → remembered in state.json
```

**What the bot remembers (`state.json`).** So a restart is seamless, the bot
saves which topic is bound to which folder, each topic's live agent session (to
re-attach it after a reboot), your per-topic preferences (agent, model,
reasoning effort, language, display verbosity), scheduled prompts, and the
paired group id. This file lives in `DATA_DIR` (default `~/.charness`) and
is written safely, so a crash can't corrupt it.

### Telegram environment variables

The settings of the Telegram surface; the ones every surface shares are under
[Environment variables](#environment-variables).

#### Set Before Launch

| Variable | Description |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Token from @BotFather. Telegram only: a Jira-only instance refuses to start with it set — see [Jira setup](#jira-setup) |

Start from the parent folder containing your projects: `cd ~/projects && charness`.
That `$PWD` is the folder the bot works in — nothing else to set for it.

**Access control.** There is no user allow-list. Whoever is a **creator or
administrator of the served forum group** may talk to the agent — read live from
Telegram (`getChatAdministrators`) and cached for 1h. Promote someone in the
group to grant access; demote/remove them to revoke it — the bot subscribes to
`chat_member` updates, so an admin change invalidates the cache and takes
effect immediately (the 1h TTL is only the fallback). The bot must be a group
admin itself (it already needs that to create topics and pin). Anonymous admins
can't be matched from their messages, so post non-anonymously. The DM surface
(when enabled) is gated separately: only the configured `OWNER_USER_ID` may
talk to the bot there.

**Who is who.**

| Role | Who | What they may do |
|---|---|---|
| **Owner** | `OWNER_USER_ID` | The DM surface. In the group the owner is an admin like any other. |
| **Admin** | Creator or administrator of the served group | Everything, in every topic — **including shell commands on the host** (below). Manages talkers with `/access`. |
| **Talker** | A member an admin added to ONE topic's list (or to General's, which is group-wide) | Talks to the agent in that topic only: text, voice notes, files, albums, answers to the agent's questions, and `/esc`, `/status`, `/whoami`, `/help`. Every other command, picker and wizard is refused. |
| **Anyone else** | Other members, strangers | Ignored, silently. |

**Letting someone talk in one topic without making them an admin** is `/access` (admins only, see [the command](docs/commands.md#access)): tap someone who wrote in the topic, reply to their message with `/access add`, or `/access add @username` — each grant shows the warning below before it takes effect. The lists live in `state.json`; a person who leaves the group loses every entry. A talker is **not** a read restriction: everyone in the group still READS every topic (Telegram has no per-topic read rights) — remove a person from the group to stop that.

> **Security model — group admin (or the DM owner) ⇒ shell on the host; a talker ⇒ the same, in their topic's folder.**
> The agents run with permission checks disabled (`--dangerously-skip-permissions` for Claude,
> auto-approve for OpenCode) and `/terminal` opens a raw `$SHELL` in the bound
> folder, so anyone who can talk to the bot can execute arbitrary commands as
> the bot's OS user. **An admin can do everything.** **A talker can make the agent run any command in that
> topic's folder** (never in a raw-shell topic, and their words reach the agent marked as theirs, so the agent
> can tell them from you — but that is a guard, not a sandbox). Only promote or add people you would trust with SSH
> access to that machine, and keep the served group itself private.

#### External Optional (Telegram)

| Variable | Default | Description |
|---|---|---|
| `ALLOWED_GROUP_ID` | (auto-pair) | Numeric forum supergroup id (`-100…`). Leave empty to auto-pair: with `OWNER_USER_ID` set, with the first forum group the **owner** writes in; without it, with the first forum group a group **admin/creator** contacts the bot from (id is saved to `state.json`; re-point with `/pair` — the owner only, or without one the creator of the group served now). A **name** is not accepted. A numeric value disables auto-pairing |
| `CHAT_MODE` | `both` | Which surface(s) this instance serves: `group`, `dm`, or `both` — see [Two surfaces](docs/backends.md#two-surfaces-group-topics-bot-dm-or-both) |
| `OWNER_USER_ID` | — | **Optional.** Numeric Telegram user id of the owner — leave it unset to run group-only (the DM surface stays inert; a group works fully without it). Set it to enable the owner-DM surface (**required** for `CHAT_MODE=dm`); with it set, the owner is also the only person who may pair the bot with a group (auto-pairing and `/pair`) |

**Localized in 12 languages** — the bot UI (commands, buttons, notices) speaks
中文, English, Français, ქართული, Deutsch, हिन्दी, 日本語, Português, Русский,
Español, Українська, Oʻzbekcha. The language is automatic per Telegram chat:
explicit `/language <locale>` override wins, then the sender's Telegram client
language, then the last supported Telegram locale seen for that chat, then
English.
Supported locales: `en`, `de`, `fr`, `es`, `pt`, `ru`, `zh`, `ja`, `hi`, `uz`,
`ka`, `uk`. Bare `/language` opens a single-message inline picker with each language
shown by its own name (endonym), sorted A→Z by English name, and a `🌐 Auto` button
(all 12 fit at once — no pagination). Tapping a language (or `🌐 Auto`) applies it, then the menu
disappears and a short confirmation stays in the chosen language;
`/language auto` returns a DM/group to automatic selection.

#### Advanced (Telegram)

| Variable | Default | Set only when |
|---|---|---|
| `SHELL` | `/bin/bash` | You want `/terminal` to open a different shell than your login shell (host env var, not set by the bot) |

## Jira setup

A Jira instance runs on its own — a `DATA_DIR`, a work root, a private tmux server and one env file. How the
connector behaves is described in [`src/connectors/jira/README.md`](src/connectors/jira/README.md).

1. Create a Jira account for the AI (its API token is the instance's only secret) and note its account id.
2. Recommended: create or choose a Jira group of the people whose words may steer the AI (for example
   `ai-trusted`), and give the AI account the *Browse users and groups* global permission so that it can read
   the group. Then the agent reads only the text and files of its members and of the apps you list in
   `trustedApps` (step 4), and only their hand-overs start it.
3. An instance of its own: a `DATA_DIR`, a `WORK_ROOT` with one folder per project, a private tmux server, and
   an env file that is the ONLY configuration it reads:

   ```bash
   # /path/to/jira-instance.env
   CONNECTORS=jira
   DATA_DIR=/path/to/jira-instance/data
   WORK_ROOT=/path/to/jira-instance/work
   TMUX_SOCKET_NAME=jira-instance
   OPENCODE_URL=http://localhost:4097   # a port of its own — the default 4096 is refused (other instances use it)
   JIRA_AI_API_TOKEN=...                # referenced by jira.json below, never written there
   ```

4. `DATA_DIR/jira.json` — the allowlist, the trusted group and the credentials (`${VAR}` expands from the env file; an unknown
   key is an error):

   ```json
   {
     "site": "example.atlassian.net",
     "email": "ai-account@example.com",
     "apiToken": "${JIRA_AI_API_TOKEN}",
     "accountId": "<the AI account's id>",
     "projects": {
       "PROJ": { "folder": "proj", "triggerStatuses": ["In Progress"], "extraFields": ["customfield_10042"] }
     },
     "trustedGroup": "ai-trusted",
     "trustedApps": ["<an app account's id>"],
     "wakeOnMention": true,
     "mentionMode": "answer",
     "wakeOnComment": true,
     "pollIntervalSeconds": 30,
     "runBudgetPer24h": 5,
     "model": "opus",
     "effort": "high",
     "operatorIssue": "OPS-12",
     "operatorAccountIds": ["<your own account's id>"]
   }
   ```

   `trustedGroup` (optional, but without it everyone who can edit or comment steers the agent) is the group's
   NAME — one group per instance; a team with several trust circles runs a second instance. The instance
   resolves it to the group's id at start, so renaming the group while it runs keeps working, and reads its
   members again whenever its last read is older than 5 minutes: a removed member loses the AI's trust within
   that time. List only projects where only your team can write, and where no automation acts on text or
   actions from outside it — an e-mail handler, a portal form, a copy from another project, a rule that
   hands an issue to the AI when someone outside the team acts: the text and hand-over of an app or automation
   you trust (see `trustedApps` below) are trusted, so such a rule brings that outside text, or that person's
   hand-over, to the agent. Nor list a
   project where anyone outside the team holds the *Edit all comments* permission: Jira Cloud keeps no history
   of a comment's edits, so a comment is judged by its author and its LAST editor only — an outsider's edit of a
   member's comment, followed by a member's own edit, reads as trusted.

   `trustedApps` (optional, needs `trustedGroup`) is a list of Jira **account ids of app accounts** — the
   integrations and automations (`accountType` `app`) whose text may steer the agent and whose hand-over may
   start it. The group of a site often holds dozens of app users (chat, mail, error-tracking and help-desk
   integrations) that can relay text written by outsiders into an issue, so with the key set an app is trusted
   only when its id is listed — being a member of the group is not enough — and any other app is treated exactly
   like a person outside the group: its text is withheld, its hand-over starts nothing, its mention is ignored.
   `[]` trusts no app. Each app that is not listed is written to the log once, the first time it acts on an issue,
   with its name and account id (`[jira] app "<name>" (account id "<id>") is not in trustedApps: …`), so you can
   copy the ids to trust from there. To find an app's id beforehand, search the site's users by the app's name
   (`GET /rest/api/3/user/search?query=<name>` answers each match's `accountId` and `accountType`, an app's is
   `app`) or look it up in the admin user list; `GET /rest/api/3/user?accountId=<id>` confirms an id you hold.
   Absent, every app is trusted as before, and the start logs one warning that names the key; with no
   `trustedGroup` the key is refused — without a group everyone is trusted anyway. A listed id adds no trust
   to a person's account: people stay trusted by membership alone.

   `wakeOnMention` (optional) decides whether an @-mention of the AI account in a comment wakes it, without the
   issue being handed over; absent, it is on exactly when `trustedGroup` is set, and `true` without a group is
   refused — without one, anyone who can comment could start the AI.

   `mentionMode` (optional, needs `trustedGroup` for `"act"`) decides what such a mention asks of the agent:
   `"answer"` (the default) — an answer only, it changes nothing; `"act"` — when a trusted person's comment
   explicitly asks it to do something (create or split issues, take a transition, change the assignee, take up the
   work), it does it as its own rules allow, whatever the issue's status and assignee, and a question is still only
   answered. An acting mention counts as a task agent (see below) and still hands nothing back. The agent's rules
   (its project's `CLAUDE.md`) decide what it may do; the start logs which mode is on.

   `wakeOnComment` (optional) decides whether a comment on an issue HANDED to the AI — assigned to it in one of its
   trigger statuses — reaches the agent: a comment by a trusted person (not an app's or an automation's) while the
   AI works on the issue is added to that work at the end of its current step, and one written after it finished,
   while the issue is still assigned to it, starts a new request — and one written while it worked that reaches it only
   after its answer handed the issue back still gets to it, answered by a comment. Absent, it is on exactly when
   `trustedGroup` is set; `true` without a group is refused; `false` keeps the old behaviour, where such a comment
   reached the agent only with its next hand-over. The start logs which. **The agent must comment only as the AI
   account** (the `answer_request` tool does): a comment it writes in Jira under any other account of the trusted group —
   an operator's token in its own tools, say — comes back to it as a person's comment, and then its answer, and so on.
   As a guard, an issue gets at most 20 such updates in an hour and 100 in 24 hours (`jiraIssueUpdates` in
   [`settings.json`](#instance-settings-settingsjson); a raised number releases a waiting issue at the next poll); past
   either, new comments wait until that window has room again and reach the agent then, and one line goes to the log
   saying until when. The issue gets one comment from the AI saying so, naming the window, at most once a day for each
   window: comments that keep coming wait again the same way without another one.
   A comment on an issue the AI created or took up while working on ANOTHER issue goes to that work; the AI answers
   its author on the commented issue with a comment of its own.

   `projects` maps each served project key to its folder under `WORK_ROOT` and the status names in which an
   assigned issue is a request; the agent loads that folder's project memory (`CLAUDE.md`, `.claude/`, … in it
   and in every parent) like any Claude Code session, while your user-level Claude setup stays out of its
   sessions — except that for a folder under HOME that walk reads `~/.claude/CLAUDE.md` back in.
   `pollIntervalSeconds` is 10–600 (default 30);
   `runBudgetPer24h` defaults to 5; `model` and `effort` set the sessions' Claude model and reasoning effort
   (optional; absent → `opus` and `high`, either key overrides only its own default). `extraFields` (optional,
   none by default) names fields by id (`customfield_…`, or a system one like `duedate`) the agent should see next to the standard
   ones, shown under their site name; an id the site does not list is logged at start and left out. `repos`
   (optional) lists the repositories the project's issues work on, by folder name (`["example-repo"]`): the
   [shared todo lists](docs/commands.md#shared-todo-lists) put the conversations of projects that share a name on one
   board, together with the Telegram topics on a repository folder of that name; projects without `repos` share one
   board for the whole instance. `agentBinaries` (optional, host runtime) maps a tool name to the absolute path of an executable — for
   example `{ "ffmpeg": "/opt/tools/ffmpeg" }` — which is checked at start and put on the agents' PATH. `adapter` is `claude-json-stream` (the default — the agent process is stopped when an issue
   idles) or `claude-per-turn` (stopped after every answer); either way the issue's conversation sleeps between
   requests and the next request resumes it.

   `operatorIssue` (optional) is the instance's channel to YOU, the operator — what General is on Telegram: an issue the
   bot comments on when something needs you, such as a Claude account of the AI that is signed out or whose sign-in its
   organization refused (which account, the CLI's own words, where its issues went or that they wait, and how to sign it in
   again: `CLAUDE_CONFIG_DIR=<its folder> claude auth login` on the host, as the instance's OS user — `claude auth login`
   for `default`), and once more when it is signed in again. Pick an issue the AI account can see and comment on, in any
   project; it need not be in `projects`. The issue is the bot's own: whatever happens on it — a hand-over, a comment, a
   mention — never starts the AI. `operatorAccountIds` (optional, needs `operatorIssue`, 1–5 account ids) are mentioned in
   each comment that asks you to act, so Jira notifies you; a comment that only says things are fine again mentions nobody.
   Without `operatorIssue` such news goes only to the log (`[accounts] …`).

   **How many agents run at once.** The AI works on at most 5 issues at the same time, all projects together — set
   `taskAgents.maxConcurrent` in [`settings.json`](#instance-settings-settingsjson) (`0` = no limit; read without a
   restart). An issue handed over beyond that gets one comment saying it is queued, stays assigned to the AI and starts by
   itself when an agent hands its issue back — the one of the highest Jira priority first (by its place in the site's
   priority list, which the AI account reads; an issue without a priority counts as the middle one), and of one priority the
   one that waited longest — also across a restart. A priority changed while an issue waits moves it at the next poll; an
   agent already working is never stopped for a higher priority — except for the top one (Highest): a Highest issue that finds
   every slot in use pauses one working issue (not one a person touched in the last 30 minutes; one of a project running several
   first, else the lowest priority, the most recently started), which gets one comment, keeps its work and resumes by itself
   when a slot frees up. With `taskAgents.projectBalance` on (and a `trustedGroup`, so a reply is read), a project with nothing
   running goes first within its priority, and its first waiting issue gets one comment from the AI offering its requester a
   slot now, by pausing the most recently started issue of a project that runs several; a reply «take the slot» does it, «not
   urgent» or no reply leaves the queue order. A comment that
   starts a request and an acting mention (`mentionMode: "act"`) wait the same way; an @-mention that only answers is never
   held back, and a lower number never stops an agent that is already working.

   **Comment threads.** The AI follows Jira's threaded replies. A comment written as a reply reaches the agent marked
   as one, with the start of the comment that opened the thread, and the agent's answers to a request a reply opened go
   into that thread — so do the notices about it (queued, over the budget). An answer that replies to a comment goes
   into that comment's thread; anything else is a new comment, as before.

   **One progress comment per request.** While the AI works it may send interim notes. They do not fill the issue: the
   first note of a request is a comment, each next one **edits** that comment to the newest text and ends it with a line
   saying when it was last updated (UTC) — in the same thread, and without notifying anyone (an edit is not news). The
   question or final answer that closes the request is a new comment, as before, and every progress comment of the request
   (an earlier one a person's comment interrupted included) gets a line on top saying it held interim notes and the answer
   (or the question) is in a newer comment — so none still reads as work under way once the work is done; a later
   request gets its own. A note that carries files, or replies to a comment (which notifies its author, an
   edit would not), or is too long for one comment, is a comment of its own. If Jira refuses an edit (the comment was
   deleted, or the AI account may not edit its own comments — *Edit own comments*), the text is posted as a new comment
   instead, and that one is kept up to date from then on. The bot's note that the AI waits for a usage limit to reset
   is kept the same way: a later wait of the same request edits it. An edit by the AI account never wakes the agent.

   **Scheduling.** The agent in an issue can schedule itself (`schedule_create`) and watch the workers it launches: it ends
   its turn and the bot wakes it in the same issue when a worker is done. Nothing of it is written on the issue — no
   announcement, no status line — because a Jira comment always notifies the requester and the issue's watchers; the agent
   comments only through its answers. The jobs live in `state.json` and survive a restart.

   **Screenshots and videos in answers.** The agent can attach files of the project folder to its answer: they are
   uploaded to the issue and shown in the answer's comment — an image shown, an H.264 `.mp4` playing, anything else
   linked. The AI account needs the *Create Attachments* permission in the project, and attachments must be on for the
   site; a file over the site's upload limit is refused.

5. Start it with a clean environment, so nothing of the calling shell reaches it:

   ```bash
   env -i HOME="$HOME" PATH="$PATH" LANG=C.UTF-8 ENV_FILE=/path/to/jira-instance.env charness
   ```

   (In a checkout, `scripts/run-isolated.sh /path/to/jira-instance.env` does the same.)

   The start refuses a missing `ENV_FILE`, `TMUX_SOCKET_NAME` or `jira.json`, an `OPENCODE_URL` on the default
   port, a `TELEGRAM_BOT_TOKEN` or any `ATLASSIAN_*` variable when Telegram is off, a token that belongs to
   another account, an unknown project or status, a `trustedGroup` the site does not have or the AI account
   may not read, a `trustedApps`, a `wakeOnComment: true` or a `mentionMode: "act"` without a `trustedGroup`, an
   `operatorIssue` that is no issue key or that the AI account cannot see, `operatorAccountIds` without an `operatorIssue`, and a
   `DATA_DIR` holding another surface's state. An unreachable Jira does not refuse the start —
   polling backs off and resumes.

The agent sessions of a Jira instance run without the user-level Claude settings, hooks and skills, with the
bot's MCP server only, without the native question tool, and with an environment reduced to a short allowlist
— the Jira token is not in the agent's environment. The agent still runs as the instance's OS user and can read
the instance's env file and `DATA_DIR`, so run the instance under an OS user that holds nothing else, with an AI
account that sees only the allowlisted projects. **A production Jira account runs only in the Docker container**
([Run with Docker](#run-with-docker)): there the agent can still read the instance's env file and `DATA_DIR`,
but nothing of the host outside the container's mounts. Module details: `src/connectors/jira/README.md`.

## Alternatives

The npm install above is the way to run Charness; this is the alternative to it.

### Run with Docker

Choose this over the npm install for **isolation** — the agents reach only the folders you mount — or for **a ready
environment**: the image brings Node 22, tmux, git and ffmpeg, and the bot installs Claude Code and OpenCode the first
time it starts each, so the host needs only Docker and a clone of this repository.

The whole bot runs in one container: the bot itself, tmux, every agent it starts (Claude Code in any backend,
`/terminal`, OpenCode and its server) and the bot's MCP server. Everything works as on a host; the host only
lends the container the folders it mounts, so the bot and its agents see nothing else of the machine.

```
host                                        container charness-<instance>
your config directory             ──────▶    the bot (hot mode) + a restart loop;
  (instance.env and stt.json)                the env file is read, stt.json is written
DATA_DIR, WORK_ROOT               ──────▶    tmux, the agents, OpenCode, the bot MCP
a clone of this repository        ──────▶    /opt/charness
the agents' home folder           ──────▶    /home/charness: their Claude / OpenCode
                                              login, sessions and CLI installs
```

1. **Image and checkout.** Clone the repository for the container (a full clone of its own, not a worktree and
   not the checkout a host instance runs from) and build the image from it:

   ```bash
   git clone https://github.com/olosegres/charness /srv/charness/checkout
   cd /srv/charness/checkout && docker build -t charness -f docker/Dockerfile .
   ```

   The image holds only system tools (tmux, git, ffmpeg, ripgrep, …) and the yarn the checkout's `package.json`
   names (build from the checkout's root, which is how the build reads it; rebuild after a yarn bump so no
   container has to download it). On first start the container installs the checkout's dependencies for the
   image and builds it; the bot installs Claude Code and OpenCode into the agents' home.
2. **Instance config directory**, with the env file as for a host install inside it (`TELEGRAM_BOT_TOKEN`,
   `DATA_DIR`, `WORK_ROOT`, …): `/srv/charness/config/instance.env`. It stays on the host and the **directory** is
   mounted writable, not just the file: the voice settings (`stt.json`, with the speech-engine API keys) and the instance settings (`settings.json`) are saved
   beside the env file, and a container's own disk is gone when the container is re-created. Every host path the
   env file names (`DATA_DIR`, `WORK_ROOT`, `TMUX_TMPDIR`, …) is mounted at the SAME path, so `state.json`,
   sessions and file paths stay valid inside and an instance can move between host and container unchanged.
3. **Run** (or use `examples/docker-compose.yml`):

   ```bash
   docker run -d --name charness-main --hostname charness-main \
     --restart unless-stopped --stop-timeout 60 \
     -v /srv/charness/checkout:/opt/charness \
     -v /srv/charness/home:/home/charness \
     -v /srv/charness/data:/srv/charness/data \
     -v /srv/projects:/srv/projects \
     -v /srv/charness/config:/srv/charness/config \
     -e ENV_FILE=/srv/charness/config/instance.env \
     charness
   ```

   No port is published: Telegram is long polling, and the bot's MCP server and the OpenCode server listen on the
   container's own loopback. Keep the `--hostname` fixed and unique per instance: the instance lock tells its own
   restarted container from another machine by it.
4. **Log the agents in once**, with the account the agents should use (a separate one is best):
   `docker exec -it charness-main claude`, then `/login` (or `/login` in a topic). OpenCode: `/accounts` → ➕ Add in a
   topic, or `docker exec -it charness-main opencode auth login`. Never copy your own `~/.claude` login in:
   a second holder of its refresh token can log the first one out. For git, put a `.gitconfig` and an SSH key of
   their own into the agents' home.

Running it:

- **Restart the bot only** (agents keep running and are adopted): `docker exec charness-main
  charness-restart-bot`. A crashed bot is restarted by the container after 20 s.
- **Update the bot**: it updates itself (`/update` in General, [Updating](#updating)): the mounted checkout is pulled when
  no agent is working, hot mode reloads the worker, and a change to `src/cli.ts`, `src/cli/hot.ts` or `nodemon.json`
  makes the supervisor re-execute itself — the same process, so the container's entrypoint sees no exit and no restart
  delay. By hand: `docker exec charness-main /opt/charness/scripts/self-update.sh`; an old supervisor (one that predates
  re-exec) says once that it needs the bot restart above. **Update Claude Code / OpenCode**: they update themselves in the agents' home, or
  `docker exec charness-main npm install -g @anthropic-ai/claude-code` / `… opencode-ai`.
- **A container restart is a reboot**: every agent process ends; each conversation resumes with its next message.
- **Rootless Docker** (recommended): the container's root is your user, so everything written on the mounts is
  yours. **Rootful Docker**: add `--user "$(id -u):$(id -g)"` and give that user the agents' home.
- **Upgrading a container made with the single-file mount** (`INSTANCE_ENV_FILE`, the env file mounted `:ro`): move the
  env file into a directory of its own, mount the directory as in step 3 and set `ENV_FILE` to the file inside it. Until
  then `stt.json` sits on the container's own disk and is lost when the container is re-created; the bot says so at boot
  (`[STT] … is on this container's own disk`).
- **Moving a host instance in**: stop it first (the lock refuses a lock written on another host), mount its
  folders at their paths, and copy its conversations' folders from `~/.claude/projects/` into the agents' home
  `.claude/projects/` — without them each conversation starts a fresh session on its next message.
- **What the agents can read**: everything mounted, the instance env file with its tokens, `DATA_DIR` and the
  checkout included. The container keeps the rest of the host out of reach; running the agents as a second user
  inside the container would close that gap later.
