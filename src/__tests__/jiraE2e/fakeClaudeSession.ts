import * as fs from 'fs';
import { z } from 'zod';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { spawn, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import {
  argvViolationExitCode,
  checkHasFlag,
  fakeAnsweredPhrasePartGapMs,
  fakeAnsweredPhraseParts,
  fakeTextBeforeSend,
  fakeEarlierTaskText,
  fakeMidTurnAnswerText,
  fakeMidTurnHoldToken,
  type FakeMidTurnAnswer,
  type FakeTurnStep,
  fakeClaudeLogFileNames,
  fakeSendFileCaption,
  fakeClaudeCodeVersion,
  fakeClaudeCodeVersionOverrideFileName,
  fakeClaudeTranscriptVersionFileName,
  fakeAskLongDescription,
  fakeAskNoAnswerOutcome,
  fakeAskQuestion,
  fakeAskRepeatDescriptions,
  fakeAskWentOnOutcome,
  fakeAskWentOnTurnText,
  fakeAskedDenyMessagePrefix,
  fakeAskSecondQuestion,
  fakeAskToolName,
  getFakeAskQuestionText,
  fakeAskTwoOutcomeSeparator,
  fakeClaudeCrashOnPromptFileName,
  fakeClaudeMergeQueuedPromptsFileName,
  fakeClaudeAlwaysUsageLimitFileName,
  fakeClaudeApiErrorDelayFileName,
  fakeClaudeApiErrorOnceFileName,
  fakeClaudeSlowStartOnceFileName,
  fakeClaudeCompactionDelayFileName,
  fakeClaudeCompactionSummaryFileName,
  fakeClaudeScriptedAnswersFileName,
  type FakeClaudeScriptedAnswer,
  fakeClaudeUsageWindowsFileName,
  fakeClaudeContextTokensFileName,
  fakeClaudeModelsFileName,
  fakeDefaultAccountName,
  fakeClaudePlatformEnvName,
  fakeClaudeQueuedWaitMaxMsEnvName,
  fakeClaudeSlowTurnMsEnvName,
  fakeCompactionCostUsd,
  fakeTurnCostUsd,
  type FakeClaudeModels,
  type FakeClaudeUsageWindows,
  fakeCompactionModelUsage,
  fakeCompactionResultUsage,
  fakeTurnUsage,
  fakeClaudeExitFlushDelayFileName,
  fakeClaudeHoldExitFileName,
  fakeClaudeIgnoreStopSignalsFileName,
  fakeClaudeRefuseLaunchFileName,
  fakeClaudeLaunchRefusalDelayFileName,
  fakeClaudeLaunchDelayFileName,
  getFakeClaudeTranscriptPath,
  getFakeClaudeUnrestorableConversationFileName,
  getFlagValues,
  getForeignAgentEnvNames,
  getLaunchSessionId,
  requiredJiraSessionFlags,
  sessionViolationExitCode,
  fakeClaudeBackgroundGapMsFileName,
  fakeClaudeMcpServersFileName,
  fakeClaudeBackgroundReleaseFileName,
  fakeClaudeHoldReleaseFileName,
  fakeProgressEditsBody,
  fakeNotificationTurnLatencyMs,
  getFakeBackgroundTaskDescription,
  getFakeBackgroundTaskFinishedText,
} from './fakeClaudeContract';
import {
  botMcpServerName,
  fakeBackgroundSubagentToken,
  fakeCancelWatchToken,
  fakeDropWatchToken,
  fakeDropWatchWakeMarker,
  fakeGoneWorkerPid,
  fakeKeepWatchToken,
  fakeKeepWatchWakeMarker,
  fakeRearmWatchToken,
  fakeRearmWatchWakeMarker,
  fakeOneShotDelaySeconds,
  fakeOneShotSilentMarker,
  fakeOneShotWatchIssueKey,
  fakeOneShotWatchMarker,
  fakeOneShotNextWatchIssueKey,
  fakeOneShotNextWatchMarker,
  fakeCheckSpecFileName,
  fakeStatusWatchJobName,
  fakeStatusWatchTargetFileName,
  fakeWatchJobName,
  getBotMcpServer,
  getFakeDigestMessageText,
  getFakeStreamTextEnd,
  fakeNarrateToken,
  fakeCronCreateToken,
  fakeCronJobId,
  fakeNarrationText,
  type FakeClaudeMcpServer,
  type FakeCheckSpec,
  type FakeStatusWatchTarget,
  type McpServerConfig,
} from './fakeClaudeContract';
import { runHookCommand } from './fakeHookRunner';
import { appendFakeClaudeLaunchRecord, appendJsonLine, getStateDir, readLaunchApiKeySource, readLaunchSettings, waitForDelayFile } from './fakeClaudeLaunch';
import { workerWatchArmedFileName, workerWatchCheckCommand, workerWatchStatusArguments } from '../../scheduler/workerWatch';
import { readClaudeTranscriptContent } from '../../utils/claudeTranscriptContent';
import { checkIsClaudeSkillsReattachCarried } from '../../utils/claudeCodeVersion';
import { claudeSessionStateEventsVariableName } from '../../utils/jsonStreamHost';
import { sendEndTurnArgumentName } from '../../scheduler/sentReplyRule';
import { taskPauseInTurnNoticeMarker } from '../../trackers/taskPauseText';
import { closeQuestionToolName } from '../../utils/openQuestionPlan';

/**
 * @description A stand-in for the `claude` CLI in the process-level tests (Jira
 * connector plan J7, R6, R11; request/answer plan S6–S9), started by charness
 * through `CLAUDE_BIN` in its private tmux server. Its entry is `fakeClaude.ts`, which answers a call that is not a session
 * launch (`--version`, `auth …`) from `fakeClaudeLaunch.ts` without loading this module. It:
 *
 *  - for a Jira session (`FAKE_CLAUDE_PLATFORM=jira` from its launcher) refuses a
 *    session launch whose environment holds anything but the agent allowlist
 *    (R32) — an instance variable such as the tracker token;
 *  - records every launch's argv and, for a Jira session launch, REFUSES to run
 *    (a violation line and a non-zero exit) without the flags a
 *    Jira session must carry — on every launch path, a fresh `--session-id` and
 *    a `--resume` alike (R11); a Telegram topic's session carries neither;
 *  - like the real CLI, refuses a `--resume` of a conversation it never held and
 *    a `--session-id` already in use (a conversation exists once a transcript holds
 *    a message — a metadata-only file is none), so a resume by the wrong id cannot
 *    pass for the right one (a test can also make one conversation unrestorable: its transcript is fine and the CLI
 *    refuses it anyway, `getFakeClaudeUnrestorableConversationFileName`); a refused `--resume` answers with the CLI's
 *    own `error_during_execution` result on stdout before it exits;
 *  - like the real CLI, writes its metadata entries back into its transcript when it
 *    is signalled to stop after a turn — into a new file when the transcript was
 *    removed meanwhile (the stub of a lost conversation);
 *  - speaks the stream-json protocol: the `initialize` control handshake,
 *    `system/init`, the `--replay-user-messages` echo, `result` at a turn's end (with the conversation's running `total_cost_usd`, `fakeTurnCostUsd` per answered turn, restored on a resume from the transcript's last `cost-state` — the exit flush writes it, as the real CLI's does);
 *  - in every turn streams what a real turn does (R6): a `system/status` frame
 *    (dropped by the classifier, as the real one is), a thinking block, and a
 *    tool call with its result — the call is what makes the adapter emit its
 *    `status` event — so a stream event of a Jira conversation that reached
 *    Telegram would show;
 *  - answers through `answer_request` over the bot MCP named in its
 *    `--mcp-config`, as a scripted mode in the issue's summary says.
 *
 * A `KEY-n` token in the request's text (an issue key, or a label the Telegram
 * test puts in its message) names the request in the logs and the answer body.
 *
 * Modes (`[fake:<mode>]` in the request's text), counted per request across launches:
 *  - `answer`      — answers `final` at once;
 *  - `silent-once` — ends its first turn without answering, answers the next;
 *  - `silent`      — ends EVERY turn without answering (the wake-up rules give up and alert);
 *  - `hang-once`   — starts working on its first turn and never ends it (the
 *    test kills the process), answers in the next turn;
 *  - `pause-aware` — the first turn of the issue's FIRST request works, making a tool call (its `PostToolUse` hooks run) every
 *    {@link pauseAwareToolCallMs}, until a hook hands it a task pause's in-turn notice (`taskPauseInTurnNoticeMarker`) or a user
 *    message waits behind it ({@link workUntilPauseNoticeOrMessage}): then it ends the turn with no answer, as an agent reaching a safe
 *    point does; later turns, and later requests, answer `final`;
 *  - `pause-aware-background` — like `pause-aware`, but the turn that ends on the notice leaves a background task of its own running
 *    (reported after the turn's result, as the CLI does): the pause's stop must end it first;
 *  - `pause-deaf`  — like `pause-aware`, but it never reads a notice: the first turn of the issue's first request works until an
 *    `interrupt` control request comes (a pause's wind-down sends one), then ends with nothing more, as an aborted turn;
 *  - `hold-once`   — starts working on the first turn of the issue's FIRST request and keeps working until the test
 *    writes `fakeClaudeHoldReleaseFileName`, then answers; later turns, and later requests, answer at once;
 *  - `hold-progress-once` — like `hold-once`, but the held turn ends with a `progress` note (the request stays open, as
 *    after a long build step); the next turn — what was written meanwhile — answers `final`;
 *  - `slow-once`   — its first turn works in SILENCE (a long tool call: no frame)
 *    for 45 s, then answers; later turns answer at once;
 *  - `progress`    — sends a `progress` note and ends the turn, EVERY turn, nothing armed (in an issue: nudged once, then given up);
 *  - `progress-armed` — waits on its schedule the way an agent on an issue should: its first turn arms a prompt job an hour ahead
 *    (`armWaitingJob`, under the request the turn works on), answers `progress` and ends; later turns answer `final`;
 *  - `progress-then-armed` — its first turn answers `progress` with nothing armed; its second (the bot's nudge) arms that job and
 *    answers `progress`; later turns answer `final`;
 *  - `progress-wait` — waits on a run with a background command of its own: its first turn answers `progress`, starts a
 *    `background-notify` task (inside the turn, as the real CLI reports a background command the moment it starts; it ends when the
 *    test writes `fakeClaudeBackgroundReleaseFileName`, and the turn its end starts answers nothing) and ends; later turns of the
 *    request (the bot's nudge) answer `final`;
 *  - `progress-after-update` — its first turn sends note 1 (`fakeProgressEditsBody(<key>, 1)`) as a `progress` note, arms a job to wait on
 *    (`armWaitingJob`: in an issue a note with nothing armed is nudged at once) and ends the turn;
 *    the next turn of the request — what a person's comment on the handed issue starts (an issue update) — sends notes 2 and 3 and
 *    answers `final`: what the answer sink does with a person's comment between two notes;
 *  - `progress-edits` — sends `fakeProgressEditsBody(<key>, 1)` as a `progress` note, HOLDS until the test writes
 *    `fakeClaudeHoldReleaseFileName`, sends note 2, holds again, sends note 3, then answers `final` — what a long task of
 *    the answer sink's one-comment-per-request rule looks like, with the test's polls and restarts in between;
 *  - `finish-together` — the first request of an issue gets a `progress` note
 *    and a job it waits on (`armWaitingJob`; it stays open); the turn of a LATER request of the same issue answers
 *    `final` for every request of the issue still owed one, oldest first,
 *    itself last — except a request its own header names as replaced, which
 *    the newer one covers (request/answer core S11, Jira plan R34);
 *  - `answer-after-queued` — the real Claude Code timing of a message written
 *    mid-turn: the first turn sends a `progress` note, then HOLDS until another
 *    user message is queued on stdin (at most `queuedMessageWaitMaxMs`), answers
 *    `final` and ends; the queued message then runs as the next turn. A turn
 *    whose header names requests this one replaced answers with a short pointer
 *    to the answer above instead of the result again (the header's rule);
 *  - `compact`     — asks the bot to compact the conversation (`compact_conversation`, as the agent does when a
 *    person asks it to), then answers `final`; the bot compacts when the turn ends;
 *  - `overflow`    — the CLI's own overflow compaction: a `compact_boundary` frame (trigger `auto`) that nobody
 *    asked for, then `final` (a turn with no request, a Telegram message, honours it too and just ends);
 *  - `fetch-attachment` — calls `jira_get_attachment` for each id of a `[fetch:<id>,<id>]` token in the request's
 *    text, logs every outcome to `tool-calls.jsonl`, then answers `final`;
 *  - `run-tool`    — runs `e2e-tool` BY NAME on its own PATH and logs what it printed, then answers `final`;
 *  - `reply-to`    — answers `final` naming the comments of a `[reply-to:<id>,<id>]` token in the request's text in
 *    `replyToCommentIds` (what the bot then mentions; the answer's outcome is in `answers.jsonl`);
 *  - `send-file`   — calls `send_file_to_user` with the paths of a `[send-file:<path>,<path>]` token and a caption, logs the
 *    outcome to `tool-calls.jsonl`, then answers `final` (honoured by a turn without a request too — a Telegram message — which
 *    then just ends: several image paths make the bot send them as an album);
 *  - in any mode a `[files:<path>,<path>]` token puts those paths in the answers' `files` (what the bot attaches and shows);
 *  - `background`  — answers `final`, then reports a background task that never
 *    ends (`system/background_tasks_changed`), so the process is WORKING between
 *    turns and the idle stop must keep it (lifecycle plan L-D2);
 *  - `background-notify` — answers `final`, then leaves a background task running until the test writes
 *    `fakeClaudeBackgroundReleaseFileName`; the task then ENDS the way the real CLI 2.1.310 was measured to end one:
 *    `task_updated` → `task_notification` → `background_tasks_changed []` → (`session_state_changed running` when
 *    `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS` is set) → `init` → `status` — and the task's own turn shows its first
 *    output only `fakeNotificationTurnLatencyMs` later (the API round-trip), then answers
 *    `getFakeBackgroundTaskFinishedText` in plain text (logged to `turns.jsonl` with `origin: 'task-notification'`).
 *    Honoured by a turn with or without a request, by the token in its text; in a turn without a request a
 *    `[bg-count:<n>]` token starts n such tasks, listed together — each write of the release file ends one, and
 *    `fakeBackgroundSubagentToken` makes them sub-agents that go on calling tools after the turn;
 *  - `ask`         — puts `fakeAskQuestion` to the user the way the real CLI does (an `AskUserQuestion` control
 *    request on stdout, blocked on the bot's `control_response`), logs what it got to `tool-calls.jsonl`; told to go on without the answer
 *    it ends its turn with `fakeAskWentOnTurnText`, else it answers `final` (in a turn without a request: ends the turn);
 *  - `ask-again`   — the same; told to go on (a `[Charness] …` deny) the agent does not take «do not
 *    ask it again» and puts the SAME question a second time, then goes on once that is answered too (the bot's second verdict
 *    is in `control-responses.jsonl`);
 *    `[fake:question-variant <n>]` in the prompt (`fakeQuestionVariantToken`) makes the question read `<question> (<n>)`;
 *    `[fake:narrate]` (`fakeNarrateToken`) streams `fakeNarrationText` before the question as a thinking block under the
 *    `updates` thinking display, the way the real CLI streams the model's narration to the user;
 *  - `ask-two`     — the same, with `fakeAskSecondQuestion` as a second question of the SAME call (the bot shows them one
 *    after the other); the outcome logged is the two answers joined by `fakeAskTwoOutcomeSeparator`;
 *  - `ask-long`    — the same question, each option with a `fakeAskLongDescription`: it fits one Telegram message, but not
 *    with an answer note under it;
 *  - `ask-repeat`  — the same question, its first option's description only repeats the label
 *    (`fakeAskRepeatDescriptions.repeatingLabel`), the second's says more: the bot prints the second alone;
 *  - `send-messages` — calls `send_messages_to_user` with ONE message (`[messages:<n>]`: n of them), `getFakeDigestMessageText(<label>, <number>)`, between the
 *    streamed text and its `final` answer (with the `tool_use` / `tool_result` lines around the call, as for every bot tool it
 *    calls for the user), and logs the outcome to `tool-calls.jsonl`; `[reply-to-message:<id>]` adds `reply_to` to that send (in the
 *    `answer` kind, to its answer);
 *  - `claude-profiles` — calls `claude_profiles` with the JSON object of `[profiles-args:{…}]` in the prompt (`{}` without one), the way
 *    an orchestrator asks before it launches a worker, logs the outcome (the verdict line and the report) to `tool-calls.jsonl`, then
 *    answers `final`;
 *  - an `apiKeyHelper` in the launch's `--settings` (a file path or inline JSON; only the LAST `--settings` counts,
 *    as in the real CLI) is run through `/bin/sh` the way the CLI runs it: a plausible API key out of it makes the
 *    session report `apiKeySource: "apiKeyHelper"` in its init frames (else `"none"`, the subscription login) and a
 *    non-session `auth status --json` answer `api_key_helper`; the launch log says whether the helper produced a key
 *    (`isHelperKeyPlausible`) — never the key;
 *  - `auth login [--console|--claudeai]` behaves like the real subcommand in the bot's pty: it prints the sign-in link
 *    and the paste prompt, takes ONE code line, records the login in `CLAUDE_CONFIG_DIR` (`fakeClaudeLoginFileName`) and
 *    exits 0; `auth status --json` then answers for that login — a Console one as the CLI does (`api_key`, `/login
 *    managed key`, the email and organization of `fakeConsoleLogin`), a subscription one as `claude.ai`; a login a test
 *    wrote as `fakeClaudeExpiredLoginMethod` answers as the real CLI does for a gone login — `loggedIn: false`, exit code 1;
 *  - (while `fakeClaudeAlwaysUsageLimitFileName` exists in the state dir, EVERY turn ends on a limit, whatever its mode;
 *    `fakeClaudeApiErrorOnceFileName` ends the NEXT turn on the API error its content spells, after the delay in
 *    `fakeClaudeApiErrorDelayFileName` while that exists);
 *  - while `fakeClaudeUsageWindowsFileName` exists in the state dir, every turn starts with the `rate_limit_event` frame the
 *    real CLI streams: the usage windows the file lists for the account the process runs on;
 *  - while `fakeClaudeContextTokensFileName` exists in the state dir, every turn ends with two assistant records in the transcript
 *    — its first model call and its last — whose usage is the numbers the file holds: the context sizes the bot reads for the idle
 *    compaction's growth gate;
 *  - `arm-watch`   — an orchestrator watching a worker the way `charness-orchestration` says: `touch` the run directory's
 *    `watch-armed` marker, then `schedule_create` with the real worker-watch recipe (`scheduler/workerWatch.ts`) on a worker that
 *    is gone — or, while `fakeStatusWatchTargetFileName` exists in the state dir, on the live worker the TEST names there —
 *    cron every minute (no status arguments: for the bot an ordinary check), a prompt carrying `cancel-watch`; then ends the turn. `cancel-watch` — the check's wake: `schedule_list`,
 *    then `schedule_cancel` of that watch, as the skill's "cancel the check once the wake is handled". Both log every
 *    call to `tool-calls.jsonl` and are honoured by a turn with or without a request, by the token in its text;
 *  - `arm-check` — the agent arms, as it is, the check the TEST spelled in `fakeCheckSpecFileName` (name, cron, command), a prompt
 *    carrying `cancel-watch`; then ends the turn. `cancel-watch` finds it by its name;
 *  - `arm-status-watch` — the same orchestrator on a worker the TEST started (the pid and run directory in
 *    `fakeStatusWatchTargetFileName`), the marker touched first: the real recipe plus its status arguments, so the bot's status line rides the watch;
 *    the wake of the watch's failure is `cancel-watch`, which finds this watch too;
 *  - `watch-progress` — an orchestrator in an ISSUE (the Jira schedule flow): the issue's FIRST request's first turn `touch`es the marker, arms the status
 *    watch of the worker the TEST named (`fakeStatusWatchTargetFileName`) like `arm-status-watch`, answers `progress` and ends the
 *    turn — nothing to poll. The watch's wake prompt carries `cancel-watch` (cancel it, answer `final` to the request its header names)
 *    or, by a marker in the issue's text, `keep-watch` (`fakeKeepWatchWakeMarker`: the turn ends with no tool call and no answer),
 *    `rearm-watch` (`fakeRearmWatchWakeMarker`: arms the next worker's watch, cancels the old one, answers `progress` to the request its
 *    header names) or `drop-watch` (`fakeDropWatchWakeMarker`: cancels the watch and ends the turn with no answer);
 *  - `hold-silent-once` — the first turn keeps working until the test writes `fakeClaudeHoldReleaseFileName`, then ends with no answer;
 *    later turns answer `final` (a reminder's turn answers);
 *  - `hold-silent-then-progress` — the same first turn; the second answers `progress` (the request stays open, its follow-up comes),
 *    later turns answer `final`;
 *  - `one-shot-then-final` — the first turn arms a one-shot prompt `fakeOneShotDelaySeconds` ahead (`[fake:answer]`) and answers `final`; the fire
 *    then answers `final` to the request id its header names — a request that is already finished. A marker in the text chooses another
 *    prompt for the one-shot (`fakeOneShotSilentMarker`: the fire says nothing; `fakeOneShotWatchMarker`, `fakeOneShotNextWatchMarker`: the
 *    fire arms a status watch);
 *  - `usage-limit-once` — its first turn ends the way a subscription limit does: an error `result` saying the
 *    session limit is hit and when it resets (the text of a `[limit-resets:<ISO instant or clock>]` token in the
 *    request's text); the next turn — the one the bot sends after it moved the topic to another account —
 *    answers `final`. Also honoured by a turn WITHOUT a request (a topic whose view has requests off), for the
 *    prompt carrying the token.
 *
 * Todo tokens in the text of a turn that gets as far as answering (with or without a request): `[todo:<status>:<title>]`
 * adds an item, `[todo-id:<id>:<status>]` changes one, `[todo-touch]` confirms the list — sent as ONE `todo_update`
 * call before the turn answers, its outcome logged to `tool-calls.jsonl` (the shared todo registry, as a real agent
 * publishes). A `[tool-name:<name>]` token names the tool call every turn streams before its answer (default `Read`), so the bot's
 * `🔧 <name>` status line can carry markup characters; `[tool-hold]` makes that tool run until the test writes
 * `fakeClaudeHoldReleaseFileName`, its result and the text after it only then (without it all three are written at once, and the text
 * may outrun the status line). A `[text-chars:<n>]` token makes the text every turn streams about n
 * characters long (it ends with `getFakeStreamTextEnd(<label>)`, so a test finds its LAST message): a text past Telegram's
 * 4096 reaches the topic as several messages. Around `answer_request` and `send_messages_to_user` the fake writes what the real
 * CLI writes — the assistant's `tool_use` line BEFORE it calls the tool, the `tool_result` line after it — so the bot sees a
 * tool call (its status frame, the landing of the text ahead of it) before the tool's own request arrives. A `[work-ms:<n>]` token makes a turn that gets that far work n ms (busy, silent) before it answers; a
 * `[tool-after-ms:<n>]` token makes one more tool call n ms later, after which the launch's `PostToolUse` hooks (its
 * last `--settings`) run as the real CLI runs them — what one gives the agent as `additionalContext` is logged to
 * `hooks.jsonl`. A `[closing-hold]` token makes a turn of the plain `answer` kind hold after its answer until the test writes
 * `fakeClaudeHoldReleaseFileName`, then stream the answer's text as the turn's closing message (text deltas) and end: the window in
 * which a message the person sends is forwarded while the turn has not ended. A turn without a request holds the same way after its
 * first words.
 *
 * Every compaction (a `/compact` turn and the overflow mode's own) runs the launch's `PreCompact` hooks first, as the real
 * CLI does: each gets the hook input on stdin (`custom_instructions` is what followed `/compact`, null for the CLI's own),
 * and what they print is logged to `pre-compact-hooks.jsonl` — the instruction the real CLI appends to the compaction's.
 * Then its `SessionStart` hooks for the `compact` source run, BEFORE the compaction reaches the transcript (the order measured
 * on the real CLI 2.1.322); what they give as `additionalContext` is logged to `session-start-hooks.jsonl` and stored after
 * the compaction's records as the CLI stores it (`hook_additional_context`), beside Claude's own re-attach of the skills
 * loaded so far (`invoked_skills`: newest first, each cut at 20,000 characters, 100,000 in all — the rule measured on 2.1.322;
 * every one whole while a flow sets a transcript version from 2.1.347 on, `fakeClaudeTranscriptVersionFileName`). Every
 * model request after it holds those contexts: a turn's first one and the continuation after the overflow mode's own
 * compaction log what the transcript's last compaction holds to `restore-contexts.jsonl`, so a resumed process holds it too.
 *
 * A `[skill:<name>]` token loads that skill of the project (`.claude/skills/<name>/SKILL.md` in the session's folder) the way
 * the real CLI's Skill tool does: the call, its result and — when the skill exists — the skill's message (`Base directory for
 * this skill: <dir>` and its body) in the transcript; a skill that does not exist is a failed call.
 *
 * A `[fake-steps:…]` token (`getFakeTurnStepsToken`) in a turn without a request makes the turn exactly the texts, tool calls, sends and
 * pauses it lists, in order.
 *
 * A user message that arrives mid-turn gets a turn of its own here: turns run one at a time, in arrival order. The real CLI does
 * that only when the running turn ends first; at a tool call it takes the message into that turn (`claudeSelfStartedTurnFrames.ts`,
 * `utils/jsonStreamUnconsumedInput.ts`),
 * which only a `[midturn-hold]` turn does here. So a turn that works until something happens must also end for a message waiting
 * behind it, or the message is never read. While the state dir holds
 * `fakeClaudeMergeQueuedPromptsFileName`, the prompts that arrived behind a running prompt turn
 * are drained TOGETHER as one turn with one echo (their texts joined by a newline), as the real CLI does.
 *
 * A `/compact` user turn is answered like the real CLI's: a `compact_status`
 * success, a `compact_boundary` with token counts and a `result` whose `usage`
 * is all zero with the summary call under `modelUsage` — logged to
 * `compactions.jsonl` with the session it compacted. While a flow keeps the `fakeClaudeCompactionSummaryFileName` file
 * in the state dir, every compaction (that turn, and the overflow mode's own) also leaves its content in the
 * transcript as the `isCompactSummary` message the bot reads the summary from.
 *
 * Paths come from the environment its launcher script sets:
 * `FAKE_CLAUDE_LOG_DIR` (launches, violations, answers, turns) and
 * `FAKE_CLAUDE_STATE_DIR` (per-request turn counts, the conversations held).
 */

export type FakeClaudeMode = 'answer' | 'silent-once' | 'silent' | 'hang-once' | 'pause-aware' | 'pause-aware-background' | 'pause-deaf' | 'hold-once' | 'hold-progress-once' | 'slow-once' | 'progress' | 'progress-edits' | 'progress-after-update' | 'finish-together' | 'answer-after-queued' | 'background' | 'background-notify' | 'compact' | 'overflow' | 'fetch-attachment' | 'run-tool' | 'reply-to' | 'send-file' | 'usage-limit-once' | 'ask' | 'ask-again' | 'ask-two' | 'ask-long' | 'ask-repeat' | 'send-messages' | 'claude-profiles' | 'watch-progress' | 'one-shot-then-final' | 'hold-silent-once' | 'hold-silent-then-progress' | 'progress-armed' | 'progress-then-armed' | 'progress-wait';
const fakeModes: readonly FakeClaudeMode[] = ['answer', 'silent-once', 'silent', 'hang-once', 'pause-aware', 'pause-aware-background', 'pause-deaf', 'hold-once', 'hold-progress-once', 'slow-once', 'progress', 'progress-edits', 'progress-after-update', 'finish-together', 'answer-after-queued', 'background', 'background-notify', 'compact', 'overflow', 'fetch-attachment', 'run-tool', 'reply-to', 'send-file', 'usage-limit-once', 'ask', 'ask-again', 'ask-two', 'ask-long', 'ask-repeat', 'send-messages', 'claude-profiles', 'watch-progress', 'one-shot-then-final', 'hold-silent-once', 'hold-silent-then-progress', 'progress-armed', 'progress-then-armed', 'progress-wait'];
/**
 * How long an `answer-after-queued` turn waits for the next message before it answers anyway: four polls of the 10 s
 * floor, or what the launcher sets (`fakeClaudeQueuedWaitMaxMsEnvName`) for the instance's own poll.
 */
const defaultQueuedMessageWaitMaxMs = 40 * 1000;
const queuedMessageWaitMaxMs = getPositiveMsFromEnv(fakeClaudeQueuedWaitMaxMsEnvName, defaultQueuedMessageWaitMaxMs);
/**
 * How long a `slow-once` first turn works in silence before it answers — longer than a bot stop plus a boot. The
 * launcher may set it (`fakeClaudeSlowTurnMsEnvName`) to what the flow's restart actually needs.
 */
const defaultSlowTurnMs = 45_000;
const slowTurnMs = getPositiveMsFromEnv(fakeClaudeSlowTurnMsEnvName, defaultSlowTurnMs);
/** The literal slash command the bot writes as a user turn to compact the session. */
const compactCommandText = '/compact';
/** The `task_id` of the background task a `background` turn leaves running (never ends: the test kills the process). */
const backgroundTaskId = 'fake-background-task';
/** How often a running `background-notify` task looks for the test's release file. */
const backgroundReleasePollMs = 100;
/** The `pause-deaf` turns waiting for an `interrupt` control request: it aborts them. */
let interruptWaiters: Array<() => void> = [];

/** How often a `pause-aware` turn makes a tool call while it works. */
const pauseAwareToolCallMs = 250;
/** The longest a `pause-aware` turn works without a pause notice before it answers anyway (a flow never waits that long). */
const pauseAwareMaxWorkMs = 15 * 60 * 1000;

/** How often a holding turn or tool looks for the test's release file. */
const holdReleasePollMs = 100;

const requestIdRe = /req_[A-Za-z0-9_-]+/;
const issueKeyRe = /\b([A-Z][A-Z0-9]+-\d+)\b/;
/** Every request id of a prompt (its header names one, and the ones it replaced). */
const requestIdsRe = /req_[A-Za-z0-9_-]+/g;

/**
 * @description The label a prompt names (`KEY-n`: an issue key, or the label a test puts in its message): the first such token
 * once the request ids are taken out. A request id is 8 random base64url characters after `req_` and stands in the header,
 * ahead of the message, so one that happened to end like `-RT-2` used to be read as the label.
 */
function getPromptIssueKey(content: string): string | undefined {
  return issueKeyRe.exec(content.replace(requestIdsRe, ' '))?.[1];
}
const modeRe = /\[fake:([a-z-]+)\]/;
const answerToolName = 'answer_request';
const compactToolName = 'compact_conversation';
const attachmentToolName = 'jira_get_attachment';
/** The program `run-tool` runs by name: found only on a PATH the connector's `agentBinaries` put it on. */
const probeToolName = 'e2e-tool';
const fetchIdsRe = /\[fetch:([0-9,]+)\]/;
const replyToIdsRe = /\[reply-to:([0-9,]+)\]/;
/** `[reply-to-message:<id>]`: the message the `send-messages` send, or the `answer` kind's answer, replies to (`reply_to`, Telegram). */
const replyToMessageRe = /\[reply-to-message:(\d+)\]/;
/** `[files:<path>,<path>]`: the files every answer of the request carries. */
const answerFilesRe = /\[files:([^\]]+)\]/;
/** `[send-file:<path>,<path>]`: what the `send-file` mode hands `send_file_to_user`. */
const sendFilePathsRe = /\[send-file:([^\]]+)\]/;
const fileSendToolName = 'send_file_to_user';
const limitResetsRe = /\[limit-resets:([^\]]+)\]/;
/** `[todo:<status>:<title>]` adds an item; `[todo-id:<id>:<status>]` changes one; `[todo-touch]` confirms the list. */
const todoAddRe = /\[todo:(queued|inWork|done|dropped):([^\]]+)\]/g;
const todoPatchRe = /\[todo-id:(t\d+):(queued|inWork|done|dropped)\]/g;
const todoTouchToken = '[todo-touch]';
const workMsRe = /\[work-ms:(\d+)\]/;
const toolAfterMsRe = /\[tool-after-ms:(\d+)\]/;
const textCharsRe = /\[text-chars:(\d+)\]/;
const digestMessageCountRe = /\[messages:(\d+)\]/;
const closingHoldToken = '[closing-hold]';
/** What pads a `[text-chars:<n>]` text out: ordinary words, so the bot's splitter finds boundaries to cut at. */
const streamTextFiller = ' lorem ipsum dolor sit amet consectetur';
/**
 * The name prefix of a bot MCP tool in a `tool_use` line: the real CLI names it `mcp__<server>__<tool>`, and the bot recognises its own
 * tools by that server name (it cuts the accounts note from their results before the topic shows one), so the fake must say the real one.
 */
