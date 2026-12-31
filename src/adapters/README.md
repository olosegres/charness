# `src/adapters/` — agent backends

Every backend implements the `AgentAdapter` seam (`../types.ts`); the bot never
talks to an agent directly. Each file's header says what it is; `createAdapter.ts`
is the factory and the late-wiring (DI) hub, `adapterEventRouting.ts` the one gate
where adapter events meet a conversation of another platform. This README documents
what is NOT discoverable from the code or public docs: the reverse-engineered stdio
control protocol behind `claudeJsonStreamAdapter`, then the traps of the other
backends.

**The tmux-scrape backend (`claudeCliAdapter.ts`, adapter name `claude`) is deprecated and frozen** (2026-10-25): no new
features and no new-feature tests on it, only fixes that keep a topic already on it working. It stays selectable through
`/claude_mode` — labelled «deprecated» in the picker, with a hint pointing to json-stream, and flagged on the `/status`
agent line — and nothing migrates an existing topic off it. The adapter's entry points carry a JSDoc `@deprecated`.
Transcript readers it exports (`readRecentClaudeTurns`, `listClaudeSessionsForWorkDir`, …) are shared with the
json-stream adapter and are not frozen with it. The list passes over transcripts whose lines say `entrypoint: "opencode"`: OpenCode wrote
them for a conversation of its own (`../openCodeV2/README.md`), and one picked here would go on in two places.

## `claude-json-stream` — driving the CLI over stream-json

An experimental alternative to the deprecated tmux `claude` backend: instead of
screen-scraping a TUI, it spawns the `claude` binary in headless streaming mode
and exchanges structured JSON over the child's stdio. Min version: `claude`
2.1.201.

### Invocation — the load-bearing flags

```
claude -p --input-format stream-json --output-format stream-json \
  --include-partial-messages --verbose --replay-user-messages \
  --dangerously-skip-permissions --permission-mode bypassPermissions \
  --permission-prompt-tool stdio \
  --session-id <uuid> [--resume <id>] --model … --effort … --mcp-config <file> -C <workDir>
```

- `--include-partial-messages --verbose` — WITHOUT BOTH, stream-json emits no
  token deltas (only settled `assistant` messages).
- `--permission-prompt-tool stdio` — **the lynchpin for interactive questions**:
  without it `AskUserQuestion` is not even in the tool list, and there is no
  channel to answer a permission over. Easy to miss; nothing else surfaces the
  need for it. It STAYS even under `bypassPermissions` — verified live on
  v2.1.201 that bypass does NOT drop `AskUserQuestion` from the tool list and
  still routes it through the control channel (and `apiKeySource` stays `none`).
- `--dangerously-skip-permissions --permission-mode bypassPermissions` — bypass
  ALL permission checks (tmux-backend parity: the operator trusts their own
  agent). Regular tool use (Bash/Read/…) never routes through the stdio prompt
  tool at all, so the agent never stalls waiting for an allow. WITHOUT these
  (the old `acceptEdits`) every non-edit tool DID route through the prompt tool
  — and any hiccup in the auto-allow reply silently blocked it. The residual
  circuit-breakers claude never bypasses (`rm -rf /`, `rm -rf ~`) still arrive
  as a `can_use_tool` and get a generic auto-allow.
