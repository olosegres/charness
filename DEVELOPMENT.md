# Development

Architecture and local-development notes for Charness. User-facing setup
lives in the [README](README.md); [`CLAUDE.md`](CLAUDE.md) is the short
project map for agents, and each module's behavior is documented next to the
code (`src/<module>/README.md`).

## Architecture

The per-topic folder layout is in [SETUP.md](SETUP.md) under
[Required files structure](SETUP.md#required-files-structure).

Routing key is `(chatId, threadId)` everywhere. Per-thread state lives in
`${DATA_DIR}/state.json` (atomic writes with `fsync`, archived on
corruption). Bot-owned tmux sessions are named per backend —
`claude-<chatId>-<threadId>` (Claude tmux-scrape, deprecated), `cjson-…` (the Claude
json-stream host process), `term-…` (terminal) — see
`src/utils/tmuxSessionName.ts`; opencode sessions are keyed by the same
`<chatId>:<threadId>` string. Two topics on the same folder stay independent.

### Connector pattern (the platform seam)

The core never speaks to a chat platform directly. It consumes normalized
`InboundEvent`s and emits semantic `OutboundContent`, both addressed by a
platform-agnostic `SessionKey`. Telegram is the first connector; adding a
tracker or Teams surface means adding a directory under `src/connectors/`, not
editing the core.

```
Telegram  <->  connectors/telegram/  <->  bot.ts  <->  AgentAdapter <-> { Claude CLI (tmux scrape, deprecated) |
                 inbound.ts               (core)          │              Claude CLI (stream-json) |
                 outbound.ts + output/      │             │              OpenCode (HTTP+SSE)      |
                 sessionKeyCodec.ts         │             │              Terminal ($SHELL in tmux) }
                 renderAgentHtml.ts         │             │
                 messageSplit.ts            │             └── state.ts  (bindings, claudeSessionId,
                 fileIntake.ts              │                            opencodeSessionId, messages,
                 fileSendGateway.ts         │                            MCP per-thread overrides)
                 updateDispatcher.ts        │
                 language/timezonePicker.ts │
                                            │
      platform/inbound.ts  ─────────────────┤
      platform/outbound.ts ─────────────────┤
      platform/commandRouter.ts ────────────┘
      (the contracts — no platform library may be imported here)
```

A test (`src/__tests__/platformBoundary.test.ts`) fails if any module outside
`src/connectors/telegram/` imports the Telegram library; `src/bot.ts` is the one
explicit, documented exemption still awaiting decomposition.

- `platform/` holds the CONTRACTS: `InboundEvent`, `ConnectorInbound`,
  `OutboundContent`, `OutboundHints`, `ConnectorCapabilities`,
  `ConnectorOutbound`, and the neutral command router.
- `connectors/telegram/` holds the IMPLEMENTATION: telegraf types, the HTML
  dialect, message limits, inline keyboards, pins, the typing action, and the
  frozen `"<chatId>:<threadId>"` key spelling.
- A connector DECLARES its capabilities (`ConnectorCapabilities`) and content
  degrades through one shared rule (`platform/capabilityFallback.ts`) that every
  connector applies — a tracker has no pinning and no tappable buttons, so the
  options stay as the enumerated text the body already carries and the user
  answers by index. `src/connectors/test/` is a capability-configurable test
  double that makes those degraded paths reachable; it is TESTS ONLY.
- `OutputTransport` (`src/connectors/telegram/output/`) is a Telegram CHAT-MODE seam, one level
  below: picked once at boot by `CHAT_MODE`, group edit-in-place stream vs the
  owner-DM native draft "cursor". It is composed by the Telegram connector, not
  by the core.

### Adapter pattern

Each adapter implements `AgentAdapter` from `src/types.ts`:
- `startSession(key, workDir, args?, sessionId?)` / `stopSession(key)` / `resumeSession(key, workDir, sessionId, options?)`
- `sendInput(key, text)` / `sendSignal(key, signal)`
- events: `output`, `status`, `question`, `questionGone`, `thinking`,
  `toolResult`, `subagentStatus`, `apiError`, `started`, `stopped`, `closed`,
  `error` (all emit `SessionKey` first)

### Voice recognition (the engine chain and the local sidecar)

A voice note walks an ordered chain of speech engines read from `stt.json` (`src/stt/`). The local GigaAM engine is
the one engine that is a PROCESS of ours, owned by the bot like OpenCode's server but started on demand and stopped
with its owner:

```
voice note ──> transcribeWithEngines ──> engine 1 (local) ──ensure──> sttSidecarOwner ──> gigaam_sidecar.py
                  │   fall back on any      engine 2 (Groq)               │  adopt the record, or spawn;     (ONE process, 127.0.0.1:0,
                  │   failure, no retry     engine 3 (your URL)           │  hosted outside the bot's tree    token, idle exit)
                  └── last engine retries                                 └── DATA_DIR/stt/sidecar.json
owner = the `charness hot` supervisor (a worker reload keeps the sidecar) or the plain bot process;
the sidecar polls its owner and exits within ~2 s of its death, even after a SIGKILL.
```

### Self-update (the bot updates itself)

`src/selfUpdate/` (its README has the contracts) is an engine over ports: `updatePolicy.ts` decides, `updateEngine.ts` runs
the hourly check, the idle loop and the boot step against fakes in tests, `updateRuntime.ts` binds it to this process
(install kind, npm / git sources, host lock), `bot.ts` supplies the settings, the idle verdict and General. Three facts to
keep when touching the restart path:

- **A restart in place is `process.execve`** (the same pid) of `node <packageRoot>/dist/cli.js <original arguments>` with
  the environment as it was at launch — `cli.ts`'s FIRST import snapshots it, so an edited `.env` is read afresh. Nothing
  may be imported before `launchEnvironment`. A plain process keeps its `instance.lock` across an update's restart (the new image — the same pid and
  process start — replaces its own lock, also after a host rename); a boot rollback releases it first, for older code. In hot
  mode the data dir has no lock for a few seconds while a worker is replaced or the supervisor starts or re-execs (accepted).