const botToolNamePrefix = `mcp__${botMcpServerName}__`;
const sendMessagesToolName = 'send_messages_to_user';
const claudeProfilesToolName = 'claude_profiles';
/** `[profiles-args:{…}]`: the arguments the `claude-profiles` mode hands `claude_profiles` (a flat JSON object of strings and booleans). */
const profilesArgsRe = /\[profiles-args:(\{[^\]]*\})\]/;
/** `[skill:<name>]`: the turn loads that project skill with the Skill tool. */
const skillTokenRe = /\[skill:([A-Za-z0-9:_-]+)\]/g;
/** `[tool-name:<name>]`: the tool call of the turn's activity carries this name (default `Read`) — the bot's `🔧 <name>` status line shows it. */
const toolNameRe = /\[tool-name:([^\]]+)\]/;
/** `[tool-hold]`: that tool runs until the test writes the release file. */
const toolHoldToken = '[tool-hold]';
const defaultTurnToolName = 'Read';
const bgCountRe = /\[bg-count:(\d+)\]/;
/** `[fake-steps:<encoded JSON>]` (`getFakeTurnStepsToken`): the turn is exactly these steps. */
const turnStepsRe = /\[fake-steps:([^\]]+)\]/;
const midTurnAnswerRe = /\[midturn-answer:(hidden|text-two-questions|text-earlier|text|send-phrase|send)\]/;
const todoUpdateToolName = 'todo_update';
/** The request header's line that the requester sees neither the agent's plain text nor its thinking (`requests/requestHeader.ts`). */
const requesterDoesNotSeePlainTextPhrase = 'does not see your plain text output or your thinking';
/** The request header's line naming the requests this one replaced (`requests/requestHeader.ts`); group 1 lists their ids. */
const supersededRequestsLineRe = /It replaces the same requester's earlier requests? ((?:req_[A-Za-z0-9_-]+(?:, )?)+)\. If you already answered/;
/** How much of a stdin line that is not JSON the error message quotes. */
const skippedLinePreviewChars = 200;

/** Where this launch takes its API key from, as the real CLI would decide it (see the module's modes): set by {@link runFakeClaudeSession}. */
let launchApiKeySource: 'apiKeyHelper' | 'none' = 'none';

/** The `PostToolUse` command hooks of the launch's settings (no matcher: every tool). */
function getPostToolUseHookCommands(argv: readonly string[]): string[] {
  const settings = readLaunchSettings(argv) as { hooks?: { PostToolUse?: Array<{ hooks?: Array<{ type?: string; command?: string }> }> } } | null;
  return (settings?.hooks?.PostToolUse ?? []).flatMap((group) => (group.hooks ?? []).flatMap((hook) => (hook.type === 'command' && typeof hook.command === 'string' ? [hook.command] : [])));
}

/** The `PreCompact` command hooks of the launch's settings (no matcher: every compaction). */
function getPreCompactHookCommands(argv: readonly string[]): string[] {
  const settings = readLaunchSettings(argv) as { hooks?: { PreCompact?: Array<{ hooks?: Array<{ type?: string; command?: string }> }> } } | null;
  return (settings?.hooks?.PreCompact ?? []).flatMap((group) => (group.hooks ?? []).flatMap((hook) => (hook.type === 'command' && typeof hook.command === 'string' ? [hook.command] : [])));
}

