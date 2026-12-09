# Troubleshooting

Known problems and their fixes. Check the bot first with `/doctor` (the system — native Windows or WSL — the install, the Bot API server, voice
recognition and the last voice note; admin rights, privacy mode of a non-admin bot, paths, CLIs) and paste its reply into a bug report —
check the reply before you paste it (it shows your home folder as `~`, but folder and project names stay); installing and
configuring is in [SETUP.md](../SETUP.md), the commands are in [commands.md](commands.md), the overview is the
[README](../README.md).

## Bot doesn't see text (Telegram)

Telegram sends a bot only commands and replies to it while privacy mode is on — unless the bot is a group **admin**, which
receives every message ([Telegram: privacy mode](https://core.telegram.org/bots/features#privacy-mode)). Fix: make the bot an
admin of the group (with `Manage Topics`, `Delete Messages`, `Pin Messages`). Without admin rights, disable privacy mode
instead — the flag is cached on join:

1. In @BotFather → `/setprivacy` → this bot → `Disable`.
2. Remove the bot from the group and add it back.

Verify with `/doctor` — the admin line is green, and for a bot that is not an admin the privacy line reports it as disabled.

## "The local Telegram Bot API server keeps this file on its own disk…" (Telegram)

You run your own Bot API server with `--local` (`TELEGRAM_API_ROOT` in [SETUP.md](../SETUP.md)): it hands each voice note and file
over as a path on its own disk, and the bot reads it from there. «The bot cannot see it there»: the bot runs where that path does
not exist — another container or machine, or the server's working folder (`--dir`) mounted at another path. Either make the folder
visible to the bot at the same path (in Docker, one volume mounted at one path in both containers), or — when the server runs on
another machine — start it without `--local`: it then serves each file for download, as `api.telegram.org` does, with the same
20 MB limit. «Not allowed to read it»: the server writes its files for its own user; give the bot's user read access to that folder
(a shared group, or run both as one user).

## `/bind` says "folder not found" (Telegram)

The folder you launched from doesn't contain a subfolder with that name (or
it's a symlink pointing outside it). Run `/ls` to see what's available, or fix
the host path. Path-traversal attempts (`../`, absolute paths,
NUL bytes, NFC-vs-NFD mismatches) are rejected by design — see
`validateSubdir` in `src/validation.ts`.

## "Missing right" / `/clear_messages` does nothing (Telegram)

The bot needs admin rights `can_delete_messages` and `can_pin_messages`
in addition to `can_manage_topics`. Open group settings → admins →
the bot → tick the missing boxes. `/doctor` shows the exact gap.

## Two instances on the same machine fight each other

You forgot to set distinct `DATA_DIR` and `OPENCODE_URL`. The bot logs
`[startup] DATA_DIR=<path>` on boot — if both instances log the same
path, give each its own `DATA_DIR` and `OPENCODE_URL` port and restart both.

## Claude opens a session picker instead of resuming

The 1.x adapter invoked `claude --resume` with no UUID and relied on the
interactive picker, which doesn't survive a non-interactive pty. 2.0
generates a UUID with `crypto.randomUUID()`, passes it via
`--session-id`, and resumes via `--resume <uuid>`. If you see a picker
anyway, your local claude CLI is older than 2.1.x — upgrade with
`npm i -g @anthropic-ai/claude-code` (the bot also auto-installs on
first use, see `src/installManager.ts`).

## OpenCode "address already in use" / "port … is in use … will not start another server"

Two instances on the same host with the same `OPENCODE_URL`, or something else holding that port. The bot
never starts a server onto a port that still takes connections: a server that answers its health check is
used as it is (a slow one too — a check with no answer is asked again, three tries of 2 s, before it counts),
and one it did not start that stays silent gets the error "OpenCode server port N is in use by a process that
did not answer its health probe … it will not start another server on the port" instead of a second server
that dies on the busy port. Only a refused connection proves a port free: a port that does not answer a connect
at all (a hung listener with a full accept queue) gets "port N is not known to be free" and no new server either. A server the bot started itself that stays silent on all three tries is stopped
and replaced. Pick a different port for the second instance (e.g. `4097`), or stop what holds the port.

"port N is in use by a server that requires a password the bot does not hold" means the server on the port answers 401
to the password the bot sends: the one saved in `DATA_DIR/.opencode-server-credential` for the server it started there
last, else your `OPENCODE_PASSWORD`. In hot mode a server the bot started itself is replaced instead, so this is one it
does not know as its own: another instance's, one you run with another password, or — without hot mode, where the server
outlives the bot — the bot's own after the credential file was deleted. Stop that server (`lsof -iTCP:N -sTCP:LISTEN` names it) and
the bot starts its own with a fresh password; or, for a server you run yourself, set `OPENCODE_PASSWORD` to its password
and delete the credential file, which is sent first.

"<dir> belongs to the running instance pid N (its instance.lock); this process … does not start, adopt or stop its OpenCode
server or write its files" comes from a process that is not the bot — a test, a script, a second `charness` — started with
the running bot's `DATA_DIR` (an agent's shell has it): it would have adopted or stopped the bot's OpenCode server, or
overwritten its credential and locked the bot out of it. `charness hot` started that way exits with "charness hot: <dir>
belongs to the running instance pid N …; this supervisor does not start on it" (a holder on another host — a shared disk
— cannot be checked from here, so the message adds "if it is already gone, remove instance.lock and start again"; a lock the same machine wrote since its last boot under another host name — a
renamed host, Linux — is checked like a local one). A lock
written in another pid namespace of the same host (a restarted container) counts as left behind: two live instances in two
containers of one host that share a `DATA_DIR` are not told apart — give each its own. The process neither adopted, stopped nor
started the bot's OpenCode server nor wrote its server files, and nothing of the bot's code it runs writes into that
`DATA_DIR`: a log line or a trace record is skipped, any other write — a delete or move of a folder that contains it included, and a save of `settings.json` or `stt.json` into the
config folder a running instance records in its lock — the instance of its own data dir, of the data dir its env file names (a
process with a `DATA_DIR` of its own reaches the bot's config folder through the bot's `.env` all the same) or of the default one;
an instance that holds its own data dir saves into its own config folder, also one it shares with another instance — fails with
"refusing to write <file>: <dir> belongs to the running instance pid N (its instance.lock), not to this process (pid M)". Only what agents record there on purpose passes
(`charness claude-profiles`, the bot's hooks in its agents), and the jobs the bot starts itself: the speech-engine install
is handed the bot's lock on its command line and installs into its data dir, also after the bot reloaded or restarted in
place meanwhile, before its first line included (one handed a lock that is not the bot's any more exits 4 and writes nothing) (a lock there with the same bot token held by a live process still counts as the bot's). A plain
`charness` keeps its lock across the restart after an update (a boot rollback releases it first: the version it restores may not
know a kept lock), and a process refused in a data dir once stays refused there until it holds that lock itself. In hot mode the
data dir has no lock for a few seconds while `charness hot` starts or restarts itself and while it replaces its worker: a process
that starts in that window with the bot's `DATA_DIR` is not refused (an accepted window — a bot that refused itself would be
worse). The bot knows its own lock by its pid and the time its process started, so a host renamed while it runs (macOS renames
with the network) never makes it refuse itself. Give it a `DATA_DIR`, an
`XDG_CONFIG_HOME` (OpenCode's plugin folder is under it) and an `ENV_FILE` (`settings.json` and `stt.json` live beside it) of its
own; a test file run by hand takes all three from `--import ./src/__tests__/globalTestSetup.ts`.