- **The hot supervisor re-executes itself** when a file it loaded changed: at start it writes `DATA_DIR/hot-supervisor.json`
  (pid, start token, hash of every loaded `dist/` module); a new worker compares it with `dist/` and, at its idle point,
  sends `SIGUSR2` — only when pid and start token match. The supervisor stops `tsc -w` and nodemon, leaves the OpenCode
  server and the speech sidecar alone and `execve`s `cli.js hot`. A supervisor that predates this has no record and is
  never signalled (an unhandled `SIGUSR2` kills a process).
- **The hot supervisor guards its watcher** (`cli/tscWatchGuard.ts`). `tsc -w` learns of a changed source only from file-system
  events, and a burst — a pull of dozens of commits, then `yarn install` — overflows the inotify queue (`max_queued_events`,
  16384) while the compiler is busy: the dropped events leave the watcher with the OLD text of the files it missed (errors where an
  old definition meets new callers, or a clean report that emitted nothing); `touch tsconfig.json` re-reads none of them, only a
  new `tsc -w` does, and the worker keeps running the old build. Every 30 s the supervisor compares the idle watcher with the
  tree: a compiled source (`selfUpdate/emittedSource.ts`) a minute newer than its `dist/` output is a missed change — with "0
  errors" the WATCHER (not the supervisor, not the worker) is restarted at once, with errors a one-shot `tsc --noEmit` decides
  (clean there = the watcher is wrong). At most 3 restarts an hour, then it only says so; and a set of sources a restarted watcher still
  leaves newer than their output (a modification time in the future, a path `tsconfig.json` excludes that `emittedSource.ts` does not know —
  `emittedSource.test.ts` keeps the two lists equal) is reported once and not restarted for again. The flow `selfUpdateHotE2e` freezes the
  real `tsc -w`, overflows the queue and replaces a source: the change must still reach `dist/`.
- **`update-pending.json` is written BEFORE the switch**; every boot counts itself in (`cli/bot.ts`, once the instance lock is held and before the bot
  module is imported), the boot after two unconfirmed ones rolls back, the running bot confirms 60 s after launch.

The flows run it for real: `selfUpdateNpmE2e` (a loopback registry — `e2e/fakeNpmRegistry.ts` — and a real global install into
a temp prefix), `selfUpdateCheckoutE2e` (a checkout copy, a bare remote and a second clone — `e2e/checkoutFixture.ts`),
`selfUpdateHotE2e` (the real `charness hot`), `selfUpdateEntrypointE2e` (the image's own `docker/entrypoint.sh` and
`restart-bot.sh` with their paths pointed into a temp folder — the one thing it cannot run is the container itself). The
harness writes `settings.json` with `autoUpdate: off` for every instance, so no flow updates the checkout it runs from.

## Local development