/** How long a hook command with no `timeout` of its own may run (the real CLI waits up to a minute; the fake's are quick). */
const hookTimeoutMs = 10_000;

/**
 * The launch's `PreCompact` hooks run before a compaction the way the real CLI runs them: the hook input on stdin, what
 * they print appended to the compaction's instructions — logged to `pre-compact-hooks.jsonl` (one record per compaction).
 */
function runPreCompactHooks(argv: readonly string[], sessionId: string, trigger: 'auto' | 'manual', customInstructions: string | null): void {
  const input = JSON.stringify({ session_id: sessionId, transcript_path: getTranscriptPath(sessionId), cwd: process.cwd(), hook_event_name: 'PreCompact', trigger, custom_instructions: customInstructions });
  const instruction = getPreCompactHookCommands(argv)
    .map((command) => spawnSync('/bin/sh', ['-c', command], { input, encoding: 'utf8', timeout: hookTimeoutMs }).stdout ?? '')
    .join('')
    .trim();
  appendJsonLine(fakeClaudeLogFileNames.preCompactHooks, { sessionId, pid: process.pid, trigger, instruction });
}

/** A command hook of the launch's settings, with how long it may run: its own `timeout` (seconds), as the real CLI bounds it. */
interface FakeCommandHook {
  command: string;
  timeoutMs: number;
}

/** The `SessionStart` command hooks of the launch's settings that fire for a compaction: no matcher, or the `compact` one. */
function getSessionStartCompactHooks(argv: readonly string[]): FakeCommandHook[] {
  const settings = readLaunchSettings(argv) as { hooks?: { SessionStart?: Array<{ matcher?: string; hooks?: Array<{ type?: string; command?: string; timeout?: number }> }> } } | null;
  return (settings?.hooks?.SessionStart ?? [])
    .filter((group) => group.matcher === undefined || group.matcher === '' || group.matcher === 'compact')
    .flatMap((group) => (group.hooks ?? []).flatMap((hook): FakeCommandHook[] => (hook.type === 'command' && typeof hook.command === 'string'
      ? [{ command: hook.command, timeoutMs: typeof hook.timeout === 'number' ? hook.timeout * 1000 : hookTimeoutMs }]
      : [])));
}

/**
 * How far apart the fake starts the `SessionStart` hooks, LAST slot first: the real CLI starts them all at once and the
 * machine runs them in any order; the fake makes that order the worst one, so hooks that did not wait for each other would
 * finish backwards.
 */
const sessionStartHookStaggerMs = 50;

/**
 * The launch's `SessionStart` hooks after a compaction, the way the real CLI runs them: all of them, without blocking the
 * process (stdin and control frames are still read meanwhile), the hook input on stdin (source `compact`), a `hook_started`
 * frame each and a `hook_response` as each ends on stdout (the response carries the hook's stdout, as the real one's does —
 * the bot must drop it), and the `additionalContext` of each hook's JSON collected in the order the hooks FINISH, as the real
 * CLI takes them (measured on Claude Code 2.1.323). They start in REVERSE slot order, {@link sessionStartHookStaggerMs} apart:
 * only hooks that keep their order themselves end by number. Logged to `session-start-hooks.jsonl`.
 */
async function runSessionStartCompactHooks(argv: readonly string[], sessionId: string, trigger: 'auto' | 'manual'): Promise<string[]> {
  const input = JSON.stringify({ session_id: sessionId, transcript_path: getTranscriptPath(sessionId), cwd: process.cwd(), hook_event_name: 'SessionStart', source: 'compact', model: getReportedModel(argv) });
  const hooks = getSessionStartCompactHooks(argv);
  const outputs: string[] = [];
  await Promise.all(hooks.map(async (hook, index) => {
    await new Promise((resolve) => { setTimeout(resolve, (hooks.length - 1 - index) * sessionStartHookStaggerMs); });
    const hookId = randomUUID();
    writeStdout({ type: 'system', subtype: 'hook_started', hook_id: hookId, hook_name: 'SessionStart:compact', hook_event: 'SessionStart', session_id: sessionId });
    const output = await runHookCommand(hook.command, input, hook.timeoutMs);
    writeStdout({ type: 'system', subtype: 'hook_response', hook_id: hookId, hook_name: 'SessionStart:compact', hook_event: 'SessionStart', output, stdout: output, stderr: '', exit_code: 0, outcome: 'success', session_id: sessionId });
    outputs.push(output);
  }));
  const contexts = outputs.flatMap((output): string[] => {
    if (output.trim() === '') return [];
    try {
      const additionalContext = (JSON.parse(output) as { hookSpecificOutput?: { additionalContext?: unknown } }).hookSpecificOutput?.additionalContext;
      return typeof additionalContext === 'string' ? [additionalContext] : [];
    } catch {
      // Not hook JSON: the real CLI adds plain stdout as context too, but the bot's hooks print JSON.
      return [];
    }
  });
  appendJsonLine(fakeClaudeLogFileNames.sessionStartHooks, { sessionId, pid: process.pid, trigger, contexts });
  return contexts;
}

/**
 * A tool call the way the real CLI makes it, its `PostToolUse` hooks included: each hook gets the hook input on stdin
 * and its stdout, when it is hook JSON with `additionalContext`, is what the agent reads with the tool's result —
 * logged to `hooks.jsonl`.
 */
function runToolCallWithHooks(argv: readonly string[], sessionId: string, issueKey: string): string[] {
  const toolUseId = `toolu_${randomUUID()}`;
  writeStdout({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: { file_path: 'NOTES.md' } }] }, parent_tool_use_id: null, session_id: sessionId });
  writeStdout({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'no such file' }] }, parent_tool_use_id: null, session_id: sessionId });
  const input = JSON.stringify({ session_id: sessionId, transcript_path: getTranscriptPath(sessionId), cwd: process.cwd(), hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: 'NOTES.md' }, tool_response: { content: 'no such file' } });
  const contexts: string[] = [];
  for (const command of getPostToolUseHookCommands(argv)) {
    const ran = spawnSync('/bin/sh', ['-c', command], { input, encoding: 'utf8', timeout: hookTimeoutMs });
    const output = ran.stdout?.trim() ?? '';
    if (output === '') continue;
    try {
      const additionalContext = (JSON.parse(output) as { hookSpecificOutput?: { additionalContext?: unknown } }).hookSpecificOutput?.additionalContext;
      if (typeof additionalContext !== 'string') continue;
      appendJsonLine(fakeClaudeLogFileNames.hooks, { issueKey, pid: process.pid, sessionId, additionalContext });
      contexts.push(additionalContext);
    } catch {
      // Not hook JSON: the real CLI shows it to nobody but the transcript; nothing reaches the agent.
    }
  }
  return contexts;
}

/**
 * The work of a `pause-aware` turn, a tool call at a time: `true` once a hook handed it a pause's in-turn notice or a user message waits
 * behind the turn, `false` when neither came in time. The message is all that comes when the pause is lifted before the next tool call:
 * the bot takes the unread notice back and writes its continue prompt, which the real CLI would take in at that call.
 */
async function workUntilPauseNoticeOrMessage(argv: readonly string[], sessionId: string, issueKey: string): Promise<boolean> {
  const deadline = Date.now() + pauseAwareMaxWorkMs;
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, pauseAwareToolCallMs));
    const hasPauseNotice = runToolCallWithHooks(argv, sessionId, issueKey).some((context) => context.includes(taskPauseInTurnNoticeMarker));
    if (hasPauseNotice || checkIsUserMessageWaiting()) return true;
  }
  return false;
}

/** One late call with hooks, after a delay or a shared release that lets several agents run their hooks together. */
async function runLateToolCall(argv: readonly string[], sessionId: string, content: string, issueKey: string): Promise<void> {
  const delayMs = Number(toolAfterMsRe.exec(content)?.[1] ?? '0');
  if (content.includes('[tool-after-release]')) await waitForHoldRelease(false);
  else if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  else return;
  runToolCallWithHooks(argv, sessionId, issueKey);
}

/** Resolved when a user message is queued on stdin while a turn runs (`answer-after-queued`). */
let queuedUserMessageWaiters: Array<() => void> = [];

function notifyUserMessageQueued(): void {
  const waiters = queuedUserMessageWaiters;
  queuedUserMessageWaiters = [];
  for (const resolve of waiters) resolve();
}

/** A duration the launcher set in the environment: a positive whole number of ms, else `defaultMs`. */
function getPositiveMsFromEnv(envName: string, defaultMs: number): number {
  const valueMs = Number(process.env[envName]);
  return Number.isInteger(valueMs) && valueMs > 0 ? valueMs : defaultMs;
}

/** Wait until a user message is queued behind the running turn, or `queuedMessageWaitMaxMs` passed. */
function waitForQueuedUserMessage(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      queuedUserMessageWaiters = queuedUserMessageWaiters.filter((waiter) => waiter !== onQueued);
      resolve();
    }, queuedMessageWaitMaxMs);
    const onQueued = (): void => {
      clearTimeout(timer);
      resolve();
    };
    queuedUserMessageWaiters.push(onQueued);
  });
}

interface RequestTurnState {
  mode: FakeClaudeMode;
  issueKey: string;
  turnCount: number;
  /** Epoch ms of the request's first turn: the order `finish-together` answers in. */
  firstTurnAt: number;
  /** Set once a closing answer was sent for the request (`finish-together`). */
  isAnswered?: boolean;
}

/** A request's state with the request id its file is named after. */
interface KnownRequest extends RequestTurnState {
  requestId: string;
}

/** A type alias, not an interface: the MCP client takes the arguments as a string-keyed record. */
type AnswerRequestArgs = {
  requestId: string;
  kind: string;
  body: string;
  replyToCommentIds?: string[];
  files?: string[];
  reply_to?: number;
};

/** A stdin line of the stream-json protocol — only the fields the fake reads. */
interface StdinFrame {
  type?: string;
  request_id?: string;
  request?: { subtype?: string; serverName?: string };
  message?: { content?: string };
  /** A `control_response` the bot wrote: the verdict on a `can_use_tool` request — a deny's message, or the answers an `AskUserQuestion` collected. */
  response?: { request_id?: string; response?: { behavior?: string; message?: string; updatedInput?: { answers?: Record<string, string> } } };
}

function writeStdout(frame: object): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

/** The servers the fake's `mcp_status` lists: the ones a flow wrote to its state dir, none otherwise. */
function readMcpServers(): FakeClaudeMcpServer[] {
  const filePath = path.join(getStateDir(), fakeClaudeMcpServersFileName);
  return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : [];
}

/**
 * The inner record of the fake's reply to a control request: `mcp_status` lists the servers of {@link readMcpServers}, and an
 * `mcp_reconnect` is logged and, for a server it lists, leaves it `connected`; the `initialize` handshake names the models of {@link fakeClaudeModelsFileName}; every other request gets an empty answer.
 */
function answerControlRequest(frame: StdinFrame): object {
  appendJsonLine(fakeClaudeLogFileNames.controlRequests, { readAt: Date.now(), pid: process.pid, subtype: frame.request?.subtype ?? null });
  if (frame.request?.subtype === 'initialize') return buildInitializeAnswer();
  if (frame.request?.subtype === 'mcp_status') return { mcpServers: readMcpServers() };
  if (frame.request?.subtype === 'mcp_reconnect' && frame.request.serverName !== undefined) {
    const serverName = frame.request.serverName;
    appendJsonLine(fakeClaudeLogFileNames.mcpReconnects, { pid: process.pid, serverName });
    const servers = readMcpServers();
    if (servers.some((server) => server.name === serverName)) {
      fs.writeFileSync(
        path.join(getStateDir(), fakeClaudeMcpServersFileName),
        JSON.stringify(servers.map((server) => (server.name === serverName ? { ...server, status: 'connected' } : server))),
      );
    }
  }
  return {};
}

/**
 * The conversation's running cost (`total_cost_usd`), as the real CLI keeps it (2.1.304): per PROCESS, starting from
 * the transcript's last `cost-state` entry on a `--resume` (0 without one, and for `--session-id`), written back by the
 * exit flush ({@link writeExitMetadata}) — so a process stopped without that flush leaves the older total behind.
 */
let conversationCostUsd = 0;

/** What a `--resume` of `sessionId` restores: the total of the transcript's last `cost-state` entry of it, else 0. */
function readRestoredConversationCost(sessionId: string): number {
  const transcriptPath = getTranscriptPath(sessionId);
  if (!fs.existsSync(transcriptPath)) return 0;
  let total = 0;
  for (const line of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
    if (!line.includes('"cost-state"')) continue;
    let entry: { type?: unknown; sessionId?: unknown; totalCostUSD?: unknown } | null = null;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // a torn line restores nothing
    }
    if (entry?.type === 'cost-state' && entry.sessionId === sessionId && typeof entry.totalCostUSD === 'number') total = entry.totalCostUSD;
  }
  return total;
}

/** Add `amountUsd` to the conversation's running cost; the new total. */
function addConversationCost(amountUsd: number): number {
  conversationCostUsd += amountUsd;
  return conversationCostUsd;
}

function getStatePath(requestId: string): string {
  return path.join(getStateDir(), `${requestId}.json`);
}

/** The CLI version this launch reports on `init`: the override file's content while a test keeps one, else the fake's own. */
function getReportedClaudeCodeVersion(): string {
  const overridePath = path.join(getStateDir(), fakeClaudeCodeVersionOverrideFileName);
  return fs.existsSync(overridePath) ? fs.readFileSync(overridePath, 'utf8').trim() : fakeClaudeCodeVersion;
}

/** The version the transcript's records name ({@link fakeClaudeTranscriptVersionFileName}), `null` while no flow sets one. */
function getTranscriptVersion(): string | null {
  const versionPath = path.join(getStateDir(), fakeClaudeTranscriptVersionFileName);
  return fs.existsSync(versionPath) ? fs.readFileSync(versionPath, 'utf8').trim() : null;
}

/** A record as this fake writes it to the transcript: with the CLI version on it while a flow sets one, as the real CLI writes it. */
function stampTranscriptRecord<T extends object>(record: T): T & { version?: string } {
  const version = getTranscriptVersion();
  return version === null ? record : { ...record, version };
}

/** The real CLI's on-disk transcript of a conversation ({@link getFakeClaudeTranscriptPath}), a line per message. */
function getTranscriptPath(sessionId: string): string {
  return getFakeClaudeTranscriptPath({ homeDir: os.homedir(), configDir: process.env.CLAUDE_CONFIG_DIR, workDir: process.cwd(), sessionId });
}

/** A conversation is held once its transcript holds a message; a missing, emptied or metadata-only file is a lost one. */
async function checkIsConversationHeld(sessionId: string): Promise<boolean> {
  return (await readClaudeTranscriptContent(getTranscriptPath(sessionId))) === 'conversation';
}

/** What this process last recorded into its transcript: the `last-prompt` its exit flush writes back. */
let lastRecordedPrompt: string | null = null;

function recordTranscriptMessage(sessionId: string, content: string): void {
  lastRecordedPrompt = content;
  const transcriptPath = getTranscriptPath(sessionId);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.appendFileSync(transcriptPath, `${JSON.stringify(stampTranscriptRecord({ type: 'user', sessionId, message: { role: 'user', content } }))}\n`);
}

/**
 * The metadata entries the real CLI writes back into its transcript at exit (probe, CLI 2.1.302): the whole content of a
 * transcript that was removed under a live process. They carry no message, so no launch flag accepts the file.
 */
function writeExitMetadata(sessionId: string): void {
  const transcriptPath = getTranscriptPath(sessionId);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const entries = [
    { type: 'last-prompt', lastPrompt: lastRecordedPrompt, leafUuid: randomUUID(), sessionId },
    { type: 'atis-latch', atis: '', sessionId },
    { type: 'cost-state', sessionId, totalCostUSD: conversationCostUsd },
  ];
  fs.appendFileSync(transcriptPath, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
}

/** How long a launch the fake refuses waits first ({@link fakeClaudeLaunchRefusalDelayFileName}); at once without the file. */
async function waitBeforeRefusal(): Promise<void> {
  await waitForDelayFile(fakeClaudeLaunchRefusalDelayFileName);
}

/** How long a launch that runs waits before it reads stdin ({@link fakeClaudeLaunchDelayFileName}); at once without the file. */
async function waitBeforeLaunch(): Promise<void> {
  await waitForDelayFile(fakeClaudeLaunchDelayFileName);
}

/**
 * How long after a stop signal the exit flush runs: the content of {@link fakeClaudeExitFlushDelayFileName} while a test
 * keeps one, else `null` (no flush: the process dies at once).
 */
function getExitFlushDelayMs(): number | null {
  const delayPath = path.join(getStateDir(), fakeClaudeExitFlushDelayFileName);
  return fs.existsSync(delayPath) ? Number(fs.readFileSync(delayPath, 'utf8').trim()) : null;
}

/**
 * Stopped by a signal, a process that took a turn writes its metadata entries back and exits after
 * {@link getExitFlushDelayMs} — when a test asked for the flush; one that never took a turn writes nothing (the real CLI
 * too) and exits at once, and so does every process while no test asked: a flush at a teardown would race its removal of
 * the instance's directories. While a test keeps {@link fakeClaudeIgnoreStopSignalsFileName} the signals are ignored.
 */
function exitOnStopSignal(sessionId: string): void {
  let isExiting = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (isExiting || fs.existsSync(path.join(getStateDir(), fakeClaudeIgnoreStopSignalsFileName))) return;
    isExiting = true;
    const exitCode = 128 + (signal === 'SIGHUP' ? 1 : 15);
    const flushDelayMs = getExitFlushDelayMs();
    const holdPath = path.join(getStateDir(), fakeClaudeHoldExitFileName);
    const isHeld = fs.existsSync(holdPath);
    appendJsonLine(fakeClaudeLogFileNames.stopSignals, { pid: process.pid, signal });
    if (lastRecordedPrompt === null || (flushDelayMs === null && !isHeld)) process.exit(exitCode);
    const flush = (): void => {
      if (isHeld && fs.existsSync(holdPath)) {
        setTimeout(flush, holdReleasePollMs);
        return;
      }
      writeExitMetadata(sessionId);
      process.exit(exitCode);
    };
    setTimeout(flush, flushDelayMs ?? 0);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);
}

