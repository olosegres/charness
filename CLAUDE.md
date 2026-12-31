# Charness — agent guide

> **Keep this file a short map. Module behaviour goes to the module's `README.md`; do not add per-change notes here.**

> User-facing behaviour is in the public `README.md` (overview, use cases, feature map) and `docs/` (`commands.md`: one
> section per command; `backends.md`; `troubleshooting.md`), setup and env vars in `SETUP.md`, the architecture diagram in
> `DEVELOPMENT.md`, per-function detail in the code's own comments and tests.

> **Naming:** the product in prose is **Charness** (formerly TelegramCode; the repository is
> `olosegres/charness`; the npm package is **`charness`** since 3.0.0, up to 2.0.3 it was `telegramcode`). The CLI
> command is **`charness`** (`telegramcode` and the legacy `telegramCode` stay as bin aliases), the config
> `~/.config/charness/.env`, the default `DATA_DIR` `~/.charness`, the env vars `CHARNESS_*`, the Docker names
> `charness` / `/opt/charness` / `charness-restart-bot`. Use the new names in code, docs and messages. The old names
> (`~/.config/telegramcode`, `~/.telegramCode`, `TELEGRAMCODE_*`, `x-telegramcode-mcp-client-id`, the
> `telegramcode-compaction` plugin, the `telegramcode` image) survive ONLY as read-fallbacks in
> `src/legacyNames.ts` (+ the plugin / MCP header code and `docker/entrypoint.sh`) because instances hot-reload
> `main`: new wins, old is the fallback, set BOTH where a child may run old code, announce a fallback once with
> `[deprecated] <old> is deprecated, rename it to <new> (see MIGRATION_RENAME_TO_CHARNESS.md)`. The config and
> default data dirs are moved at a COLD start by `src/legacyMigration.ts` (symlink left behind, under the lock,
> never on a hot worker reload). A further rename follows the same pattern and ships its own migration guide.

## What this project is

A Telegram **forum-supergroup bot that proxies user commands and messages to agentic CLIs** — **Claude Code**
and **OpenCode** (plus a raw `$SHELL`). The bot has almost no "AI" logic: routing, session lifecycle,
translating chat input into the right call to the agent, and streaming the output back into the topic. The
same core serves a second surface — Jira issues (`CONNECTORS=jira`) — through the connector seam.

**Core mental model — the bot is a proxy/relay.** Most commands are *forwarded* to the agent:

- **Claude Code, three backends** (they share the on-disk transcript; `/claude_mode` switches a topic between
  them). `claude-json-stream` (DEFAULT) drives `claude -p` over stream-json as an EXTERNAL tmux-hosted process
  (FIFO stdin, tailed `stdout.jsonl`), stopped at the idle mark (`AGENT_IDLE_MINUTES`, 55 min); `claude-per-turn`
  is the same host stopped after every turn. A stopped conversation SLEEPS (id kept) and the next trigger resumes
  it through `ensureAgentSession`; a process is never stopped while it works (`checkIsWorking`: its turn, or its own
  background tasks / `CronCreate` jobs within a 6 h hold after its last turn — `utils/jsonStreamPendingWork.ts`; work
  that dies with a process anyway is told to the agent once — `utils/lostWork.ts`), and only a CLI
  ≥ 2.1.287 is auto-stopped (`claudeCodeVersion.ts`). `claude` (tmux-scrape, **deprecated and frozen**) drives the interactive TUI with
  `tmux send-keys` and scrapes it with adaptive `capture-pane` polling (300 ms while the pane changes, backing
  off to 1.5 s). `CLAUDE_SCRAPE_DEBUG=1` logs raw/filtered scrape chunks.
- **OpenCode** — a local HTTP server: prompts POST to `/session/:id/prompt_async` (with a
  `model: {providerID, modelID}` override) and ONE multiplexed `/global/event` SSE stream serves the whole
  server; each event is routed by its envelope `directory` + `sessionID` (child→parent lineage for
  sub-agents). A genuinely unroutable `question.asked` / `permission.asked` is logged loudly, never silently
  dropped.
- **Terminal** (`/terminal`) — a raw `$SHELL` in tmux, no AI.