```bash
git clone https://github.com/olosegres/charness && cd charness
yarn install
yarn setup-hooks  # once per clone: the commit-msg and pre-push hooks refuse a message that names a real account's folder
yarn dev          # tsx watch (fast dev — TS errors crash the process)
yarn typecheck    # strict tsc over all of src/, test code included
                  # (tsconfig.typecheck.json extends tsconfig.json)
yarn build        # tsc → dist/ (tsconfig.json; src/__tests__ is not emitted)
yarn test         # test:unit, then test:flows (node test runner + tsx); build
                  # first — some tests exercise the built dist/cli.js
yarn test:unit    # every file but the flows; each file must finish in 2 min
yarn test:flows   # the `*E2e.test.ts` flows, 16 files at a time (they mostly wait
                  # on their fakes, not the CPU); each file must finish in 20 min
                  # The flows keep unix sockets (the instance's tmux server, a runner's link)
                  # under TMPDIR, and Linux allows 107 bytes of path. An instance that would
                  # exceed it refuses to start, saying by how many bytes: that holds for the
                  # runner-link flows and for the flows that name TMUX_SOCKET_NAME (the Jira
                  # ones) once TMPDIR is over about 26 characters; most flows keep tmux's
                  # short «default» socket and have room to spare
yarn runner-lock  # after ANY dependency change: rewrite runner-scripts/runner-package-lock.json (the
                  # lock the runners install from, made from yarn.lock; fetches the sha512
                  # hashes of new versions from the registry). A unit test fails until you do
yarn hot          # hot-reload mode: tsc -w + nodemon on dist/ (also
                   # `charness hot` from anywhere) — a broken edit can't
                   # take the bot down; OpenCode generations stay outside the
                   # worker tree, so agent turns survive worker reloads
                   # (Linux/macOS; Windows hot mode is intentionally refused)
```

`package.json` pins one package of the tooling, `node-gyp/undici` to version 6 (`resolutions`). node-gyp builds `node-pty` when
you install a checkout on Linux; the undici 8 it asks for does not load on Node 22.12, the oldest Node Charness supports, so
`yarn install` would fail there. Drop the pin once that floor is 22.19 or higher. The npm package is not affected: npm brings
its own node-gyp.

To run your checkout as the global `charness` command instead of the npm package, `yarn install-link`
(= `yarn install && yarn build && npm link`) symlinks the command to this folder, so a later `yarn build` is picked up
without re-installing; `npm install -g .` installs a copy instead. Configuration and launch are as in
[SETUP.md](SETUP.md).

`yarn test:unit` also runs the STT sidecar's Python tests (`sttSidecarPython.test.ts` → `stt/test_gigaam_sidecar.py`,
no model needed). They want **`uv`** (an ephemeral environment with numpy and the pinned soundfile and av; the first run
downloads them, so it needs the network once) or a **`python3` that has numpy, soundfile and av**. Without either, or when
`uv` cannot reach the package index, a local run skips that test and says why; CI (`CI=true`, uv installed by the
workflow) fails instead.

The `charness runners` job flow (eight files that run side by side, each with a runner of its own — `remoteRunE2e.test.ts`, `remoteRunJobsE2e.test.ts` (background jobs, the refusals), `remoteRunCommandsE2e.test.ts` (the grammar: `run <runner|any>`, short job ids, refusals, `jobs`, old ids, short names, the old `charness remote-run` form) and the five `remoteRunLifecycle*E2e.test.ts` (interrupts, time limits, kill, `exec`, `clean`); the shared helpers are `remoteRunE2e/remoteRunFlowHarness.ts` and `remoteRunE2e/remoteRunLifecycleFlow.ts`) drives the built CLI against a throwaway loopback `sshd` (no root), `rsync` and a
private **Pueue** in temp dirs. It wants `sshd` (`openssh-server`), `ssh`, `rsync`, `pueue` / `pueued` 4.x on `PATH` and `yarn build`;
a local run without them is skipped with the reason, CI (`CI=true`) installs them (the workflow pins Pueue by checksum) and fails
without. A flow that is killed or times out cannot leave daemons behind: `remoteRunE2e/remoteRunFlowSweep.ts` ends what names its
layout, from the teardown, from a detached reaper and at the next start.

The paired-runner flows (`runnerLinkE2e.test.ts`, `remoteRunPairedE2e.test.ts`, `runnersScreenE2e.test.ts`) use the same loopback `sshd` as «the charness
host» (its `AuthorizedKeysFile` pointed at a temp `.ssh`) and `charness-runner` in a temp `HOME`, so they never touch the real `~/.ssh`;
`runnerServiceTakeoverE2e.test.ts` needs only real Pueue (the service manager is a recording stand-in). `runnerAdminLineE2e.test.ts` (the admin pairing line) also needs
`fakeroot`: root, a second account and the service manager are stand-ins in `runnerAdminLineE2e/` (`sudo` runs the line under `fakeroot`, `sudo -u <account> -H` hands a
command to the real user with the stand-in account's `HOME`, and plants a trap in the account's launcher that fails the flow if root ever starts it); everything else — the line's own `sh`, the download, the pairing, the install of the runner program (a stand-in `npm` that is a `#!/usr/bin/env node` script, run for real on a PATH without Node), the root step, the service install — is real. Same tools, same local skip and CI failure.