/**
 * @description What the real CLI says when it refuses this launch's conversation id, or `null` when it would run. The
 * refusal of a `--resume` is told on stdout first, as the CLI does: an `error_during_execution` result naming it.
 */
async function getSessionViolation(argv: readonly string[]): Promise<string | null> {
  const resumeId = getFlagValues(argv, '--resume')[0];
  if (resumeId !== undefined && (!(await checkIsConversationHeld(resumeId)) || fs.existsSync(path.join(getStateDir(), getFakeClaudeUnrestorableConversationFileName(resumeId))))) {
    await waitBeforeRefusal();
    const reason = `No conversation found with session ID: ${resumeId}`;
    writeStdout({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, session_id: resumeId, usage: { input_tokens: 0, output_tokens: 0 }, errors: [reason] });
    return reason;
  }
  const freshId = getFlagValues(argv, '--session-id')[0];
  if (freshId !== undefined && await checkIsConversationHeld(freshId)) {
    return `Session ID ${freshId} is already in use.`;
  }
  return null;
}

function readRequestState(requestId: string): RequestTurnState | null {
  const statePath = getStatePath(requestId);
  return fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : null;
}

function writeRequestState(requestId: string, state: RequestTurnState): void {
  fs.writeFileSync(getStatePath(requestId), JSON.stringify(state));
}

/** Every request of `issueKey` this fake has seen, oldest first. */
function listKnownRequests(issueKey: string): KnownRequest[] {
  return fs.readdirSync(getStateDir())
    .filter((fileName) => requestIdRe.test(fileName) && fileName.endsWith('.json'))
    .map((fileName): KnownRequest => {
      const state: RequestTurnState = JSON.parse(fs.readFileSync(path.join(getStateDir(), fileName), 'utf8'));
      return { requestId: fileName.slice(0, -'.json'.length), ...state };
    })
    .filter((request) => request.issueKey === issueKey)
    .sort((a, b) => a.firstTurnAt - b.firstTurnAt);
}

/**
 * The mode the request's text names; a text that names none (a delta prompt leaves the unchanged summary out,
 * prompt context S4) keeps the mode the issue's earlier requests had — the conversation remembers it, as a
 * real agent's context does.
 */
function getMode(text: string, issueKey: string): FakeClaudeMode {
  const named = modeRe.exec(text)?.[1];
  return fakeModes.find((mode) => mode === named) ?? listKnownRequests(issueKey)[0]?.mode ?? 'answer';
}

/** How far ahead `armWaitingJob` arms its prompt job: past the end of every flow, so it never fires in one. */
const waitingJobDelaySeconds = 60 * 60;

/**
 * @description What an agent on an issue arms to wait on its run (in a flow a prompt job an hour ahead, armed with `schedule_create` under
 * the request the turn works on): the request waits for its schedule, so the bot neither nudges nor reminds it.
 */
async function armWaitingJob(server: McpServerConfig, issueKey: string): Promise<void> {
  const args = {
    name: 'wait for the run',
    onceAt: new Date(Date.now() + waitingJobDelaySeconds * 1000).toISOString(),
    prompt: `${issueKey} [fake:answer] The run should be over: read it and answer.`,
  };
  appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool: 'schedule_create', args, outcome: await callBotTool(server, 'schedule_create', args) });
}

/** The `send-messages` mode: `[messages:<n>]` messages (one by default) through `send_messages_to_user`, `[reply-to-message:<id>]` as its `reply_to`; logged. */
async function runSendMessagesMode(server: McpServerConfig, sessionId: string, issueKey: string, content: string): Promise<void> {
  const messageCount = Number(digestMessageCountRe.exec(content)?.[1] ?? '1');
  const replyToMessage = replyToMessageRe.exec(content)?.[1];
  const messages = Array.from({ length: messageCount }, (_, index) => getFakeDigestMessageText(issueKey, index + 1));
  const args = { messages, ...(replyToMessage === undefined ? {} : { reply_to: Number(replyToMessage) }) };
  const outcome = await callBotToolAsAgent(server, sessionId, sendMessagesToolName, args);
  appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool: sendMessagesToolName, args: { messages: messages.join(' | ') }, outcome });
}

/** The `send-file` mode: `send_file_to_user` with the paths of the text's `[send-file:<path>,<path>]` token and the fake's caption, logged. */
async function runSendFileMode(server: McpServerConfig, issueKey: string, content: string): Promise<void> {
  const paths = (sendFilePathsRe.exec(content)?.[1] ?? '').split(',').filter(Boolean);
  const outcome = await callBotTool(server, fileSendToolName, { paths, caption: fakeSendFileCaption });
  appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool: fileSendToolName, args: { paths: paths.join(','), caption: fakeSendFileCaption }, outcome });
}

async function callBotTool(server: McpServerConfig, toolName: string, args: Record<string, unknown>): Promise<string> {
  // The CLI answers initialize before it needs the SDK. Loading it at startup can miss
  // the handshake deadline when several flows start agents together.
  const { callBotMcpTool } = await import('../e2e/botMcpCall');
  return callBotMcpTool(server, 'fake-claude', toolName, args);
}

/**
 * @description The arguments of a recipe string like `workerWatchStatusArguments` (`name: "text", other: 15`) as the tool call
 * the agent would make from it: a quoted value is a string, a bare one a number.
 */
function parseRecipeArguments(recipeArguments: string): Record<string, string | number> {
  return Object.fromEntries(
    recipeArguments.split(', ').map((pair) => {
      const [name, value] = pair.split(': ');
      return [name, value.startsWith('"') ? JSON.parse(value) : Number(value)];
    }),
  );
}

/**
 * What the skill tells an orchestrator to do right before it arms a worker's watch: `touch` the marker the third signal counts
 * from. Done as `touch` does it — the mtime is set explicitly, so a marker that already exists is refreshed too.
 */
function touchWatchArmedMarker(runDir: string): void {
  const markerPath = path.join(runDir, workerWatchArmedFileName);
  const now = new Date();
  fs.writeFileSync(markerPath, '');
  fs.utimesSync(markerPath, now, now);
}

/** The worker the test named for a watch (see {@link fakeStatusWatchTargetFileName}), or `null` when it named none. */
function readWatchTarget(): FakeStatusWatchTarget | null {
  const targetPath = path.join(getStateDir(), fakeStatusWatchTargetFileName);
  return fs.existsSync(targetPath) ? JSON.parse(fs.readFileSync(targetPath, 'utf8')) : null;
}

/**
 * @description The arguments of the `schedule_create` call that arms the status watch of the worker the test named, the way the
 * skill tells an orchestrator to: the marker `touch`ed first, then the real recipe plus its status arguments, with `prompt` as the
 * wake's text.
 */
function buildStatusWatchArguments(prompt: string): Record<string, string | number> {
  const target = readWatchTarget();
  if (!target) throw new Error(`a status watch needs ${fakeStatusWatchTargetFileName} in the state dir`);
  touchWatchArmedMarker(target.runDir);
  return {
    name: fakeStatusWatchJobName,
    cron: '* * * * *',
    checkCommand: workerWatchCheckCommand.replaceAll('<pid>', target.pid.toString()).replaceAll('<run-dir>', target.runDir),
    ...parseRecipeArguments(workerWatchStatusArguments.replaceAll('<run-dir>', target.runDir)),
    prompt,
  };
}

/** The check the test spelled for `arm-check` (see {@link fakeCheckSpecFileName}), or `null` when it spelled none. */
function readCheckSpec(): FakeCheckSpec | null {
  const specPath = path.join(getStateDir(), fakeCheckSpecFileName);
  return fs.existsSync(specPath) ? JSON.parse(fs.readFileSync(specPath, 'utf8')) : null;
}

/** What follows the check's name in the wake prompt of an `arm-check` check. */
const fakeCheckWakeNameEnd = ' [check]';

/** A job name as a literal part of a regular expression. */
function escapeJobName(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @description `arm-watch` / `arm-status-watch` / `arm-check` / `cancel-watch`: what an orchestrator does about one worker's watch (see the module). */
async function runWatchMode(server: McpServerConfig, mode: 'arm-watch' | 'arm-status-watch' | 'arm-check' | 'cancel-watch' | 'rearm-watch' | 'drop-watch', issueKey: string, content: string): Promise<void> {
  const logToolCall = (tool: string, args: Record<string, string | number | boolean>, outcome: string): void => {
    appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool, args, outcome });
  };
  if (mode === 'arm-watch') {
    const target = readWatchTarget();
    const runDir = target?.runDir ?? getStateDir();
    touchWatchArmedMarker(runDir);
    const args = {
      name: fakeWatchJobName,
      cron: '* * * * *',
      checkCommand: workerWatchCheckCommand.replaceAll('<pid>', (target?.pid ?? fakeGoneWorkerPid).toString()).replaceAll('<run-dir>', runDir),
      prompt: `${fakeCancelWatchToken} The worker W-1 finished or stalled: read its result, then cancel this watch.`,
    };
    logToolCall('schedule_create', args, await callBotTool(server, 'schedule_create', args));
    return;
  }
  if (mode === 'arm-check') {
    const spec = readCheckSpec();
    if (!spec) throw new Error(`arm-check needs ${fakeCheckSpecFileName} in the state dir`);
    const args = { ...spec, prompt: `${fakeCancelWatchToken} ${spec.name}${fakeCheckWakeNameEnd} fired: look, then cancel it.` };
    logToolCall('schedule_create', args, await callBotTool(server, 'schedule_create', args));
    return;
  }
  if (mode === 'arm-status-watch') {
    const args = buildStatusWatchArguments(`${fakeCancelWatchToken} The worker S2 finished or stalled: read its result, then cancel this watch.`);
    logToolCall('schedule_create', args, await callBotTool(server, 'schedule_create', args));
    return;
  }
  const listed = await callBotTool(server, 'schedule_list', {});
  logToolCall('schedule_list', {}, listed);
  // The wake of an `arm-check` names its check: that one is cancelled, whatever else the topic watches.
  const wokenCheckName = new RegExp(`${escapeJobName(fakeCancelWatchToken)} (.+?)${escapeJobName(fakeCheckWakeNameEnd)}`).exec(content)?.[1];
  const jobNames = (wokenCheckName === undefined ? [fakeWatchJobName, fakeStatusWatchJobName] : [wokenCheckName]).map(escapeJobName);
  const jobId = new RegExp(`(?:${jobNames.join('|')}) \\(id: ([^)]+)\\)`).exec(listed)?.[1];
  if (mode === 'rearm-watch') {
    // The worker finished: the NEXT worker's watch is armed before the old one is cancelled, as an orchestrator moving on does.
    const args = buildStatusWatchArguments(`${fakeCancelWatchToken} The worker S3 finished or stalled: read its result.`);
    logToolCall('schedule_create', args, await callBotTool(server, 'schedule_create', args));
  }
  if (jobId) logToolCall('schedule_cancel', { id: jobId }, await callBotTool(server, 'schedule_cancel', { id: jobId }));
}

/**
 * @description Call a bot MCP tool the way the real CLI does: the assistant's `tool_use` line is written BEFORE the call (the bot
 * reads it as a tool call and shows its status frame while the tool's own request is still on its way), the user's `tool_result`
 * line after it.
 */
async function callBotToolAsAgent(server: McpServerConfig, sessionId: string, toolName: string, args: Record<string, unknown>): Promise<string> {
  const toolUseId = `toolu_${randomUUID()}`;
  writeStdout({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: `${botToolNamePrefix}${toolName}`, input: args }] },
    parent_tool_use_id: null,
    session_id: sessionId,
  });
  const outcome = await callBotTool(server, toolName, args);
  writeStdout({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: outcome }] },
    parent_tool_use_id: null,
    session_id: sessionId,
  });
  return outcome;
}

function callAnswerRequest(server: McpServerConfig, sessionId: string, args: AnswerRequestArgs): Promise<string> {
  return callBotToolAsAgent(server, sessionId, answerToolName, args);
}

/**
 * The todo tokens of a prompt, as ONE `todo_update` call (what a real agent does when it starts or finishes a task):
 * logged to `tool-calls.jsonl` with its outcome. A prompt with no token calls nothing.
 */
async function runTodoTokens(server: McpServerConfig | null, content: string, issueKey: string): Promise<void> {
  const items = [
    ...[...content.matchAll(todoAddRe)].map((match) => ({ title: match[2], status: match[1] })),
    ...[...content.matchAll(todoPatchRe)].map((match) => ({ id: match[1], status: match[2] })),
  ];
  if (items.length === 0 && !content.includes(todoTouchToken)) return;
  const args = items.length === 0 ? {} : { items };
  const outcome = server ? await callBotTool(server, todoUpdateToolName, args) : 'error: no bot MCP server in --mcp-config';
  appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool: todoUpdateToolName, args, outcome });
}

/** R6: what a real turn streams before its answer — a `system/status` frame, a thinking block, a tool call and its result. */
async function emitTurnActivity(sessionId: string, issueKey: string, content: string = ''): Promise<void> {
  writeStdout({ type: 'system', subtype: 'status', status: 'requesting', session_id: sessionId });
  writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: `Looking at ${issueKey}.` } } });
  const toolUseId = `toolu_${randomUUID()}`;
  writeStdout({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: toolNameRe.exec(content)?.[1] ?? defaultTurnToolName, input: { file_path: 'README.md' } }] },
    parent_tool_use_id: null,
    session_id: sessionId,
  });
  if (content.includes(toolHoldToken)) await waitForHoldRelease();
  writeStdout({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'no such file' }] },
    parent_tool_use_id: null,
    session_id: sessionId,
  });
  if (content.includes(fakeCronCreateToken)) emitCronCreate(sessionId);
  writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: buildStreamText(issueKey, content) } } });
}

/** A `[fake:cron-create]` turn's `CronCreate` call and its result, in the real CLI's wording of a recurring job (probed on 2.1.310). */
function emitCronCreate(sessionId: string): void {
  const toolUseId = `toolu_${randomUUID()}`;
  writeStdout({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'CronCreate', input: { cron: '7 * * * *', prompt: 'look at the deploy', recurring: true } }] }, parent_tool_use_id: null, session_id: sessionId });
  const result = `Scheduled recurring job ${fakeCronJobId} (Every hour at :07). Session-only (not written to disk, dies when Claude exits). Auto-expires after 7 days.`;
  writeStdout({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: result }] }, parent_tool_use_id: null, session_id: sessionId });
}

/** The text a turn streams: `Working on <label>.`, padded out to a `[text-chars:<n>]` token's length and ended by {@link getFakeStreamTextEnd}. */
function buildStreamText(issueKey: string, content: string): string {
  const text = `Working on ${issueKey}.`;
  const length = Number(textCharsRe.exec(content)?.[1] ?? '0');
  if (length <= 0) return text;
  const end = getFakeStreamTextEnd(issueKey);
  const fillerCount = Math.max(0, Math.ceil((length - text.length - end.length) / streamTextFiller.length));
  return `${text}${streamTextFiller.repeat(fillerCount)} ${end}`;
}

/**
 * A turn's start as the real CLI writes it: `session_state_changed running` (only when the launch environment opts in,
 * as the bot's wrapper does) and then `init`.
 */
function writeTurnStart(argv: readonly string[], sessionId: string): void {
  if (process.env[claudeSessionStateEventsVariableName]) writeStdout({ type: 'system', subtype: 'session_state_changed', state: 'running', session_id: sessionId });
  writeStdout({ type: 'system', subtype: 'init', session_id: sessionId, model: getReportedModel(argv), apiKeySource: launchApiKeySource, tools: [], mcp_servers: [], claude_code_version: getReportedClaudeCodeVersion() });
}

/** One turn at a time, in arrival order, as the real CLI does — a user message's turn and a finished task's turn alike. */
let turnChain: Promise<void> = Promise.resolve();

/** The `background-notify` tasks still running, as the CLI lists them in `background_tasks_changed`. */
let runningNotifyingTasks: Array<{ task_id: string; task_type: string; description: string }> = [];

/** How many tasks a `background-notify` turn starts: a `[bg-count:<n>]` token, else one. Each write of the release file ends one. */
function getNotifyingTaskCount(content: string): number {
  return Number(bgCountRe.exec(content)?.[1] ?? '1');
}

/** A `[work-ms:<n>]` token: the turn works this long (busy, silent) before it answers — a long task. */
async function waitTurnWork(content: string): Promise<void> {
  const workMs = Number(workMsRe.exec(content)?.[1] ?? '0');
  if (workMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, workMs));
}

/** One step of the sub-agent the call `subagentToolUseId` started: a tool call and its result. */
function emitSubagentStep(sessionId: string, subagentToolUseId: string): void {
  const toolUseId = `toolu_${randomUUID()}`;
  writeStdout({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: defaultTurnToolName, input: { file_path: 'README.md' } }] }, parent_tool_use_id: subagentToolUseId, session_id: sessionId });
  writeStdout({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'no such file' }] }, parent_tool_use_id: subagentToolUseId, session_id: sessionId });
}

/**
 * The background task a `background-notify` turn leaves running: listed now, ended once the test writes the release
 * file — then the task's own turn is queued like any other, silent for `turnLatencyMs` before its first output.
 * `isSubagent`: it is a sub-agent, which takes a step at every look for that file ({@link fakeBackgroundSubagentToken}).
 */