Adding a feature: first decide *bot-local or proxied?* A feature that changes agent behaviour (model, effort,
prompt, interrupt) usually has one implementation per backend — keystrokes or control frames for Claude, HTTP
for OpenCode — and the backends expose it very differently (Claude has a real `/effort` slash command;
OpenCode encodes effort as the model's variant). **`/model` (`handleClaudeModel` / `setOpenCodeModel`) is the
reference** for a per-thread, per-backend, persisted setting. `AgentAdapter` (`types.ts`) is the seam;
per-backend controls are optional methods the bot checks before calling.

## Key concepts (project-wide invariants)

- **The operator runs ALL topics muted.** A plain bot message is silent; **pinning** pierces a muted topic
  (a notification, no sound). So the agent's question is PINNED until it is answered, closed or
  withdrawn — exactly one notification per question, re-pins are silent.
  Design any "the user must notice this" signal the same way.
- **An agent never waits on its question.** Asking makes an OPEN question at once (`state.json` `setAsideQuestions`, `commands/openQuestions.ts`): one message with
  buttons and a pin, and the agent's call returns «go on». The answer comes later as a message of its own (`deliverLateAnswerPrompt`), or in the operator's ordinary words: then the agent ends the question with `close_question`. Nothing may treat an open question as a
  blocked or busy agent. Only a tool server's request (OpenCode 2) and the tmux Claude's own question block. One nobody answers is WITHDRAWN after `/question_wait`'s
  hours (24; `commands/questionWithdrawal.ts`), whether or not anybody is there, one asked again too: the agent is told and decides (ask again, drop it, take the answer from the conversation), the bot has no rule of its own; a late answer still counts.
- **One topic ↔ one project folder ↔ one agent session; the bind is mandatory.** The folder is a subfolder
  of `WORK_ROOT` (unset → the launch `$PWD`) or that root itself (stored `.`); an unbound topic refuses every
  agent-facing action. General needs no `/bind`: without a stored folder it has the root (`getTopicFolder`), stored at
  its first agent start. Two topics may share a folder. For OpenCode the bind selects the server instance (`?directory=<workDir>`).
- **Topic talkers** (`topicTalkers.ts`, `bot.ts` `authoriseTopicSpeaker`). An admin can let a group member talk to the agent in ONE topic (or, from
  General's list, in every topic) without making them an admin. DEFAULT-DENY: `authoriseContext` stays the admin-only gate, so every command,
  button and module keeps refusing a talker; only the routes that talk to the agent or answer its questions ask the speaker gate, and the router's
  `isTalkerAllowed` flag opens `/esc` (+ aliases), `/status`, `/whoami`, `/help` (pinned by a test). A talker's text takes ONE early branch
  (`handleTalkerText`: no armed input step, no folder picker, no raw shell); their words reach the agent under an author mark,
  with line-leading `[` escaped so they can never pass for the bot's own headers (`utils/authorMark.ts`). Foreign words — forwarded or a
  talker's — are content, never control (`checkIsForeignWords`), except answering the agent's question (a button, or an
  option number or an option's own label in a reply to its message or right below it; a talker's other words are an ordinary prompt, never the answer), and that answer says who chose it
  (`getAnswerWithAttribution`). A talker can make
  the agent run anything in that topic's folder: adding one is trusting them with the bot's OS account.
- **Per-thread isolation.** Routing, sessions, prefs and history key on `SessionKey` `{platform, space,
  thread}`; each connector owns its serialisation (Telegram: the frozen `"<chatId>:<threadId>"`, which also
  names state fields, tmux sessions, `DATA_DIR` dirs). The core never parses a key.
- **Restart-safe.** State lives in `state.json` (+ per-thread JSON in `DATA_DIR`). A bot restart — hot mode
  restarts on every code change — must not kill agents: tmux sessions and the json-stream process are
  EXTERNAL and re-adopted at boot (json-stream replays the downtime tail from a persisted offset, and shows first the
  text the bot before had read but could not send — saved in one write with that offset: apart, a kill between the two told it twice or never —, `utils/shownAnswers.ts`; a json-stream
  process that is gone is NOT re-spawned — the conversation sleeps and its next trigger resumes it; an adopted
  process with a stale bot-MCP tool list is NOT stopped early: it follows the idle lifecycle — compaction at the idle
  mark, then the stop — and resumes with the current tools); OpenCode
  reconnects SSE, restores sessions by persisted id and goes on with an answer where the topic was shown it last (`utils/shownAnswers.ts`); a stale-version OpenCode server is replaced. Explicit
  `/quit`, `/quitall`, `/new` and leaving a folder RELEASE the persisted ids: no auto-reattach, still
  resumable via `/sessions`. tmux is REQUIRED for both Claude backends.
- **Startup-safe input.** Prompts typed while a session boots are buffered in memory and replayed in order
  (`startupPromptBuffer.ts`; `deliverPromptOrBuffer` is the one buffer-or-forward unit).
- **Output.** OpenCode streams continuations that APPEND to the message being rendered; a non-continuation
  always posts a new message (an in-place edit would replace interim texts). Sends are paced by ONE
  process-wide FCFS gate (1 send / 2 s across all chats) with a 3 s per-topic debounce; only typing and a few
  voice acks are unpaced — agent output never is. HOW output reaches a topic is chosen
  once at boot by `CHAT_MODE`: `group` (edit-in-place), `dm` (native draft cursor), `both` (DEFAULT, decided
  per chat off the `SessionKey`; `OWNER_USER_ID` required for `dm`, optional for `both`). Before any transport, `handleAgentOutput`
  hides the agent's `Answered via MCP.` closing line (`utils/answeredPhraseFilter.ts`; the phrase may stream in parts, so a text that may
  still become it is held until a part or a boundary settles it).
- **Bot-injected MCP server `charness`** (HTTP, loopback, per-session HMAC tokens scoped `thread:` /
  `dir:`; the one constant `schedulerMcpServerName`, so the tools read `mcp__charness__<tool>` in Claude Code and `charness_<tool>` in OpenCode;
  the name is the bot's: `mcpConfig.ts` drops an operator's entry of it from the copies it hands Claude, the OpenCode adapter registers its own over a config-defined one) goes into EVERY bot-started session: `schedule_*`, `compact_conversation`, `answer_request`,
  `send_file_to_user`, `send_messages_to_user`, `close_question` (a Jira session gets `schedule_*` too, with its own wording and no `threadKey`, `jira_get_attachment` and its own
  `send_file_to_user`, but not `send_messages_to_user` or `close_question`; any other non-Telegram session sees only `answer_request` + `compact_conversation`). It is bot plumbing, separate from the user-editable MCP hierarchy (mostly dormant,
  undocumented). Clients cache `instructions` and tool descriptions at connect: a running agent sees an edit
  only after reconnecting; tool RESULTS reflect live code.
- **Bot-shipped skills** (`agent-plugin/`, a Claude Code plugin `charness`; `utils/agentPlugin.ts`): every bot-started
  session gets `charness-orchestration` (an add-on to the session's own manager skill: watch, wake, accounts, reaching the user), the fallback
  `charness-delivery-loop` (only for a session with no manager skill) + the two delegate skills — Claude through `--plugin-dir` on every launch path,
  OpenCode through the server's `OPENCODE_CONFIG_DIR` (a `DATA_DIR` folder linking to the skills). Folder = frontmatter
  `name` = `charness-<role>`: OpenCode has no namespaces, an unprefixed name replaces a project's own skill there.
  The «Bot skills» switch (`/bot_skills`; topic → General → `settings.json` `botSkills` → ON, `utils/botSkills.ts`) turns them, and
  the bot MCP's hint to load the orchestration skill, off per Claude conversation; the one OpenCode server follows the instance value only.
  The skills name no worker model or effort: the bot's default per role is `/workers` (`settings.json` `workerRoles`, `utils/workerRoles.ts`),
  answered by `claude_profiles` asked with a `role`, below what the user or a general delegate skill names.
- **Scheduler** (`src/scheduler/`). `/schedule` hands free text to the agent, which calls `schedule_*`;
  `/reminders` is the bot-local twin (buttons only, the bot posts and pins itself, no agent, works in ANY
  topic, unbound/General included). One `schedules` store, split by `deliveryKind`. A `checkCommand` job is
  a WATCHDOG (`deliveryKind: 'check'`, `scheduler/checkRun.ts`): the bot runs the command in the bound
  folder, stays silent while it exits 0, and only the FIRST failure after a pass says so in one silent sentence (never
  the command; the output folded under it) and wakes the agent (`isCheckFailing` is stored before the wake, so a restart
  never repeats it; a wake that never reached the agent — dropped by a session start, a failed write, no session left — clears
  it again, so the next failing run says so and wakes it once more); recovery posts one line. Nothing the scheduler posts is pinned except a reminder — the pin is what
  pierces a muted topic; a prompt job's fire is one silent line with its prompt folded in an expandable quotation.
  A check with a status source (`statusWorkerRunDir` / `statusCommand`) also posts ONE silent status line per
  `statusEveryMinutes` (15) while it passes, replacing the previous one — the bot's own message, no agent wake,
  only in a Telegram topic whose view shows the stream (`scheduler/checkStatus.ts`). In a Jira issue the scheduler posts
  NOTHING (a comment always notifies the requester and the issue's watchers): a fire wakes the issue's agent behind a header
  naming the open request it rides, opens no request of its own (`scheduler/scheduledRunTarget.ts`; a topic with requests rides the same
  way and opens the scheduler's request only with none to ride — `requests/README.md` § Scheduled runs), and an open request waits for
  its armed watch — it is not prodded between turns (no follow-ups, no boot wake; a process that died with the agent's own work pending is woken once
  with the lost-work note, as a topic is resumed); a requester's own message left unanswered
  still is, and still ends in the give-up, after a restart too: what a request owes is persisted (`isPersonInputUnanswered`), so a
  lost watch never leaves it held (`requests/scheduleWait.ts`, the rule table in `requests/README.md`; in a topic with requests too).
- **One instance-wide timezone** (`/timezone`) applied through `process.env.TZ`. After a zone change never
  re-arm schedules with the engine's `rearmAll()` (the boot replay would fire bogus catch-ups).
- **Prompt decoration** happens at ONE choke point, `forwardPromptToAgent`: the `[Telegram thread context]`
  preamble (only when it changed), the message-context block (the author mark of a sender who is not the operator, the reply quote with who wrote it, the forwarded mark), the optional `/timestamps` line. Files sent to a
  topic land in `DATA_DIR/files/…` (never inside the project folder); albums are batched into one prompt.
- **Auto-retry on provider errors** (`apiErrorRetry.ts`, `apiRetryKick.ts`): transient → backoff retry;
  usage limit → wait for the reset and resume by itself (`/limits_autoswitch`, the wait setting), the resume of a sleeping conversation in its account's turn (the wake queue, `accountLoad/`); auth → never retried,
  surfaced as a pinned logged-out notice. A saved retry record means ARMED; the "continue" nudge goes through
  `deliverPromptOrBuffer`, never a wait-for-idle path; nothing is posted INTO an armed limit wait (scheduled
  runs are held and ride the resume). Detector guards: see `getClaudeAgentErrorLine` /
  `handleAutoLifecycle` (`claudeCliAdapter.ts`); a missed API error leaves no `[Claude] API error detected`
  line in the bot log.
- **Request/answer core** (`src/requests/`). A conversation has at most ONE open request PER REQUESTER (a
  newer message supersedes only the same person's open request — `requestGroup.ts`); the agent answers
  through `answer_request` (`progress` / `question` / `final`) and the platform's `AnswerSink` delivers it; a
  wake-up engine re-prods silent turns and alerts when it gives up.
- **Compaction.** `/compact` is bot-owned and per backend (OpenCode: server summarize; json-stream: confirmed
  `/compact` turn; tmux Claude: the literal `/compact`; terminal: unsupported). Compact-on-idle fires after
  ~55 min idle (inside the prompt-cache window) and compacts only a conversation whose context grew by the
  `/compact_on_idle` threshold (30 000 tokens by default) over what its first model call after the last compaction saw;
  the USER-IDLE mark compacts a live, warm conversation `settings.json` `compaction.idleMinutes` (30) after a PERSON's last message
  (`notePersonClock`, the frozen `lastPersonActivityAt`; agent output, scheduled runs and worker wakes never move it), and the context cap
  (`compaction.contextCapTokens`) rides every Claude launch's `--settings` file, named by its window, never the env variable; `compact_conversation` arms a compaction that runs when the
  turn ends, never mid-turn. A bot-issued compaction is NARRATED (start notice → completion report → the full
  summary via `postCompactionSummary`, plain text, never through the agent-output path); `/compact_summary`
  toggles the summary post per topic (General → instance default; OFF by default, also on the `/compact_on_idle`
  picker), so by default a compaction ends in one short line. A backend whose own compaction already
  reaches the topic sets `AgentAdapter.streamsCompactionSummary` (OpenCode) and the bot posts no copy;
  that streamed summary is tagged `OutboundHints.isCompactionSummary` and obeys the same switch. The
  backends' OWN overflow compaction gets the same summary guidance (open with the open work of the WHOLE session — worked on, unfinished, deferred by the user —, name the loaded skills in a hidden `<<<LOADED_SKILLS>>>` block, say they are restored, give a self-review, the session's agent mistakes an instruction change could prevent — posted to the topic even with the summary hidden, and dropped from the request altogether by `/compact_self_review` OFF (a per-session flag file the hook and the plugin read) — and end with a numbered next-steps checklist — one text, `compactionResumeGuidance`, on every compaction path):
  Claude through a `PreCompact` hook (`utils/claudeCompactHook.ts`, `--settings` file in `DATA_DIR`, which also
  carries the ONE `PostToolUse` inbox hook for every tool — the todo lists' board and the accounts note are sections of one file, `utils/midTurnInbox.ts` — and,
  json-stream / per-turn, the send tool's own end-turn hook: a `send_messages_to_user` marked `end_turn` whose every item landed ends the turn there, `scheduler/sentReplyRule.ts`),
  OpenCode through a bot-installed global plugin (`utils/openCodeCompactPlugin.ts`; its file name carries a hash of its
  text, so an instance that loaded an older text does not count as loaded and is recreated); at boot
  `activateCompactionPluginForActiveSessions` recreates idle directory instances that lack it BEFORE the
  scheduler-MCP reconcile (recreating drops the runtime MCP registration). A `charness` registration or
  reconcile that fails on OpenCode is retried (`schedulerMcpRetryDelaysMs`), reading `GET /mcp` first.
  After EVERY compaction the loaded skills come back by themselves, in full and hidden from the topic
  (`utils/skillsRestore.ts`; on Claude a skill the CLI's own re-attach carries — its previous re-attach, plus what THIS process loaded, told by the launch time the bot hands the process, `utils/agentLaunchTime.ts` — is only named, changed since: only its changed lines, deleted since: a line not to follow it): Claude through 24 `SessionStart` `compact` hooks in the launch settings
  (`hooks/claudeSkillsRestoreHook.ts`; json-stream and per-turn, never tmux; chained through markers in
  `DATA_DIR/skills-restore-order/` so the parts land by number), OpenCode through the same plugin's
  `experimental.chat.messages.transform` (one synthetic part on the compaction's own message). Every compaction is then checked for a skill
  whose full text reached the agent twice (`utils/skillsGivenTwice.ts`; Claude: the transcript a moment later, OpenCode: the plugin's note):
  logged always, one silent line in the topic only with `settings.json` `compaction.skillsGivenTwiceAlert` (OFF by default; General's `/compact_on_idle`).
- **OpenCode accounts** (`utils/openCodeProfiles.ts`, the one reader `readOpenCodeAccounts`): one sign-in of one provider = one account, `(id, provider)` its key.
  OpenCode's own store login of a provider (`id: 'default'`; its `auth.json` is never rewritten, its name is the bot's — `state.openCodeDefaultLabels`) or a
  NAMED login in `DATA_DIR/opencode-profiles/<id>/` (`provider`, `label`, its own `auth.json` and OpenCode server; a rung / topic carries `account`).
  `/accounts` lists Claude and OpenCode accounts in one screen (`utils/accountsScreenPlan.ts`); agents get every one, with the environment to launch a
  worker on it, in the OpenCode lines of `claude_profiles` (`openCodeAccounts` with `verbose`).
  On OpenCode 2 an account may run Claude Code on one of the bot's Claude accounts (`claude-agent`, `utils/claudeAgentAccounts.ts`): that subscription alone pays, so
  whatever a process of it must start without goes into `utils/claudeSignInEnvironment.ts`, never into a second list.
- **Claude account profiles** (`/accounts` — also the OpenCode accounts' switch / add / remove entry; hidden aliases `/account`, `/connect`, `/disconnect`; `utils/claudeProfiles.ts`, `commands/claudeAccounts.ts`). Several
  subscription logins kept side by side: a profile is a config directory under `DATA_DIR/claude-profiles/<name>/`
  handed to the CLI through `CLAUDE_CONFIG_DIR` at EVERY spawn (the `ClaudeConfigDirReader` seam in
  `createAdapter.ts`) and started WITHOUT the machine's own Claude credentials and address, which the CLI ranks above the folder's sign-in (`utils/claudeSignInEnvironment.ts`, the ONE list;
  what the settings files set is overridden by the launch's `--settings`, `utils/claudeAccountSettings.ts`; `default` keeps them all, and the screens say so), with `projects/`, settings, skills, plugins and the user memory symlinked back into
  `~/.claude`; `default` IS `~/.claude`. The `<name>` is a FIXED id (folder, button data, picks, the `/limits` list, agents' records —
  never renamed); what a screen or notice shows is the account's display name (`label`, `utils/claudeProfileLabels.ts`
  `getClaudeProfileLabel`; `default` is «Main» until renamed; ✏️ changes it) — never print an id to the operator, keep it in logs and
  agents' context. Instance default from General («the account for all topics») + per-topic override (state.json, resolver
  in the utils module). Never switch an account by swapping files under `~/.claude` — the CLI re-reads them live
  and every running session would change at once; a live switch is the `/model` re-spawn, deferred while the
  process works. Per-profile USAGE (`utils/claudeUsage.ts`, `claudeUsageRefresher.ts`): the OAuth usage
  endpoint with each profile's own token (expired token ⇒ stale mark, never refreshed by the bot; every reader reads a bucket
  against the clock — `getClaudeUsagePercentAsOf`: a window whose reset passed is 0 %, shown with no countdown) plus the
  json-stream `rate_limit_event` frames, cached on the record (`default` has a hidden one); shown under each
  `/accounts` row and on the `/limits` board, served to agents by the `claude_profiles` MCP tool (short text, the report JSON only on `verbose`, an unchanged picture as one line — `utils/claudeProfilesAnswer.ts`) and `charness claude-profiles`
  (`getClaudeLaunchPick`: the `/limits_autoswitch` list is the operator's word on which accounts an agent may use — once it holds any Claude rung only
  accounts with an ENABLED rung are recommended, a resumed one included, the rest carry `chainExclusion` (`getClaudeLaunchChainScope`); an
  API-billed account the list holds goes FIRST while its credit lasts, then the usable subscription whose weekly window resets soonest, five-hour
  window under 90 %; a resumed one stays on its `currentProfile` while the list allows it; a list with no Claude rung restricts nothing). A usage
  LIMIT on a Claude topic (`utils/claudeLimitSwitch.ts`, wired in `handleApiError` →
  `announceUsageLimitOrSwitch`): the limited profile gets `limitedUntil`, the SAME ranking names the other
  signed-in profiles with fresh usage and room — the implicit chain when the `/limits_autoswitch` chain is empty.
  An account billed to API credits (`billing: 'api'`; its key is in its own directory or read by its `apiKeyHelper`,
  never `ANTHROPIC_API_KEY`) spends money only where the operator put it: never in the implicit chain (no list), drafted
  last and 🚫 (the operator's «✅ Use» includes it — then topics AND agents use it); «Credit balance is too low» marks it
  `creditExhaustedAt` and arms no reset wait (`handleBalanceExhausted`); an agent's `isStoppedByLimit` on it is VERIFIED, never believed (`utils/claudeApiAgentStop.ts`: one probe on its key marks it used up only if the API refuses for the balance, else it is held off AGENTS for an hour via `agentHoldUntil` — a field of its own that topics never read; `limitedUntil` stays the topics' mark).
  A spawn never lands on an account known not to work (`utils/claudeAuthRefusal.ts`, the reader `resolveThreadClaudeProfileForLaunch`): signed
  out by its probe, or REFUSED by the CLI on a turn (`authRefusal`: the stream's `authentication_failed` / `oauth_org_not_allowed` code or the
  wording; held until a new login changes the folder's login stamp — or, a signed-out / bare 401 / 403 one, until a turn of a process the bot started AFTER it ends on real model output under the same stamp, `TurnEndedEvent.modelAnswer`: a refusal the CLI gave wrongly must not hold every bot wake of a one-account instance) — the conversation takes the `claude_profiles` pick as its own pick, and a
  refused json-stream turn makes the limit move at once (`handleClaudeAuthRefusal` → `switchTopicToFallbackEntry` with `reason: 'signIn'`);
  with nowhere to go the conversation WAITS (`claudeAccountWaits`, not woken) until an account can work. The OPERATOR is told once per change
  (`utils/claudeAccountAlert.ts`, record `claudeAccountAlerts`): General, pinned, a signed-out account also in the operator's PRIVATE chat with a sign-in button (`acct_signin_<name>`, turned into «signed in again» once it is back; a 403 = they never opened it: General's alert then asks them to), and every connector's `platform/operatorAlert.ts` channel
  (Jira: the `operatorIssue`, never a request source).
- **Usage limits / fallback chain** (`/limits_autoswitch`, hidden aliases `/fallback` and `/auto_continue_limits`, `utils/fallbackChain.ts`, `commands/fallbackChain.ts`): ONE instance-wide
  priority list of `{claude, profile, model|null}` / `{opencode, providerId, modelId}` rungs in `state.json`
  (`fallbackChain`), drafted from what is detected (`detectFallbackOptions`: profile views + the OpenCode catalog
  + the recent `/model` picks) and edited from any topic with revision-baked buttons (`fbk_*`). `planFallbackSwitch`
  (from `handleApiError` → `announceUsageLimitOrSwitch`) marks the limited rung (`limitedUntil` /
  `openCodeModelLimits`, per OpenCode login: `buildOpenCodeLimitKey`; read them in `bot.ts` through `readOpenCodeLimits`, which adds those of a Claude account behind a login) and takes the first AVAILABLE rung in chain order; a rung with `disabled: true` is never a candidate (a rebuild keeps it so); auto-switch ON (a `/limits_autoswitch`
  setting, ON by default — also with a single account, a stored `false` keeps it off; the wait setting beside it is the old `/auto_continue_limits` pair, a topic's three states are on / off / as General) switches by itself, OFF puts
  `fbsw_<episode>_<index>` buttons on the notice (indexes into that episode's remembered candidates); no
  candidate ⇒ the wait — aimed, when every enabled rung incl. the current one is limited, at the rung whose limit resets
  EARLIEST (`pickEarliestResetRung`, `retargetLimitWait`): the persisted retry record carries `resumeOn`, and the kick
  runs `switchTopicToFallbackEntry` onto it before the continue nudge. The list is edited from every topic. `switchTopicToFallbackEntry`: within a backend the conversation is kept
  (profile apply re-spawn / OpenCode `setModel`), across backends it is the `switchThreadAdapter` path — the
  leaving family's session id is PARKED (`parkedSessions`, restored on the way back, released with the ids) and
  the first prompt is the context bridge (`utils/fallbackBridge.ts`: the old adapter's `getRecentTurns`, plus its `getSessionCompactionSummary` as labelled context) instead
  of the continue nudge; both end in `cancelApiRetry` → `deliverPromptOrBuffer`. Never switched back by itself.
  Moves of one topic overlap (a person picks while the bot decides or moves): each begins in `topicMoves` (`utils/topicMoves.ts`) ahead of its
  first await, the bot's before it DECIDES; a person's pick outranks the bot's move, and one of them posts the notice and sends the prompt.
  OpenCode quota codes (`insufficient_quota`, a `RESOURCE_EXHAUSTED` that names a day/week/month quota, …) classify as
  `usageLimit` ahead of the 429 transient branch; a short-window throttle (per minute, concurrency, a stated reset within
  ~5 min, a bare `RESOURCE_EXHAUSTED`) is `transient`, and the wording alone of Anthropic's "would exceed your account's
  rate limit" is probed first (`apiErrorRetry.ts`).
- **`/limits` is the switch board** (`commands/limitsBoard.ts`, rows and labels in `utils/limitsBoardPlan.ts`): one name-only button
  (`[✓ ]Claude · work`) per signed-in Claude account (one that cannot work stays as a `🔑` sign-in row where a sign-in mends it, never a switch target) and OpenCode account (`OpenCode · Second · openai`), the usage in the MESSAGE (`formatLimitsUsageBlock`: the `/accounts`
  wording via the one `formatClaudeProfileUsageLines`, every ChatGPT login its own entry, one blank line apart) — no figure fits a phone's button; the limit notice ends `Switch: /limits`. EVERY operator pick —
  a board or `/accounts` row, a model page, `/accounts use` — takes ONE path, `switchTopicByOperator` (`bot.ts`, the move decided by
  `utils/operatorSwitchPlan.ts`): a wait armed ⇒ the limit move (`switchTopicToFallbackEntry`; also a model of the SAME Claude account that the limit's exhausted
  window does not cover — `checkIsClaudeModelClearOfLimit`; a pick inside the limit only changes the model); the backend the topic runs ⇒ an account change
  or the `/model` apply (a model named for the account it already runs does NOT pin an account pick); the other backend ⇒ the hand-over question
  (`backendSwitch.ts`, naming the model, which `executeBackendSwitch` pins) or the switch at once. The model list is the shared
  `commands/modelPage.ts` (`/model`, the add step, the board and `/accounts` provider pages feed it their own callbacks). OpenCode usage:
  `utils/openCodeUsage.ts` polls ChatGPT subscriptions (`openai` OAuth in `auth.json`) with the Claude profiles into `state.openCodeProviderUsage`
  (store) and `state.openCodeAccountUsage` (named). `/limits` shows `ChatGPT <plan>` or just `ChatGPT`. With `settings.json` `openCodeWorkerRoot`,
  `utils/openCodeWorkerCredential.ts` prefers the same registered ID (`default` or named folder) in OpenCode 2 via read-only `node:sqlite`
  (default from Node 22.13); unavailable SQLite or an unusable login falls back to V1. A worker 401/403 tries V1 once under the same signal;
  success pins the plan, windows and login key to V1 until that worker token changes (`rejectedWorkerTokenHash`). Never refresh or log tokens.
- **General's values** (`topicChoices.ts`). A Telegram topic takes General's value of a setting until a person
  chooses one there; a move the bot makes by itself is never a choice. Read it through `state.getTopicSetting`.
- **Display prefs.** `/thinking`, `/tool_results`, `/subagent` (+ `/verbosity`) are rendering prefs
  (`minimal|short|full`), never sent to the agent; only the sub-agent mode is read BY the adapters.
- **Jira connector** (`src/connectors/jira/`). One issue = one conversation (`jira:<PROJECT>:<ISSUE-KEY>`);
  the agent talks back only through `answer_request`, which becomes comments. Isolation is FAIL-CLOSED and
  checked at boot (`cli/connectorGuards.ts`); an instance never boots on another platform's state; errors name
  variables and fields, never secret values; Jira code loads lazily — nothing `bot.ts` imports statically may
  reach its packages (`jiraLazyLoad.test.ts`).

## Module map (`src/`)

| Path | What it is |
|------|------------|
| `cli.ts`, `cli/` | CLI dispatch: `envLoader.ts` (`.env` / `ENV_FILE`), `connectorGuards.ts` (fail-closed isolation preflight), `hot.ts` + `botEntry.ts` (hot supervisor / worker), `bot.ts` (shared startup) |
| `bot.ts` | **The bot**: Telegram handlers, every slash command (on the neutral `commandRouter`), output streaming, composition root; ~11k lines (feature slices are moving out into the modules below). A test cannot import it (module-scope `parseEnv()` exits the process), so logic goes into pure helpers that `bot.ts` wires |
| `agentLogin/` | `createAgentLogin(ports)`: the out-of-band sign-in drivers — json-stream `/login` and OpenCode `/connect` OAuth, each a pty relayed through the topic. README: contracts |
| `connectors/telegram/commands/` | Slash commands + buttons decomposed out of `bot.ts`, one `create<Feature>(ports)` per file over the shared `BotCore` ports bag (`displayModes.ts`, `reminders.ts`, `modelProviders.ts`, `compaction.ts`, `autoContinueLimits.ts`, `botSkills.ts`, `taskAgents.ts`, `stt.ts`, `runners.ts`, `topicAccess.ts`, …). README: registration-order and ports contract |
| `state.ts` | `state.json` persistence (bindings, sessions, prefs, schedules, open requests); `resolveDataDir()` |
| `topicChoices.ts` | What a topic takes from General until a person chooses its own value there: the settings, and the one-time reading of an older state |
| `claudeModels.ts` | The Claude versions an account has (`utils/claudeModelVersions.ts`, read from each start's handshake, never from a model call), and a picked model that Claude Code refuses or replaces: passed over on that account for a day (`StateStore.listRefusedClaudeModels`, the one record every start and screen reads), a topic's pick that never answered on any account is taken back |
| `openCodeForAllTopics.ts` | General's OpenCode account and model reaching the topics without a choice of their own: which move at their next message, which continue a limit wait at once, «As in General» |
| `openCodeSignInWaits.ts` | A topic stopped by a lost OpenCode 2 sign-in: the wait in `state.json`, its pinned notice with the sign-in button, and going on after the sign-in |
| `openCodeHandover.ts` | What a conversation takes along when the bot moves to OpenCode 2, once and for good: its last turns and summary are collected ahead of the change and put in front of its first prompt after it (`utils/openCodeCarryOver.ts`, pure) |
| `openCodeHold.ts`, `openCodeKeptPrompts.ts` | A topic's messages while OpenCode is not ready: kept in the held-prompt queue of `state.json`, then handed on by ONE opener, in order; why a topic waits (`checkIsHeld`, only reads), what a command is answered (`utils/openCodeHeldCommands.ts`: a new command or button that starts, moves or ends a conversation goes in its lists); how each kind of kept prompt is delivered. The switch to OpenCode 2 closes and opens it (`setView`) |
| `openCodeReopening.ts` | The conversations of OpenCode 2 after a start of the bot: opened in the background, account by account. Nothing in `startBot` may await a server or a download of OpenCode 2, nor may what a Claude topic needs (`openCodeSlowStartE2e.test.ts` measures it); what the start did for such a conversation goes in its `onSettled` |
| `openCodeAccountRemoval.ts` | Removing an OpenCode 2 account: its conversations go to the default login's store first, starts wait meanwhile, then nothing names it any more; a failure leaves it as it was |
| `sessionKey.ts`, `types.ts` | `SessionKey` + codec registry; shared types incl. the `AgentAdapter` contract |
| `threadRouting.ts`, `accessControl.ts`, `validation.ts`, `folderName.ts` | Topic → folder binding; who may use the bot (`AdminCache` is the single authority; `getSenderRole`: admin / talker / none); `/bind` validation (path-traversal/symlink safe, canonical `resolveBoundWorkDir`); new-folder-name gate |
| `topicTalkers.ts`, `topicTalkerMemory.ts` | Per-topic **talker** lists (people an admin let talk to the agent in ONE topic; General's list is group-wide): pure operations over `state.json`'s `topicTalkers` (flushed at once, revision never restarts, username invitations expire after 7 days) and the in-memory recent writers / seen @usernames behind adding one. `/access` edits them: `commands/topicAccess.ts` over `utils/topicAccessScreenPlan.ts` (the `tlk_*` codec, revision-baked, and the screens) |
| `mcpConfig.ts`, `i18n.ts`, `i18n/` | MCP hierarchy merge (non-Telegram sessions get `--strict-mcp-config`); `t(key, vars)` over 12 locales, `en` canonical |
| `rateLimiter.ts` | Per-user limits, the global send pacer, `enqueueSend` / `sendUnpaced` (both refuse a foreign-platform key) |
| `apiErrorRetry.ts`, `apiRetryKick.ts` | API-error classification + retry plan; the retry timer, its kick and boot restore |
| `postToSession.ts`, `startupPromptBuffer.ts` | Post a prompt into a conversation's session (ensure/resume, wait for idle, forward); the startup buffer |
| `threadContextPreamble.ts`, `resumeContext.ts`, `pinnedStatus.ts`, `progressLine.ts` | Thread-context preamble; recent-turns block on resume; pinned status banner; collapse Claude's transient progress shapes into one edited message |
| `openCode*.ts`, `sessionPick.ts`, `effortLevels.ts` | Pure OpenCode helpers (event→session routing, question flow/recovery, titles); the `/sessions` pick; effort catalogs |
| `openCodeV2/` | The OpenCode 2 side, used only with `DATA_DIR/opencode2/ACTIVE.json` or `openCodeSwitch` in `state.json` (`selectOpenCodeVersion.ts`): the adapter, the bot's own server, the `/api/*` client, turns over the one event stream, saved prompts reconciled after a reconnect and a restart, the question tool's form, tool servers' requests and the web search consent asked in the topic, compaction through the Charness plugin, a store per account and conversations moved between them, Claude Code on a Claude account of the bot. README: scenarios, measured contracts |
| `installManager.ts` | Locate/install agent binaries; OpenCode server generations (launched outside nodemon's tree) |
| `instanceSettings.ts` | `settings.json` (instance-wide settings: `defaultEffort` set by `/effort` in General, `autoUpdate` + `whatsNew` set by `/update` in General, `runnerHost` by `/runners` in General) on `configDirFile.ts`; `effortLevels.ts` holds the resolver (`getInstanceDefaultEffort`: file → code fallback `medium`) the adapters call |
| `configDirectory.ts`, `configDirFile.ts` | The config dir (beside the REAL `.env`; recorded in `instance.lock`) and the shared mechanics of its JSON files (`stt.json`, `settings.json`): stamp-cached load, atomic save refused to a process that holds no data dir in the config dir a running instance records in its lock (the instance of its own data dir, of the one its env file names, of the default one; real paths compared), the unwritable / container-disk checks |
| `outputTrace.ts`, `diagLog.ts`, `instanceLock.ts`, `dataDirFs.ts`, `shutdown.ts`, `bootClassifier.ts` | Always-on trace (`/trace`) + diagnostic log; single-instance lock; the one file-write accessor (refuses another running instance's data dir); ordered graceful shutdown; hot-reload vs cold-start decision |
| `stt/` | Voice recognition: `stt.json` settings (UI-first, one source of truth), the engine chain with fallback and a timeout proportional to the voice, the local GigaAM engine's installer; its Python sidecar is `stt/gigaam_sidecar.py` at the package root (shipped in `files`). README: contracts and the sidecar protocol |
| `botFileStorage.ts`, `voiceQueue.ts`, `voiceProgressNote.ts`, `sendErrorClassifier.ts` | File-intake dirs + janitor; per-thread voice queue; the silent «transcribing…» note of a voice that waits (`stt/README.md`); send-failure classes |
| `adapters/` | Backends behind `AgentAdapter`: `claudeJsonStreamAdapter`, `claudeCliAdapter` (tmux scrape, deprecated), `openCodeAdapter`, `terminalAdapter`; `createAdapter.ts` (factory + DI hub), `adapterEventRouting.ts` (foreign-platform event gate), `claudePlatformFlags.ts`, `sessionLaunchDefaults.ts`. README: protocol + traps |
| `connectors/telegram/` | All code that touches the Telegram library: inbound/outbound translation, HTML, splitting, file intake + send gateway, answer sink, pickers, call guard, `output/` (`CHAT_MODE` transports) |
| `connectors/jira/` | Jira Cloud connector: config, REST client, poller, trigger rules, prompt, answer sink, ADF |
| `connectors/test/` | Capability-configurable test double; TESTS ONLY, no production import |
| `platform/` | Core-side seam contracts: inbound/outbound/answer sink, command router, capability fallback, `CONNECTORS` filter, unserved-state guard |
| `selfUpdate/` | The bot updates itself: pure policy (`updatePolicy.ts`), the engine over ports (`updateEngine.ts`: hourly check, idle loop, boot step), npm / git sources, in-place `execve` restart, the hot supervisor's re-exec, the `update-pending.json` boot rollback, `charness self-check`. `/update` is `connectors/telegram/commands/selfUpdate.ts` over `utils/updateScreenPlan.ts`. README: contracts |
| `todos/` | Shared agent todo registry: per-conversation published lists in `DATA_DIR/todos/` (store, upsert, order, format), the `todo_*` tools, the staleness reminder, projects by git root commit and the project board glued at `forwardPromptToAgent`. README: contracts |
| `limitNotes/` | The accounts note: an orchestrating agent (one that called `claude_profiles` or armed a worker watch) is told where the limits stand — a pure planner (`plan.ts`: which shape, when, the figures), the service over ports at a turn start / in a send tool's result (`service.ts`), the Claude mid-turn path (`engine.ts` over the sectioned `utils/midTurnInbox.ts`), the setting's choices (`reminderChoices.ts`, imports nothing). `/limits_reminders` is `connectors/telegram/commands/limitReminders.ts` over `utils/limitRemindersScreenPlan.ts`. A note is a passenger, never a cause (README § Lifecycle safety). README: contracts |
| `requests/` | Request ledger, `answer_request`, wake-up engine + rules, session turn probe, limit-wait answers |
| `remoteRun/` | The job commands of `charness runners` (`run <runner|any>`, `exec`, `jobs`, `wait`, …; parser `jobCliArgs.ts`; job ids `<short>-<n>` numbered by the runner) and their deprecated old form `charness remote-run` (`oldForm.ts`): heavy commands on another machine (rsync + Pueue): one reached by ssh (`runners.json`) or a paired one (`pairedRunners.ts` builds its ssh-through-the-link config; `runnersCatalog.ts` merges both; `--needs` waits for an offline paired runner), plus the agents' runner bullet (`runnerSummary.ts`). Pure planners (args, `runners.json`, `.remote-run`, file selection, deps key, job state, probe views) apart from the ssh/rsync I/O; the runner-side script is `runner-scripts/runner.sh` at the package root (shipped in `files`). The CLI loads no env file and never opens the store. README: contracts and trust model |
| `runners/` | The hub side of paired runners (no VPN, no open port, no root): pair codes and the ONE pasted line (an admin's `sudo` line pairs a standard account and installs its service; without its `sudo`, run by that account itself, it pairs that account only), the registry in `~/.config/charness/runners/`, the managed `authorized_keys` block of forced-command keys that can forward nothing, `runner-gate` (`bootstrap` / `redeem` / `link` / `package` / `unpair`, started by sshd), `runner-proxy`, the runners' short names (`shortNames.ts`), `charness runners` (one namespace for machines and jobs: the machine verbs are the headless twin of `/runners` — `connectors/telegram/commands/runners.ts` over `utils/runnersScreenPlan.ts` and `runnersOverview.ts` — the one live view is `machineView.ts`, the job verbs go to `remoteRun/`). README: the safety line, files, protocol |
| `runnerUtility/` | `charness-runner`, the program that makes a machine a runner of a hub: the builtins-only first step (`runnerCli.ts`, `appInstall.ts`), pairing, the link loop with backoff / removed state / idle self-update, the built-in ssh servers (hub key only, `exec` only, clean env), Pueue (pinned sha256) and rsync (found or built), services (systemd user units + linger, LaunchAgents; the always-on LaunchDaemons are the admin pairing line's root step, `adminService.ts`/`rootServiceCli.ts`, run from a root-owned copy: root never runs the account's files), the iOS boot check. README: contracts |
| `accountLoad/` | The load the bot puts on the Claude accounts: the wake queue every cold wake the bot starts of a sleeping Claude conversation awaits (one per account per 2 min, priority then age, onto an account that can take it; a person's message never waits; `coldWakeCallers.test.ts` names every caller), the 30-min re-check of the limit marks, and the places per account / workers per conversation (`settings.json` `accountLoad`: running turns + `/proc` workers + reservations, the `CHARNESS_CONVERSATION_ID` mark, `account-load.json` for the CLI; `accountsBusy` / `workersBusy` in `claude_profiles`). README: contracts |
| `trackers/` | What every tracker connector shares: the ONE cap on tracker task agents (`taskAgentLimit.ts`) and the persisted wait list behind it, by priority then FIFO (`taskAgentSlots.ts`, `priority.ts`; a slot = a tracker conversation with an open hand-over request), and the top-priority PAUSE of a working one (`priorityPause.ts` picks, `taskPause.ts` winds it down, resumes or ends it), and the per-project BALANCER (`projectBalance.ts`: the fair order, the offer a starved project's issue makes its requester, the «take»). README: contracts |
| `walkthrough/` | Dev tooling, not built or shipped: `yarn walkthrough record <flow>` runs a process-level flow with a recorder attached and draws an H.264 video of it (the operator's chat, what the fake agent read, the steps) and phone-size screenshots; `render` draws a saved recording again. DEVELOPMENT.md § Walkthrough videos and screenshots |
| `site/` | The site's Changelog (a page per version) and Guides, generated from `CHANGELOG.md`, `docs/changelog/releases.json` and `docs/guides/` (`yarn site build \| check \| pending`); dev tooling, not built or shipped. Never edit a released CHANGELOG section for it. README: contracts |
| `scheduler/` | Schedule store/engine/recurrence/delivery/run ledger; the bot-owned MCP server (`mcpSurface.ts`), its injection and boot order |
| `opencodeSwitch/` | Moving an instance from OpenCode 1 to 2, once and with no way back: the job up to the restart, what every start does about it (the table of starts), `switch.json`. A bot on OpenCode 1 that never starts it works as before. The screen is `/opencode2` (`connectors/telegram/commands/openCodeSwitch.ts` over `utils/openCodeSwitchScreenPlan.ts`), in no menu yet. README: scenarios, the table, what the screen gets |
| `opencodeProvision/` | What a move from OpenCode 1 to 2 needs that no adapter does: the download of the pinned OpenCode 2 binary, writing `ACTIVE.json`, stopping OpenCode 1's servers (only proven ones, never of a data folder another instance holds), the trial start, and carrying OpenCode 1 accounts and API keys over. README: contracts |
| `opencodePlugin/` | The Charness plugin of OpenCode 2 (loader, RPC, build hash, compaction prompt, skills restore, the model a conversation keeps, former logins' data left out, summaries of large reads and pages; installed by `utils/installOpenCodePlugin.ts`) and the texts the bot shares with it (compaction guidance, loaded-skills block, restore wording). Imports nothing from the rest of `src/`. README: contracts |
| `utils/` | ~85 mostly pure helpers behind `bot.ts` and the adapters: Claude scrape pipeline, tmux primitives, json-stream host, picker/render plans, reminders, timezone, limit/compaction rules, file send |

**Platform boundary.** `platformBoundary.test.ts` fails if a module outside `connectors/telegram/` imports the
Telegram library (its exemption ledger, just `bot.ts`, may only shrink). The core reaches a connector only
through `getConnectorOutbound` / `getAnswerSink` by `key.platform`, and a Telegram I/O primitive in `bot.ts`
must guard against a foreign (Jira) key. Details: `src/platform/README.md`.

## Conventions and pitfalls

- **The tmux-scrape Claude backend (`claude`, `claudeCliAdapter.ts`) is deprecated and frozen (2026-10-25):** no new features and no
  new-feature tests on it — new Claude work goes to json-stream; only fixes that keep existing tmux topics working. The UI marks it «deprecated».
- **Add a command:** register via the group-gated `command()` wrapper in `bot.ts`; user text in `i18n.ts` —
  add the key to `en.ts` first, then mirror it in EVERY locale; add the name (and aliases) to the
  `botCommands` set, or the `message('text')` handler re-forwards the slash to the agent; branch on the
  thread's adapter if it controls the agent. Agent-facing templates stay English with a baked "IN <language>"
  reply directive.
- **Settings live in the JSON config, not in env:** a setting the bot does not need before it can start goes
  into `settings.json` (`instanceSettings.ts`) and is changed from Telegram — never a new `CHARNESS_*` env var,
  not even as an override. `.env` holds only what startup itself needs (bot token, paths, `DATA_DIR`). The one
  exception is the test-only timing seam `CHARNESS_TEST_TIMINGS` (`testTimings.ts`), set only by a flow's env file —
  add a test window there, never as a setting or a variable of its own.
- **CHANGELOG:** every commit with a user-visible change adds an entry under `## Unreleased` in
  `CHANGELOG.md`, starting with a **bold first sentence** that reads on its own — it becomes the item in the
  release notes and in the "what's new" message users get after an update. No line there names a file of `agent/`:
  the folder is not published, and the release refuses it. Pre-commit review FAILS a user-visible change without its entry.
- **Inline keyboards:** `callback_data` is capped at 64 BYTES, so pickers carry INDEXES (`mdlp_<i>_<page>`,
  `resume_<i>`, …). When an index points into a mutable list, snapshot that list per MESSAGE or bake the
  identity into the data (`acl_skip_<fireAt>`, a wizard id) so an old keyboard can never act on newer
  state. A one-shot setting picker CONSUMES its keyboard (edit into a confirmation, drop the markup); a
  picker meant for repeated use re-renders in place.
- Telegram auto-links a bare `/command` in message text — to point at a setting, name it in prose, don't
  attach a button.
- **tmux:** every call goes through `utils/tmuxExec.ts` (it adds `-L <TMUX_SOCKET_NAME>`), always with an
  EXACT target — `getTmuxSessionTarget` (`=name`) / `getTmuxPaneTarget` (`=name:`). A bare `-t name` falls
  back to a PREFIX match and once killed another topic's session.
- **Claude scrape:** the output bullet is `●` OR `⏺` (newer Claude Code) — match both in any regex that
  anchors on it; shapes live once in `utils/claudeScrapeShapes.ts`. Inspect a live pane with `capture-pane`,
  never `attach` (it resizes the window and tmux re-wraps the scrollback). The end-of-turn feedback survey is
  dismissed by a CLOSED list of known header wordings; an unrecognised one strands the next prompt in the
  input box and the topic looks hung — add the wording.
- **Restart in place:** `src/cli.ts` imports `selfUpdate/launchEnvironment` FIRST — it snapshots `process.env` before any `.env`
  is read, and every `execve` restart (an update, the hot supervisor's re-exec) hands that snapshot to the new image. Nothing may
  be imported ahead of it, and a settings value is never a new env var.
- **Before a manual release:** run `yarn install --immutable` and `npm publish --dry-run` locally — a `package.json` change needs
  `yarn.lock` refreshed, and `bin` paths are written `dist/cli.js` without "./" (npm >= 11.10 silently drops a "./" entry).
  A dependency change also needs `yarn runner-lock` and `yarn shrinkwrap` (the locks the package ships; their tests fail until run).
- **Secrets:** never log or echo a token/key, nor what a person typed or said — its length at most (`logWithoutPersonWords.test.ts`); a pasted secret (`/login` code, `/connect` key) is deleted from
  the topic and redacted from the trace preview.

## Privacy gate — the repo is public

History was scrubbed of real operator identifiers — keep it that way:

- Never commit real instance identifiers (chat/topic/user ids, group names, `t.me/c/…` links, home paths
  with a real username, private project names/remotes, tokens) — in code, tests, docs, plans, or commit
  messages. Quoting live-debug output is the usual leak path: replace ids first.
- Examples use the repo's placeholders (`-1001111111111`, `ExampleGroup`, `/home/user/…`); real values never
  enter the repo.
- A real-looking identifier anywhere in a diff is a defect.
- Commit messages are checked by code: an absolute path into an account's folder (`/home/<name>/`, `/data/<name>/`,
  `/bulk/<name>/`, `/Users/<name>/`, `/mnt/<drive>/Users/<name>/`, also in a `file://` link; a placeholder or generic account
  excepted) — `#` lines included — is refused by `.githooks/commit-msg` and, for every commit a push would publish (`--no-verify`
  ones too), by `.githooks/pre-push` (`yarn setup-hooks` once per clone installs both), and fails the Tests workflow's
  `commit-messages` job for the pushed range (`src/release/commitMessagePrivacy.ts`). Quote a machine's command with placeholders
  (`$TMPDIR`, `/home/user/…`).

## Tests & build

- **Run:** `yarn start` (`node dist/cli.js`), or installed: `cd <projects-parent> && charness` (the launch
  directory becomes the work root).
- **The whole bot in Docker:** `docker/` (image, entrypoint with the hot-mode restart loop, `charness-restart-bot`,
  test image); the container runs as root, which is why the agent allowlist carries `IS_SANDBOX`. SETUP.md § Run with Docker.
- `yarn typecheck` (strict `tsc` over ALL of `src/`, test code included, via `tsconfig.typecheck.json` — tests run
  through `tsx`, which checks no types) · `yarn build` (`tsc` → `dist/` from `tsconfig.json`, which leaves
  `src/__tests__` out) · `yarn test` (= `test:unit` then `test:flows`, node test runner + tsx; needs `dist/` — process-level tests spawn the built CLI;
  the unit run also needs `uv`, or a `python3` with numpy + soundfile + av, for the STT sidecar's Python tests — network on uv's
  first run; without them it skips that test locally and fails in CI; Node applies `--test-timeout` to a
  whole FILE — 2 min for a unit file, 20 min for a `*E2e.test.ts` flow, whose own budget is that limit less its
  teardown (`getFlowDeadlineMs`) — so a hung or process-leaking file fails by name instead of hanging the run) ·
  `yarn dev` (`tsx watch`; a TS error crashes it) · `yarn hot` / `charness hot` (`tsc -w` + nodemon on
  `dist/`: a broken edit cannot take the bot down, agents survive reloads; Linux/macOS only). Hot mode reloads
  only the worker: a change to a supervisor file (`src/cli.ts`, `src/cli/hot.ts`, `nodemon.json`) needs a full
  service restart, because nodemon never reloads the process that spawned it.
- **Releases:** `.github/workflows/test.yml` runs the FULL suite on every push to `main`; `.github/workflows/publish.yml`
  publishes to npm daily (scheduled 05:17 UTC; GitHub starts it hours later under load) the head commit whose `Tests` run is green (no re-run; a red head = no release
  that day); a change users see needs its CHANGELOG entry under `## Unreleased` opening with a bold first sentence, or the run
  fails. Releases run only from `main` (the daily run or a manual dispatch; a tag cannot publish, `npm version` refuses).
  Rules and manual dispatch: DEVELOPMENT.md § Releases; the planner is `src/release/`.
- **tmux safety in tests and by hand.** Run anything that touches tmux as `env -u TMUX -u TMUX_PANE …`. Never
  touch the DEFAULT tmux server: a bare `kill-server` run from inside tmux goes to the server `$TMUX` names,
  whatever `TMUX_TMPDIR` says. A test's own servers are private (`TMUX_SOCKET_NAME` + a `TMUX_TMPDIR` inside
  a temp dir) and are ended only by the FULL socket path (`tmux -S <path> kill-server`). Compare a read-only
  `tmux ls` before and after a suite — a session that disappears is a suite bug.
- **Tests and agents run with a private `TMUX_TMPDIR`** — the default tmux server may host a live bot's sessions. The
  test runs get it from `globalTestSetup.ts` (and their `TMUX` / `TMUX_PANE` unset); an agent's own commands set it.
- **A guard that protects real state** (processes, tmux servers, files, accounts) is proven load-bearing only against
  a decoy the test itself creates — never by disabling it while the guarded action can reach the real thing.
- **OpenCode 2 live tests** (`yarn test:live`: every `*Live.test.ts` outside `src/__tests__/live/`; not part of `yarn test`): the pinned binary named by
  `CHARNESS_OPENCODE2_BIN` on a throwaway store, the ONE shared harness `src/__tests__/openCodeV2Harness/` (README there); run them
  before pushing a change to OpenCode 2 code.
- **The self-update flows** (`selfUpdate{Npm,Checkout,Hot,Entrypoint}E2e.test.ts`, minutes each, part of `yarn test`) run the real
  updater at process level: a loopback npm registry and a global install into a temp prefix, a checkout copy with a bare remote,
  the real `charness hot`, the image's own `docker/entrypoint.sh` with its paths in a temp folder (no container). Every instance
  of the harness starts with `autoUpdate: off`, so a flow never updates the tree it runs from; they need `yarn build` first.
- The Jira flows (`jira{Connector,Prompt,Trust}E2e.test.ts`, ≤ 5 min each, part of `yarn test`; shared kit `jiraE2e/jiraFlowKit.ts`) each boot a real Jira-only instance through
  `scripts/run-isolated.sh` (`env -i`, temp HOME/`DATA_DIR`/`WORK_ROOT`, private tmux socket, own OpenCode
  and MCP ports) against `jiraE2e/fakeJira.ts` and `fakeClaude.ts`; cleanup runs from `after` and on
  exit/signal. `live/jiraLive.test.ts` (~14 min, not part of `yarn test`) runs the same loop against a REAL Jira
  Cloud site and a real Claude agent and is SKIPPED unless `JIRA_LIVE_ENV_FILE`, `JIRA_LIVE_SITE` and
  `JIRA_LIVE_REQUESTER_STORAGE_STATE` are set — don't set them unless asked; run it directly
  (`node --import tsx --import ./src/__tests__/globalTestSetup.ts --test src/__tests__/live/jiraLive.test.ts`) with `TMUX` / `TMUX_PANE` unset.
- **One test file by hand: always with the global setup** — `node --import tsx --import ./src/__tests__/globalTestSetup.ts --test <file>`.
  It gives the run a temp `DATA_DIR`, `XDG_CONFIG_HOME`, `ENV_FILE` (an empty `.env`: the config folder) and tmux dir and drops the hot-mode handshake; a bare `node --test` from an
  agent's shell keeps the live bot's `DATA_DIR` (and, from an older tmux server, its handshake). A data dir another instance's
  `instance.lock` holds (a refusal sticks for the process) is then refused by the OpenCode server code, `charness hot` and every file write: the code writes only
  through `dataDirFs` (`src/dataDirFs.ts`; `liveDataDirAccess.test.ts` fails on a direct `node:fs` write outside its reasoned
  exemptions), and a test reaches the env-given data dir only through `getTestDataDir()` (`testOwnedDirectory.ts`), which refuses
  one it does not own (the same test file fails on a `DATA_DIR` read from `process.env` or an alias of it anywhere else — a saved copy
  may only be put back — and on a `resolveDataDir()` / `resolveOwnDataDirectory()` / `lockPath()` call).
- **"A message never reached the user":** the hourly `DATA_DIR/output-trace-*.jsonl` buckets (ON by default;
  stdout is also tee'd to `bot-console-*.log`) are the source of truth. Follow `recv` → `emit` → `sendTry` →
  `sendOk` / `sendErr`: no `emit` = lost in the adapter; `emit` without `sendTry` = lost in the send path;
  `sendErr` 429 = rate-limited; `sendOk` but absent in `get_history` = spilled onto another message.
  `editMessageText` records carry NO thread id — never filter the trace by thread key alone.
- **OpenCode:** `Invalid authentication credentials` → restart the `opencode serve` process (stale provider
  credentials). Prove a per-prompt override (model or `/effort` variant) applied with
  `GET /session/<id>/message` — the stored turns echo `model.variant`.