The OpenCode 2 real-binary tests (`yarn test:live`, left out of `yarn test`: every `*Live.test.ts` except those in
`src/__tests__/live/`, which need real accounts or engines and are run directly) run the PINNED OpenCode 2 binary
that `CHARNESS_OPENCODE2_BIN` names (never in the repo) on a throwaway store with a scripted loopback model; unset, they fail
with a message (on CI they are skipped). Every change to code that talks to OpenCode 2 runs them before its push. The harness
and its rules: `src/__tests__/openCodeV2Harness/README.md`.

Node applies `--test-timeout` to a whole test FILE (a `describe`'s own `timeout` cannot extend it), so a file that
hangs or leaves a process alive fails by name when its limit passes, instead of hanging the run. A long-running
flow file must be named `*E2e.test.ts` to get the flows' limit; `live/*Live.test.ts` is run directly (CLAUDE.md).
A flow's own time budget is that same limit less a teardown reserve (`getFlowDeadlineMs`, read from the process's
`--test-timeout`), so a flow that runs long fails first, at the wait that is late and with charness's output tail,
not with the runner's bare timeout. Run one flow directly with `--test-timeout=<ms>`.

A flow does not wait out the production windows in real time: its env file sets `CHARNESS_TEST_TIMINGS`, a JSON object
of named overrides (`src/testTimings.ts`: `telegramSendIntervalMs` — the global send pacer's 2 s, `telegramSendOperationDeadlineMs` — a send
queue call's 30 s deadline, `jiraPollIntervalMs` —
below the 10 s floor of `jira.json`, `requestTurnPollMs` — the wake-up engine's 10 s poll of the turns it watches,
`requestSweepIntervalMs`, `requestFirstPostRetryDelayMs` and `progressFollowUpMs` — the wake-up engine's minutes (its sweep, the first re-post retry, the 15 min before a progress note is followed up), `requestRestartWakeStaggerMs` — the 30 s between the wakes of tracker requests whose process a boot found gone, `limitProbeDelayMs` — the two-minute probe of an unconfirmed usage limit, `stateSaveDebounceMs` — `state.json`'s
500 ms save debounce (changes that keep coming are saved after 2 s all the same), `openCodeServerUpBudgetMs` — the OpenCode server's 60 s of retries, `openCodeServerRetryDelayMs` — the 5 min until the bot tries again to start one that something waits for, `openCodeSwitchIdlePollMs`, `openCodeSwitchIdleLimitMs` and `openCodeSwitchHotRestartLimitMs` — a change of the OpenCode version: its 5 s look whether the agents are done, the 2 h it waits for them and the 60 s a hot worker has to be replaced, `backgroundHoldMaxMs` — the 6 h the
agent's own pending work holds a json-stream process, `adoptedTailFirstReadMs` — the 300 ms from the boot's release of an
adopted json-stream session to the first read of its output, `todoReminderPollMs` and `todoReminderIntervalMs` — the todo
reminder's 10 s poll and the interval `settings.json` sets, `limitReminderIntervalMs`, `limitNoteQuietMs`, `limitNoteSummaryFloorMs` and `limitNoteEnginePollMs` — the accounts note's interval (`/limits_reminders`, off stays off), the 30 min a session must have been quiet for a turn start to carry its change summary, the 30 min between two summaries and the 60 s poll that hands a due reminder to a running Claude turn, `creditRecheckIntervalMs` and `creditRecheckPollMs` — the 24 h between two rechecks of a used-up API credit and the 30 min poll that finds one due, `scheduleMinFireIntervalMs` — the 5 min minimum between cron fires, `topicIndicatorSettleMs`, `topicIndicatorMinRenameGapMs`, `topicIndicatorSweepMs` and `topicIndicatorBootWaveDelayMs` — the 20 s a name must hold before it is written to a topic, the 60 s between two renames, the 5-minute sweep and the 5 s the boot's wave waits for the updates that waited, `checkStatusIntervalMs` — the 15 min gap between a passing check's status lines, `userIdleCompactionMs` and `userIdleSettleMs` — the user-idle compaction's window (in place of `settings.json`'s `compaction.idleMinutes`; Off stays off) and the 2 min it waits after a turn's end, `openCodeCompactHoldMs` — the 30 s a `/compact` on OpenCode holds the topic's next messages, `wakeSpacingMs`, `wakeQueueTickMs`, `wakeWaitNoticeMs` and `wakeQueueBootSettleMs` — the wake queue's 2 min between two cold wakes on one account, its 30 s tick, the 10 min before a topic's waiting line and the 10 s it admits nothing after a boot, `limitMarkRecheckMs` — the 30 min between two re-checks of the accounts' limit marks, `bindPickerClaimLimit` — how many `/bind` picker claims are kept (a count: 200), `toolRequestLimitMs` — the 30 min after which a tool server's request nobody answered is cancelled, `questionTellRetryMs` — the 30 s pause before the bot tells an agent once more to go on after the agent's server did not take it, `questionHourMs` and `questionSweepMs` — an hour of `/question_wait`'s time until an unanswered question is withdrawn, and the minute between two looks for one that is due, `postBusyPollMs` and `postWaitForIdleMs` — the 5 s poll and the 10 min wait of a prompt the bot delivers (a scheduled one) for a session whose turn is busy, `remoteRunLeaseMs`, `remoteRunRunnerPollMs` and `remoteRunProbeDeadlineMs` — the 45 s heartbeat lease, the 10 s poll of the wait for a paired runner and the 20 s deadline of the probe of the runners in `charness runners`, `tscWatchCheckIntervalMs` and `tscWatchStaleGraceMs` — the
hot supervisor's 30 s check of its `tsc -w` and the minute a source may stay newer than its output; the supervisor reads these last two, the `charness runners` job commands the three before them (the bot's `/runners` probe reads `remoteRunProbeDeadlineMs` too), the bot the rest).
It is the ONE test-only timing seam,
never a setting: unset, every window is the production one; a value may only shorten its window (each key is capped at its
production value); set, the boot prints `[test-timings] … overrides active`, and
an unknown key or a bad value stops the start naming it.