function startNotifyingBackgroundTask(
  argv: readonly string[], sessionId: string, issueKey: string, { turnLatencyMs = fakeNotificationTurnLatencyMs, isSubagent = false }: { turnLatencyMs?: number; isSubagent?: boolean } = {},
): void {
  const taskId = `fake-notify-${randomUUID().slice(0, 8)}`;
  // Lower case on purpose: a note naming the task must not read as a label (`issueKeyRe`) in a later prompt.
  const description = getFakeBackgroundTaskDescription(issueKey);
  const taskType = isSubagent ? 'local_agent' : 'local_bash';
  const subagentToolUseId = `toolu_${taskId}`;
  runningNotifyingTasks.push({ task_id: taskId, task_type: taskType, description });
  writeStdout({ type: 'system', subtype: 'background_tasks_changed', session_id: sessionId, tasks: [...runningNotifyingTasks] });
  writeStdout({ type: 'system', subtype: 'task_started', session_id: sessionId, task_id: taskId, is_backgrounded: true, task_type: taskType, description, ...(isSubagent ? { tool_use_id: subagentToolUseId } : {}) });
  const releasePath = path.join(getStateDir(), fakeClaudeBackgroundReleaseFileName);
  const poll = setInterval(() => {
    if (!fs.existsSync(releasePath)) {
      if (isSubagent) emitSubagentStep(sessionId, subagentToolUseId);
      return;
    }
    clearInterval(poll);
    fs.rmSync(releasePath, { force: true });
    turnChain = turnChain.then(() => runBackgroundTaskTurn(argv, sessionId, taskId, description, issueKey, turnLatencyMs));
  }, backgroundReleasePollMs);
}

/** The running `[midturn-hold]` turn's wait for the message the person sends into it; `null` while no such turn waits. */
let midTurnMessageWaiter: ((content: string) => void) | null = null;
/** How the last message taken in mid-turn was answered: it says what the reminder's turn does ({@link FakeMidTurnAnswer}). */
let lastMidTurnAnswer: FakeMidTurnAnswer | null = null;

/** Take the next message the person sends into the running turn, echoed at once, as the real CLI does at a tool boundary. */
async function takeMidTurnMessage(sessionId: string): Promise<string> {
  const content = await new Promise<string>((resolve) => { midTurnMessageWaiter = resolve; });
  recordTranscriptMessage(sessionId, content);
  writeStdout({ type: 'user', message: { role: 'user', content }, session_id: sessionId });
  return content;
}

/** Reasoning and a tool call with no text: what the live incident's answer to a mid-turn message held. */
function emitHiddenAnswer(sessionId: string): void {
  writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'thinking_delta', thinking: 'Answering the message in my head.' } } });
  const toolUseId = `toolu_${randomUUID()}`;
  writeStdout({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: defaultTurnToolName, input: { file_path: 'README.md' } }] }, parent_tool_use_id: null, session_id: sessionId });
  writeStdout({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'no such file' }] }, parent_tool_use_id: null, session_id: sessionId });
}

/** Stream `text` as the agent's plain text: one text block of the turn. */
function emitMidTurnText(text: string): void {
  writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text } } });
}

/** Answer a message taken in mid-turn through `send_messages_to_user`, logged with the tool's result. */
async function sendMidTurnAnswer(server: McpServerConfig, sessionId: string, issueKey: string, otherArguments: Record<string, boolean> = {}): Promise<void> {
  const outcome = await callBotToolAsAgent(server, sessionId, sendMessagesToolName, { messages: [fakeMidTurnAnswerText], ...otherArguments });
  appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool: sendMessagesToolName, args: { messages: fakeMidTurnAnswerText }, outcome });
}

/** The turn of the bot's reminder, by how the message it reminds of was answered ({@link FakeMidTurnAnswer}). */
async function runMidTurnReminderTurn(argv: readonly string[], sessionId: string, issueKey: string, content: string): Promise<void> {
  const { midTurnAnswerCheckPrompt } = await import('../../utils/midTurnAnswerWatch');
  const server = getBotMcpServer(argv);
  const isAnswerSeen = lastMidTurnAnswer === 'text' && content.includes(midTurnAnswerCheckPrompt);
  if (lastMidTurnAnswer === 'hidden') {
    emitHiddenAnswer(sessionId);
    endTurn(sessionId, '');
  } else if (!isAnswerSeen && server) {
    await sendMidTurnAnswer(server, sessionId, issueKey, { [sendEndTurnArgumentName]: true });
    endTurn(sessionId, '');
  } else {
    const phrase = fakeAnsweredPhraseParts.join('');
    emitMidTurnText(phrase);
    endTurn(sessionId, phrase);
  }
}

/**
 * A `[midturn-hold]` turn ({@link fakeMidTurnHoldToken}): its usual activity, then the next user message taken in mid-turn and answered
 * as its `[midturn-answer:…]` token says; or the turn of the bot's reminder ({@link runMidTurnReminderTurn}).
 */
async function runMidTurnTurn(argv: readonly string[], sessionId: string, content: string, isReminder: boolean): Promise<void> {
  const issueKey = getPromptIssueKey(content) ?? 'unknown';
  if (isReminder) {
    await runMidTurnReminderTurn(argv, sessionId, issueKey, content);
    return;
  }
  await emitTurnActivity(sessionId, issueKey, content);
  const midTurnContent = await takeMidTurnMessage(sessionId);
  const answer = (midTurnAnswerRe.exec(midTurnContent)?.[1] ?? 'text') as FakeMidTurnAnswer;
  lastMidTurnAnswer = answer;
  emitHiddenAnswer(sessionId);
  const closingText = answer === 'text-earlier' ? fakeEarlierTaskText : fakeMidTurnAnswerText;
  const isAnsweredInText = answer === 'text' || answer === 'text-two-questions' || answer === 'text-earlier';
  if (isAnsweredInText) emitMidTurnText(closingText);
  if (answer === 'text-two-questions') {
    await takeMidTurnMessage(sessionId);
    emitHiddenAnswer(sessionId);
  }
  const server = getBotMcpServer(argv);
  // `send-phrase`: a short line right before the send, in the same burst as its `tool_use` line (no await in between).
  if (answer === 'send-phrase') writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 4, delta: { type: 'text_delta', text: fakeTextBeforeSend } } });
  if ((answer === 'send' || answer === 'send-phrase') && server) await sendMidTurnAnswer(server, sessionId, issueKey);
  if (answer === 'send-phrase') {
    // The turn goes on after its send (no `end_turn` mark) and closes with the phrase, streamed in two parts.
    const [firstPart, secondPart] = fakeAnsweredPhraseParts;
    writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 5, delta: { type: 'text_delta', text: firstPart } } });
    await new Promise<void>((resolve) => setTimeout(resolve, fakeAnsweredPhrasePartGapMs));
    writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 5, delta: { type: 'text_delta', text: secondPart } } });
    endTurn(sessionId, `${firstPart}${secondPart}`);
    return;
  }
  // The real CLI's `result` repeats the turn's last text block: here the one streamed before the message was taken in, or the answer.
  endTurn(sessionId, isAnsweredInText ? closingText : buildStreamText(issueKey, content));
}

/** How long the turn after a scripted turn's background task is silent before its text: nothing of those steps depends on it. */
const scriptedStepsTaskTurnLatencyMs = 300;

/** The turn a `[fake-steps:…]` token scripts (`getFakeTurnStepsToken`): nothing but its steps, then the end that repeats the last text. */
async function runScriptedStepsTurn(argv: readonly string[], sessionId: string, issueKey: string, encodedSteps: string): Promise<void> {
  const steps: FakeTurnStep[] = JSON.parse(decodeURIComponent(encodedSteps));
  const server = getBotMcpServer(argv);
  if (!server) throw new Error('fake-steps needs the bot MCP server in --mcp-config');
  const sendAsAgent = async (tool: string, argumentName: string, values: string[], otherArguments: Record<string, boolean> = {}): Promise<void> => {
    const outcome = await callBotToolAsAgent(server, sessionId, tool, { [argumentName]: values, ...otherArguments });
    appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool, args: { [argumentName]: values.join(' | ') }, outcome });
  };
  let lastText = '';
  for (const step of steps) {
    if ('text' in step) {
      lastText = step.text;
      writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: step.text } } });
    } else if ('thinking' in step) {
      writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: step.thinking } } });
    } else if ('tool' in step) {
      const toolUseId = `toolu_${randomUUID()}`;
      writeStdout({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: step.tool, input: {} }] }, parent_tool_use_id: null, session_id: sessionId });
      writeStdout({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'done' }] }, parent_tool_use_id: null, session_id: sessionId });
    } else if ('messages' in step) {
      await sendAsAgent(sendMessagesToolName, 'messages', step.messages);
    } else if ('endingMessages' in step) {
      await sendAsAgent(sendMessagesToolName, 'messages', step.endingMessages, { [sendEndTurnArgumentName]: true });
      lastText = '';
    } else if ('files' in step) {
      await sendAsAgent(fileSendToolName, 'paths', step.files);
    } else if ('backgroundTask' in step) {
      startNotifyingBackgroundTask(argv, sessionId, issueKey, { turnLatencyMs: scriptedStepsTaskTurnLatencyMs });
    } else if ('ask' in step) {
      const asked = await askUserQuestion('one', { isAskedAgain: false, questionVariant: undefined });
      appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool: fakeAskToolName, args: { question: fakeAskQuestion.question }, outcome: asked.outcome });
    } else if ('closeQuestion' in step) {
      const args = { message_id: step.messageId, reason: step.closeQuestion };
      const outcome = await callBotToolAsAgent(server, sessionId, closeQuestionToolName, args);
      appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool: closeQuestionToolName, args, outcome });
    } else {
      await new Promise<void>((resolve) => setTimeout(resolve, step.pauseMs));
    }
  }
  endTurn(sessionId, lastText);
}

/** A holding turn or tool consumes one release file, unless the flow shares the release across processes. */
async function waitForHoldRelease(isConsumed = true): Promise<void> {
  const releasePath = path.join(getStateDir(), fakeClaudeHoldReleaseFileName);
  while (!fs.existsSync(releasePath)) await new Promise<void>((resolve) => setTimeout(resolve, holdReleasePollMs));
  if (isConsumed) fs.rmSync(releasePath, { force: true });
}

/**
 * A `[closing-hold]` token: once it has answered, the turn keeps working (busy, silent) until the test writes the release file, then
 * streams the answer's words as the closing message of the turn - text deltas, as the real CLI streams what it writes after a tool call -
 * before it ends. A message the person sends meanwhile is read by the fake and waits behind this turn.
 */
async function streamClosingText(text: string): Promise<void> {
  await waitForHoldRelease();
  writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text } } });
}

/** A finished background task: its end, then the turn the CLI starts for it, whose first output waits out the API round-trip. */
async function runBackgroundTaskTurn(argv: readonly string[], sessionId: string, taskId: string, description: string, issueKey: string, turnLatencyMs: number): Promise<void> {
  writeStdout({ type: 'system', subtype: 'task_updated', session_id: sessionId, task_id: taskId, patch: { status: 'completed', end_time: Date.now() } });
  writeStdout({ type: 'system', subtype: 'task_notification', session_id: sessionId, task_id: taskId, status: 'completed', output_file: path.join(getStateDir(), `${taskId}.output`), summary: `Background command "${description}" completed (exit code 0)` });
  runningNotifyingTasks = runningNotifyingTasks.filter((task) => task.task_id !== taskId);
  writeStdout({ type: 'system', subtype: 'background_tasks_changed', session_id: sessionId, tasks: [...runningNotifyingTasks] });
  const gapPath = path.join(getStateDir(), fakeClaudeBackgroundGapMsFileName);
  if (fs.existsSync(gapPath)) {
    // Only the notification says a turn is coming: no running event, and the turn starts after the gap.
    await new Promise((resolve) => setTimeout(resolve, Number(fs.readFileSync(gapPath, 'utf8').trim())));
    writeStdout({ type: 'system', subtype: 'init', session_id: sessionId, model: getReportedModel(argv), apiKeySource: launchApiKeySource, tools: [], mcp_servers: [], claude_code_version: getReportedClaudeCodeVersion() });
  } else {
    writeTurnStart(argv, sessionId);
  }
  writeStdout({ type: 'system', subtype: 'status', status: 'requesting', session_id: sessionId });
  await new Promise((resolve) => setTimeout(resolve, turnLatencyMs));
  const text = getFakeBackgroundTaskFinishedText(issueKey);
  recordTranscriptMessage(sessionId, `<task-notification>${taskId}</task-notification>`);
  appendJsonLine(fakeClaudeLogFileNames.turns, { requestId: null, issueKey, origin: 'task-notification', isRequestPrompt: false, isPlainTextHidden: false, supersededRequestIds: [], turnCount: 1, pid: process.pid });
  writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
  writeStdout({ type: 'result', subtype: 'success', is_error: false, result: text, origin: { kind: 'task-notification', producer: 'session-task' }, session_id: sessionId, usage: fakeTurnUsage, total_cost_usd: addConversationCost(fakeTurnCostUsd) });
}

/** The `rate_limit_event` a real turn starts with: the windows {@link fakeClaudeUsageWindowsFileName} lists for this process's account (none listed, none sent). */
function emitUsageWindows(sessionId: string): void {
  const windowsPath = path.join(getStateDir(), fakeClaudeUsageWindowsFileName);
  if (!fs.existsSync(windowsPath)) return;
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  const windows = (JSON.parse(fs.readFileSync(windowsPath, 'utf8')) as FakeClaudeUsageWindows)[configDir ? path.basename(configDir) : fakeDefaultAccountName];
  if (!windows) return;
  // The frame's `resetsAt` is epoch SECONDS, `utilization` 0..1 (measured on the real CLI).
  const toWindow = (percent: number, resetsAt: string) => ({ utilization: percent / 100, resetsAt: Math.floor(Date.parse(resetsAt) / 1000) });
  writeStdout({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed',
      rateLimitType: 'five_hour',
      unifiedWindows: {
        five_hour: toWindow(windows.sessionPercent, windows.sessionResetsAt),
        seven_day: toWindow(windows.weeklyPercent, windows.weeklyResetsAt),
      },
    },
    session_id: sessionId,
  });
}

/** The turn's assistant records of the real CLI's transcript — its first model call and its last — with the context sizes the test set ({@link fakeClaudeContextTokensFileName}). */
function recordAssistantContext(sessionId: string, text: string): void {
  const contextPath = path.join(getStateDir(), fakeClaudeContextTokensFileName);
  if (!fs.existsSync(contextPath)) return;
  const [firstCallTokens, lastCallTokens = firstCallTokens] = fs.readFileSync(contextPath, 'utf8').trim().split(/\s+/).map(Number);
  const transcriptPath = getTranscriptPath(sessionId);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const createRecord = (inputTokens: number): string => {
    const usage = { input_tokens: inputTokens, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    return `${JSON.stringify({ type: 'assistant', sessionId, isSidechain: false, message: { role: 'assistant', model: 'fake-model', content: [{ type: 'text', text }], usage } })}\n`;
  };
  fs.appendFileSync(transcriptPath, createRecord(firstCallTokens) + createRecord(lastCallTokens));
}

function endTurn(sessionId: string, resultText: string): void {
  recordAssistantContext(sessionId, resultText);
  writeStdout({ type: 'result', subtype: 'success', is_error: false, result: resultText, session_id: sessionId, usage: fakeTurnUsage, total_cost_usd: addConversationCost(fakeTurnCostUsd) });
}

/** A turn the provider refused for a usage limit: an error `result` whose text names the window and its reset. */
/**
 * A turn refused for a subscription limit, the way the real CLI records it: the API-error entry in the transcript
 * (`isApiErrorMessage`, with its `timestamp`), then the error `result` on stdout.
 */
function endTurnOnUsageLimit(sessionId: string, resetsAt: string): void {
  const errorText = `You've hit your session limit · resets ${resetsAt}`;
  const transcriptPath = getTranscriptPath(sessionId);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', timestamp: new Date().toISOString(), sessionId, message: { role: 'assistant', content: [{ type: 'text', text: errorText }] } })}\n`);
  writeStdout({ type: 'result', subtype: 'success', is_error: true, result: errorText, session_id: sessionId, usage: fakeTurnUsage, total_cost_usd: addConversationCost(0) });
}

/** One question of an `AskUserQuestion` call, as the real CLI's `input.questions` carries it. */
interface FakeAskedQuestion {
  header: string;
  question: string;
  multiSelect: boolean;
  options: { label: string; description: string }[];
}

/** What the bot's `control_response` to a `can_use_tool` request says: its verdict, a deny's message, and the answers an allow carries. */
interface FakeControlVerdict {
  behavior: string | null;
  message: string | null;
  answers: Record<string, string>;
}

/** What an ask turn got back: the outcome it logs, and whether the bot told the agent to go on without an answer (a deny). */
interface FakeAskResult {
  outcome: string;
  hasGoneOn: boolean;
}

/** The `can_use_tool` requests the fake is blocked on, by `request_id`: resolved with the verdict the bot's `control_response` carries. */
const controlResponseWaiters = new Map<string, (verdict: FakeControlVerdict) => void>();

/** What an ask-mode turn puts: the one question, it and a second one in the same call, the one with very long option descriptions, or the one whose first description repeats its label. */
type FakeAskVariant = 'one' | 'two' | 'long' | 'repeat';

const fakeAskVariantByMode: Partial<Record<FakeClaudeMode, FakeAskVariant>> = { ask: 'one', 'ask-again': 'one', 'ask-two': 'two', 'ask-long': 'long', 'ask-repeat': 'repeat' };

const questionVariantRe = /\[fake:question-variant (\d+)\]/;

/** The question variant a prompt asks for (`fakeQuestionVariantToken`), `undefined` for the bare question. */
function getFakeQuestionVariant(content: string): number | undefined {
  const variant = questionVariantRe.exec(content)?.[1];
  return variant === undefined ? undefined : Number.parseInt(variant, 10);
}

/** The description the `optionIndex`-th option of the first question carries in `variant`. */
function getFakeAskOptionDescription(variant: FakeAskVariant, optionIndex: 0 | 1): string {
  if (variant === 'long') return fakeAskLongDescription;
  if (variant === 'repeat') return optionIndex === 0 ? fakeAskRepeatDescriptions.repeatingLabel : fakeAskRepeatDescriptions.saysMore;
  return optionIndex === 0 ? 'Quick.' : 'Thorough.';
}

/**
 * The real CLI's `AskUserQuestion`: a `can_use_tool` control request on stdout, then the turn is blocked until the bot
 * writes the matching `control_response` on stdin. Resolves with what the user answered to the question — with the `two`
 * variant the call carries a second question too, and it resolves with both answers, joined.
 */
async function askUserQuestion(variant: FakeAskVariant, options: { isAskedAgain: boolean; questionVariant: number | undefined }): Promise<FakeAskResult> {
  const askRequestId = `req_ask_${randomUUID()}`;
  const answered = new Promise<FakeControlVerdict>((resolve) => controlResponseWaiters.set(askRequestId, resolve));
  const questions: FakeAskedQuestion[] = [{
    header: fakeAskQuestion.header,
    question: getFakeAskQuestionText(options.questionVariant),
    multiSelect: false,
    options: [
      { label: fakeAskQuestion.shortOptionLabel, description: getFakeAskOptionDescription(variant, 0) },
      { label: fakeAskQuestion.longOptionLabel, description: getFakeAskOptionDescription(variant, 1) },
    ],
  }];
  if (variant === 'two') {
    questions.push({
      header: fakeAskSecondQuestion.header,
      question: fakeAskSecondQuestion.question,
      multiSelect: false,
      options: [
        { label: fakeAskSecondQuestion.firstOptionLabel, description: 'Start at the front.' },
        { label: fakeAskSecondQuestion.secondOptionLabel, description: 'Start at the back.' },
      ],
    });
  }
  writeStdout({
    type: 'control_request',
    request_id: askRequestId,
    request: {
      subtype: 'can_use_tool',
      tool_name: fakeAskToolName,
      tool_use_id: `toolu_${randomUUID()}`,
      input: { questions },
    },
  });
  const verdict = await answered;
  if (verdict.behavior === 'deny' && verdict.message?.startsWith(fakeAskedDenyMessagePrefix)) {
    // `ask-again` mode: the agent ignores «do not ask it again» — the second verdict is read like the first, and the turn goes on after it.
    if (options.isAskedAgain) await askUserQuestion(variant, { ...options, isAskedAgain: false });
    return { outcome: fakeAskWentOnOutcome, hasGoneOn: true };
  }
  return { outcome: questions.map((question) => verdict.answers[question.question] ?? fakeAskNoAnswerOutcome).join(fakeAskTwoOutcomeSeparator), hasGoneOn: false };
}

/**
 * The end of a turn whose question has no answer yet: the agent GOES ON, which shows as text it streams after the deny (a turn whose
 * result alone carries a text shows nothing in a topic that already got the turn's earlier text), then the turn's own end.
 */
function endTurnAfterAskedQuestion(sessionId: string): void {
  writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: fakeAskWentOnTurnText } } });
  endTurn(sessionId, fakeAskWentOnTurnText);
}