- **Billing**: NEVER `--bare`, NEVER set `ANTHROPIC_API_KEY` — either one forces
  metered pay-per-token API billing. Non-`--bare` + the existing OAuth login runs
  on the **subscription**. Proof in the stream: `system/init` carries
  `apiKeySource:"none"` and a `rate_limit_event` with `rateLimitType:"seven_day"`
  (a subscription concept — the metered API has no such event). `total_cost_usd`
  in `result` is a NOTIONAL figure, not a charge. The one deliberate exception is
  an account billed to API credits (`utils/claudeProfiles.ts`, `billing: 'api'`):
  its key is a console login's in its own `CLAUDE_CONFIG_DIR`, or a pasted key its
  launch settings' `apiKeyHelper` reads (`prepareClaudeCompactHookFlags(dataDir,
  account, options)` — only the LAST `--settings` counts, so the hooks, the helper and what keeps a named account on its
  own sign-in, `utils/claudeAccountSettings.ts`, share one file per kind of launch) — still never `ANTHROPIC_API_KEY` (`apiKeySource` then reads
  `/login managed key` or `apiKeyHelper`), and only there `total_cost_usd` is money.

### Output events (documented, stable)

Newline-delimited JSON, one object per line, parsed in
`../utils/claudeStreamJson.ts`:

- `system` — `subtype:"init"` carries `session_id`; `subtype:"api_retry"` for
  retryable provider errors (has an `error` category enum).
- `stream_event` — `event.type:"content_block_delta"` with
  `event.delta.type:"text_delta"` = live token deltas; `"thinking_delta"` =
  reasoning, EXCEPT on a frame tagged `thinking_display:"updates"` (measured on
  2.1.304 with Opus 5.5): there the reasoning block streams no text and the only
  thinking text is the model's narration TO THE USER (the explanation before an
  `AskUserQuestion`, «checking X» before a command), so the classifier turns it
  into answer text. Shown as thinking it sat behind the topic's thinking display
  (a «•••» that is deleted) and never reached the user.
- `assistant` — the settled text of the turn.
- `result` — turn end (usage, cost, `session_id`). The adapter logs every
  turn's `usage` as `[ClaudeJson] usage <key>: input=… cacheRead=… cacheWrite=…
  output=…` — the cross-process prompt-cache proof. A `/compact` turn's result
  carries an all-zero `usage` and reports its summary call only under the
  per-model `modelUsage`; the line then logs the `modelUsage` total.
- `system` `subtype:"background_tasks_changed"` — the CLI's CURRENT list of
  background tasks (`tasks[].task_id`; a background Bash / Monitor is
  `local_bash`, a background sub-agent `local_agent`), re-sent whole on every
  change, empty when nothing runs. The adapter keeps it per session with each
  task's `description` (persisted with the tail offset, restored on adopt) and
  `checkIsWorking` reports a non-empty list as working: a stop would kill those
  tasks. Reported from Claude Code 2.1.287 on (`init.claude_code_version`;
  `utils/claudeCodeVersion.ts` is the gate).
- `system` `subtype:"task_started"` (`task_type:"local_agent"`) — a sub-agent
  starts: `tool_use_id` of its `Agent` call and its `description`; each of its own
  frames repeats them (`parent_tool_use_id`, `task_description`; measured on
  2.1.358). The sub-agent line takes its name from them and loses the sub-agent on
  the `task_notification` with that `tool_use_id`, at the latest at the turn's end
  or at an interrupt, which stops it with the turn (measured on 2.1.358).
  One in the background (`is_backgrounded:true`; its `task_id` came on the
  `background_tasks_changed` list right before) works on after the `result`, so it
  keeps the line until its notification or until it is off that list. Its frames
  after the `result` never mark the conversation busy (`markTurnOutput`): no turn
  runs, the process is kept by the task list, and a stop loses the sub-agent alone,
  not «the turn it was in the middle of». A re-spawn
  (`/model`, `/effort`, an account move) ends them all with no event to the bot, so
  `replaceSessionProcess` takes them off the line itself, and ends the turn's
  thinking and tool lines the same way.
- `tool_progress` — the heartbeat of a tool that runs long, every 30 s, at any
  depth: `tool_use_id:"<call id>-heartbeat-<n>"`, `tool_name`,
  `elapsed_time_seconds`, and in `parent_tool_use_id` the id of the running call
  ITSELF (measured on 2.1.358). It does not come from a sub-agent and maps to no
  action; only an `assistant` / `user` / `stream_event` frame with a
  `parent_tool_use_id` is a sub-agent's own.
- `system` `subtype:"task_notification"` — a task ended. For a task in the
  background list the CLI then empties the list and starts the task's OWN turn
  (the agent reads the result); measured on 2.1.310: `task_notification` →
  `background_tasks_changed []` → (+72 ms) `session_state_changed running` →
  (+125 ms) `init` → the turn's first output only after the API round-trip
  (1.3 s small context, 3–5 s large). A background task that ends DURING a turn
  is not folded into it: its own turn starts right after that turn's `result`
  (`init` +45 ms, no `running` first; measured on 2.1.310). A foreground task's
  notification comes mid-turn and starts nothing.
- `system` `subtype:"session_state_changed"` — `running` / `requires_action` /
  `idle`, emitted only under `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`, which every
  wrapper sets. `running` marks a turn at its start; `idle` is ignored (it fires
  after every `result`, while a background task still runs).
- `system` `subtype:"hook_started"` / `"hook_response"` — one each per hook the CLI runs; the response carries the hook's
  whole stdout (`output`, `stdout`), the skills restore's text included. Dropped by the classifier (pinned by a test): it
  must never reach the topic.
- `command_lifecycle` `state:"started"` — a session-only job fired and starts a
  turn; it names its source, not the job: `wakeup_source:"schedule_wakeup"` for a
  `CronCreate` job, `"loop_wakeup"` for the `ScheduleWakeup` (`/loop`) one (both
  probed live on 2.1.310). The `CronCreate` / `CronDelete` / `ScheduleWakeup` tool
  results name what was scheduled (`utils/claudeScheduledJobs.ts`); the CLI keeps
  such jobs in memory only and never lists them as background tasks. A stopped
  `/loop` wakeup (`ScheduleWakeup {stop: true}` → `Loop stopped — cancelled 1 pending
  wakeup(s); …`, seen on 2.1.306) takes the wakeup off (`checkIsLoopStoppedResult`). A cron
  firing beside a recurring job could be either job's: nothing is taken off then
  (a fired one-shot job stays counted within the hold, never a pending one lost).

### Multi-turn — one process per conversation, two lifecycles

ONE process per conversation at a time. Feed each user turn as a line on stdin:

```
{"type":"user","message":{"role":"user","content":"…"}}
```

The process stays alive between turns and exits ONLY when stdin closes (a single
message + EOF makes it answer once and exit — that is not multi-turn).
`--replay-user-messages` echoes each input back as an ack.

The SAME adapter class runs under two lifecycles (plan
2026-10-04-claude-process-lifecycle), one adapter instance each, both using the
same tmux name and host dir per conversation:

- `claude-json-stream` (`lifecycle: 'idle'`, the default) — the process stays
  between turns and is STOPPED at the idle mark (55 min, `AGENT_IDLE_MINUTES`),
  right after the idle compaction when it applies (L-D1: whether or not it ran).
- `claude-per-turn` (`lifecycle: 'perTurn'`) — the process is stopped right
  after EVERY turn, by the bot on the adapter's `turnEnded` event (emitted after
  each terminal `result`), unless a deferred compaction is armed or the process
  still works. stdin is never closed while a task runs: EOF kills background
  tasks ~5 s later (probe 2026-10-04).

**Launch hooks** (`--settings`, `utils/claudeCompactHook.ts`): a `PreCompact` hook (the summary guidance for the CLI's own
compaction; its script is `DATA_DIR/claude-pre-compact-hook.sh`, rewritten at every launch, and the settings carry only `sh <that
file>` — the CLI echoes the command into the conversation after every compaction, so an inline script cost ~3k tokens each
time), the todo lists' `PostToolUse` inbox hook and — json-stream and per-turn only, never the frozen tmux backend —
the send's end-turn hook and the skills restore. The end-turn hook (TGC-69) is a second `PostToolUse` group whose matcher is
the bot's `mcp__charness__send_messages_to_user` (`hooks/claudeSendEndTurnHook.ts`, the bot's own `node`, 10 s `timeout`): when
the agent marked the send `end_turn: true` and the tool's result confirms every item landed (`scheduler/sentReplyRule.ts`), it
prints `{"continue": false}` and Claude Code ends the turn right there — no further model request, so no repeat of what was
sent. Measured on 2.1.346: the turn's `result` is an ordinary success (`stop_reason: tool_use`, `terminal_reason: hook_stopped`,
an empty `result` text), so the adapter ends it like any other (`claudeJsonStreamSendEndTurn.test.ts`). The bot stamps
`lastTurnEndAt` on `turnEnded` for completed agent turns even without streamed prose, so both idle marks see tool-only replies.
After a restart, a successful reply counts even when only its result was replayed; a partial turn cannot prove account recovery. Replayed results
use the transcript's latest model time, falling back to the stdout log's modification time, never the restart time.
A failed send never reaches `PostToolUse`, and a message written meanwhile runs as the next turn. The inbox hook of the same launch leaves the
inbox to such a send (the stop can drop that hook's output: `src/todos/README.md`). Both hooks get the send tool's name and the
confirmation sentence as ARGUMENTS from one value of the launch (`ClaudeEndTurnSend`), never from the code they run: the CLI reads its
settings once while `dist/` changes under it, so a later change of the sentence can only cost an older session the stop, never the note. Then
the skills restore: 24 `SessionStart` hooks with the matcher `compact` (`hooks/claudeSkillsRestoreHook.ts`, run by the
bot's own `node`, 30 s `timeout` each), each printing one labelled part (≤ 9,500 characters) of the skills the transcript
shows were loaded since the previous compaction, each with its current text read from `<base directory>/SKILL.md`,
which the part names under the base directory as `Skill file: <path>` (`utils/skillsRestore.ts`) — except a skill Claude Code
puts back itself at THIS compaction: one of its re-attach of the PREVIOUS compaction (`invoked_skills`, at the start of the epoch
the hook reads), or one THIS process loaded — a load record whose `timestamp` is at or after the launch time the wrapper hands the
process (`CHARNESS_AGENT_LAUNCHED_AT_MS`, `utils/agentLaunchTime.ts`; the hook inherits the CLI's environment): unchanged → one
«already in your context» line, changed since its load → only its changed lines (`buildSkillChanges`), deleted since → a «do not
follow it» line (the CLI puts its stored copy back whatever the file says; only `/clear` empties its list) (`planClaudeSkillsRestore`) — only on a CLI of
at least `minSkillsReattachCarriedClaudeCodeVersion` (2.1.347), read from the transcript's newest record (`version`;
`readClaudeTranscriptNewestVersion`); an older or unknown one gets every skill whole (2.1.322 could drop one). Measured on
2.1.347 (TGC-75): a compaction re-attaches its previous re-attach's skills (a `--resume`d process reads them back from the
transcript) plus the ones THIS process loaded, each as LOADED and whole; skills an earlier process loaded with no re-attach since
are lost (what 2.1.323's probe saw), and this compaction's own re-attach reaches the transcript only after the hooks ran — hence
the launch time: a process the bot launched before it handed one over gets a skill loaded since the previous compaction whole. Measured on 2.1.322 and again on 2.1.347: they run after EVERY
compaction (the CLI's own mid-turn ones too) BEFORE the new boundary and summary reach the transcript, all parts reach the
next model request whole, and the CLI keeps them in the transcript (`hook_additional_context`), so a resumed process sends
them again. The CLI runs the hooks in parallel and takes each one's output when its process ends, so unchained parts landed
shuffled (2.1.323: [5, 2, 1, 3, 4]); the slots form a CHAIN instead: slot i prints only once slot i-1 has left its
done-marker in `DATA_DIR/skills-restore-order/` (named after the compaction: a hash of the transcript's last epoch, so an
earlier compaction's marker never counts) and its process is gone — 10 s per missing step, 20 s at most, so a broken slot
never holds the rest — and the slot with the last part clears the compaction's markers (a slot with no part leaves none: no
slot waits on it, and one written after the chain ended would stay behind). Live: every part in order, the last
one 1.1–1.3 s after the first hook started. Each kind of launch has its own settings file, so concurrent launches never read each
other's hooks; a launch without the bot's skills passes their folder, which the restore then calls unavailable.

Every COMPLETED compaction is told as `contextCompacted` (key, trigger): a bot-issued one on its one success
path (`resolveCompaction`), and the CLI's own overflow compaction — a `compact_boundary` nobody waited for, live
or met while replaying the downtime tail. A connector that tracks what a conversation was already told (Jira)
starts over from it; a failed compaction tells nothing.

Each such compaction is then checked, off the hot path, for a skill whose full text reached the agent TWICE
(`scheduleSkillsGivenTwiceCheck`: reads at 3, 10 and 30 s until the compaction's records show — measured on 2.1.347, they reach
the transcript within ~50 ms of the boundary the CLI streams):
the transcript after the newest boundary — Claude Code's re-attach (`invoked_skills`) and the bot's restore
(`hook_additional_context`) — read backwards without blocking (`utils/claudeSkillsGivenTwiceReader.ts`), a skill the restore
gave whole AND the CLI carried from the same folder, not cut short, counted (`utils/skillsGivenTwice.ts`). Found → `skillsGivenTwice`
(key, skills); the hash of the re-attach and the bot's restore keeps a compaction told once (a read that came before the new
records sees the previous compaction's again, and is retried). OpenCode tells the same event from a different source: its compaction plugin, which sees exactly
what goes to the model, leaves a note beside the plugin folder when a skill it gives whole is already in another part after the
summary (`utils/openCodeSkillsGivenTwiceNote.ts`), and the adapter takes it at the session's own idle — once per summary. The bot
logs every report and posts one silent line only while `settings.json` `compaction.skillsGivenTwiceAlert` is on.

A stopped conversation SLEEPS: its session id stays persisted and the next
trigger (a message, a Jira request, a limit resume, a wake-up, a schedule, a
command that needs a live agent) resumes it through the bot's one choke point,
`ensureAgentSession` — `--resume <id>`, silently, with the startup window open
so a prompt typed meanwhile is buffered and replayed. A resume minutes later
still reads the prompt cache (measured: a new process resuming after 50 min idle
read 24 k cached tokens; after 70 min the session's own cache was gone — hence
the 55-minute mark). A resume that fails starts a fresh session and the topic
gets one line. `/quit`, `/new` and leaving the folder release the id.

**A resume is decided by what the transcript HOLDS, not by its existence** (`utils/claudeTranscriptContent.ts`,
`prepareClaudeSessionLaunch`, called by `spawnSession` for every start, resume and re-spawn): only a transcript with a
`user` / `assistant` / `attachment` entry is `--resume`d. Two things are not one, and the difference matters:
- **No file** (a session that never took a turn — `/new`, then an idle stop before the first prompt — or a transcript Claude
  Code's cleanup of old conversations removed while the conversation slept): the bot's seen watermark tells them apart.
  When it names the session (`checkIsConversationRecorded`, passed as `ResumeSessionOptions.isConversationRecorded` by the
  wake of a sleeping conversation; `switchThreadAdapter` keeps the watermark while its session is kept), the conversation
  had turns and is gone: the resume fails like on a stub, below. Otherwise nothing is known to be lost, and the id is simply
  STARTED under the same id, silently, by a resume and a re-spawn alike.
- **The metadata-only stub** a stopped process writes back into a removed transcript (`last-prompt`, `cost-state`, …) — proof
  that the conversation HAD turns and is gone: `resumeSession` fails like any resume the CLI would refuse, and the bot's own
  recovery follows (`ensureAgentSession`: a fresh session, one line to the topic, a whole prompt for a tracker). A live
  re-spawn (`respawnWithChange`: model, effort, account) has no caller to recover it: it starts the conversation again under the
  same id and emits `conversationLost` — the bot posts the same one line, forgets that the thread-context preamble was
  injected and drops the seen watermark (it measured the lost conversation: kept, a sleep before the new one's first turn
  would wake as lost a second time); a tracker's connector sends the whole issue next.

Measured on CLI 2.1.302, a stub is refused by `--resume` («No conversation found with session ID») and by `--session-id`
(«already in use») alike, so it is removed before any launch. The teardown of a process (`terminateSessionProcess`: a stop, a
re-spawn) waits for it to be gone, because that exit is what writes the stub: up to `pidExitWaitTimeoutMs` (5 s), then the
process is SIGKILLed (`waitForPidExitOrKill`) — a launch finds what the exit leaves and never runs beside the process it replaces.

**Working (L-D2).** A process is never stopped while it works: a running turn
(`checkIsBusy` — from its start: `init`, `session_state_changed running`, a
scheduled job firing — not from its first output), or a signal of
`getBackgroundWorkSignals` (named, so the idle fire can log which one held the process): the
agent's own pending work (`utils/jsonStreamPendingWork.ts`), input written but not
yet echoed, a bot-issued compaction in flight. EVERY signal is bounded, none holds a
turn-less process for good: pending work by the hold below, a compaction by the longest the bot waits
for one (`compactionAbsoluteTimeoutMs`; the flag alone, without a compaction awaiting it, holds nothing), input
by the grace the CLI has to start the turn that takes it in (`unconsumedInputGraceMs`, 30 s, counted from the
write and restarted at every turn end — a turn running holds it meanwhile). Pending work is:

- the live background-task list (`system/background_tasks_changed`) and the
  session-only `CronCreate` jobs — held only while the agent's last turn ended
  less than the HOLD ago (6 h; `CHARNESS_TEST_TIMINGS` `backgroundHoldMaxMs` for a test). Every
  turn resets it, so a watchdog that re-arms itself keeps its process; a task
  nobody hears from (a forgotten dev server) is let go. A bot-issued compaction's
  turn does not reset it;
- a background task's `task_notification`, until its turn shows (≤ 30 s grace):
  the list empties BEFORE that turn's first output, and the gap once read as idle
  — the stop landed right as the agent was woken to read its task's result.

**Unconsumed input** (`utils/jsonStreamUnconsumedInput.ts`) is kept WITH ITS TEXT, not counted. Measured on CLI 2.1.329:
a message written while a turn runs is taken in at a point of that turn (a tool boundary: one echo each), or — when the turn
ends first — drained with every other message queued by then as ONE turn whose single echo carries their texts joined by a
newline (four writes, two echoes). So an echo takes off the run of messages whose newline-joined texts are exactly its content;
an error `result` keeps the queue like any other turn end (the CLI runs it as its next turn). The CLI's own `[Request interrupted…]`
line is no echo at all (`claudeStreamJson.ts` `checkIsInterruptMarker`): counted as one it was tied to the message written right after the
interrupt, and the aborted turn's `result`, 2 ms behind it on 2.1.358, dropped that message — the claude-per-turn stop then killed the
process ahead of the turn that would have read it. Counting writes minus echoes left such a drain's remainder "working"
for hours (a topic whose idle compaction never ran). A message the CLI took in in a shape nothing matches (it changed the text)
is a phantom: the unmatched echo MARKS the oldest unmarked entry (`hasUnmatchedEcho`: tied to the entry, so a message written later
in the turn, or one a later echo takes off, is never the one that goes), the turn's end DROPS the marked entries
(`getInputsAfterTurnEnd`), and the marks are forgotten when a turn really opens (`init`, a job's firing, a `running` with none
running — not the `requires_action` → `running` inside a turn), on an interrupt and when the busy watchdog clears a turn (a turn
that never reported a result leaves none behind), so the readers that decide AT a turn end (the claude-per-turn stop, a deferred
account switch) are not held off by it for good. A turn with NO echo of ours (a finished task's notification, a scheduled job,
the bot's own `/compact`) took nothing in and drops nothing — it writes no `user` line of its own at all (recorded live on 2.1.329 for
a cron job, a `ScheduleWakeup` wakeup and a task notification: `claudeSelfStartedTurnFrames.ts`), and a message written behind it
is echoed in its own turn after it — it only starts the grace over: a real message the CLI queued behind
it stays counted until its own echo, or the stop and the switch would kill the process a moment before the turn that takes it
in. Every read — and the start of a turn the bot never wrote to — also drops what is past its grace. `checkHasUnconsumedInput`
reads the same bounded judgement.

The idle fire reads both halves (an open question is neither: the agent went on
after it asked). An idle fire kept ONLY by pending work looks again at the next idle window or when the
hold runs out (`getPendingWorkRecheckDelayMs`); a turn's end restarts the idle
countdown. The idle COMPACTION belongs to the idle mark alone (the prompt cache is
cold later) and to a conversation whose context GREW by the threshold (`/compact_on_idle`, 30 000 tokens by default) over what its FIRST model call
after the last compaction saw (the summary, the instructions, the skills, the prompt): at a json-stream turn's end (`noteThreadTurnContext`) or once a
backend's output has settled (`markThreadTurnProducedOutput`, debounced) the bot reads `AgentAdapter.getContextUsedTokens` — the transcript's last
assistant usage, not the `result` frame's `usage`, which sums every API call of the turn; OpenCode's from memory, no request — and, while the
conversation has no baseline, `getFirstCallContextTokens`: the first main-conversation assistant record after the transcript's last `compact_boundary`
(`readClaudeFirstCallContextTokens`, a backwards walk of the last epoch only; OpenCode: the first parent message after the newest summary in the
session history). Read from the history, so a long first turn does not hide its own growth in the baseline and a conversation that already had turns
when the bot first looks is measured from its real baseline. Kept per conversation (`compactIdleTracking.baselineContextTokens` / `lastContextTokens`),
dropped by every bot-issued compaction and by a context smaller than the baseline (the CLI compacted by itself), read again at the next turn's end;
an unreadable history leaves no baseline, never the turn's end in its place. The readers of the context in use now stop at the epoch's boundary too (Claude: the `compact_boundary` rule shared with the first-call walk; OpenCode: the compaction's summary message is no reading), so after a compaction the conversation has no figure until its next model call. The mark itself measures again (`sampleThreadContext`, before it decides: a
state kept before the figures existed or a reading lost with a restart leave none or a stale one; a turn that ended on an API error still reads as its last real
call — the newest-call reader skips synthetic and error records, as the first-call reader does); a sleeping per-turn session has no live
adapter state, so it is read from its transcript by the persisted session id and work folder (`readSleepingContext` port, `bot.ts`), and its countdown is armed
whenever a turn is pending (`checkIsCompactionPending`), the fire deciding to resume it (`checkIsCompactionDue`). A compaction nobody at the bot issued — the CLI's own overflow
compaction (json-stream), the server's own (OpenCode `session.compacted` with no bot compaction open) — is counted (`AgentAdapter.getOwnCompactionCount`); a change between two
readings replaces the baseline with the new epoch's first call (the new epoch starts about as high as the old first call, so a smaller context cannot show it); the tmux Claude counts
none, and keeps only the smaller-context rule. The count belongs to the CONVERSATION, not to a process (a map in the adapter, kept across spawn, idle stop, resume and adopt, dropped
by an explicit stop or release): two processes in a row that each compacted by themselves read 1, then 2. The count lives only within a bot lifetime, and it does NOT make a compaction
around a restart seen: json-stream's downtime replay counts a boundary only when it lies after the persisted tail offset (one consumed just before a hot reload does not), and
OpenCode never replays `session.compacted` for a compaction made while the bot was down. That case is caught by a RECHECK instead — the first reading of a bot lifetime and every
read of a sleeping conversation read the epoch's first call again and replace the baseline with it (`getContextBaselineAfterReading`'s `isBaselineRecheck`; a read that gives none
keeps the baseline). The cost is one history read per conversation per restart (json-stream: the backwards epoch walk; OpenCode: one `GET /session/:id/message`) and one transcript
walk per sleeping idle mark. An OpenCode bot compaction's own `session.compacted` can reach the bot a few ms after its
`/summarize` call returned (measured against the fake server) and is then counted too: harmless, the bot's compaction dropped the baseline, which is read again anyway. No reading holds a conversation back only while it was never
compacted (`checkIsContextGrownEnough`): a compacted one with none is not compacted again, so a backend whose compaction raises no signal (the tmux
Claude) cannot loop. There is no once-per-active-period latch: the growth is what keeps a compaction from repeating. A process held at the mark forgoes it (`getIdleFireDecision`'s
`isIdleMarkHeld`; the topic gets ONE silent line, `compactOnIdle.skipped.*Notice`, naming what holds
it — background work or a message not taken in; a bare running turn holds the mark without a line), the mark is remembered as held (`lastHeldMarkAt`, persisted: a restart repeats nothing and
compacts nothing late) until the next activity opens a new idle period, and the looks again
decide only the stop. A fire whose countdown was armed AFTER the mark had passed
(`getIdleCompactionArmDecision`'s `overdue`: the bot came back from downtime past the window, a re-spawn or a per-turn wake found the
topic idle longer than that) never compacts either — `isIdleMarkMissed`: the cache is cold — and only decides the stop. The bot console names the signals that hold the process
(`working (busy turn, unconsumed input 2)`). Every automatic stop calls `refreshWorkingState` (a fresh read of
stdout) inside its transition before its last look. All of it rides the tail
record (below), so an adopt restores it.

A json-stream / per-turn launch carries an `autoCompactWindow` in the bot's launch `--settings` file (`getLaunchAutoCompactWindow`):
the topic's context cap (`/compact_on_idle`, defaulting to General's `settings.json` `compaction.contextCapTokens`) whether idle compaction is on or
not — a smaller window SIZE of the user's own wins (min): a top-level one for every model, a per-model one for its model only — min(cap, its size), which
beats the user's top level for that model —, written back beside the top level as `modelSettings.<model>.autoCompactWindow` when it differs from it (the bot's top-level value replaces the user's per-model ones — measured on 2.1.304 —, and a
per-model value in the same file wins for its model, by alias or full id; the file name then carries `-models-<hash>` too) —; without a cap, 1M for a conversation with idle compaction on, so the CLI's own early
compaction (≈400k on 1M models) does not fire before the idle one (the CLI caps the value at the model's window), and nothing when the user's Claude
settings set a window size (`utils/claudeAutoCompactWindow.ts`: a number — `"auto"` is the CLI's own default — in user / project / local, also the
repository root's `settings.local.json` by the CLI's own root rules, / managed, top level or `modelSettings`; a managed `"auto"` still wins, managed
ranks above `--settings`). The value is in the file's NAME (`claude-launch-hooks[-without-bot-skills]-window-<n>[-models-<hash>].json`, an API-key profile's
`charness-settings-skills-restore[…]-window-<n>.json`), so a launch under another window never rewrites the file a running process read, and the
window a LIVE process runs under is known: from its own `--settings` at spawn, from the wrapper script at adopt (`readWrapperScriptAutoCompactWindow`;
the older `…-full-compact-window…` names read as 1M, inline settings as unknown). A process under another window than a launch would carry now
(`checkIsLaunchWindowStale`) is compacted and stopped at its next user-idle mark (`compaction.ts`), never while it works. Never as the
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` variable — every process the agent starts would inherit it (measured on 2.1.304: a launch with the file reports
`autocompactSource: "settings"` and the capped window in `get_context_usage`).