The Docker dev loop (never `docker compose restart` — it ignores
`depends_on`):

```bash
docker compose down charness && docker compose up -d charness   # examples/docker-compose.yml
docker compose logs -f charness             # tail logs
docker exec charness-main charness-restart-bot   # restart only the bot; agents keep running
```

### Walkthrough videos and screenshots (`yarn walkthrough`)

A user-visible change is judged by looking, and a green run does not show what a person would have seen. `yarn walkthrough record
<flow file>` runs a process-level flow (a `*E2e.test.ts` that starts the built bot against the fake Bot API and a fake agent) with a
recorder attached, and draws what it recorded: an H.264 `.mp4` of the whole run and, from a list you write, phone-size screenshots.

```bash
yarn build                                    # a flow runs the built bot
yarn walkthrough record src/__tests__/limitRemindersE2e.test.ts \
  [--config cfg.json] [--shots shots.json] [--out dir] [--no-video] [--browser /path/to/chrome] [--package 4.2.0]
yarn walkthrough render agent/tmp/walkthroughs/limitRemindersE2e/limitRemindersE2e.recording.json --shots shots.json   # redraw, no re-run
```

`--package <version>` installs the published `charness@<version>` into a temp folder and runs the flow on it instead of the
checkout's build: pictures for a guide show what a user has. The temp folder is the
whole project of that install: nothing is added to a project above it and none of its `.npmrc` is read, so `TMPDIR` may lie in a
checkout. The install gets no environment of yours but `PATH` and a given `npm_config_registry`, a home and npm settings of its
own, and runs no install script but `node-pty`'s native build. The flow then runs with your environment, as any flow does. A flow may also give the fake agent its answers
(`writeFakeClaudeScriptedAnswers` of `src/__tests__/e2e/isolatedCharness.ts`, `[{ prompt, answer }]`): the chat then shows a person's question and the
answer word for word, with no `[fake:…]` marks.

Nothing is drawn for a flow that fails. The output goes to `agent/tmp/walkthroughs/<flow>/` (the ignored temp dir) unless `--out` says
otherwise: `<flow>.mp4`, `<flow>.recording.json` (what the recorder saw; `render` draws it again with another config) and
`screens/<name>.png`. It wants `ffmpeg` on `PATH` and a Chromium for `playwright-core` (`npx playwright install chromium`, or an
executable named by `--browser`); keep `TMPDIR` short, as for any flow.

**The video** is 1280×720, one picture per change of the screen, held as long as the real time to the next one (between 0.7 and
3.2 s; a longer wait is shortened and said on screen). **The left columns are the operator's chat**: one column per topic, each message
as the fake Bot API holds it (the bot's on the left, without the marks of its Markdown or HTML, the operator's on the right, with the
inline buttons; a tapped one is outlined),
so what the topic shows or never shows is on screen. **The right column is what the agent read** and the user never sees: the
prompts it was sent (with the text the bot glued on), the results of its tool calls, what its hooks handed it and its answers. A
block that starts with `highlightMarker` (a note the bot hands the agent) is highlighted there, a card without one says so. The bar
below lists the flow's steps (one dot each: pending, running, passed) and names the running one.