/**
 * `[fake:schedule-once <seconds> <label>]` (see `fakeScheduleOnceToken`): create the one-shot prompt schedule the token names,
 * on the bot's MCP — in a turn that asks, BEFORE its question (the bot then delivers a prompt of its own while the question waits);
 * in a request's turn of any other mode at the turn's start, in a turn without a request after its work — so the bot delivers it
 * later, whether the turn waits on a question or has long ended.
 */
const scheduleOnceRe = /\[fake:schedule-once (\d+) ([^\]]+)\]/g;
/** `[fake:schedule-hourly <label>]` (see `fakeScheduleHourlyToken`): an hourly prompt schedule, armed where a one-shot is. */
const scheduleHourlyRe = /\[fake:schedule-hourly ([^\]]+)\]/;
const hourlyCron = '0 * * * *';
/** `[fake:schedule-asked <seconds> <label>]` (see `fakeScheduleAskedToken`): a one-shot the person asked for, armed where a one-shot is. */
const scheduleAskedRe = /\[fake:schedule-asked (\d+) ([^\]]+)\]/;

async function armScheduledPrompt(argv: readonly string[], content: string, issueKey: string): Promise<void> {
  // Several one-shots in one prompt are armed in order: a flow's wakes one after another.
  const onceTokens = [...content.matchAll(scheduleOnceRe)];
  const hourlyToken = scheduleHourlyRe.exec(content);
  const askedToken = scheduleAskedRe.exec(content);
  if (onceTokens.length === 0 && !hourlyToken && !askedToken) return;
  const server = getBotMcpServer(argv);
  if (!server) throw new Error('schedule-once, schedule-hourly and schedule-asked need the bot MCP server in --mcp-config');
  for (const onceToken of onceTokens) {
    const args = { name: `queued ${onceToken[2]}`, onceAt: new Date(Date.now() + Number(onceToken[1]) * 1000).toISOString(), prompt: `${onceToken[2]} [fake:answer] scheduled` };
    appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool: 'schedule_create', args, outcome: await callBotTool(server, 'schedule_create', args) });
  }
  if (hourlyToken) {
    const args = { name: hourlyToken[1], cron: hourlyCron, prompt: `${hourlyToken[1]} [fake:answer] scheduled` };
    appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool: 'schedule_create', args, outcome: await callBotTool(server, 'schedule_create', args) });
  }
  if (askedToken) {
    const args = { name: `asked ${askedToken[2]}`, onceAt: new Date(Date.now() + Number(askedToken[1]) * 1000).toISOString(), prompt: `${askedToken[2]} [fake:answer] scheduled`, isUserRequested: true };
    appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool: 'schedule_create', args, outcome: await callBotTool(server, 'schedule_create', args) });
  }
}

/**
 * `[fake:narrate]` (`fakeNarrateToken`): the narration before a question as the real CLI streams it under the `updates` thinking
 * display — an empty reasoning block, then the narration in a thinking block, every frame tagged `thinking_display: "updates"`.
 */
function emitNarrationInThinking(content: string): void {
  if (!content.includes(fakeNarrateToken)) return;
  const tagged = { parent_tool_use_id: null, thinking_display: 'updates' };
  writeStdout({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }, ...tagged });
  writeStdout({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '', signature: '' } }, ...tagged });
  const half = Math.floor(fakeNarrationText.length / 2);
  for (const part of [fakeNarrationText.slice(0, half), fakeNarrationText.slice(half), '\n\n']) {
    writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: part, estimated_tokens: null } }, ...tagged });
  }
}

/** The transcript's records as objects, a line that is no JSON skipped. */
function readTranscriptRecords(sessionId: string): Array<Record<string, unknown>> {
  const transcriptPath = getTranscriptPath(sessionId);
  if (!fs.existsSync(transcriptPath)) return [];
  return fs.readFileSync(transcriptPath, 'utf8').split('\n').flatMap((line) => {
    try {
      const record: unknown = JSON.parse(line);
      return record !== null && typeof record === 'object' && !Array.isArray(record) ? [record as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
}

/** The records after the transcript's last compaction boundary: what the real CLI sends the model now. */
function readCurrentEpochRecords(sessionId: string): Array<Record<string, unknown>> {
  const records = readTranscriptRecords(sessionId);
  const boundaryIndex = records.map((record) => record.type === 'system' && record.subtype === 'compact_boundary').lastIndexOf(true);
  return records.slice(boundaryIndex + 1);
}

/** The prefix of the real CLI's skill message, and the notice its re-attach puts where it cut a skill (both measured on 2.1.322; 2.1.347 cuts nothing). */
const skillMessagePrefix = 'Base directory for this skill: ';
const reattachCutNotice = '\n\n[... skill content truncated for compaction; use Read on the skill path if you need the full text]';
const reattachSkillMaxChars = 20_000;
const reattachBudgetChars = 100_000;

/**
 * The Skill tool calls THIS fake process made (their tool use ids): the real CLI keeps the skills it loaded in memory, so only these
 * reach its next re-attach — a skill an EARLIER process loaded with no re-attach since is lost (measured on 2.1.347).
 */
const skillLoadsOfThisProcess = new Set<string>();

/**
 * Claude's own re-attach at a compaction: the most recent load of each skill — the current epoch's skill messages THIS process loaded,
 * then the previous re-attach — newest first, each with the text it was LOADED with (a file changed or deleted since changes nothing);
 * on the real CLI 2.1.322 (measured) each cut to 20,000 characters, until 100,000 characters are used; from 2.1.347 (measured,
 * {@link fakeClaudeTranscriptVersionFileName}) every one whole.
 */
function buildReattachedSkills(sessionId: string): Array<{ name: string; path: string; content: string }> {
  const epoch = readCurrentEpochRecords(sessionId);
  const toolSkillNames = new Map<string, string>();
  const loads: Array<{ name: string; content: string }> = [];
  let previous: Array<{ name: string; content: string }> = [];
  for (const record of epoch) {
    const message = record.message as { content?: unknown } | undefined;
    const blocks = Array.isArray(message?.content) ? (message.content as Array<{ type?: string; id?: string; name?: string; input?: { skill?: string }; text?: string }>) : [];
    if (record.type === 'assistant') {
      for (const block of blocks) if (block.type === 'tool_use' && block.name === 'Skill' && block.id && block.input?.skill) toolSkillNames.set(block.id, block.input.skill);
    }
    const text = blocks.map((block) => block.text ?? '').join('');
    if (record.type === 'user' && record.isMeta === true && text.startsWith(skillMessagePrefix) && typeof record.sourceToolUseID === 'string' && skillLoadsOfThisProcess.has(record.sourceToolUseID)) {
      loads.push({ name: toolSkillNames.get(record.sourceToolUseID) ?? 'unknown', content: text });
    }
    const attachment = record.attachment as { type?: string; skills?: Array<{ name: string; content: string }> } | undefined;
    if (record.type === 'attachment' && attachment?.type === 'invoked_skills' && attachment.skills) previous = attachment.skills;
  }
  const reattached: Array<{ name: string; path: string; content: string }> = [];
  let usedChars = 0;
  const isWhole = checkIsClaudeSkillsReattachCarried(getTranscriptVersion());
  for (const load of [...loads.reverse(), ...previous]) {
    if (reattached.some((skill) => skill.name === load.name)) continue;
    const isCut = !isWhole && load.content.length > reattachSkillMaxChars;
    const content = isCut ? `${load.content.slice(0, reattachSkillMaxChars - reattachCutNotice.length)}${reattachCutNotice}` : load.content;
    if (!isWhole && usedChars + content.length > reattachBudgetChars) break;
    usedChars += content.length;
    reattached.push({ name: load.name, path: `projectSettings:${load.name}`, content });
  }
  return reattached;
}

/**
 * What the real CLI writes to the transcript once a compaction is done (after its `SessionStart` hooks ran): the boundary,
 * the summary — when a flow gave the fake one ({@link fakeClaudeCompactionSummaryFileName}) — as a message flagged
 * `isCompactSummary`, its own re-attach of the skills, and what the hooks gave.
 */
function recordCompactionInTranscript(sessionId: string, trigger: 'auto' | 'manual', hookContexts: readonly string[]): void {
  const reattached = buildReattachedSkills(sessionId);
  const records: object[] = [{ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', isMeta: false, parentUuid: null, uuid: randomUUID(), sessionId, compactMetadata: { trigger } }];
  const summaryPath = path.join(getStateDir(), fakeClaudeCompactionSummaryFileName);
  if (fs.existsSync(summaryPath)) records.push({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, sessionId, message: { role: 'user', content: fs.readFileSync(summaryPath, 'utf8') } });
  if (reattached.length > 0) records.push({ type: 'attachment', sessionId, attachment: { type: 'invoked_skills', skills: reattached } });
  if (hookContexts.length > 0) records.push({ type: 'attachment', sessionId, attachment: { type: 'hook_additional_context', content: hookContexts, hookName: 'SessionStart', hookEvent: 'SessionStart' } });
  const transcriptPath = getTranscriptPath(sessionId);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.appendFileSync(transcriptPath, records.map((record) => `${JSON.stringify(stampTranscriptRecord(record))}\n`).join(''));
}

/** A model request of the fake: the hook contexts of the last compaction it holds, logged to `restore-contexts.jsonl`. */
function logRestoreContext(sessionId: string, phase: 'turn' | 'continuation'): void {
  const contexts = readCurrentEpochRecords(sessionId).flatMap((record) => {
    const attachment = record.attachment as { type?: string; content?: unknown } | undefined;
    return record.type === 'attachment' && attachment?.type === 'hook_additional_context' && Array.isArray(attachment.content) ? attachment.content.filter((item): item is string => typeof item === 'string') : [];
  });
  appendJsonLine(fakeClaudeLogFileNames.restoreContexts, { sessionId, pid: process.pid, phase, contexts });
}

/** A `SKILL.md`'s body as the real CLI loads it: no frontmatter, no blank lines before it. */
function readSkillBody(fileText: string): string {
  const frontmatter = /^---\n[\s\S]*?\n---\n/.exec(fileText);
  return (frontmatter ? fileText.slice(frontmatter[0].length) : fileText).replace(/^\n+/, '');
}

/** The Skill tool calls of a turn's `[skill:<name>]` tokens, recorded in the transcript and streamed the way the real CLI does. */
function runSkillLoads(sessionId: string, content: string): void {
  const transcriptPath = getTranscriptPath(sessionId);
  for (const match of content.matchAll(skillTokenRe)) {
    const name = match[1];
    const skillDir = path.join(process.cwd(), '.claude', 'skills', name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    const toolUseId = `toolu_${randomUUID()}`;
    const toolUse = { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Skill', input: { skill: name } }] };
    const isFound = fs.existsSync(skillFile);
    const toolResult = { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, ...(isFound ? { content: `Launching skill: ${name}` } : { is_error: true, content: `Unknown skill: ${name}` }) }] };
    writeStdout({ type: 'assistant', message: toolUse, parent_tool_use_id: null, session_id: sessionId });
    writeStdout({ type: 'user', message: toolResult, parent_tool_use_id: null, session_id: sessionId });
    const records: object[] = [{ type: 'assistant', sessionId, isSidechain: false, message: toolUse }, { type: 'user', sessionId, isSidechain: false, message: toolResult }];
    if (isFound) {
      const skillMessage = `${skillMessagePrefix}${skillDir}\n\n${readSkillBody(fs.readFileSync(skillFile, 'utf8'))}`;
      // The real CLI stamps every record with its time; the bot's restore tells this process's loads by it.
      records.push({ type: 'user', sessionId, isSidechain: false, isMeta: true, sourceToolUseID: toolUseId, timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: skillMessage }] } });
      skillLoadsOfThisProcess.add(toolUseId);
    }
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.appendFileSync(transcriptPath, records.map((record) => `${JSON.stringify(stampTranscriptRecord(record))}\n`).join(''));
  }
}

/** A compaction's tail as the real CLI runs it: the `SessionStart` hooks first, then the records in the transcript. */
async function finishCompaction(argv: readonly string[], sessionId: string, trigger: 'auto' | 'manual'): Promise<void> {
  recordCompactionInTranscript(sessionId, trigger, await runSessionStartCompactHooks(argv, sessionId, trigger));
}

/**
 * The CLI's own compaction at a context overflow: nobody asked for it, and no `/compact` turn is running. The turn then goes
 * on with a new model request, which holds what the compaction's hooks gave.
 */
async function emitOverflowCompaction(argv: readonly string[], sessionId: string): Promise<void> {
  runPreCompactHooks(argv, sessionId, 'auto', null);
  await finishCompaction(argv, sessionId, 'auto');
  writeStdout({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 190_000, post_tokens: 9_000 }, session_id: sessionId });
  logRestoreContext(sessionId, 'continuation');
}

/** The real CLI's answer to a `/compact` turn: status, boundary with token counts, result. `instruction` is what followed `/compact` (the bot's summary guidance), recorded for the flows. */
async function runCompactionTurn(argv: readonly string[], sessionId: string, instruction: string): Promise<void> {
  writeStdout({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-model', apiKeySource: launchApiKeySource, tools: [], mcp_servers: [], claude_code_version: getReportedClaudeCodeVersion() });
  writeStdout({ type: 'system', subtype: 'status', status: 'compacting', session_id: sessionId });
  const compactionDelayPath = path.join(getStateDir(), fakeClaudeCompactionDelayFileName);
  if (fs.existsSync(compactionDelayPath)) await new Promise((resolve) => setTimeout(resolve, Number(fs.readFileSync(compactionDelayPath, 'utf8').trim())));
  runPreCompactHooks(argv, sessionId, 'manual', instruction === '' ? null : instruction);
  await finishCompaction(argv, sessionId, 'manual');
  writeStdout({ type: 'system', subtype: 'status', compact_result: 'success', session_id: sessionId });
  writeStdout({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 25_600, post_tokens: 2_800 }, session_id: sessionId });
  appendJsonLine(fakeClaudeLogFileNames.compactions, { sessionId, pid: process.pid, instruction });
  // The real CLI's compaction result: an all-zero `usage`, the summary call only under `modelUsage`.
  writeStdout({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: sessionId, usage: fakeCompactionResultUsage, modelUsage: fakeCompactionModelUsage, total_cost_usd: addConversationCost(fakeCompactionCostUsd) });
}

function readFakeModels(): FakeClaudeModels | null {
  const modelsPath = path.join(getStateDir(), fakeClaudeModelsFileName);
  if (!fs.existsSync(modelsPath)) return null;
  const models: FakeClaudeModels = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
  return models;
}

function buildInitializeAnswer(): object {
  const models = readFakeModels();
  if (models === null) return {};
  return {
    models: Object.entries(models.versions).map(([value, resolvedModel]) => ({ value, resolvedModel })),
    account: { apiProvider: models.apiProvider },
    claude_code_version: getReportedClaudeCodeVersion(),
  };
}

/** The model a turn reports on `system/init`: the version of the one the process was launched with (`--model`), else the fake's own. */
function getReportedModel(argv: readonly string[]): string {
  const model = getFlagValues(argv, '--model')[0];
  if (model === undefined) return 'fake-model';
  const models = readFakeModels();
  return models?.replaced[model] ?? models?.versions[model] ?? model;
}

/** A turn on a model the account does not have: the CLI's own words in the assistant's place, and nothing done. `false`: it has the model. */
async function endTurnOnRefusedModel(argv: readonly string[], sessionId: string): Promise<boolean> {
  const model = getFlagValues(argv, '--model')[0];
  const models = readFakeModels();
  if (model === undefined || models?.refused.includes(model) !== true) return false;
  await new Promise((resolve) => setTimeout(resolve, models.refusalDelayMs ?? 0));
  const text = `There's an issue with the selected model (${model}). It may not exist or you may not have access to it.`;
  writeStdout({ type: 'assistant', error: 'model_not_found', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] }, session_id: sessionId });
  writeStdout({ type: 'result', subtype: 'success', is_error: true, result: text, session_id: sessionId, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: addConversationCost(0) });
  return true;
}

/**
 * One turn on `content`. A turn that drained several queued prompts at once ({@link fakeClaudeMergeQueuedPromptsFileName}) is
 * echoed and recorded as the whole `content`, and answers the request of `answeredContent`, the newest prompt in it — the one
 * a real agent answers, since a newer request covers the older ones it replaces.
 */
/** `[fake:detached-worker <seconds>]` (see `fakeDetachedWorkerToken`). */
const detachedWorkerRe = /\[fake:detached-worker (\d+)\]/;

/**
 * Start the worker a `[fake:detached-worker <seconds>]` prompt names, as an orchestrating agent starts one (`setsid nohup`): a `sleep` in
 * a session of its own, its stdio closed, not waited for — the agent's process neither holds nor reports it.
 */
function startDetachedWorker(content: string): void {
  const token = detachedWorkerRe.exec(content);
  if (!token) return;
  const worker = spawn('sleep', [token[1]], { detached: true, stdio: 'ignore' });
  worker.unref();
  appendJsonLine(fakeClaudeLogFileNames.detachedWorkers, { pid: process.pid, workerPid: worker.pid ?? null, seconds: Number(token[1]) });
}

/** `[fake:claude-worker <seconds>]` (see `fakeClaudeWorkerToken`), once per worker. */
const claudeWorkerRe = /\[fake:claude-worker (\d+)\]/g;

/**
 * Start the detached `claude` workers a prompt names (`fakeClaudeWorkerToken`): each a `node` that only waits, run under the executable
 * name `claude` with `-p --session-id <uuid>` on its command line, in a session of its own, its stdio closed, the agent's environment
 * inherited (the conversation mark, `CLAUDE_CONFIG_DIR`) — what the bot's process view counts as one Claude worker.
 */
function startClaudeWorkers(content: string): void {
  for (const token of content.matchAll(claudeWorkerRe)) {
    const workerSessionId = randomUUID();
    const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, Number(process.argv[1]) * 1000)', token[1], '-p', '--session-id', workerSessionId], { argv0: 'claude', detached: true, stdio: 'ignore' });
    worker.unref();
    appendJsonLine(fakeClaudeLogFileNames.claudeWorkers, {
      pid: process.pid,
      workerPid: worker.pid ?? null,
      sessionId: workerSessionId,
      mark: process.env.CHARNESS_CONVERSATION_ID ?? null,
      configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
    });
  }
}