**Lost work.** Pending work that dies with a process anyway — the CLI exits by
itself (`closed`), a re-spawn (`/model`, `/effort`, account; the turn it cuts off
counts too — nothing else re-prompts it, whereas a turn a crash cuts off is the
request core's), the idle stop after a spent hold (`suspended`), a process found
gone at boot (dead at the adopt, or its tmux session gone and its tail record
still listing work; a record written before this tracking is ignored) — is kept by
the adapter and handed over once by `takeLostWork`. An explicit stop records
nothing, and an ended process's record drops its pending work, so the next boot
reads only what died while the bot was away. The bot (`utils/lostWork.ts`) keeps
it in `state.json` (`lostWork`) until the agent is told: one plain line in a
topic, and an automatic resume with the note as its prompt — or the note rides the
next prompt (a spent hold, an armed limit wait, a second loss within 10 min of an
automatic resume — that stamp is persisted, so a restart keeps it). A tracker
issue, whose agent answers only through a request, is not resumed by the note:
its open request is woken (`restarted`, `requests/README.md`) and the note rides
that wake — none open, the note waits for the next request. The line is posted after the
resume, so it never claims a resume that failed.
A move that sends its own first prompt folds the note into it, with no line of its
own: a usage-limit account switch (its notice says the background work stopped;
decided at the call site — the re-spawn's `started` leaves the loss to the switch)
and a backend switch, which reads the live process's work (`getPendingWork`)
before it stops it — the operator gets "background tasks … were stopped" (in the
limit notice, in the `/claude_mode` reply, or one line after a manual hand-over),
derived from that same record (`checkHasLostBackgroundWork`: tasks, jobs or an unread
result; a cut-off turn or input not yet taken in alone gets no line), the hand-over
bridge carries the note, and the parked conversation keeps it for its own first
prompt back, with the part the other backend's agent was told first
(`otherAgentTold`; the caveat names only its tasks and jobs) — a loss merged in later
is not added to that part. A resume the
bot tried and could not do keeps the plan's wording (`getHeldLostWorkPlan`): a live
process is told with its next prompt, never "your next message". A release (`/quit`, `/new`)
drops it with the session ids.

**Version gate (L-D10).** The task list is reported from Claude Code 2.1.287 on
(`system/init` `claude_code_version`, persisted with the tail record, as is the model the
process reported: `/model` compares it with the next start's), so a
process whose version is unknown or older is never auto-stopped (one log line),
and a switch to `claude-per-turn` is refused for a conversation whose last known
version — the live process's, else the persisted one — is below the gate; an
unknown version allows the switch. `utils/claudeCodeVersion.ts` holds the gate.

Every `result` logs `[ClaudeJson] usage <key>: input=… cacheRead=… cacheWrite=…
output=…` (L-D11) — the cross-process cache check reads these lines (the
`modelUsage` total when `usage` is all zero, as on a `/compact` turn).

### Process hosting — external tmux + FIFO + file tail (restart isolation)

The process is NOT a bot child (plan 2026-07-05-jsonstream-restart-isolation):
a generated `#!/bin/sh` wrapper (`utils/jsonStreamHost.buildWrapperScript`)
hosts it in a detached tmux session `cjson-<chatId>-<threadId>`, so bot
restarts — every hot reload — never touch it. Per-thread host dir
`DATA_DIR/jsonstream/<chatId>_<threadId>/`:

- `stdin.fifo` — the bot writes turns/control frames here. Claude holds the
  fifo **`0<>` (read-write on fd 0)**, so a writer (bot) dying never EOFs its
  stdin. The bot's write-open is `O_WRONLY|O_NONBLOCK` with an `ENXIO` retry
  loop — a plain blocking open on a reader-less fifo hangs forever (probe-
  proven); persistent `ENXIO` = the process is dead. Writes are serialised per
  session and wait out `EAGAIN` (a full buffer: a CLI still starting reads
  nothing for a while — a resume whose 15 s initialize handshake timed out was
  seen meeting `EAGAIN` for the old 5 s budget) for as long as the reader takes
  bytes: `writeFifoText` gives up only after `fifoWriteStallTimeoutMs` (2 min)
  without one, and says how much it wrote. A user turn's write is the forward's
  outcome (`sendInputAndWait`): the bot's forward awaits it — a tracker's post, a
  wake-up, a scheduled run, a retry's nudge — and one that failed rejects the forward,
  so a tracker post gets its post retry instead of a prompt believed delivered. Only a
  person's own message (`isPersonInput`: a topic's text, voice, file or album, and its
  buffered replay) is not awaited — a CLI that stops reading would hold the topic's
  update queue, `/esc` included — and its failed write is told in the topic
  (`agent.prompt_not_delivered`). A turn the person or the scheduler starts (`isAccountsNoteCarrier`: a person's message
  that opened a request, a tracker's post, a scheduled run) may carry the accounts note as the LAST block of that ONE
  text (`../limitNotes/README.md`): the echo matcher takes the prompt in whole, a merged echo included.
  A failed write takes back the turn-start state. A user turn is held until the CLI
  shows it reads (`isReadingInput`: it answered the initialize handshake, or wrote
  any output — a resumed CLI was seen reading nothing for over 20 s, past the 15 s
  handshake timeout); after the stall budget it is written anyway, logged, so a CLI
  that never answers the handshake still gets its prompts. The gate sits in the write
  chain, so a control frame (an `/esc` interrupt) queued behind a held user turn waits
  with it — a CLI that reads nothing could not take it anyway. A frame left half-written
  breaks the stream (`isStdinBroken`): nothing more is written into it and the
  process is suspended (killed when the suspend fails), so the next trigger resumes
  the conversation in a fresh process; the same request's prompt torn a second time
  (a re-post may be rebuilt with other text) is logged loudly — it stays pending with
  its request's retries — and a write of it that lands clears the count.
- `stdout.jsonl` — append-only event log replacing the stdout pipe. The
  adapter TAILS it (adaptive 300ms→1.5s cadence) and feeds the same line
  reader/classifier; deltas keep landing while the bot is down. The consumed
  line-boundary byte offset persists in `state.json` (`agents[key].jsonStreamTail`)
  but only once batched answer text has actually been EMITTED — an offset past
  un-emitted text would skip it on replay (live seam-loss 2026-07-05). In a Telegram topic the same record is
  also written, at once, into the topic's `shown-answers` file together with the emitted text that still waits
  to be sent (`utils/shownAnswers.ts` `noteLogRead`; the boot reads on from that one, `settleSavedLogTails`):
  `state.json` is saved later, and a bot killed between two saves told a piece twice or never (TGC-130). Unless a bot of an
  older version ran in between: it moves only the record in `state.json` on, whose seal then no longer fits
  (`utils/logTailRecord.ts`), and that one is right. So the
  record is written for the last place in a chunk where everything before it was emitted, also when the words behind
  it stay in their batch, and the answer's batch and the sub-agent's are emitted together. A turn's end
  emits what its batch holds (an error-ended turn's text too, ahead of its error), so
  a finished turn leaves the offset at the end of the log, and the answer cursor empty: the cursor (the text streamed
  so far, and how much of it was emitted) belongs to the turn that streams it, so a prompt written while a turn
  runs leaves it alone (that turn's `result` may still be unread, and settles against it) and only a prompt written
  with no turn running resets it. A turn that was in flight at an adopt, and had EMITTED answer text before it, has an UNKNOWN
  cursor (`isAnswerCursorUnknown`: its old process emitted what it streamed, the replay starts at the saved offset), so the
  `result` backstop for text the stream under-delivered does not run for it - the whole final message would read as the gap
  and go out twice. Whether text was emitted is in the tail record (`isAnswerEmittedInTurn`, written while a turn is in
  flight; a record without it reads as emitted): a turn that had emitted nothing is replayed whole, its cursor is complete and
  the backstop stays. The `turnEnded` event comes after the turn's closing text was emitted: the bot marks the next turn's boundary
  on it. Its optional `modelAnswer` proves account recovery only for an error-free turn with output tokens and known error history.
  Main-thread API error codes are captured even during bot-issued compaction and consumed at every terminal result. An adopt
  starts with unknown error history (an error may precede the saved offset), so a partial turn carries no recovery evidence;
  an observed `init` or terminal result makes the following history known. A new `init` clears the previous turn's error code
  even when an interrupt or missed result left no terminal frame, so the next clean turn can prove recovery. The process's own config directory and launch time
  accompany the proof; the bot applies the later-process, same-login refusal rule (`utils/claudeAuthRefusal.ts`).
  `flushPendingOutput` (optional
  on `AgentAdapter`, also OpenCode's) does the same mid-turn on demand: it reads the tail
  (the poll lags the process; not from inside the handling of a chunk, as a question event asks,
  nor from an adopted tail the boot still holds — its replay waits for `releaseAdoptedTails`)
  and emits the batch, so the bot can land the text the agent streamed before it posts its
  `answer_request` answer, its `send_messages_to_user` messages (`utils/messageSendService.ts`),
  its file (`connectors/telegram/outbound.ts`) or its question (`handleAgentQuestion`). OpenCode's also drops the tool status in its 400 ms debounce (the question tool's, or an earlier
  tool's), which would land below that post. The bot's own send tools (`checkIsAnswerTool`) show no status on OpenCode
  unless the call failed: OpenCode reports `completed` after the message is out, so a «✅» line landed under the answer and,
  with the closing `Answered via MCP.` hidden, no text came to replace it. The «❌» of a failed call goes once a send tool delivers, unless another tool's line replaced it
  (`statusWithdrawn`): the bot clears the topic a send posts into, and a retry can go to another one. A tool call emits the batch before its `🔧` status, so the
  text written before the call lands above it.
  The record also carries the background-task list (ids, and `backgroundTasks`
  with descriptions), a turn-in-flight flag, the outstanding tool calls, the
  pending notification turn, the hold's start, the `CronCreate` jobs and a
  deferred account switch as of that offset (written on every advance and on
  each user turn), so an adopt restores a working state the frames before the
  offset built — a long, silent tool call leaves nothing after it to rebuild
  from (L-D2), and the restored outstanding tool keeps the busy-idle watchdog
  from declaring that turn over.
- `stderr.log` — passive; read only for spawn-fail / unexpected-exit
  diagnostics. `pid` / `exitcode` — written by the wrapper; the poll tick's
  exit detection (pid-alive + exitcode file) routes into the normal
  stopped/closed handling with the real code.
- `question.json` — the pending `AskUserQuestion` control_request, persisted
  when surfaced and removed when resolved: the blocked question's
  control_request line lies BEFORE the persisted tail offset, so an adopting
  bot restores it from this sidecar and can still answer over the fifo.

On boot, reattach ADOPTS a live `cjson-*` session (reopen fifo + resume the
tail from the persisted offset → the downtime gap replays through the normal
pipeline, in-flight turn delivered end-to-end, no recap posted; the tail is read
only once the boot's restore step is done — `releaseAdoptedTails`, the
`releaseAdoptedSessions` step of `runSessionBootPhase` — because the replay is
read against what that step restores: read during a slow reattach, a limit error
that ended a turn before the boot was handled as a live one ahead of the boot
recovery, and a retry it armed was armed twice. Until then `whenAdoptReplayed`
waits and `refreshWorkingState` reads nothing; the idle fire waits for the
replay before it judges, compacts or stops the process (and gives way when the
replay's output armed the countdown again); only a turn in
flight at the restart is replayed — a finished one is not; a prompt forwarded
meanwhile waits for the replay — `forwardPromptToAgent` →
`utils/adoptReplayGate.ts`, bounded — or it would reset the answer/error state
the replayed frames use, and is routed again afterwards like a late prompt (the
replayed turn's end may have opened the per-turn stop window: the prompt is
buffered, not written to the process being stopped — except a bot-made technical prompt, the todo list's standalone reminder,
which is dropped where a session is not live and idle: never buffered, woken for or reported; a user's prompt that finds no session left tells the person and
answers `noSession`, so whatever opened a request for it closes it and tracks no turn); a limit error read during the replay is flagged
`isReplayed` and classified against the time its transcript entry records (a
clock-only reset is the next occurrence after the error was written, not after the
replay), and the bot leaves it to the boot recovery when that has armed the
episode — which reads the error's time the same way);
a released
session (`/quit`/`/new` cleared the persisted id) is killed as an orphan, and
a thread whose process is gone SLEEPS (lifecycle plan L4): nothing is re-spawned
at boot — its next trigger resumes the conversation — and the downtime recap is
read from the transcript alone. An adopted process keeps the bot-MCP tool list
it got at its own start (the bot's MCP server is stateless and cannot push a
`tools/list_changed`): one started under an earlier bot build — the persisted
`mcpToolDigest` differs from the current one — is logged and NOT stopped early.
It follows the idle lifecycle (the idle compaction, then the stop, never while
its own work is pending) and the next trigger resumes it with the current tools.
The same holds for an account profile that changed while it ran; only a switch
the user picked while it worked (persisted in the tail record) still applies at
the end of its turn. Only the per-turn backend's adopted process is stopped at
its next idle point (its after-turn stop). Explicit stop = SIGTERM + tmux
kill + host-dir removal. The IDLE stop (`suspendSession`, lifecycle plan L3) is
the same teardown converging on `suspended` instead of `stopped`: the session
id stays persisted and the next trigger resumes the conversation; the bot never
suspends a process that `checkIsWorking` reports as working. The wrapper drops `ANTHROPIC_API_KEY`, keeping
subscription billing under tmux, and decides it itself, on the environment it really has: beside a foreign `ANTHROPIC_BASE_URL`
the main account keeps a key that is not Anthropic's own (`sk-ant-…`). For a named account it unsets every variable Claude Code ranks above the account's own
sign-in and the address it would be sent to (`utils/claudeSignInEnvironment.ts`, the one constant list), and the launch's `--settings`
override what the settings files set (`utils/claudeAccountSettings.ts`; only managed settings win over them). tmux is therefore REQUIRED for BOTH Claude
backends.

## The control protocol (reverse-engineered — not public)

`canUseTool` / `AskUserQuestion` are documented only as an SDK-library concept;
the raw stdio wire format is not published. It was captured empirically and
cross-read against `anthropics/claude-agent-sdk-typescript`. The authoritative,
verified implementation is `claudeJsonStreamAdapter.ts` — this is the map, the
code is the exact bytes.

1. **Handshake first.** Before any turn, write a `control_request` with
   `request.subtype:"initialize"` (carrying `supportedDialogKinds`) to stdin; the
   CLI replies with a `control_response`. `AskUserQuestion` appears in the tool
   set ONLY after this ack — skip it and questions silently never fire.
2. **Request.** A question or a tool-approval arrives on stdout as a
   `control_request` with `request.subtype:"can_use_tool"`, a `tool_name`
   (`"AskUserQuestion"` or a real tool), the tool `input`, a `tool_use_id`, and
   `requires_user_interaction:true`. For `AskUserQuestion` the input is
   `{questions:[{question, header, options:[{label, description}], multiSelect}]}`.
3. **Response.** Write a `control_response` back to stdin, matched by
   `request_id`:
   - allow → `response.behavior:"allow"` with `updatedInput`. For
     `AskUserQuestion` the answer rides in `updatedInput.answers`, an object keyed
     by the question TEXT whose value is the chosen option `label` (or
     `"label1, label2"` for multi-select); for a plain tool, `updatedInput` is the
     (optionally modified) tool input.
   - deny/reject → `response.behavior:"deny"` with a `message`.

The ack of `initialize` also names the models: `models[]` with `value` (the short name) and `resolvedModel` (the version it stands for), and
`account.apiProvider`, with no call of a model (measured on 2.1.358). It says `firstParty` behind a gateway too, so the adapter tells by the
process's address (`readClaudeHandshakeModels`). `--model` is not checked at the start: an id the account does not have ends the first turn with
`error: "model_not_found"`, and some retired ids start another version, which only `init` tells; both reach `src/claudeModels.ts` as one event. The process then starts again on the
model and the account kept (`applyKeptModel`), after a refusal only once Claude Code ran every message already written to it: each of them stands in the conversation then,
once and in order, and one «continue» covers them all. When the model answers one of them after all, nothing starts again. The agent's own background commands
are not waited for: like at any restart they end, and the agent is told of the lost work.

The same channel carries the bot's OWN requests, answered by a `control_response`
matched on `request_id`: the `initialize` handshake above, and the MCP heal's
`{subtype:"mcp_status"}` (returns `response.mcpServers[]` with a `status` per
server) / `{subtype:"mcp_reconnect", serverName}` (a bare success ack) — shapes in
`../utils/claudeMcpHeal.ts`, used to un-latch a `failed` `charness` in a
session that outlived a bot restart.

The adapter maps a `can_use_tool` request onto the bot's existing `question`
event (identical shape to OpenCode's), so one question flow serves both; `setQuestionAside` / `rejectQuestion` emit the
matching `control_response`.

### Telling the agent to go on (`setQuestionAside`)

The agent never stands on its question: as soon as the question is in the topic, the bot answers the agent's call with «it is in the topic, nobody
answered yet, go on» (`utils/openQuestionPlan.ts` words it, `connectors/telegram/commands/openQuestions.ts` owns the order).
`AgentAdapter.setQuestionAside(key, requestId, text, givenAnswers): boolean` puts that text INTO the result of the question tool —
**a turn that goes on, never an interrupt**. The answer comes later, as a message:

- **Claude (json-stream and per-turn):** the pending `can_use_tool` is answered with a **deny** whose `message` is `text` (the same path
  and sidecar clean-up as `rejectQuestion`, but no interrupt follows). The CLI hands the message to the model as the tool's result and the turn
  continues. Not `defer` (it ENDS the turn) and not an allow with a `response` (it would claim the user said something).
- **OpenCode:** `/question/:id/reply` with the answers of the call — `givenAnswers[i]` for a question the owner already answered, `[text]` for
  every one left open. **Never `/reject`**: a `Question.RejectedError` blocks the loop (`continue_loop_on_deny` is off by default), which ends the
  agent's turn — `reject` stays for a session that stops.
- **Returns `true` only when the reply or the deny was actually written**; `false` is a no-op: no such question held, an inactive session, or a
  backend with no question path (the tmux-scrape Claude, the terminal).
- **The reply's own outcome (OpenCode).** `true` means the reply was STARTED; whether the server took it comes through the optional
  `onSettled(isSent)`, never through the `error` event: the question is still open on the server then, so the bot has it raised again after a pause
  (`surfaceOpenQuestion`: `emitted` / `none` / `readFailed`) and tells the agent once more.
- **A cache is not an authority.** OpenCode's adapter only caches the server's registry (a reattach that could not read it leaves it
  empty): `resyncOpenQuestion(key, requestId)` re-reads `GET /question` and answers `held` (that very question is open there; the cache now holds
  it), `none` (the server holds none, or another one) or `unknown` (read failed, inactive session).
- **More than one question at once.** After every telling `surfaceOpenQuestion(key, exceptRequestId)` raises the next one the agent stands on: the
  model's parallel tool calls ask several, and an adapter shows one at a time. Claude's keeps them in a list, in the order asked.
- **A question that was open when the bot stopped** is raised again at the adopt / reattach; the bot finds its record and tells the agent to go on.

## Selecting it (default + `/claude_mode`)

This is the **DEFAULT** Claude backend (`getDefaultClaudeBackendName` /
`resolveClaudeBackendName`): ▶️ Claude / `/claude` open it unless the thread
explicitly picked another. `/claude_mode` switches a topic between the three
Claude backends on the fly — json-stream (`json`, `jsonstream`, `json-stream`,
`stream`), per-turn (`perturn`, `per-turn`, `oneshot`), the deprecated tmux-scrape (`tmux`,
`scrape`, `terminal`, `classic`; `parseClaudeBackendArg`) — the pick
persists as the thread's adapter name and the switch RESUMES the same
conversation (see "Shared session store"; `switchThreadAdapter` keeps
`claudeSessionId` for all three; `checkIsSameConversationSwitch`). The two
json-stream lifecycles share one stop-in-flight map, so a switch between them
never races its own `tmux kill-session` under the shared name. An explicit stop kills the tmux session
once, awaited, before the session is dropped; the exit bookkeeping kills it only for a process that ended by itself, so a stop
cannot reach the next start's session of the same name. A reattach
guard stops a json-stream thread from re-adopting a stale tmux-`claude` session
at boot. `hiddenAdapterNames` (in `createAdapter.ts`) keeps both json-stream
names out of the generic `/start` agent list — they are reached via the
default + `/claude_mode`, not a start entry. (The old `CLAUDE_JSON_STREAM_THREADS`
env gate is RETIRED.)

## `/login` — out-of-band (no TUI)

This backend has no TUI to host Claude's interactive `/login`, so the bot runs it
out-of-band: `getLoginCommandRoute` (in `utils/claudeAuthLogin.ts`) intercepts
`/login` on a json-stream or per-turn thread (a topic on OpenCode gets its account's sign-in menu instead) and
`startClaudeAuthLogin` (in `agentLogin/agentLogin.ts`) spawns
`claude auth login --claudeai` in a bot-owned pty (`node-pty`; `ANTHROPIC_API_KEY`
stripped → subscription login; a named account's without the machine's other Claude credentials, `getClaudeAuthCommandEnvironment`). It relays the sign-in URL to the topic, takes the
user's pasted code into the pty (message deleted, 🔐 ack — same secret handling as
the tmux login-paste flow), and confirms via `claude auth status --json` (exit
code as the fallback), clearing the pinned logged-out notice on success. The pty
is a bot child (NOT restart-safe). The tmux backend's `/login` is unchanged (its
TUI hosts the paste flow itself).

## Account profiles — `CLAUDE_CONFIG_DIR` per process

A topic's Claude session runs on the account profile the topic resolves to (`/accounts`,
`utils/claudeProfiles.ts`). Both Claude adapters read the directory through the
`ClaudeConfigDirReader` registered at boot (`registerClaudeConfigDirReader`, the same
late-wiring idiom as the launch defaults) at EVERY spawn: json-stream puts
`CLAUDE_CONFIG_DIR=<dir>` into the wrapper's `env` call (`buildWrapperScript`, default
profile → the golden shape unchanged), tmux-scrape prefixes the pane command with
`env CLAUDE_CONFIG_DIR=<dir>`. The variable is in the process environment, so a child
`claude` the agent starts inherits the account. A running process keeps the account it
was spawned with — the CLI would re-read swapped credential files live, so the bot
never swaps files under `~/.claude`. A live change goes through the `/model` re-spawn
(`applyClaudeConfigDir`: `--resume` of the same id when idle, deferred to the end of
the turn when the process works, nothing for a sleeping session — its resume reads the
reader); after a bot restart an adopted process reports the directory recovered from
its own wrapper script / `pane_start_command` (`getSessionClaudeConfigDir`), and a
mismatch with the topic's current pick is corrected at the next idle point.

Removing a Claude profile removes its `projects` link to the shared transcripts. The CLI can recreate the folder
without that link. If a replacement CLI fails to start, the link is missing and the topic now uses another account,
the adapter tries the same conversation once on that account, provided no other process took its place.

A re-spawn (`respawnWithChange`: a model, effort or account change, and a deferred
account switch one timer tick after the turn end that releases it) runs inside the
adapter, with the process down for seconds: for a model or an account outside the bot's
session queue, for `/effort` in the topic's step of it. Every
re-spawn under way or about to start is recorded per conversation, across both
instances (module-level, like `stopsInFlightByKey`), and `waitForRespawn` resolves once
the last is over: the bot's ensure, its command transitions, its stop and its releases
wait there first (`AgentAdapter.waitForRespawn`), and so does `clearEffort`: the new process comes up with the level the
old one ran. A start whose process is replaced ahead of its
handshake ends with the replacement, its failure included (`finishStart`). An account picked while a re-spawn
is under way is taken by it: the re-spawn reads the account again once the old process has ended, and every
`applyClaudeConfigDir` waits the re-spawn out and looks at the process that came up. Two cases are left for later: a
process that works moves when its turn ends (`deferred`), and a re-spawn that failed leaves no process, so the next
start reads the account. What an earlier
re-spawn stopped and the bot has not taken yet is kept through a later one (`takeLostWork`). The other way round, no change re-spawns
a process being stopped (`isStopping`: an account or effort pick waits for the next
start, a model pick is refused), nor does a prompt reach it: `checkIsAcceptingInput` reads
such a process as taking no input while `checkIsActive` still reads it live until its exit,
so the bot routes the prompt as one that found no live session and plans its ensure on the
same read: the prompt wakes the conversation and waits behind a stop in the bot's queue, and
behind the adapter's own suspend after a torn stdin frame its resume joins that stop in flight
(a person's message that meets a release or a move is not delivered at all: the bot refuses it
while the command runs, `requests/README.md` § Turn starts), and a per-turn instance whose CLI supports the
auto-stop releases no deferred switch at a turn end — the bot's per-turn stop of that
same end ends the process, and the resume after it spawns on the new account; a CLI
too old for the auto-stop keeps the switch. Every spawn, re-spawn and adopt numbers its
process from ONE counter shared by both instances (`getProcessGeneration`; the wake-up
engine reads a prompt as taken in only off the process it was written to), and never
hands out `unnumberedProcessGeneration` (`types.ts`), the name of a live session of a
backend that cannot number its processes.

The json-stream adapter also reports every `rate_limit_event` frame to the
`ClaudeRateLimitSink` registered at boot (`registerClaudeRateLimitSink`), attributed to
the `configDir` the session runs under: the bot folds the frame's `unifiedWindows` into
that profile's usage snapshot and marks the profile limited on a `rejected` status
(`utils/claudeUsageRefresher.ts`). Nothing is rendered into the topic (parity).
Every `result` frame's `total_cost_usd` goes the same way to the `ClaudeTurnCostSink`
(`registerClaudeTurnCostSink`), with the conversation id. The figure is the conversation's
running cost: the CLI writes it into the transcript (`cost-state`) when its process EXITS and
restores it on `--resume`. So the first report of a process the bot started also carries the
total it started from (`0` for `--session-id`; for a resume, the transcript's last `cost-state`,
read before the launch — `readClaudeTranscriptRestoredCostUsd`), and the bot counts that turn
from it, every later one from the last total it saw for that topic (`utils/claudeApiSpend.ts`),
for an account billed to API credits only. Measuring a new process from the bot's last total
would be wrong after turns it did not see (the tmux backend's) or a process that died without
its exit flush (the next one restores an OLDER total).

## Shared session store

Both Claude backends drive the same `claude` binary against
`~/.claude/projects/<slug>/…`, so `/sessions` reads the same transcripts (the
tmux adapter's readers are reused) and a session started in one backend is
resumable in the other.

The CLI also records what it did itself as `user` entries: a slash command or a `!` shell command run directly in it,
their output, a loaded skill's body, the summary a compaction leaves, text it injects in tags (`<system-reminder>`,
`<task-notification>`). Everything that shows a transcript's user entries — the "Resumed" preview, the reattach recap, the
fallback bridge, the `/sessions` titles — decides what is a real message through `utils/claudeUserEntry.ts`:
- an entry the CLI flagged as its own (`isMeta`, `isCompactSummary`, `isVisibleInTranscriptOnly`) is skipped;
- an entry that is NOTHING BUT closed known tag blocks is a command (`/compact`, `!ls`; never the arguments) or skipped;
  so is one of the CLI's few untagged texts (a skill body, an interrupted turn, the old caveat);
- anything else is the person's own message and is shown whole, tags included — also when it pastes or mentions a tag.
  The one exception is a closed `<system-reminder>` block at its start or end, which hooks append to typed prompts.

Skipped entries take none of the preview's slots. The compaction summary is no turn, but the fallback bridge still hands
it to the next agent (`AgentAdapter.getSessionCompactionSummary`, on both Claude backends, read by
`utils/claudeCompactSummary.ts`, and on both OpenCode versions) under its own heading, as context, never as something the user said. A new tag or
text the CLI injects goes into that one module; what makes a poor TITLE (a bare «yes», the wrapper-less
`Set model to …` echo) stays in `utils/claudeSessionTitle.ts`.

What the BOT wrote for the agent is cut off a stored prompt on every backend by `getUserPromptWithoutGlue` (`threadContextPreamble.ts`):
the preamble, the notes ahead of a message and behind it, the head of a request (`utils/stripBotNotes.ts`). A prompt with nothing else in
it is no turn and takes no slot either (`checkIsTellingTurn`), nor does the bot's own «go on». A new note to the agent goes into
`stripBotNotes.test.ts`, or the recap shows it as the person's words. On OpenCode 1 a compaction summary and the parts it marks `synthetic`
are no turns.

## OpenCode (`openCodeAdapter.ts`)

An instance moved to OpenCode 2 runs `../openCodeV2/openCodeV2Adapter.ts` under the same name instead
(`../openCodeV2/README.md`); what follows is OpenCode 1.

OpenCode ACCOUNTS (`utils/openCodeProfiles.ts`) are one sign-in of one provider each: a login in OpenCode's own store
(`auth.json` under the default `XDG_DATA_HOME`, plus the providers the shared server enables from an environment variable,
`opencode.json` or nothing — its `GET /provider` catalog, `getProviderCatalog`, cached with the providers config), or a
NAMED login in `DATA_DIR/opencode-profiles/<id>/` (its `label`, its `provider` — absent = an OpenAI login from before — and
its own `opencode/auth.json`). Named logins use the same adapter against a private loopback server per account. The
profile's `XDG_DATA_HOME` isolates provider auth; `OPENCODE_DB` keeps the standard OpenCode session database shared. An
topic moves between logins keeping its session ID (`moveOpenCodeAccount`, `bot.ts`): an idle one detaches and resumes on the
selected server at once, a working one when its turn ends (`utils/openCodePendingMoves.ts`: a newer pick, an admin's `/esc`,
`/quit` or a release drop the waiting move — `/esc` and a topic that left OpenCode say so; it is saved, so a restarted bot goes on waiting; a turn that ends
in a usage limit makes the waiting pick the limit move's target when it can take the work over); the model is kept when the login offers it, else the provider's first there. A fallback rung names the
login it runs on (`account`), and a limit marks only that login's model (`buildOpenCodeLimitKey`). Account servers run outside the worker tree
and are re-adopted after a restart — one left on an older OpenCode is replaced when adopted, one launched with another skills setting is
replaced once idle. A dead account server is noticed by a look every 2 s; a prompt that comes earlier starts the restart itself and waits for it
(`postTakenPrompt`, once per prompt). `opencode models` is asked once per login at a time (`shareModelLookup`): everyone who asks meanwhile gets that
answer, and one begun before a sign-in changed is not remembered. Removing an account (`removeOpenCodeAccount`) deletes its sign-in, name and provider first, then stops its server for good,
and keeps the rest of its folder (workers' transcripts); its id is never given out again. An OpenCode 2 account goes with its whole store, once its
conversations are elsewhere (`../openCodeAccountRemoval.ts`). The default server's
lifecycle is unchanged.

A ChatGPT login's refusal for its usage limit is kept on its usage record (`refusal`, `utils/openCodeUsage.ts`) with the sign-in it
belongs to; the next figures that can be read end it. One an agent reports (`claude_profiles` with `isStoppedByLimit` and an OpenCode `model`)
keeps agents off the account and never moves a topic.

Detached `opencode run` workers do not use those servers. The bot's `claude_profiles` tool lists, in its OpenCode lines (`openCodeAccounts` with `verbose`; only the signed-in ones in the short answer), OpenCode's own login of every provider (`id: "default"`, OpenAI's first, signed in or not; a provider OpenCode enables from the environment keeps that variable) and the named logins of any provider, with the environment to set and the overrides to unset (the bot's own OpenCode variables and the provider's key variables — the live catalog's `env` list, else OpenCode's own models cache `<XDG_CACHE_HOME>/opencode/models.json`, else the featured providers' known names, always plus `<PROVIDER>_API_KEY` — so a named login never runs on a key from the agent's environment; a named login's own server drops them too). `charness claude-profiles` prints the list it can read without a connection: the stored sign-ins and the named logins — a store login OpenCode enables only through an environment variable, `opencode.json` or OpenCode Zen needs the live catalog, so only `claude_profiles` lists it. A worker's session stays in its own `XDG_DATA_HOME`; reuse that environment for `--session`. The usage reader polls each named login separately and keeps its record in `state.json` (`openCodeAccountUsage`, with a hash of the sign-in it was read for, so a new sign-in in the folder never shows the old figures), separate from the default provider's figures.

- **One `/global/event` stream for the whole server**, opened with the first active session anywhere and closed
  with the last. The per-folder `/event?directory=` it replaced goes silent for an aged sole subscriber (only
  `server.heartbeat` keeps flowing), so the stall watchdog never trips and the topic hangs.
- **Owner resolution** (`dispatchToOwner`). An event routes by `sessionID`: a topic's own session, else the nearest one above it (sub-agents run
  in CHILD sessions). Never by its folder: two topics, and a person's own OpenCode on the bot's server, may share one (TGC-127). Lineage is
  recorded from ANY event exposing `parentID` and refreshed on use.
- **An event no topic is known to hold** (`openCodeOwnerlessEvents.ts`) waits, in its order, instead of being guessed or lost. The server is
  asked once who started the session (`GET /session/:id` → `parentID`, up the chain): a topic's sub-agent, and the events go there; nobody's, and
  they are dropped (`question.asked` / `permission.asked` and the text events with a log line). At a boot the bot names the conversations it is
  about to take up (`setAwaitedSessions`), one after the other on the ONE stream: what comes for one that is not back waits for it, behind
  the read of its missed words. At most 5 000 events are held; the oldest give way, a question or a permission never. When the server does
  not answer three times, what waits of the session is dropped and its next event asks again; if a question or a permission was among it, the
  server's lists of the open ones are read for every topic 30 s later, ten times at most until it gives them. One that is over by then is on
  no list and is not shown.
- **What was asked while nobody listened** is read at every resume: the open question of the conversation or of a sub-agent of it
  (`GET /question`), and the open permissions (`GET /permission`), which are given.
- **Busy queue and provider retry.** A healthy busy turn keeps new `prompt_async` messages queued. A
  provider-managed `session.status=retry` is the exception: the next prompt ABORTS the old provider wait and
  posts with the current `/model` (a model switch + `continue` would otherwise sit unread behind the old
  provider's retry deadline). Since `session.status` carries no turn id, own idles are ignored until the
  replacement's own `busy` — a wait bounded by `providerRetryReplacementStartTimeoutMs`, after which the same
  `noResponse` escalation runs.
  OpenCode's own retry loop is classified (`classifyAgentApiError` on the status message): an exhausted usage
  limit (or auth failure) never retries to success, so the adapter aborts the loop and emits `apiError` ONCE per
  episode (the bot's limit wait / fallback switch takes over). If no reset is named, a retry deadline beyond
  the normal unknown-reset wait is honored as a conservative wait hint, not a confirmed quota reset;
  short server backoffs never shorten that wait. The observed account subscription wording is a narrow
  usage-limit exception; ordinary rate-limit and overload errors remain transient. A transient retry
  posts a neutral "Provider error — OpenCode retries" notice with the sanitized reason, on attempt 1 or when the
  reason changes.
- **Wedged turns.** A bloated session can accept every prompt (`prompt_async` 204) while its agent loop exits at
  step 0: `session.idle` arrives with ZERO assistant activity, and even a server-side summarize hits the dead
  loop. `sawTurnActivity` is set ONLY by an assistant `message.updated` — the USER prompt echoes back as
  `message.part` events, and counting those masked every wedge. A turn the server refused with an error of its own
  (`handleOwnTurnFailure`: a model or a sign-in that is gone) counts as activity: the error is the answer, and the last tier below would cost
  the topic its conversation. The bot recovers in three escalating tiers, one
  attempt each per prompt episode (`utils/wedgeRecovery.ts`, `handleNoResponse` in `bot.ts`): `resend` →
  `fork` (a fresh session carrying the full conversation) → `restart` (blank session, dialog dropped) → give up.
  The replay rides `isRecoveryReplay` so the tier only advances.
- **The wait for a compaction** (`compactContext`, limits in `utils/openCodeCompactionWait.ts`). `POST /session/:id/summarize`
  answers only when the compaction is over, minutes later on a slow model, so the call has no time limit; the adapter looks at
  `GET /session/status` meanwhile and gives up only when the server stops answering or works on the session no longer. The answer
  is `true` for a failed or interrupted compaction too: the verdict is `session.compacted`, or the error on the summary message. When
  neither event came, the history is read once: the stored summary message tells (the stream reconnected meanwhile), or the request
  that still waits there does — a compaction asked for during a turn waits behind it, and never runs when that turn is interrupted
  or fails.
  A stop (`/new`, `/quit`) drops the session before it aborts it, so those events reach nobody while the call still answers `true`:
  a topic that no longer holds the conversation gets a failure, never a success.
  A compaction that failed or was stopped leaves its request (a `compaction` part) in OpenCode's history, and OpenCode runs it again on
  the next prompt, whose message then gets the summary for a reply and no answer (1.18.30). `removePendingCompaction` deletes that part
  once the session is idle; prompts written meanwhile wait for it, and a removal that did not go through is tried again before the next
  prompt. `sessionIdsWithPendingCompaction` marks the conversations the next prompt has to look at first: a compaction interrupted by
  `/esc` or by a prompt that replaces a provider retry, one that failed, any summary message with an error (also of a compaction
  OpenCode started itself), one whose end the history did not tell, and every resumed conversation — the bot may have restarted in the
  middle of one.
- **A compaction the bot restarted in** (TGC-116). The call dies with the bot, OpenCode goes on. `DATA_DIR/opencode-compactions.json`
  (`utils/openCodeCompactionMarks.ts`) keeps who asked for one and when, until its end is told; the resume takes it up
  (`takeUpBotCompaction` → `compactionRecovered`): the history says whether it is over, else the event stream does. OpenCode announces a
  message and the kind of its parts only once, before the text, so after a resume the first piece of an unannounced message makes the bot
  read the history (`getMissedMessageRead`; the conversation's events wait for it, in their order): an unknown part would pass for the
  answer's text, the model's reasoning too. A summary that was under way at the resume, the server's own as well, is not relayed in pieces but
  handed on whole once it is finished, as a summary, and the topic's settings say what is shown. When the history cannot be read and the
  resume left a compaction running, an unannounced message is only guessed to be its summary: its parts are held, and handed on as an
  ordinary answer when its own announcement says it is one (`unprovenSummaryParts`). The reattach recap counts and shows no
  summary; the server's own one that ended while the bot was away is told nowhere.
- **An answer the bot restarted in** (TGC-126; also OpenCode 2, `openCodeV2/README.md`). Every message that reaches a Telegram topic saves
  how far into which text part the topic was shown the answer (`utils/shownAnswers.ts`; `DATA_DIR/shown-answers/<topic>.json`), so it holds
  after a crash too; the adapter names the place on its output (`OutboundHints.position`). A graceful stop first has the adapters hand over
  what they were gathering (`flushAllPendingOutput`), within the drain's usual bound. It begins messages in the first 2 s only (`shutdownOutputStartMaxMs`), at most two of the longest per topic (`shutdownAnswerBurstMaxLength`: Telegram was slow with a third in a row), and waits for the ones on their way: 5 s more
  in that step, 1 s at the end of the stop, so a message Telegram confirms within about 6 s is not told again (TGC-148). All that still waits then is
  saved as text in the same file, whatever could tell it, and shown by the next bot before anything else, in messages of its own: also when the conversation cannot be opened, the topic has left it (another
  backend, `/quit`, `/new`, a pick in `/sessions`, a fork) or its folder; only a deleted topic leaves nothing. A text stays in the file until it lands (a bot killed just then may show one piece twice).
  A killed bot leaves there what no history tells: Claude's text, from the moment the log is read on behind it, and text of a conversation the topic has left (`noteConversationChanged`, `release`). The file names
  the version noted last as run when it was written: after a run of an older one, which knew nothing of it, its places are not gone by, and only the texts, which that one never told, are shown. The boot's resume (`isBotRestart`; the first one that succeeds, when the boot's own fails) opens the event
  stream, reads the history once while the conversation's events wait, and tells what lies behind the place (`openCodeShownText.ts`): the
  rest of a cut text goes on in its message (`textShownBefore`; where none can be gone on in, a new one with the code block opened again).
  The log says once per topic what is left: `[shutdown] <topic>: <n> chars of an answer were not sent and are left to the next bot`.
  OpenCode stores a part still being written as an EMPTY text and repeats no delta (1.18.30), so such a part is told when it ends.
  A read of the history that fails quickly is repeated twice. When it cannot be read, the text shown last is told on when it ends, and what
  else was written while the bot was away is in the recap only. Otherwise the recap says nothing; it still does after more than `missedTextsMax` texts, and where the place is not known (the first start of a
  version that saves it, a conversation picked in `/sessions`). Not covered: a sub-agent's own text and a drop of the stream alone.
- **A prompt taken but not posted yet.** `sendPromptAsync` can wait before it posts: for a server restart, for an ending compaction, for
  the abort of a provider retry, for the look at the history above. A stop meanwhile (`/esc`, `/c`, `/quit`, `/new`, and the bot's own: its
  interrupt of a question it lost track of, a move to another login) marks what was taken before it (`isStopped`), and that is not
  posted any more (`checkIsPromptWanted`); a new wait ahead of the post needs the same check after it. The conversation is compared by its
  id: a server restart replaces the session object and is no stop. An interrupt names a person's messages it stopped this way at once
  (`promptsNotPosted` → `messagesLost`), so the topic says that they did not reach the agent. A command that ends the conversation asks
  for them first (`checkHasUnreadMessage`) and tells it itself, also in a view without requests; `/sleep` and a pick in `/sessions`,
  of the same conversation too, take them back (`dropUnreadInputs`); a move to the other agent hands them over at the end of the recent
  turns (`getRecentTurns`), where the bridge cuts nothing (`utils/fallbackBridge.ts`).
  `sendInput` says nothing of all that: a prompt counts as handed over at once, and a post that fails is told in the topic (`error`). A
  message that was kept until OpenCode was ready (`openCodeHold.ts`) goes through `sendInputUntilAccepted`, which settles once the server
  took it, so it is gone from where it is kept only then; a post that failed leaves it there. Every way out of a wait must settle it.
  The id it is posted under is saved first (`onBeforePost`), with the scheduled runs it carries: when the bot stopped before it heard that
  the server took it, or the answer was lost, the server is asked for that id before the message is sent again (`checkHasPostedInput`).
  The scheduled runs a prompt carries after a usage limit are held as long, with any message (`SendInputOptions.onOutcome`). Their limit: with
  a message that was not kept nobody asks, so when only the server's answer was lost they go again with each such message, more than twice
  while the server keeps taking messages without answering in time.
  A prompt that waits for its post is input not taken in yet (`checkHasUnconsumedInput`): the move to OpenCode 2 waits for it, for the
  conversation it reads there quotes such a prompt, and what it carries would be held and told once more.
- **Background sub-agents.** OpenCode's `task` tool is synchronous: the parent session is LOCKED for the whole
  sub-agent run, so a new message queues behind it and the topic looks hung (abort does not free it). The server
  is spawned with `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true` and `forwardPromptToAgent` calls
  `detachRunningSubagents` before `sendInput`, which detaches a blocking sub-agent (best effort, only while a
  child session is busy); OpenCode injects its result back when it finishes. The person's message counts as handed over only after
  that call: a stop of the bot during it tells them to send it again (`utils/arrivingInputs.ts`), and nothing is written.
- **The bot's skills.** The server is started with `OPENCODE_CONFIG_DIR=<DATA_DIR>/opencode-config`, whose `skills`
  links to `agent-plugin/skills` (`utils/agentPlugin.ts`; an operator's own variable is kept). OpenCode reads it once,
  at start, so the boot step `replaceMislaunchedServer` replaces a server started without it (the controlled
  restart that restores the sessions) — only when the bot owns it (its process record for the endpoint), `/proc`
  shows the listener is an `opencode … serve` process, the folder it would get is prepared, and no session works; a
  server the bot does not own or cannot identify is left as is (one log line). The «Bot skills» switch (`utils/botSkills.ts`)
  decides whether the server gets the folder: only its INSTANCE value counts (one server serves every topic), read when the
  server is started and by the same boot step, which replaces a server started the other way (`getOpenCodeAgentSkillsExpectation`:
  `offered` / `withheld` / `unmanaged`) — a topic's own choice never reaches the server. The hot supervisor pre-starts the
  server before any state is loaded, so there the instance value is `settings.json`'s `botSkills` alone
  (`settingsOnlyBotSkillsReader`, the reader in force until the bot registers its own — no change to `cli.ts`, `cli/hot.ts` or
  `nodemon.json`): a seed of `off` starts the server without the folder at once. Only a General «Off» (state, unknown there)
  still starts it with the folder, and this boot step then replaces it once at that cold start (a hot reload leaves the server
  alone). The supervisor loads `installManager.ts` and `utils/botSkills.ts` at ITS start, so it follows the file only after a
  full service restart. The bot MCP is registered with OpenCode once per folder and server run and its instructions are read
  at connect, so a topic's switch reaches an OpenCode agent's hint only when the server next restarts.
- **The server's password.** Loopback is shared by every account of the machine and the API drives agents that run
  as the bot's user, so every `opencode serve` the bot starts gets `OPENCODE_SERVER_PASSWORD` (OpenCode then requires
  HTTP Basic auth, user `opencode`, on every route, `/global/health` included): a fresh random one per server
  generation, or the operator's `OPENCODE_PASSWORD` when set. A generated one is saved BEFORE the spawn, mode 0600, in
  `DATA_DIR/.opencode-server-credential` (beside the hot supervisor's ownership file, which names the folder both
  processes agree on), keyed by the endpoint, so the readiness probe, a hot worker and the next cold start all
  authenticate. Every caller reads it per request through `getOpenCodeServerAuthHeaders` (the adapter's API calls and
  event stream, the health probes; OpenCode hands its plugins — the bot's compaction plugin — a client with the same
  password itself). The file always holds what the RUNNING generation was started with — the operator's password too —
  and is sent before `OPENCODE_PASSWORD` (that one only reaches a server the bot never started), so an operator who adds,
  changes or removes it gets it at the next server start, never a lockout of a plain instance, whose server outlives the
  bot. A health probe answered 401 is `unauthorized`: an owned server is replaced, any other holder of the port is refused.
  Only the instance manages its server: when another live process holds the `instance.lock` of the credential's folder or of
  `DATA_DIR` (`assertMayManageOpenCodeServer` over `checkIsDataDirHeldByOtherInstance`), `ensure`, a restart and
  `stopAdoptedOpenCodeServer` throw before they probe, adopt, stop, start or write anything, and that dir's ownership record
  reads as absent (`getPersistedOpenCodeProcessOwnership`), so a later `stopOpenCodeServer` has nothing to signal — a test or a
  script an agent started with the bot's `DATA_DIR` or hot-mode handshake never reaches the live server. No lock, a stale one
  or this process's own: anyone may (a plain instance, a dev run, a test's temp dir). Its own is the lock it took (its pid and
  `startedAt`, so a host renamed under the bot changes nothing) and, for the hot supervisor, its worker's: once `runHot` made
  sure no other instance holds the data dir (it refuses one that does) it claims it (`claimDataDirForHotWorker`), and a lock
  there with its bot token on this host is its own — as is one its worker took with another token (the worker's lock records the
  supervisor's pid from its handshake, `CHARNESS_HOT_SUPERVISOR_PID`). The hot supervisor pre-starts the server before its worker takes the
  lock. A relative `DATA_DIR` resolves against the project root in both processes (`resolveOwnDataDirectory`; the supervisor
  sets the base). The compaction plugin (`installOpenCodeCompactPlugin`, the account-wide `$XDG_CONFIG_HOME/opencode/plugins`)
  records in `.charness-compaction-plugin-owner` the data dir of the instance that installed it: an instance holding its own
  data dir installs and records itself, also beside another running instance's plugin (two bots on one account); any other
  process installs only when neither its own data dir nor the recorded one is held by another instance (else it leaves the
  folder as it is, `failed`) and never records itself.
  A server started without a password (by a bot from before passwords) is still adopted; the boot step
  `replaceMislaunchedServer` reads its exposure the way another account would — one health request WITHOUT the header
  (`readOpenCodeServerExposure`, every platform) — and replaces it once nothing works in it (looking again every 10 min
  while a session works), owned or not, like a stale version, as long as its listener is an `opencode … serve` of the
  bot's user (`/proc` on Linux, `ps` elsewhere; Windows cannot be read): a test's stand-in or another account's process is
  left as is, with one log line.
- **Naming.** Bot-created sessions get NO title, so OpenCode auto-titles them from the first prompt; a title
  passed at creation (`/opencode <args>`) counts as user-set and is never auto-renamed (`isAutoNamePending`).
- **Effort** rides the prompt as `body.variant`, clamped to the model's variants; a thread with no pick of its own
  runs the instance default (`getInstanceDefaultEffort`: `settings.json`, else medium), clamped the same way, and
  `clearEffort` («as in General») drops the pick and takes that default for the next prompt. `setEffort` answers a typed `EffortSetOutcome` — `applied` / `stored` (saved, no agent runs yet; carries the notice) / `refused` (carries the reason) — so a caller never guesses from state whether a pick was made. `ultracode` (Claude-only) resolves
  to the model's HIGHEST variant and `auto` to no variant at all (`clampEffortToAvailable`) — never to the lowest one.
  `getEffortState` is `{ running: the live session's level, nextStart }`, the next start's level rounded with the last
  providers snapshot (synchronous: the banner needs it); `null` for a model the snapshot lists with NO variants (it
  runs without a level, the screens show none), while a model the snapshot does not know yet keeps the default. Provider auth is NOT
  thread-scoped: `/connect` and `/disconnect` resolve the OpenCode adapter through `getProviderAuthAdapter`.

## A message taken in mid-turn — the answer watch

Neither the json-stream host nor OpenCode interrupts a running turn for a new message: json-stream writes it to the CLI's stdin
and the CLI takes it in at a tool boundary; OpenCode's `prompt_async` reads it between the turn's steps. (The deprecated tmux
backend interrupts first, so it has no mid-turn message.) A model sometimes writes its answer to such a message into a hidden
reasoning block — live: three answers held only thinking blocks and a tool call, no `text` block — and the topic shows nothing.

`utils/midTurnAnswerWatch.ts` keeps one watch per session (in memory; a restart mid-turn forgets it):

- **Which messages.** `checkIsMidTurnAnswerWatched`: a person's own message that opened no request, in the view without requests
  («Stream only»: it takes the topic's view). In a view with requests every typed message opens one (a request's silent turn has the
  wake-ups' own reminder). An answer to the agent's own question (`isAnswerToQuestion`) is never watched: the agent asked for it, and acting
  on it is enough. Decided ONCE, in `deliverPersonPromptAtWrite` where the request is known, and
  carried as `isMidTurnAnswerWatched` (`PromptDeliveryOptions` → the startup buffer → `forwardPromptToAgent` → `SendInputOptions`): a
  buffered or replayed prompt is never re-judged without its request.
- **Armed** once such a message is in the RUNNING turn: json-stream — its echo arrives after the turn already streamed something of
  its own (`hasAgentOutputInTurn`; the echo of a turn's opening prompt comes first); OpenCode — it is posted while the session is busy
  (not as the replacement of a provider retry, nor after a bot-issued abort whose idle has not come yet — `isAbortIdlePending`: it joins
  no running turn then). OpenCode reads a post only at a later step, and every step is an assistant message
  whose `parentID` names the user message it read. So every prompt the bot posts (a note into the running turn too) carries an id
  the bot makes (`prompt_async`'s `messageID`, OpenCode's ascending format — `utils/openCodeMessageId.ts` — ascending among the bot's
  own ids and never before the newest id the session showed): the bot's posts sort in the order it made them, whatever order the
  server receives them in. The watched message's id is known at the arm, and only
  a step whose `parentID` is that id or a later one (`assistantMessageParentIds`; ids ascend) can answer it. No counter and no user-
  message event is needed: a lost event costs at most one reminder too many in its turn. A post that fails puts the watch back —
  only if it is still the watch that post set (the failure can take 30 s) — judged against what was answered meanwhile
  (`newestAnswerParentId`).
- **Answered** only by a DELIVERED call of the agent's own of `send_messages_to_user`,
  `send_file_to_user` or `answer_request` after it (json-stream: its `tool_result` is no error; OpenCode: its part is `completed`,
  in a step that read the message) — the channel every agent is told to answer such a message through. The agent's plain text does
  not count (the owner's choice): it cannot tell an answer from the narration of the work, which an orchestrating agent writes in
  nearly every turn (in the live incident a narration line made two unanswered messages read as answered). Nor does the turn's closing
  text: Claude Code ends nearly every turn with one, whatever it speaks of, so counting it would switch the watch off. An agent that
  answered in plain text anyway gets the reminder in a wording of its own (below); either carries the delivered-reply rule
  (`scheduler/sentReplyRule.ts`: what the send delivered IS the reply, never repeated in text, the last one may end the turn with
  `end_turn`, a turn that goes on ends with exactly `Answered via MCP.`, which the bot hides). A
  successful `answer_request` is posted, and the agent is told to write no recap of it; with no open request the call fails, so it
  never counts in «Stream only». `checkIsAnswerTool`
  reads the name through `getBotMcpToolBaseName` (`scheduler/injection.ts`): either CLI's form of the bot's server name. Not a native
  question, not a sub-agent's call.
- **The step in flight keeps its text.** OpenCode batches a step's text for 500 ms, and each token restarts the window, so a streaming
  sentence waits in the buffer. EVERY prompt (`sendPromptAsync`) first sends what waits there — the agent's text and a sub-agent's,
  which goes on streaming after the parent went idle (a backgrounded sub-agent) — through the same helper as the turn flush
  (`emitPendingResponseTails`). A post into the running turn then never empties the buffers: the step goes on in the same message, and
  its own finish flush starts the next step afresh. Only a prompt that starts a turn resets them. A note into the running turn resets
  nothing, so it sends nothing early.
- **Decided** at the turn's end (json-stream `result`, OpenCode's own `session.idle`, after its wedge check): armed and unanswered
  after a normal end → the adapter emits `midTurnAnswerMissing` and the bot writes the reminder through
  `deliverPromptOrBuffer`. No reminder after an error result or an own-turn failure, an interrupt (`/esc`), a json-stream compaction
  turn, or an OpenCode wedged idle (its recovery replays the person's prompt; a reminder written first would replace it). On OpenCode
  only a message a step of the turn READ is owed one: a message posted just as the server ended the turn, its idle still on the way,
  opens a turn of its own (`checkIsWatchedMessageRead`). The
  reminder is the bot's prompt, never a watched one, so it arms nothing — also when it is taken in mid-turn: at most one per turn.
  Each watched message re-arms the watch, so one reminder covers every message taken in since the last delivered answer and asks for
  each answer.
- **Worded by what the person has** (`utils/midTurnPlainText.ts`, in the bot, for every backend). Asked to send its answer «now», an agent
  that had answered in its closing text sent the same words again. The bot notes whether the topic was shown text of the agent's own
  since the first message the turn took in. Shown → `midTurnAnswerCheckPrompt`: the person has that text, so none of it is sent again (a
  live agent added the turn's result to an answer it still owed); check each message against it, send only the answers missing there, with
  nothing left end on `Answered via MCP.`. Nothing shown, or some of it hidden by the view or refused by Telegram →
  `midTurnAnswerReminderPrompt`, which asks for the answer. Only the wording keeps the agent from repeating itself: every text it sends is
  posted, for two questions may have the same short answer.
- **A promise is no answer**, in either wording (`promiseRuleText`), nor is an acknowledgement, unless the message needs nothing more or the
  person left it for some later time. The turn the message arrived in is over and no later one comes by itself, so an answer put off until
  after it is due at once. Live, agents wrote «I'll answer after this turn» and never did.
- **Refused after the reminder.** Telegram usually refuses a text only then. Text of the turn the reminder is about → the bot asks for the
  answer after all, once; text written later → nothing. The number of the turn's last segment in the topic's backlog tells them apart
  (`GroupOutputDrainDeps.onDropped`). A text that only waits (a 429) counts as shown: it comes, and ahead of what the agent sends next.
- **A restart.** The reminder is written in the tick the turn's end is read, so none falls between the final text and the reminder. One
  before the turn's end forgets the watch: no reminder. One after the reminder forgets which text it counted on: a refusal then asks
  for nothing.

Flows: `midTurnAnswerReminderE2e.test.ts` (json-stream, the fake `claude`'s `[midturn-hold]` turn), `midTurnAnswerReminderOpenCodeE2e.test.ts`,
`openCodeV2MidTurnAnswerE2e.test.ts`.

## Claude, every backend

- **The bot's skills.** Every agent launch — the json-stream spawn (start and resume), the tmux start and resume —
  carries `--plugin-dir <package>/agent-plugin` (`utils/agentPlugin.ts`; nothing when the folder is missing or the
  conversation's «Bot skills» switch is off — read through `checkIsBotSkillsEnabled(key)` at every spawn):
  Claude Code lists the skills as `charness:<folder>`, also under a Jira session's `--setting-sources project,local`.
  `foreignKeyGate.test.ts` fails a launch path without it. Two traps when editing a launch argv: a CLI older than
  2.0.25 (`minPluginDirClaudeCodeVersion`) refuses to start with the flag, so it is left out for a CLI KNOWN to be that old
  (see the version read below); and on
  2.0.25–2.1.74 `--plugin-dir` takes several values, so an OPTION must follow it — never the free-text prompt or `args`,
  which would be read as a second plugin folder (the same guard test checks the order).

- **The version read behind the skills flag** (`utils/agentPlugin.ts`). A launch NEVER waits for `claude --version`: it goes by
  the version already known (`getKnownClaudeCodeVersion`), and while none is — the read still runs, or it failed — it takes the
  flag, which every CLI from 2.0.25 on accepts (said once per binary in the log). Why: on a loaded host the read takes many
  seconds (a 4-CPU CI runner booting 16 bots: the first `/claude` waited past its 20 s for it), and waiting without the flag
  dropped the skills instead. The cost: a CLI older than 2.0.25 whose version is not read yet fails its first launch with an
  unknown option; its next launch, the version read by then, goes without the flag. ONE shared read per binary — the binary
  resolved once per process (`getClaudeBinary`): started at boot, or by a launch that finds none kept and none running; kept
  for the process once read (20 s deadline), not kept on a failure, which is logged with its reason (`timed out after 20000
  ms`, `exit ENOENT`) — never «predates --plugin-dir», which is only for a CLI known too old. `/version` and `/doctor` show the
  same read: they wait for a read under way at most 2 s, then say it is still being read (the read itself goes on), and
  `/version` reads a kept version again in the background, so the next `/version` names a CLI that updated itself.

- **Effort.** Claude persists `/effort` GLOBALLY in its own settings, so a fresh TUI would inherit another
  topic's level. On every fresh spawn the tmux adapter arms the thread's stored level (`pendingEffortReapply`)
  and types `/effort <level>` the FIRST time the input box is ready — not at the spawn instant, when the banner
  is still painting and the command is left unsubmitted. Never on adopt/reattach (the surviving process keeps
  its state). A thread with no pick arms the INSTANCE default (`getInstanceDefaultEffort`: `settings.json`'s
  `defaultEffort`, else `medium`) — the same level the json-stream backends launch with (`--effort`, after the
  platform default). `getOwnEffort` is the thread's own pick only (the instance default is never stored as one);
  `clearEffort` drops it and brings a live session to the default (tmux: the `/effort` keystroke; json-stream: a
  `--resume` re-spawn, only when it runs another level). A re-spawn for an effort pick that fails puts the old pick back
  (`respawnWithEffortPick`) and throws, so what the topic is told and what the next start runs agree. `getEffortState` says what the display shows: `running` — the
  json-stream session's `--effort` or the level the bot last typed into a tmux TUI (`runningEffort`; unknown after an
  adopt) — and `nextStart`. A json-stream adopt reads the surviving process's `--model` and `--effort` back from its
  `wrapper.sh` (`readWrapperScriptLaunchFlags`): the display survives a reload, and a later re-spawn (effort, model,
  account) passes on whichever of the two it does not change instead of dropping it.
- **Survey.** The end-of-turn feedback survey is dismissed (one Escape per appearance) by `extractClaudeSurvey`,
  whose header list (`CLAUDE_SURVEY_HEADER_REGEX`) is CLOSED and anchored on purpose — an open prose pattern
  once fired on a quoted survey. A new wording left unrecognised sits on the pane and swallows the Enter of
  the next prompt, stranding it in the input box; add the wording to that alternation.
- **Sub-agent transcripts** for `/subagent full` are tailed from the on-disk `subagents/agent-*.jsonl` files; the
  first scan seeds offsets to EOF, so there is no backlog replay on resume or adopt.
- **Interrupt.** An interrupt the bot issued yields a contentless `is_error` result on json-stream, swallowed instead of
  surfacing a bogus `Claude error: API error`. Its `terminal_reason` tells it (`aborted_streaming`, `aborted_tools`; a real
  error has `api_error`, and is shown also right behind an interrupt). The order of the frames does not: measured on 2.1.358,
  an interrupt written while the CLI starts is acknowledged before the `init` of the turn it aborts. A CLI that gives no
  `terminal_reason` is judged by `swallowNextAbortError`: armed in `sendInterrupt`, one result, retired by an `init`.