**The config** (`--config`, JSON, all optional): `title`; `topics` — `[{ "thread": 111, "name": "Orchestrating topic" }]`, the columns
left to right (without it every topic with a message gets one: `General`, `Topic <id>`); `agentLabels` — a card's label by the key prefix
of its request (`{ "NOTE": "orchestrating" }`); `agentKeep` and `agentWidth` — how many cards stay and how wide the column is;
`highlightMarker` / `highlightName`. **The screenshots** (`--shots`, a JSON array): `{ "name", "thread", "match" (a regular expression for
the message's text), "keyboardMatch"?, "isOperatorMessage"?, "topicName", "subtitle"?, "caption", "before"?, "cutWidth"? }` — the first state of the
chat in which the message matches, cut at it with `before` messages (default 2) above it; a picker the bot later edits into its
confirmation is found as the picker. With `cutWidth` (390) the picture is the messages alone, that wide and as tall as they are, with no
name and no caption bar (`topicName` and `caption` are then not needed).

The recorder (`src/walkthrough/recorder.ts`) only reads: it wraps `it`, the fake Bot API's `start` / `stop` / `pushCallback` and reads
the fake agent's logs, and every wrapped method gives back what the original does, so a flow behaves as without it. The tool is dev
tooling: `tsconfig.json` leaves `src/walkthrough/` out of the build, and it is not in the package.

## Releases

Two workflows. **`.github/workflows/test.yml` (`Tests`)** runs typecheck, build and the FULL `yarn test` on every push to
`main`. **`.github/workflows/publish.yml`** releases charness to npm without anyone doing anything, and only from `main`:
its daily run or a manual dispatch. A tag cannot publish: the workflow has no tag trigger, its first step refuses any other event
and any ref but exactly `refs/heads/main`, and the `release` environment (the one npm's trusted publisher names) admits the `main`
branch only — which also stops an older copy of the workflow that a tag may still start —, so no commit outside `main` reaches npm. Every day at 05:17 (UTC — GitHub
starts a scheduled run when its load allows, in practice hours later; a release needed now is a dispatch) it decides by itself: nothing shipped changed → a green run, no tag, no publish; otherwise it checks the tests
of the commit it would release (below), checks and packs the package, publishes it to the `latest` dist-tag with provenance
(npm trusted publishing from the `release` environment, no npm token anywhere), and only THEN commits `chore(release): X.Y.Z`,
tags `vX.Y.Z`, pushes `main` and creates the GitHub Release from the CHANGELOG section. Red anywhere before the publish → no
publish, no tag, no push, the run is red; the next day's run tries again by itself. The logic is in `src/release/` (pure
`releasePlan.ts` and `testGate.ts` + the `cli.ts` wrapper, run by `tsx`, never built into `dist/`).

- **Jobs and rights**, in order: `gate` (the plan, the unfinished-release check below and the `Tests` gate; its outputs — the
  version, the tag, go or not — are what every later job goes by; the released commit is always the run's own `github.sha`) → `test` (only when no `Tests`
  run covers the commit: `test.yml` itself, called, with every install script; it hands on nothing but its result) →
  `package` (applies the version, checks the release is the tested commit plus its bump, builds, checks the contents and the
  publish dry run, packs; reports the tarball's sha256 and integrity) → `check-install` (the release commit merged LOCALLY into
  `main` as it stands — a conflict fails here, before the publish — and the tarball installed the way a user does, below) →
  `publish` (the only job with `id-token: write`: it checks out nothing and installs nothing but the pinned npm with no scripts —
  it checks the tarball's sha256 and publishes THAT file, `npm publish <tarball> --provenance`) → `release` (the only job that can
  write: `commit-release --prepare --tarball` makes the release commit — the tested commit plus `package.json`,
  `npm-shrinkwrap.json` and `CHANGELOG.md` taken out of the very tarball npm has (npm packs them byte for byte) —, the tag and
  the merge with a moved `main`, locally and without the token; then a plain `git push --atomic` of `main`, the tag and,
  when GitHub has none yet, `license-<version>`, and the GitHub Release. Its checkout keeps no credentials; the token is in the environment of the push step (git only) and the Release
  step (`gh`) alone. A step is not a boundary against code that ran earlier in the same job — such a process runs as the same
  user and could read a later step's environment —, so what runs there is pinned by hash: Yarn by `packageManager`
  (`yarn@4.9.2+sha512.…`, which corepack checks), its packages by `yarn.lock`, the actions by commit). Every job but `test` installs
  from `yarn.lock` with no install scripts (`--mode=skip-build`) and nothing from a cache. npm is pinned to an exact version in
  every job (`npm@11.21.1`, installed with `--ignore-scripts`); npm 12 reads no shrinkwrap and packs none — move past 11 only
  together with another lock (the package check refuses a tarball without `npm-shrinkwrap.json`). Every action is pinned to a
  full commit SHA (the version beside it in a comment): bump one by looking its release tag's commit up, never back to a tag.