/** What a queue run's prompt opens with (S4c, `buildJiraQueuePrompt`). */
const queueRunHeaderStart = '[Task queue · request ';
/** A reply that asks for the slot, as the fake agent reads it. */
const queueTakeReplyRe = /^> .*\btake\b/im;
/** A reply that says it is not urgent. */
const queueWaitReplyRe = /^> .*\b(?:not urgent|wait)\b/im;
/** A reply with neither: the fake asks once more. */
export const fakeQueueAskAgainBody = 'Should I take the slot now, or wait in the queue?';

/**
 * A queue run (S4c): the offer — ONE `question` comment naming the issue it would pause (as the prompt names it); a reply — `take`
 * or `wait` through `task_queue_decide`, then a one-line `final` carrying the tool's answer; an unclear reply — a question once more.
 * Logged as a turn of its request, with the queue kind.
 */
async function runQueueTurn(argv: readonly string[], sessionId: string, content: string, requestId: string): Promise<void> {
  const issueKey = getPromptIssueKey(content) ?? 'unknown';
  const isOffer = content.includes('The bot\'s offer:');
  appendJsonLine(fakeClaudeLogFileNames.turns, { requestId, issueKey, isRequestPrompt: true, isPlainTextHidden: true, supersededRequestIds: [], turnCount: 1, pid: process.pid, queueKind: isOffer ? 'offer' : 'reply' });
  emitTurnActivity(sessionId, issueKey);
  const server = getBotMcpServer(argv);
  if (server === null) {
    endTurn(sessionId, 'No bot MCP.');
    return;
  }
  if (isOffer) {
    const victim = /by pausing ([A-Z]+-\d+)/.exec(content)?.[1] ?? 'nothing';
    await callAnswerRequest(server, sessionId, { requestId, kind: 'question', body: `${issueKey} waits for a slot. I can start it now by pausing ${victim}. Reply "take the slot" or "not urgent"; if nobody replies, it waits in the queue.` });
    endTurn(sessionId, 'Offer posted.');
    return;
  }
  const decision = queueTakeReplyRe.test(content) ? 'take' : queueWaitReplyRe.test(content) ? 'wait' : null;
  if (decision === null) {
    await callAnswerRequest(server, sessionId, { requestId, kind: 'question', body: fakeQueueAskAgainBody });
    endTurn(sessionId, 'Asked again.');
    return;
  }
  const decided = await callBotToolAsAgent(server, sessionId, 'task_queue_decide', { decision });
  appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey, tool: 'task_queue_decide', args: { decision }, outcome: decided });
  await callAnswerRequest(server, sessionId, { requestId, kind: 'final', body: `Queue: ${decided}` });
  endTurn(sessionId, 'Decided.');
}

/** The script file, checked: the light half of the fake must not load `zod`, so the schema is the session's. */
const scriptedAnswersSchema: z.ZodType<FakeClaudeScriptedAnswer[]> = z.array(z.strictObject({ prompt: z.string().min(1), answer: z.string() }));

/** The answer the state dir's script gives the prompt (`fakeClaudeScriptedAnswersFileName`); the bot's preambles stand before it. */
function findScriptedAnswer(content: string): string | undefined {
  const scriptPath = path.join(getStateDir(), fakeClaudeScriptedAnswersFileName);
  if (!fs.existsSync(scriptPath)) return undefined;
  const answers = scriptedAnswersSchema.parse(JSON.parse(fs.readFileSync(scriptPath, 'utf8')));
  return answers.find((entry) => content.trimEnd().endsWith(entry.prompt))?.answer;
}

async function runTurn(argv: readonly string[], sessionId: string, content: string, answeredContent: string = content): Promise<void> {
  recordTranscriptMessage(sessionId, content);
  writeTurnStart(argv, sessionId);
  writeStdout({ type: 'user', message: { role: 'user', content }, session_id: sessionId });
  const isModelRefused = await endTurnOnRefusedModel(argv, sessionId);
  if (isModelRefused) return;
  logRestoreContext(sessionId, 'turn');
  runSkillLoads(sessionId, content);
  startDetachedWorker(content);
  startClaudeWorkers(content);
  emitUsageWindows(sessionId);
  const apiErrorOncePath = path.join(getStateDir(), fakeClaudeApiErrorOnceFileName);
  if (fs.existsSync(apiErrorOncePath)) {
    const errorText = fs.readFileSync(apiErrorOncePath, 'utf8').trim();
    fs.rmSync(apiErrorOncePath, { force: true });
    appendJsonLine(fakeClaudeLogFileNames.turns, { requestId: null, issueKey: getPromptIssueKey(content) ?? 'unknown', isRequestPrompt: false, isPlainTextHidden: false, supersededRequestIds: [], turnCount: 1, pid: process.pid });
    const apiErrorDelayPath = path.join(getStateDir(), fakeClaudeApiErrorDelayFileName);
    if (fs.existsSync(apiErrorDelayPath)) await new Promise((resolve) => setTimeout(resolve, Number(fs.readFileSync(apiErrorDelayPath, 'utf8').trim())));
    writeStdout({ type: 'result', subtype: 'success', is_error: true, result: errorText, session_id: sessionId, usage: fakeTurnUsage, total_cost_usd: addConversationCost(0) });
    return;
  }
  const alwaysUsageLimitPath = path.join(getStateDir(), fakeClaudeAlwaysUsageLimitFileName);
  if (fs.existsSync(alwaysUsageLimitPath)) {
    appendJsonLine(fakeClaudeLogFileNames.turns, { requestId: null, issueKey: getPromptIssueKey(content) ?? 'unknown', isRequestPrompt: false, isPlainTextHidden: false, supersededRequestIds: [], turnCount: 1, pid: process.pid });
    endTurnOnUsageLimit(sessionId, fs.readFileSync(alwaysUsageLimitPath, 'utf8').trim());
    return;
  }
  const scripted = findScriptedAnswer(content);
  if (scripted !== undefined) {
    appendJsonLine(fakeClaudeLogFileNames.turns, { requestId: null, issueKey: getPromptIssueKey(content) ?? 'unknown', isRequestPrompt: false, isPlainTextHidden: false, supersededRequestIds: [], turnCount: 1, pid: process.pid });
    writeStdout({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: scripted } } });
    endTurn(sessionId, scripted);
    return;
  }
  const requestId = requestIdRe.exec(answeredContent)?.[0];
  if (requestId && content.includes(queueRunHeaderStart)) {
    await runQueueTurn(argv, sessionId, content, requestId);
    return;
  }
  const watchMode = modeRe.exec(content)?.[1];
  if (content.includes(fakeKeepWatchToken)) {
    // The wake of a watch whose orchestrator only keeps it: a turn with no tool call and no answer.
    const keepIssueKey = getPromptIssueKey(content) ?? 'unknown';
    appendJsonLine(fakeClaudeLogFileNames.turns, { requestId: requestId ?? null, issueKey: keepIssueKey, isRequestPrompt: false, isPlainTextHidden: false, supersededRequestIds: [], turnCount: 1, pid: process.pid });
    await emitTurnActivity(sessionId, keepIssueKey, content);
    endTurn(sessionId, 'The worker is still being watched.');
    return;
  }
  if (watchMode === 'arm-watch' || watchMode === 'arm-status-watch' || watchMode === 'arm-check' || watchMode === 'cancel-watch' || watchMode === 'rearm-watch' || watchMode === 'drop-watch') {
    const watchIssueKey = getPromptIssueKey(content) ?? 'unknown';
    appendJsonLine(fakeClaudeLogFileNames.turns, { requestId: requestId ?? null, issueKey: watchIssueKey, isRequestPrompt: false, isPlainTextHidden: false, supersededRequestIds: [], turnCount: 1, pid: process.pid });
    await emitTurnActivity(sessionId, watchIssueKey);
    const server = getBotMcpServer(argv);
    if (server) await runWatchMode(server, watchMode, watchIssueKey, content);
    // `drop-watch` ends the turn with no answer: a woken agent that drops its watch and says nothing. `rearm-watch` moves on to the next
    // worker: the request still waits, for the next watch.
    if (requestId && server && watchMode !== 'drop-watch') {
      await callAnswerRequest(server, sessionId, { requestId, kind: watchMode === 'rearm-watch' ? 'progress' : 'final', body: `Watch ${watchMode} done.` });
    }
    endTurn(sessionId, `Watch ${watchMode} done.`);
    return;
  }
  if (!requestId) {
    // A turn without a request (a topic whose view has requests off): logged, so a test can prove none was opened.
    appendJsonLine(fakeClaudeLogFileNames.turns, { requestId: null, issueKey: getPromptIssueKey(content) ?? 'unknown', isRequestPrompt: false, isPlainTextHidden: false, supersededRequestIds: [], turnCount: 1, pid: process.pid });
    const noRequestIssueKey = getPromptIssueKey(content) ?? 'unknown';
    // The reminder wording imports the scheduler's MCP server. Keep that off the initialize path too.
    const { checkIsMidTurnReminder } = await import('../midTurnReminder');
    const isReminder = checkIsMidTurnReminder(content);
    if (content.includes(fakeMidTurnHoldToken) || isReminder) {
      await runMidTurnTurn(argv, sessionId, content, isReminder);
      return;
    }
    const encodedSteps = turnStepsRe.exec(content)?.[1];
    if (encodedSteps !== undefined) {
      await runScriptedStepsTurn(argv, sessionId, noRequestIssueKey, encodedSteps);
      return;
    }
    await emitTurnActivity(sessionId, noRequestIssueKey, content);
    await runTodoTokens(getBotMcpServer(argv), content, noRequestIssueKey);
    await waitTurnWork(content);
    await runLateToolCall(argv, sessionId, content, noRequestIssueKey);
    // A turn without a request honours some modes only, by the token in ITS OWN text: `ask` (a question needs no request
    // to be put to the user), `usage-limit-once` (a limit needs none to stop the turn; the bot's later "continue"
    // nudge carries no token, so it is answered — the "once"), `overflow` (the CLI's own compaction needs none) and the
    // send tools' `send-file` / `send-messages`.
    const noRequestMode = modeRe.exec(content)?.[1];
    const noRequestAskVariant = noRequestMode === undefined ? undefined : fakeAskVariantByMode[noRequestMode as FakeClaudeMode];
    // A turn that asks arms its schedule right before its question (below).
    if (!noRequestAskVariant) await armScheduledPrompt(argv, content, noRequestIssueKey);
    if (noRequestMode === 'overflow') await emitOverflowCompaction(argv, sessionId);
    const noRequestServer = getBotMcpServer(argv);
    if (noRequestMode === 'send-file' && noRequestServer) await runSendFileMode(noRequestServer, noRequestIssueKey, content);
    if (noRequestMode === 'send-messages' && noRequestServer) await runSendMessagesMode(noRequestServer, sessionId, noRequestIssueKey, content);
    if (noRequestMode === 'usage-limit-once') {
      endTurnOnUsageLimit(sessionId, limitResetsRe.exec(content)?.[1] ?? 'in 1h');
      return;
    }
    if (noRequestAskVariant) {
      await armScheduledPrompt(argv, content, noRequestIssueKey);
      emitNarrationInThinking(content);
      const asked = await askUserQuestion(noRequestAskVariant, { isAskedAgain: noRequestMode === 'ask-again', questionVariant: getFakeQuestionVariant(content) });
      appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey: noRequestIssueKey, tool: fakeAskToolName, args: { question: fakeAskQuestion.question }, outcome: asked.outcome });
      if (asked.hasGoneOn) {
        endTurnAfterAskedQuestion(sessionId);
        return;
      }
    }
    const noRequestClosingText = content.includes(closingHoldToken) ? `Fake closing words for ${noRequestIssueKey}.` : undefined;
    if (noRequestClosingText !== undefined) await streamClosingText(noRequestClosingText);
    endTurn(sessionId, noRequestClosingText ?? 'Nothing to do.');
    if (noRequestMode === 'background-notify') {
      for (let index = 0; index < getNotifyingTaskCount(content); index += 1) startNotifyingBackgroundTask(argv, sessionId, noRequestIssueKey, { isSubagent: content.includes(fakeBackgroundSubagentToken) });
    }
    return;
  }
  const isRequestPrompt = answeredContent.includes(`[Request ${requestId}`);
  // The header's line for a requester who never sees the agent's plain text (a Telegram answers-only topic, a tracker).
  const isPlainTextHidden = answeredContent.includes(requesterDoesNotSeePlainTextPhrase);
  const supersededRequestIds = supersededRequestsLineRe.exec(answeredContent)?.[1].split(', ') ?? [];
  const previous = readRequestState(requestId);
  const issueKey = getPromptIssueKey(answeredContent) ?? 'unknown';
  const state: RequestTurnState = previous ?? { mode: getMode(answeredContent, issueKey), issueKey, turnCount: 0, firstTurnAt: Date.now() };
  state.turnCount += 1;
  writeRequestState(requestId, state);
  appendJsonLine(fakeClaudeLogFileNames.turns, { requestId, issueKey: state.issueKey, isRequestPrompt, isPlainTextHidden, supersededRequestIds, turnCount: state.turnCount, pid: process.pid });

  await emitTurnActivity(sessionId, state.issueKey, content);
  const isFirstTurn = state.turnCount === 1;
  if (state.mode === 'silent' || (state.mode === 'silent-once' && isFirstTurn)) {
    endTurn(sessionId, 'Thinking about it.');
    return;
  }
  if ((state.mode === 'hold-silent-once' || state.mode === 'hold-silent-then-progress') && isFirstTurn) {
    // Busy until the test releases it, then ended with no answer: the test reads the request while the turn runs.
    await waitForHoldRelease();
    endTurn(sessionId, 'Thinking about it.');
    return;
  }
  if (state.mode === 'usage-limit-once' && isFirstTurn) {
    endTurnOnUsageLimit(sessionId, limitResetsRe.exec(content)?.[1] ?? 'in 1h');
    return;
  }
  if (state.mode === 'hang-once' && isFirstTurn) {
    await new Promise<never>(() => {});
  }
  const isIssueFirstRequest = listKnownRequests(state.issueKey).length === 1;
  const isPauseAware = state.mode === 'pause-aware' || state.mode === 'pause-aware-background';
  if (isPauseAware && isFirstTurn && isIssueFirstRequest && await workUntilPauseNoticeOrMessage(argv, sessionId, state.issueKey)) {
    endTurn(sessionId, 'Reached a safe point; the work so far is kept.');
    if (state.mode === 'pause-aware-background') {
      writeStdout({ type: 'system', subtype: 'background_tasks_changed', session_id: sessionId, tasks: [{ task_id: backgroundTaskId, task_type: 'local_bash', description: 'sleep', status: 'running' }] });
    }
    return;
  }
  if (state.mode === 'pause-deaf' && isFirstTurn && isIssueFirstRequest) {
    await new Promise<void>((resolve) => { interruptWaiters.push(resolve); });
    appendJsonLine(fakeClaudeLogFileNames.controlRequests, { readAt: Date.now(), pid: process.pid, subtype: 'interrupted-turn' });
    return;
  }
  if ((state.mode === 'hold-once' || state.mode === 'hold-progress-once') && isFirstTurn && listKnownRequests(state.issueKey).length === 1) {
    await waitForHoldRelease();
  }
  if (state.mode === 'slow-once' && isFirstTurn) {
    await new Promise<void>((resolve) => setTimeout(resolve, slowTurnMs));
  }
  const server = getBotMcpServer(argv);
  // A turn that asks arms its schedule right before its question (below); any other turn arms it at its start.
  if (!fakeAskVariantByMode[state.mode]) await armScheduledPrompt(argv, content, state.issueKey);
  await runTodoTokens(server, content, state.issueKey);
  await waitTurnWork(content);
  await runLateToolCall(argv, sessionId, content, state.issueKey);
  const replyToCommentIds = state.mode === 'reply-to' ? (replyToIdsRe.exec(content)?.[1] ?? '').split(',').filter(Boolean) : [];
  const answerFiles = (answerFilesRe.exec(content)?.[1] ?? '').split(',').filter(Boolean);
  const replyToMessage = replyToMessageRe.exec(content)?.[1];
  const replyToArgs = replyToMessage === undefined ? {} : { reply_to: Number(replyToMessage) };
  const answer = async (answeredRequestId: string, kind: string, turnCount: number, body = `Fake ${kind} answer for ${state.issueKey} (${state.mode}, turn ${turnCount}).`): Promise<string> => {
    const outcome = server
      ? await callAnswerRequest(server, sessionId, {
        requestId: answeredRequestId,
        kind,
        body,
        ...(replyToCommentIds.length > 0 ? { replyToCommentIds } : {}),
        ...(answerFiles.length > 0 ? { files: answerFiles } : {}),
        ...(state.mode === 'answer' ? replyToArgs : {}),
      })
      : 'error: no bot MCP server in --mcp-config';
    appendJsonLine(fakeClaudeLogFileNames.answers, { requestId: answeredRequestId, issueKey: state.issueKey, kind, outcome });
    return body;
  };
  if (state.mode === 'progress-wait') {
    if (!isFirstTurn) {
      endTurn(sessionId, await answer(requestId, 'final', state.turnCount));
      return;
    }
    const body = await answer(requestId, 'progress', state.turnCount);
    startNotifyingBackgroundTask(argv, sessionId, state.issueKey);
    endTurn(sessionId, body);
    return;
  }
  if (state.mode === 'progress-armed' || state.mode === 'progress-then-armed') {
    const armingTurnCount = state.mode === 'progress-armed' ? 1 : 2;
    if (state.turnCount > armingTurnCount) {
      endTurn(sessionId, await answer(requestId, 'final', state.turnCount));
      return;
    }
    if (state.turnCount === armingTurnCount && server) await armWaitingJob(server, state.issueKey);
    endTurn(sessionId, await answer(requestId, 'progress', state.turnCount));
    return;
  }
  if (state.mode === 'progress-after-update') {
    if (isFirstTurn) {
      if (server) await armWaitingJob(server, state.issueKey);
      endTurn(sessionId, await answer(requestId, 'progress', state.turnCount, fakeProgressEditsBody(state.issueKey, 1)));
      return;
    }
    await answer(requestId, 'progress', state.turnCount, fakeProgressEditsBody(state.issueKey, 2));
    await answer(requestId, 'progress', state.turnCount, fakeProgressEditsBody(state.issueKey, 3));
    endTurn(sessionId, await answer(requestId, 'final', state.turnCount));
    return;
  }
  if (state.mode === 'progress-edits' && isFirstTurn) {
    await answer(requestId, 'progress', state.turnCount, fakeProgressEditsBody(state.issueKey, 1));
    await waitForHoldRelease();
    await answer(requestId, 'progress', state.turnCount, fakeProgressEditsBody(state.issueKey, 2));
    await waitForHoldRelease();
    await answer(requestId, 'progress', state.turnCount, fakeProgressEditsBody(state.issueKey, 3));
    endTurn(sessionId, await answer(requestId, 'final', state.turnCount));
    return;
  }
  if (state.mode === 'answer-after-queued') {
    if (supersededRequestIds.length > 0) {
      // The header's rule: the replaced requests were answered in the turn before — a pointer, not the result again.
      endTurn(sessionId, await answer(requestId, 'final', state.turnCount, `Answered above for ${state.issueKey} (covers ${supersededRequestIds.join(', ')}).`));
      return;
    }
    await answer(requestId, 'progress', state.turnCount);
    await waitForQueuedUserMessage();
    endTurn(sessionId, await answer(requestId, 'final', state.turnCount));
    return;
  }
  if (state.mode === 'finish-together') {
    const owedRequests = listKnownRequests(state.issueKey).filter((request) => request.requestId !== requestId && request.isAnswered !== true);
    if (owedRequests.length === 0) {
      if (server) await armWaitingJob(server, state.issueKey);
      endTurn(sessionId, await answer(requestId, 'progress', state.turnCount));
      return;
    }
    for (const { requestId: owedRequestId, ...owedState } of owedRequests) {
      // A replaced request is covered by this one: a real agent answers only the request in front of it.
      if (!supersededRequestIds.includes(owedRequestId)) await answer(owedRequestId, 'final', owedState.turnCount);
      writeRequestState(owedRequestId, { ...owedState, isAnswered: true });
    }
    writeRequestState(requestId, { ...state, isAnswered: true });
    endTurn(sessionId, await answer(requestId, 'final', state.turnCount));
    return;
  }
  const logToolCall = (tool: string, args: Record<string, string | boolean>, outcome: string): void => {
    appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey: state.issueKey, tool, args, outcome });
  };
  if (state.mode === 'compact' && server) {
    logToolCall(compactToolName, { reason: 'a person asked' }, await callBotTool(server, compactToolName, { reason: 'a person asked' }));
  }
  if (state.mode === 'overflow') await emitOverflowCompaction(argv, sessionId);
  if (state.mode === 'fetch-attachment' && server) {
    for (const attachmentId of (fetchIdsRe.exec(content)?.[1] ?? '').split(',').filter(Boolean)) {
      logToolCall(attachmentToolName, { attachmentId }, await callBotTool(server, attachmentToolName, { attachmentId }));
    }
  }
  if (state.mode === 'send-file' && server) await runSendFileMode(server, state.issueKey, content);
  if (state.mode === 'claude-profiles' && server) {
    const args: Record<string, string | boolean> = JSON.parse(profilesArgsRe.exec(content)?.[1] ?? '{}');
    logToolCall(claudeProfilesToolName, args, await callBotToolAsAgent(server, sessionId, claudeProfilesToolName, args));
  }
  if (state.mode === 'send-messages' && server) await runSendMessagesMode(server, sessionId, state.issueKey, content);
  const askVariant = fakeAskVariantByMode[state.mode];
  if (askVariant) {
    await armScheduledPrompt(argv, content, state.issueKey);
    emitNarrationInThinking(content);
    const asked = await askUserQuestion(askVariant, { isAskedAgain: state.mode === 'ask-again', questionVariant: getFakeQuestionVariant(content) });
    logToolCall(fakeAskToolName, { question: fakeAskQuestion.question }, asked.outcome);
    if (asked.hasGoneOn) {
      endTurnAfterAskedQuestion(sessionId);
      return;
    }
  }
  if (state.mode === 'run-tool') {
    const ran = spawnSync(probeToolName, [], { encoding: 'utf8' });
    logToolCall(probeToolName, {}, ran.error ? `error: ${ran.error.message}` : ran.stdout.trim());
  }
  // Only the issue's FIRST request arms the watch: a later request (a new hand-over of the same issue) just answers.
  const isArmingWatch = state.mode === 'watch-progress' && isFirstTurn && listKnownRequests(state.issueKey).length === 1;
  if (isArmingWatch && server) {
    const wakeToken = content.includes(fakeKeepWatchWakeMarker) ? fakeKeepWatchToken
      : content.includes(fakeRearmWatchWakeMarker) ? fakeRearmWatchToken
        : content.includes(fakeDropWatchWakeMarker) ? fakeDropWatchToken
          : fakeCancelWatchToken;
    const args = buildStatusWatchArguments(`${wakeToken} The worker S2 finished or stalled: read its result.`);
    appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey: state.issueKey, tool: 'schedule_create', args, outcome: await callBotTool(server, 'schedule_create', args) });
  }
  if (state.mode === 'one-shot-then-final' && isFirstTurn && server) {
    const oneShotPrompt = content.includes(fakeOneShotSilentMarker) ? `${fakeKeepWatchToken} Check the deploy; nothing to report.`
      : content.includes(fakeOneShotWatchMarker) ? `${fakeOneShotWatchIssueKey} [fake:watch-progress] ${fakeKeepWatchWakeMarker} The deploy broke: launch the fix and watch it.`
        : content.includes(fakeOneShotNextWatchMarker) ? `${fakeOneShotNextWatchIssueKey} [fake:watch-progress] ${fakeKeepWatchWakeMarker} The deploy broke again: launch the fix and watch it.`
          : '[fake:answer] Check the deploy and tell the requester.';
    const args = { name: 'check the deploy', onceAt: new Date(Date.now() + fakeOneShotDelaySeconds * 1000).toISOString(), prompt: oneShotPrompt };
    appendJsonLine(fakeClaudeLogFileNames.toolCalls, { issueKey: state.issueKey, tool: 'schedule_create', args, outcome: await callBotTool(server, 'schedule_create', args) });
  }
  const isProgressTurn = state.mode === 'progress' || (state.mode === 'hold-progress-once' && isFirstTurn) || (state.mode === 'hold-silent-then-progress' && state.turnCount === 2);
  const kind = isProgressTurn || isArmingWatch ? 'progress' : 'final';
  const closingText = await answer(requestId, kind, state.turnCount);
  if (content.includes(closingHoldToken)) await streamClosingText(closingText);
  endTurn(sessionId, closingText);
  if (state.mode === 'background') {
    // Reported AFTER the result, as the CLI does for a task the turn left running.
    writeStdout({ type: 'system', subtype: 'background_tasks_changed', session_id: sessionId, tasks: [{ task_id: backgroundTaskId, task_type: 'local_bash', description: 'sleep', status: 'running' }] });
  }
  if (state.mode === 'background-notify' && isFirstTurn) startNotifyingBackgroundTask(argv, sessionId, state.issueKey);
}

/**
 * The pid of an EARLIER process of this launch's conversation that is still running, else `null`: two CLIs on one
 * conversation id at once is what a launch that does not wait for the process it replaces produces. Each launch of a
 * conversation records its pid in the state dir for the next one to look up.
 */
function takeOverlappingProcessPid(sessionId: string | undefined): number | null {
  if (sessionId === undefined) return null;
  const pidPath = path.join(getStateDir(), `conversation-${sessionId}.pid`);
  const previousPid = fs.existsSync(pidPath) ? Number(fs.readFileSync(pidPath, 'utf8')) : null;
  fs.writeFileSync(pidPath, process.pid.toString());
  if (previousPid === null || previousPid === process.pid) return null;
  try {
    process.kill(previousPid, 0);
    return previousPid;
  } catch {
    return null;
  }
}

/** Whether a prompt's turn is queued or running: a prompt arriving meanwhile is held for the merged turn ({@link fakeClaudeMergeQueuedPromptsFileName}). */
let isPromptTurnRunning = false;
/** The prompts held behind the running prompt turn, in arrival order. */
let queuedPrompts: string[] = [];
/** The prompt turns in {@link turnChain} that have not started. */
let waitingPromptTurnCount = 0;

/** Whether a user message was read off stdin and waits for its turn. */
function checkIsUserMessageWaiting(): boolean {
  return waitingPromptTurnCount > 0 || queuedPrompts.length > 0;
}

/** Run the turn of `prompts` (their texts joined by a newline: the real CLI's drain of a queue), then the one the prompts held behind it make. */
function enqueuePromptTurn(argv: readonly string[], sessionId: string, prompts: readonly string[]): void {
  isPromptTurnRunning = true;
  waitingPromptTurnCount += 1;
  turnChain = turnChain
    .then(() => {
      waitingPromptTurnCount -= 1;
      return runTurn(argv, sessionId, prompts.join('\n'), prompts[prompts.length - 1]);
    })
    .catch((error: Error) => {
      process.stderr.write(`fake claude: turn failed: ${error.stack ?? error.message}\n`);
      endTurn(sessionId, 'The turn failed.');
    })
    .then(() => {
      isPromptTurnRunning = false;
      const drainedPrompts = queuedPrompts;
      queuedPrompts = [];
      if (drainedPrompts.length > 0) enqueuePromptTurn(argv, sessionId, drainedPrompts);
    });
}

/** How long this launch takes to start (`fakeClaudeSlowStartOnceFileName`); 0 without the file, which it removes. */
function takeSlowStartMs(): number {
  const slowStartPath = path.join(getStateDir(), fakeClaudeSlowStartOnceFileName);
  if (!fs.existsSync(slowStartPath)) return 0;
  const slowStartMs = Number(fs.readFileSync(slowStartPath, 'utf8'));
  fs.rmSync(slowStartPath, { force: true });
  return slowStartMs;
}

/** @description Run a session launch (stream-json on stdin) — the entry `fakeClaude.ts` hands it over; every other call never loads this module. */
export async function runFakeClaudeSession(argv: readonly string[]): Promise<void> {
  const overlapsPid = takeOverlappingProcessPid(getLaunchSessionId(argv));
  const apiKey = readLaunchApiKeySource(argv);
  launchApiKeySource = apiKey.source;
  // Taken before the record: a flow acts on it, and a launch it causes must not find the file.
  const slowStartMs = takeSlowStartMs();
  appendFakeClaudeLaunchRecord(argv, overlapsPid, apiKey);
  if (slowStartMs > 0) await new Promise((resolve) => setTimeout(resolve, slowStartMs));
  if (process.env[fakeClaudePlatformEnvName] === 'jira') {
    const missingFlags = requiredJiraSessionFlags.filter((flag) => !checkHasFlag(argv, flag));
    if (missingFlags.length > 0) {
      const reason = `missing ${missingFlags.map((flag) => flag.join(' ')).join(', ')}`;
      appendJsonLine(fakeClaudeLogFileNames.violations, { reason, argv });
      process.stderr.write(`fake claude: ${reason}\n`);
      process.exit(argvViolationExitCode);
    }
    // R32: an agent of a tracker conversation starts with the allowlist only — no instance variable, no secret.
    const foreignEnvNames = getForeignAgentEnvNames(Object.keys(process.env));
    if (foreignEnvNames.length > 0) {
      const reason = `environment carries ${foreignEnvNames.join(', ')}`;
      appendJsonLine(fakeClaudeLogFileNames.violations, { reason, argv });
      process.stderr.write(`fake claude: ${reason}\n`);
      process.exit(argvViolationExitCode);
    }
  }
  if (fs.existsSync(path.join(getStateDir(), fakeClaudeRefuseLaunchFileName))) {
    await waitBeforeRefusal();
    process.stderr.write('fake claude: refused to start\n');
    process.exit(1);
  }
  // Claude recreates a removed profile before looking for the conversation, without restoring its projects link.
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (configDir) {
    fs.mkdirSync(configDir, { recursive: true });
    fs.closeSync(fs.openSync(path.join(configDir, '.claude.json'), 'a'));
  }
  const sessionViolation = await getSessionViolation(argv);
  if (sessionViolation !== null) {
    appendJsonLine(fakeClaudeLogFileNames.violations, { reason: sessionViolation, argv });
    process.stderr.write(`${sessionViolation}\n`);
    process.exit(sessionViolationExitCode);
  }
  const sessionId = getLaunchSessionId(argv) ?? randomUUID();
  if (getFlagValues(argv, '--resume')[0] === sessionId) conversationCostUsd = readRestoredConversationCost(sessionId);
  exitOnStopSignal(sessionId);
  await waitBeforeLaunch();

  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let frame: StdinFrame;
    try {
      frame = JSON.parse(line);
    } catch {
      process.stderr.write(`fake claude: skipped a stdin line that is not JSON: ${line.slice(0, skippedLinePreviewChars)}\n`);
      return;
    }
    if (frame.type === 'control_request') {
      writeStdout({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: answerControlRequest(frame) } });
      if (frame.request?.subtype === 'interrupt') {
        const waiters = interruptWaiters;
        interruptWaiters = [];
        for (const resolve of waiters) resolve();
      }
      return;
    }
    if (frame.type === 'control_response') {
      const verdictBody = frame.response?.response;
      appendJsonLine(fakeClaudeLogFileNames.controlResponses, {
        readAt: Date.now(), pid: process.pid, requestId: frame.response?.request_id ?? null, behavior: verdictBody?.behavior ?? null,
        message: verdictBody?.message ?? null, answerCount: Object.keys(verdictBody?.updatedInput?.answers ?? {}).length,
      });
      const waiter = frame.response?.request_id ? controlResponseWaiters.get(frame.response.request_id) : undefined;
      if (waiter && frame.response?.request_id) {
        controlResponseWaiters.delete(frame.response.request_id);
        waiter({ behavior: verdictBody?.behavior ?? null, message: verdictBody?.message ?? null, answers: verdictBody?.updatedInput?.answers ?? {} });
      }
      return;
    }
    if (frame.type !== 'user' || typeof frame.message?.content !== 'string') return;
    const content = frame.message.content;
    // `/compact`, or `/compact <the bot's summary guidance>` (D3) — the real CLI parses either.
    if (content.trim() === compactCommandText || content.startsWith(`${compactCommandText} `)) {
      turnChain = turnChain.then(() => runCompactionTurn(argv, sessionId, content.trim().slice(compactCommandText.length).trim()));
      return;
    }
    const promptIssueKey = getPromptIssueKey(content) ?? 'unknown';
    appendJsonLine(fakeClaudeLogFileNames.prompts, { readAt: Date.now(), pid: process.pid, issueKey: promptIssueKey, requestId: requestIdRe.exec(content)?.[0] ?? null, text: content });
    if (fs.existsSync(path.join(getStateDir(), fakeClaudeCrashOnPromptFileName))) {
      // The message was read and neither echoed nor answered: the prompt never gets taken in.
      process.exit(1);
    }
    if (midTurnMessageWaiter !== null) {
      // A `[midturn-hold]` turn takes this message in mid-turn: it is no turn of its own.
      const takeMidTurnMessage = midTurnMessageWaiter;
      midTurnMessageWaiter = null;
      takeMidTurnMessage(content);
      return;
    }
    notifyUserMessageQueued();
    if (isPromptTurnRunning && fs.existsSync(path.join(getStateDir(), fakeClaudeMergeQueuedPromptsFileName))) {
      queuedPrompts.push(content);
      return;
    }
    enqueuePromptTurn(argv, sessionId, [content]);
  });
}