- **When a release fails:** npm gets the version BEFORE the repository, so a failure leaves at most one half-done state, and
  only after the publish:
  - anything up to and including `publish` (the gate, the suite, a package or install check, a conflict with `main` that the
    `check-install` merge finds, the npm publish itself — OIDC, provenance, the registry): nothing is published, tagged or
    pushed; the next daily run (or a dispatch, or "Re-run failed jobs") starts that version over;
  - `publish` reached npm but its job failed, or `release` failed (a push refused — also by a `main` that moved in the seconds
    between the merge and the push —, a conflict with a commit that landed on `main` after `check-install`): **npm has a version
    the repository does not** (no tag, `main` still on the old version). Every later run then stops before publishing anything,
    naming the version, until the release is finished: in `gate` when it would release ANOTHER version (`check-registry`: npm
    holds a version, not the run's own, newer than the newest one both tagged and on npm — a tag npm never got does not count —;
    releasing past it would lose it for good, its bump moving `package.json` beyond it; a registry that does not answer is read
    again after 1 s and 3 s), in `package` when it packs another tarball of THAT version (npm cannot take it, and tagging it
    would be wrong); a run that packs the very same tarball goes on and finishes the release. To finish it:
    1. "Re-run failed jobs" on THAT run (within 7 days, the artifact's life; the version's provenance on npmjs.com links the run)
       — not "Re-run all jobs", which packs anew and, on another day, is refused: `publish` sees npm holds exactly its tarball
       and goes on, `release` commits, tags, pushes and makes the Release; a re-run after the push went through finds the tag
       and only makes the Release;
    2. by hand, when the re-run cannot finish it: on a checkout of the run's commit (the tested SHA, in the provenance),
       `npm pack charness@X.Y.Z`, then `yarn tsx src/release/cli.ts commit-release X.Y.Z --tarball charness-X.Y.Z.tgz --base <SHA>`
       (`--remote <name>` when GitHub is not your `origin`)
       — it commits that commit plus the tarball's version files and nothing else, merges `main` and pushes; a real conflict
       with `main` is resolved by hand, then push `main`, the tag and the `license-<version>` tag it created
       (`git tag --list 'license-*'`) —, and `yarn tsx src/release/cli.ts notes X.Y.Z > notes.md`,
       `gh release create vX.Y.Z --verify-tag --title vX.Y.Z --notes-file notes.md`.
  - A version with no release run — published by hand, or its tag only on another remote (a clone whose `origin` is not
    GitHub) — stops the runs the same way: push its `vX.Y.Z` tag to GitHub (the push only records it; it releases nothing).
- **The shrinkwrap:** `npm-shrinkwrap.json` (`src/release/hubShrinkwrap.ts`) pins the package's whole run-time tree as
  `yarn.lock` resolved it — every tarball by its sha512, `hasInstallScript` where the registry says so (or npm would not
  run `node-pty`'s install script from it) —, so `npm install -g charness` and the npm self-update install what was tested,
  with npm 11 and older (npm 12 resolves the ranges again). Run `yarn shrinkwrap` after every dependency change, beside
  `yarn runner-lock` (`releaseHubShrinkwrap.test.ts` fails until you do; it asks the registry only about packages it does not
  know yet). Its version is the package's: `apply` writes it, as `npm version` does, and `verify-delta` lets it differ from
  the tested commit in exactly those two lines. Those two lines sit between lines a dependency change never touches (`"name"`,
  `"lockfileVersion"`, `"dependencies": {`), so a dependency change that lands on `main` during a release merges with it
  (`releaseCliCommit.test.ts` holds that).

- **Tests gate:** the release does not run the suite again when the exact commit already passed. It asks GitHub for the
  `Tests` workflow's runs of that commit's SHA (the newest run of the commit decides): **passed** → go on; **no run at all**
  (a manual dispatch before CI ran) → the release runs the suite itself; **failed or still running** → the daily run
  releases nothing that day and ends green with the reason (a red head is not skipped over to an older green commit), a
  manual dispatch fails with it. The release commit may differ from the tested one ONLY in
  `package.json`'s `"version"` line, the two version lines of `npm-shrinkwrap.json` and `CHANGELOG.md`: `verify-delta` checks
  the diff in `package` before packing, and `commit-release --base` again before it commits (in `check-install` and `release`),
  and refuses otherwise.
- **Version** (Conventional Commits since the last `v*` tag): a `feat` that changes shipped code → minor; any other
  shipped change (`fix`, `perf`, `refactor`, `revert`, `chore`, …) → patch; `chore(release)` commits never count. A `!`
  after the type or a `BREAKING CHANGE:` footer in ANY commit makes the automatic run **fail**, naming the commits: a
  major is released only by dispatching the workflow with `bump=major`.
- **Nothing to release** (green, nothing tagged): no commits since the last tag, `HEAD` already tagged, or no shipped
  path in the net diff from the tag — `src/**/*.ts` outside `src/__tests__` and `src/release`, `stt/gigaam_sidecar.py`,
  `npm-shrinkwrap.json`, `LICENSE`, `licensing.json`, everything under `agent-plugin/`, and `package.json` only when
  `dependencies`, `bin`, `engines`, `files`, `main` or `license` differ. A docs-only or tests-only day, or a change and its
  revert, publishes nothing; README / SETUP changes reach the npm page with the next code release. A change to the license
  texts or the `license` field does count: it is a release (`releasePlan.ts` is the source of truth for both lists).
- **Manual run** (Actions → Release to npm → Run workflow): `bump` `auto|patch|minor|major`; `force` releases even when
  the skip rules say skip (never past the breaking-change guard of `auto`); `dryRun` does everything but the publish, the
  push and the GitHub Release — it runs `package` and `check-install` (the install and the merge with `main`) — and prints the
  plan, the CHANGELOG diff and the notes.
- **A chosen level or a release now:** the manual run above with `bump=patch|minor|major` — there is no other way in. A local
  `npm version` refuses (the `preversion` script says so): a version bumped and tagged outside the workflow would never reach
  npm, and its tag would mislead the next run's plan.
- **CHANGELOG:** `## Unreleased` becomes `## X.Y.Z — YYYY-MM-DD` (UTC date) with a fresh empty `## Unreleased`
  above; that section is the GitHub Release text and ships inside the package. Every entry of it — a top-level
  paragraph or `- ` bullet, in any `###` subsection — starts with a bold first sentence (`**…**`), and no line of it
  names a file of `agent/`, which is not published; the run fails, quoting the line, otherwise (`changelogFormat.test.ts` fails
  first on a commit that breaks it). An empty `## Unreleased` is filled with the `feat` / `fix` subjects.
- **The licence's fixed tag.** `LICENSE`'s second Required Notice line names the fixed copy of its text,
  `https://github.com/olosegres/charness/blob/license-<version>/LICENSE`, and every copy names its licence by it. Nobody
  tags it by hand: the release creates `license-<version>` on the release commit when GitHub has no such tag yet and
  pushes it with `main` and the `v*` tag. Before anything is
  published, `yarn tsx src/release/cli.ts check-license-tag` refuses a notice that names anything but
  `license-<version>` for the version in the title `# Charness License <version>`, and a `license-<version>` tag already
  on GitHub that holds another `LICENSE` text than the release: a commit that changes the
  terms gives the licence a new version (title, notice, `licensing.json`). Run by hand against another remote with
  `--remote <name>`.
- **Package check** before anything is published: the tarball holds `package.json`, `dist/cli.js`, `stt/gigaam_sidecar.py`,
  `runner-scripts/runner-package-lock.json`, `runner-scripts/ensureNode.sh`, `npm-shrinkwrap.json`, the agent plugin's manifest and
  orchestration skill, `CHANGELOG.md`, `README.md`, `LICENSE`, `licensing.json` (`requiredPackFiles`) and no `src/` or tests, and installed the way a user installs it — `npm install -g`
  from a loopback registry that serves the tarball and marks its shrinkwrap, as the npm registry does (an install of the
  tarball FILE ignores the shrinkwrap), dependencies passed on to the real registry — `charness --version` prints the new
  version and every package sits at the version the shrinkwrap pins (`yarn tsx src/release/cli.ts check-pack`, after
  `yarn build`; the `check-install` job runs the same install on the tarball `package` packed: `check-install --tarball`). `bin` paths are written
  `dist/cli.js`, never `./dist/cli.js`: npm >= 11.10 silently drops a "./" entry from the manifest it publishes (3.3.0
  reached the registry without its commands), so `check-pack` and `packageManifest.test.ts` refuse one, and
  `check-publish` (`npm publish --dry-run`, run in the package job) refuses a package.json
  that npm reports it would drop or rewrite anything from.
- **After a release** the clone is one commit behind `main`: `git pull --rebase` before pushing. A new CHANGELOG entry
  goes under `## Unreleased`; one that lands on `main` while a release runs stays there — the release's merge with `main`
  keeps everything added during the run under `## Unreleased` (`mergeReleaseChangelog`), where git alone conflicts on an
  entry added at the top and files one added at the end under the version that did not ship it. Only rewording or removing
  an entry that is being released conflicts: before the install check, the run fails with nothing published; after it, see
  "When a release fails".
- **The site's version pages** come from `.github/workflows/site.yml`, not from the release: it runs after every «Release to npm» run,
  whatever its result, and on pushes to `main` that touch what the site is built from (`src/site/README.md`). The release does not
  wait for it, and a red site build leaves the last good site up.
