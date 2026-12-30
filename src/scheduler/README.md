# `src/scheduler/` — schedules, reminders and the bot-owned MCP server

Two things live here: the schedule engine (store → recurrence → engine → delivery, with a run ledger) and the
MCP server the bot injects into every agent session (`mcpSurface.ts`). Caps, intervals and timeouts are named
constants in the code; this README keeps what the code cannot say.

## Two delivery kinds, one store

`ScheduleRecord.deliveryKind` is ABSENT for an agent-prompt job (`/schedule`, or the agent's own
`schedule_create`) and `'reminder'` for a bot-local `/reminders` job. Read the discriminator through
`checkIsReminderSchedule` — never re-derive it.

- **Agent-prompt job:** at fire time announce → `postToSession` (reuse an active session, waiting for idle rather than
  interrupting live work, or start one) with a `[Scheduled run]` marker. The announcement is ONE silent line («⏰ Scheduled:
  <name> · <schedule>», plus the catch-up note) with the prompt folded under it in an expandable quotation — the prompt is an
  agent instruction, not something to read by default. It is never pinned (`isPinSilent` of `schedule_create` is
  accepted from older callers and does nothing). The `<schedule>` is said by `scheduleText.ts` in the topic's language and never
  as a cron expression: a reminder's wording where one exists (daily, weekdays, weekly, monthly, once), else a fixed step
  («every 5 min»), else the NEXT RUN as a local date and time («next: 2026-06-07 18:00») — but «the last run» when the run that fires is the last one
  (`checkIsFinalRun`: the engine counts an N-times budget down only AFTER the delivery, so `remainingRuns` is still 1, and a time that
  never comes would be a false promise); an N-times budget is a localized suffix.
  The agent-facing English text (`describeSchedule`, `schedule_list`) is a different thing and still shows the expression.
- **Reminder:** announce → pin → `delivered`, and stops — the ONE scheduler message that is pinned, with a notification:
  the pin is how it pierces a muted topic. It never reaches an agent, which is exactly why it fires in an unbound topic
  and in General.
- **What reaches Telegram:** `ScheduleDeliveryDeps.announce(threadKey, text, { isSilent, foldedDetail })`. A `foldedDetail`
  is sent as Telegram HTML (`connectors/telegram/foldedMessage.ts`: headline and detail escaped, `<blockquote expandable>`,
  the detail cut to fit one message); without one the text is sent plain, as before.
- **Caps are counted PER KIND** (`maxSchedulesPerThread`, `maxRemindersPerThread`): storage is shared, counters
  are not. One shared counter starved the operator's reminders behind 30 agent jobs, and made the agent read
  "maximum of 30" beside a list of 5 and cancel everything it could see.
- **A run whose job is gone by its write** (`ScheduleDeliveryDeps.checkIsJobPresent`, `postToSession`'s `checkIsStillDue`): a run that
  waited for a busy turn re-reads its job before the first ensure, before the second (after the busy wait) and right before the write, and
  before each limit hold, so a dropped run is never held for a limit's resume; it is dropped — nothing written, nothing resumed, a failed
  run in the ledger — when the job was removed meanwhile (`/sleep` removes the job whose fire waits on the turn it
  interrupts; `schedule_cancel`).
- **Asked for by the person** (`ScheduleRecord.isUserRequested`, a Telegram topic's `schedule_create` argument of the same name — a tracker's
  tool has none, there is no `/sleep` there): the agent marks a job the
  person asked for (a reminder in chat, a run for later, `/schedule`); every job it creates carries the field (`false` when not passed), so
  a record without it was made before the mark existed. `schedule_list` says «asked for by the user»; `/sleep` keeps such a job
  (`utils/sleepPlan.ts` `checkIsKeptAgentJob`).
- Reminders are filtered out of the agent-facing `schedule_list`, and `schedule_cancel` of a reminder id
  answers the plain "no schedule with this id" — an agent must not see or delete what the operator created
  with buttons.
- Leaving a folder pauses the thread's AGENT-PROMPT jobs only (`getUnboundPausableSchedules`; a reminder needs
  neither folder nor agent); `/bind` resumes them from now, and an expired one-shot is dropped
  (`rebindResume.ts`). The pause (`unbindPause.ts`, wired by `bot.ts`) also deletes a parked check's status line: a paused
  job never runs again, so no run would ever take it away.
- `schedule_create` is agent-robust (`buildSpecFromCreateArgs`): a one-shot IGNORES a redundant `repeatCount`
  (the model sends `repeatCount:1` to mean "once"; rejecting it made it spiral into absurd counts), blank
  `cron` / `onceAt` count as absent, and a structural error echoes the whole 3-mode recipe. A single future run
  is ALWAYS `onceAt` — a cron has no year and would re-fire every year. Its answer, which a topic shows as a tool result,
  is one human line — what and WHEN — plus the id the agent cancels by (`Scheduled "<name>": <schedule>; next: <local date and
  time>` / `… : checks <schedule>; next: …`, then `id: <id>`): the next-run stamp is the instance-local time, so a schedule read in
  the wrong timezone shows at once; a cron nothing phrases shows only the stamp, a one-shot only its own time. The command and
  the status rhythm are in `schedule_list`, for the agent.

## A topic's fires and its requests (`delivery.ts` `topicRun`, `scheduledRunTarget.ts`)

In a topic whose view has requests a fire meets them by the model a Jira issue uses (`../requests/README.md` § Scheduled runs): it
never replaces a live request, it RIDES one, picked at forward time (`pickTopicRunTarget`). That is the request its job was armed
under (or the open one that replaced it), else the scheduler's own open request, unless the bot gave up on it. The prompt then starts
with a header naming it (`buildTopicScheduledRunHeader`: answer it only with a result the requester needs, or in this turn when it owes
one; in the answers-only view, that only answers are seen), and the turn is watched as that request's scheduled run (`forwardRun`).
With none to ride, the fire opens the scheduler's request (`forwardOwnRequestRun`, the request's own header, settled as its scheduled
run). A view without requests forwards the plain prompt. The topic still sees the announcement, the check alert and the status line.
A run held over a usage-limit wait keeps the header of its build, with the tracker's limitation below.

## A tracker conversation's fires (Jira; `delivery.ts` `trackerRun`, `scheduledRunTarget.ts`)

A Jira comment always notifies the requester and the issue's watchers — there is no silent one — so the scheduler posts NOTHING on
an issue: no announcement, no «back to normal» line, no status line, no check alert (the delivery reads
`describeConversation` once per fire; a topic is delivered as before). A fire only wakes the agent, resuming the issue's
sleeping session by id (a fresh one starts on the connector's own backend, not the job's adapter snapshot), and opens NO request
of its own: the only party on an issue is the requester whose hand-over request owes the answer and the hand-back, and a request of
the scheduler's would owe an answer nobody asked for.

- **The request it rides** (`pickTrackerRunTarget`, read at forward time — the post may wait behind a running turn): the one the
  job was armed under, or the open request that replaced it (`supersededRequestIds`); else the newest open request; else none.
- **The prompt** starts with a header (`buildTrackerScheduledRunHeader`): the job, the issue and its link, and either the request
  it rides («answer through `answer_request` only when you have a result the requester needs; nothing of this run is shown on the
  issue» — or, when the request still owes the requester an answer, «answer it in this turn») or «no request is open», naming the request the job was armed under as finished (an answer to it still becomes a
  comment and hands nothing back; cancel the job if it served only that request). Then the usual `[Scheduled run]` marker and prompt,
  or the `[Scheduled check "<name>" failed: <exit code, timeout or error>]` block (never the command).
- **The turn** the fire starts is watched as that request's turn, marked a scheduled run (`trackForwardedTurn`): its silent end is
  no silence while the request owes nobody an answer, and an ordinary silent turn when it does (`requests/README.md` § Wake-ups, rows 11 and 13). A fire never counts against the wake-up cap.
- **Known limitation: a run held over a usage-limit wait.** Its header is built when the fire is held (`holdForLimitResume`) and is
  replayed by the limit-resume path, not by `forwardRun`: after a long wait the header may name a request that has closed since, and the
  replayed turn is not tracked as that request's scheduled run, so a silent end is judged by the ordinary rules. Rare; rebuilding the
  header at replay time would need the hold to carry a builder, which is not worth it for this case.
- **Paused for a folder.** A fire that finds no usable folder pauses the job (`unbound`) with a log line; the next request of the
  issue whose bind step finds the folder usable resumes it (`resumeSchedulesPausedForUnbound`, the unit `/bind` uses in a topic:
  next run from now, a passed one-shot dropped), again with a log line.

## Restart and time

- Timers re-arm from `state.json` at boot; a run missed while the bot was down fires ONE catch-up annotated
  with the missed time. During an armed usage-limit wait a due run is HELD and rides the resume
  (`holdForLimitResume` in `postToSession.ts`).
- A run due while OpenCode is not ready (`../openCodeHold.ts`) is kept as the run, not as its text: it is posted like a fire once OpenCode is
  (`postKeptScheduledRun`), without a second announcement, unless its job was removed meanwhile.
- **The boot never waits for a catch-up's delivery.** `rearmAll()` arms every job and hands each missed one to the
  same tracked chain a due timer uses (so the no-overlap guard and the error containment apply), then resolves. A
  delivery waits for its agent to go idle (up to `waitIdleTimeoutMs`), and an agent mid-turn may be waiting for the
  operator's answer to its pinned question — which cannot arrive before the bot polls, and polling starts AFTER the
  boot's session phase. Awaiting the delivery there froze every topic for as long as the stuck deliveries took, at
  every restart. `rearmAll()` and the boot step return `void` (nothing to wait for; the type alone would not stop an edit that
  awaits a promise there, so `schedulerMcpBoot.test.ts` pins that a replay that never settles does not hold the boot phase). The catch-ups of ONE
  topic (one `threadKey`) run one after another, as the replay always did — every missed run of a boot is due at the same
  instant, and two prompts must not reach one agent together; those of different topics run side by side, so a stuck one
  holds up only its own topic and never the arming of the jobs stored after it. A catch-up that waits for its turn is
  dropped if the job was re-armed meanwhile (a rebind): its own timer owns the next run. `nextRunAt`
  is still booked only when a delivery ends, so a restart during a delivery replays that catch-up again.
- **A due job whose topic this instance does not serve now is HELD** (`checkIsHeld`; `devOnlyTopic` / `ignoredTopics`): no delivery, no
  ledger record, no run spent, `nextRunAt` unchanged; the engine looks again every `unservedTopicRecheckMs` and fires it once, as a
  late run, when the topic is served — through the topic's catch-up queue, so the jobs held there run one after another. A run that
  FAILS while its topic is closed on it (it waited for its account's turn) is held again instead of being booked.
- **A timezone change must NOT go through `engine.rearmAll()`** — that is the BOOT replay: it arms from each
  job's stored `nextRunAt` and reads a now-past one as a MISSED run, so it would announce, pin and deliver a
  bogus catch-up into every topic. `timezoneRecompute.ts` recomputes `nextRunAt` from now first (reusing
  `getRebindResumeAction`), persists, and only then arms; paused jobs are recomputed too but stay disarmed. A job that owes a run
  (`checkIsRunOwed`: held, waiting for its turn among the topic's late runs, or in delivery) is left as it is — recomputed, a
  one-shot would be removed and its prompt never reach the agent; the next run is booked in the new zone when the owed one ends.
  A boot that corrects the clock its `TZ` gave (`checkIsLaunchClockCorrected`) keeps the day and hour of the run still to come of a job
  that runs at most once a day, on the new clock, before it arms it (`moveFutureRunsToCurrentClock`): an hour already past is a missed run the
  boot replay makes up once, a run missed in the downtime stays for that replay. A job that runs more often takes its next run from now.
  No `timezone` option is passed to croner on purpose: with `process.env.TZ` applied its default already is
  the operator's zone, and a per-job zone would be a second source of truth.

## The bot MCP server (`mcpSurface.ts`, `injection.ts`, `mcpBoot.ts`)

- Stateless streamable HTTP on loopback. The port is OS-ephemeral but PERSISTED in `state.json`
  (`schedulerMcpPort`) and reused so injected URLs stay valid across restarts; `SCHEDULER_MCP_PORT` pins it
  and wins. A port in use at a start is retried (`schedulerMcpBindRetryCount` × `schedulerMcpBindRetryDelayMs`,
  together the longest stop of the bot, `longestShutdownMs`: the previous process may still be exiting) before the ONE fallback to an
  ephemeral port. The fallback is logged as an error because a Claude session launched earlier keeps the
  address of its launch and loses the bot's tools until it is restarted (the heal reconnects to that same
  address, it cannot move a session). If the bind fails the bot still boots with injection inert — sessions
  spawned meanwhile lack the agent-facing tools, and a Claude one keeps lacking them (the heal never adds an
  absent server).
- **Every tool's input is a `StrictToolInput`** (`strictToolInput.ts`): `registerTool` takes only a strict zod object, so a
  tool built on a raw shape does not compile. The SDK wraps a raw shape in a STRIPPING object — a misnamed key
  (`filePath` for `path`) vanished before the handler ran and the call still answered "delivered". An unknown key is now
  a tool error naming it, hinting at the nearest allowed key and listing the allowed ones; an object nested in an array
  item is built with `createStrictToolInput` too, and a union around it takes `getUnionRefusalMessage` as its
  `error` so zod's bare "Invalid input" carries that message, or names the key whose value is wrong (the SDK shows the agent only
  the union's own message). Arguments of more than `maxToolInputElements` elements are refused unchecked, an array sent as
  a JSON string too (`coerceJsonArrayArg` counts it; to the SDK it is one element). The SDK refuses a call's input before any
  code of the bot's runs, so a refusal for an unknown key is reported from inside the request: the request handler runs a
  `tools/call` under `runWithRefusalLogging` (an `AsyncLocalStorage` carrying the tool name and `deps.logDiagnostic`),
  and the strict object's error callback leaves ONE bounded line (`[scheduler-mcp] <tool> refused a call: unknown
  key(s) [...]`) in `agent-diag.log`. A client that fails every call because of a key of its own is then visible. The digest hashes only the shape's keys, so closing the
  objects did not move it. `schedulerMcpStrictInput.test.ts` walks every tool a session gets over the real server.
- **What `send_messages_to_user` delivered IS the agent's reply** (TGC-69, `sentReplyRule.ts`, the one home of the wording): never
  repeated in plain text, anything more through the tool again; the LAST message may carry `end_turn: true`, and only a full
  delivery puts the confirmation line in the result that the Claude launch hook ends the turn on (`hooks/claudeSendEndTurnHook.ts`,
  `src/adapters/README.md` § Launch hooks); a turn that goes on after its last send ends with exactly `Answered via MCP.`, which the
  bot never posts (`utils/answeredPhraseFilter.ts`, `src/connectors/telegram/README.md` § Output transport). The tool
  description carries the rule in full, the Telegram instructions and the mid-turn reminder in short. The Telegram instructions sit
  near Claude Code's 4,096-character cut, so the rule's room came from tighter wording of other bullets and the dropped footer line.
- **A send names what it posted and can reply to it**: `send_messages_to_user` and a Telegram `answer_request` add the ids
  of the messages that landed under the result's own text (`utils/sentIdsSummary.ts`; every kind of result, the unknown one in both
  its halves, before the `end_turn` line) and take `reply_to`. The id line ends with what to do with the id in a later reminder
  (`Reminding the user of it later → reply_to: 101.`): an agent woken by a scheduled run reads the old result, and Claude Haiku, given only
  the argument's description, reminded without the link. A call that was itself linked as a reply gets no such hint, so the next
  reminder opens the question, not the last reminder; neither does one of more than ten messages, whose line names only the first and
  the last id. The send service links only an id the bot recorded for this topic's
  agent (`StateStore.agentMessageIds`, the latest 200, `utils/agentMessageIds.ts`; a sent message and a question are on
  record) and finds a lost link by comparing the reply id of Telegram's answer, never by its error text: a forum topic puts its root
  message in the reply field of every plain post.
- Bearer tokens are HMAC-signed and scoped `thread:` (Claude, one conversation) or `dir:` (OpenCode, every
  thread bound to the folder). `getSchedulerScopePlatform` reads the scope's platform: a Telegram AND a Jira session get
  `schedule_*` (`checkIsSchedulingPlatform`), only a Telegram one `send_file_to_user`, `send_messages_to_user` and `close_question` (a Jira one has its
  own `send_file_to_user`); any other platform (the `test` one, a key no codec reads) sees just
  `answer_request` + `compact_conversation`, and `buildMcpServerInstructions` names no Telegram tool. The wording and shape of
  the three `schedule_*` tools are per platform (`scheduleToolWording.ts`): Telegram's is the original and byte-identical to what
  it was (a moved word moves the tool digest and reconnects every adopted process), a Jira issue's has no `threadKey` (its
  token names the conversation) and no `isPinSilent`, speaks of «this issue's conversation», says the bot posts NOTHING on the
  issue and that after arming a watch the agent answers `progress` and ENDS its turn; the status arguments stay accepted (one
  recipe for both) and say no line is posted there. `schedule_create` records the request the agent is WORKING ON on the
  job (`ScheduleRecord.requestId`, the `getArmingRequestId` port → the engine's `getArmingRequestIdOf` → `pickRequestToArmUnder`: the request
  whose watch a forward of its own started — the scheduler's request too, when its fire started the turn — else one a conversation-wide
  «continue» or restart wake only carried along, else the newest open one: a hand-over before a newer mention, the scheduler's request
  passed over for any other; `requests/README.md`) in every conversation that has one — so a newer mention request of another person
  never takes a hand-over's job, a job armed while the agent handles an alarm goes to the request that alarm rides, and a Telegram agent
  re-arming in the turn of its watch's fire keeps the job under the operator's request (the fire rides it). A Jira
  session also gets `jira_get_attachment` — only when the Jira connector is loaded, through the
  `fetchJiraAttachment` port it supplies (the connector stays lazily loaded); the issue is the session's own
  conversation, taken from its token, never from an argument. The tool changes the Jira digest, so an adopted
  process reconnects at idle (L4).
- `todo_update` / `todo_read` (the shared todo registry, `../todos/`) are offered to a Telegram AND a Jira session
  when the `todos` port is wired, never to a session no codec reads; the instructions name an optional tool only
  where it is offered (`OptionalBotTools`). The conversation comes from the token (`resolveTargetThreadKey`).
- The server serves BEFORE sessions re-attach, so a tool that reads session state awaits
  `deps.whenSessionsRestored()`. Boot order is `runSessionBootPhase`: bot MCP first, then reattach and
  restores (the task pauses' repair the last, awaited), then the read of the adopted sessions, `onSessionsRestored`
  and the active-session heals with no wait between them, then the schedule re-arm. A session
  re-attached while injection was still inert would be born without the server.
- **`GET /mcp` answers 405.** This server never initiates a message; answering the SDK's way parked a
  standalone SSE stream that carried nothing and died with every hot reload, and a client that then spent its
  ~15 s reconnect budget latched the whole server `failed`, stranding the bot's tools in a session built to
  survive the restart.
- **A call is answered with one JSON body, never an SSE stream** (`enableJsonResponse`). A stream's headers went out a moment
  after the call arrived; a restart that then cut the connection reached the client as a broken stream, not as the call's
  failure, so the call waited out the client's timeout and held the agent's turn (measured then: 60 s in the SDK client and in
  OpenCode, about 2 min in Claude Code 2.1.331). Cut before its JSON body, the call fails at once on the client; both CLIs then
  tell the model the error and do not send the call again.
- **A send answers before the client gives up on the call** (`mcpClientTimeout.ts`, `../utils/sendTimeLimit.ts`). A client that gave up
  reads «timed out» and cancels: no item is named, the rest is dropped, and the agent sends everything again. So the injected
  entry raises the client's wait to 290 s and repeats it in the `x-charness-mcp-call-timeout-ms` header; a call without the header comes from
  an agent launched before it, which waits 60 s. The send tools and a Telegram `answer_request` stop sending 25 s before the wait ends
  (what has not left is taken back), give what is in flight up to 20 s to settle, then answer with every item named, and with
  the start of the first unsent part of a long text: the bot split it, so the agent knows no part numbers. One clock runs per
  call. Never raise the timeout past OpenCode's own cut (~300 s). Measured with a loopback server on Claude Code 2.1.357 and
  OpenCode 1.18.30: with no timeout in the entry both give up at 60 s; with 290 s both take an answer that comes after 280 s;
  with 900 s Claude Code takes one after 330 s, OpenCode cuts the call at 299 s. The header says what the bot asked for, not
  what the CLI obeys: Claude Code before 2.1.142 capped calls to a remote server at 60 s whatever `MCP_TOOL_TIMEOUT` said (its
  changelog; that the entry's `timeout` was capped too is an inference), so such a CLI may still time out on a long send.
- **A shutdown drains the running calls** (`stop({ drainMs })`, the shutdown's `stopBotMcp` step, `schedulerMcpShutdownDrainMs`):
  no new connection is taken, idle ones close, a connection closes as soon as its running call ends, and a call that still
  comes in is refused with a 503 before any tool runs (a call started by a stopping bot would be cut after it may have posted)
  — over a kept-alive connection, or over one a client opened just before the stop and had not sent its request on yet: Node
  counts that connection busy, so no close reaches it and the refusal is its only guard. The calls already running get up to 5 s to finish — an answer being posted and pinned returns
  its result instead of an error for what the requester already sees — and only then are the rest cut. It runs beside the
  output flush, before `bot.stop()` and the state flush.
- **Heals** at boot: OpenCode `reconcileSchedulerMcpForActiveSessions` (re-registers a `charness` that is
  missing or not `connected` — OpenCode does not reconnect a remote MCP dropped in the restart gap); json-stream
  `healSchedulerMcpForActiveSessions` → `healMcpServer` (`mcp_status` / `mcp_reconnect` over the control
  channel, only for a `failed` entry).
- **An operator's own server named `charness`** (in their `opencode.json`): a runtime `POST /mcp` of the name replaces it, and a
  recreated instance (`POST /instance/dispose`) drops that registration and brings the operator's back — healthy, so `connected`,
  and the status map cannot tell it from the bot's. The folder's `GET /config` can (runtime registrations never show up in it): read
  once per folder and server generation (`readIsBotMcpNameInConfig`, dropped on a server restart and an instance recreate), and
  where it defines the bot's name the reconcile registers the bot's own whatever the status says, with one warning per folder — once
  per server generation: the registration gate (`registeredSchedulerMcpDirs`, empty in a fresh process and dropped by a server restart
  and an instance recreate) shows that this generation already has the bot's own, and a second POST would replace the live connection
  under an agent's running call. Why registering anyway: the alternative leaves every agent of the folder without `answer_request`
  and the other bot tools, silently, while the cost is the operator's same-named server in that instance, which the warning explains
  and renaming restores. A config that cannot be read arms a bounded retry of its own kind (`configRead`: the connected server stays
  unknown, not assumed the bot's), whose log lines say the READ is what is pending — the bot's tools are then most likely in place, so
  they never say "not registered". The retry count is forgotten only when a registration landed, or when the config of a connected
  one was read.
- MCP cancellation is a separate HTTP notification while every transport is fresh, so the server correlates by
  verified token + a bounded client id (injected per registration) + the typed request id, and keeps a
  short-lived cancellation-before-registration tombstone set.
- Connect-time `instructions` and tool descriptions are cached by the client at connect: an already running
  agent sees edits only after it reconnects.
- **Watching a detached worker.** `workerWatchCheckCommand` is the one recipe for a check on a worker an agent
  launched: it fails when the worker's PID is gone OR nothing in its run dir changed for 45 min OR the watch was armed 2 h 30 min
  ago (a `kill -0` alone never fires on a hung worker; the third test is the age of `<run-dir>/watch-armed`, a file the agent `touch`es
  right before it arms the watch — a resume's reused run dir too — and again when it looked and found the worker fine: the SAME check
  then passes at its next run and watches on; `find -mmin`, since a macOS `ps` may lack `etimes`. A run dir without the file fails at the
  first run with a code of its own, 4 — never as a signal that silently does not exist, and never as the «2 h 30 min» sentence: exit 4 is
  not a worker end, so the topic gets the ordinary «Check fired» with the recipe's line folded under it), a normal finish fires it too, so the topic gets ONE silent sentence
  («Worker "builder S2" finished (2 h 5 min).» for exit 1, «… has been silent for 45 min. Checking whether it hung.»
  for exit 2, «… has been running 2 h 30 min without a report. Checking on it.» for exit 3 — `getWorkerWatchEnd` reads the recipe's own
  exit codes back, for a check with a `statusWorkerRunDir`), never the command and never
  a pin; a worker watch that passes again says «Worker "builder S2" is working again.», any other check «… is back to normal».
  Any other check says «🔔 Check "<name>" fired — waking the agent.» with the failure and the output tail folded under it;
  only the FIRST failure after a pass says so and wakes the agent (`deliverCheck`: `isCheckFailing` is stored before the wake, so a
  restart never repeats it). A wake whose post failed at its forward — a startup window dropped it, its write failed, or no session was
  left to take it — clears the flag again, so the next failing run says so and wakes the agent once more; a wake that could not start a
  session keeps it (`requests/README.md`, «Every forward's success value»);
  the command and the full output go to the AGENT's prompt only. The folded message (`connectors/telegram/foldedMessage.ts`)
  carries its plain-text twin: if Telegram refuses the markup, `replyToThread` resends THOSE words (`plainFallbackText`), never
  the tags shown literally — every `parse_mode: 'HTML'` caller of `replyToThread` passes its twin (the rendered agent chunks, the
  sub-agent frame, the runners' pairing messages too — a secret's twin is withheld from the output trace like the message itself,
  `markOutboundTextsSecret`), and so does every HTML EDIT (`editThreadMessage`: the first chunk of an agent's output, the status,
  thinking and sub-agent frames — the thinking coalescer carries the source text of its pending frame for that). Alert pins an earlier version made
  (`ScheduleRecord.alertPinMessageIds`, never written now) are unpinned at the job's next run (`releaseLegacyAlertPins`) and
  forgotten — but only the ones that are released: the `unpinMessages` port (`connectors/telegram/unpinMessages.ts`) answers
  with the ids Telegram did not answer for (the network failed, a rate limit, a 5xx), and those stay on the job to be tried again. An
  answer that is final (message gone, never pinned, no right to unpin) counts as released — and so does an error that is neither the
  network's nor a Bot API answer (a bug of ours: `checkIsNetworkError`), which would otherwise repeat at every run for ever. A removal for good —
  `schedule_cancel`, `/sleep`, the end of a quiet watch — goes through the ONE `removeScheduleCompletely` (`scheduleRemoval.ts`): the record (flushed),
  the timer, whatever alert pins are left and the status line; `schedule_cancel` says how many pins could not be unpinned. The `schedule_create` description carries the full recipe; the Telegram instructions point at the
  `charness-orchestration` skill (`agent-plugin/`, which carries it verbatim — `agentPluginSkills.test.ts` holds them equal)
  and at that description; the tracker instructions only at the skill. With the scope's «Bot skills» switch off
  (`utils/botSkills.ts`) the pointer at the skill is dropped — a Telegram bullet keeps the recipe, a tracker bullet goes
  with it. A `dir:` scope — the OpenCode registration of a folder, made once per folder and server run — counts the folder's
  OpenCode topics alone (a Claude topic bound to the same folder has its own `thread:` scope) and keeps the pointer while any
  of them has the skills on; a folder with no OpenCode topic follows the instance value. The tool digest takes the switch too (`getToolDigest(platform, isBotSkillsEnabled)`).
- **Worker watch** (`workerWatch.ts`). The ONE reading of «this check watches a detached worker», shared by every surface that says a
  topic is at work (the name mark and its ⚙️ count, the pinned banner, `/status`, `/list`, the project board), by the limit notes'
  «this agent orchestrates» signal and by `/sleep`: `checkIsWorkerWatch` — a check with a `statusWorkerRunDir`, OR whose command
  tests a process with a literal `kill -0 <pid>` (every recipe since 2026-10-24; a generic watchdog has neither);
  `checkIsWorkerWatchRunning` — not paused, a next run, not failing; `getRunningWorkerWatches` — the count is the distinct pids of
  the running watches (a watch with none counts one) plus the watches with their arming time. A watch that FAILS has ended: the
  worker exited, went silent or ran too long unreported.
  - **Run directory inferred.** `schedule_create` given a recipe-shaped `checkCommand` (`kill -0 <pid>` and a folder handed to
    `find`) and NO status source fills `statusWorkerRunDir` from the first `find` folder (quoted or bare; never one the
    shell would expand — `$`, a backtick, a glob `*` / `?` / `[`, a leading `~`: the bot reads it as written) and `statusEveryMinutes: 15`, and its answer says so — an agent following an older copy of the recipe still gets the status line and the worker
    wording. Records made before are not migrated (`kill -0` alone already counts them as worker watches).
  - **Quiet watch** (`isWakeQuiet`, set by `/sleep` — `utils/sleepPlan.ts`). A running watch whose worker `/sleep` could not prove to be
    an agent's (no `claude` / `opencode` command line, no pid to read) keeps running with its status line and ⏳, but its FIRST failure
    wakes nobody: the record is removed first (a restart never repeats the line), then the topic gets the usual sentence ending «The
    agent sleeps and is not woken for it.» (`deliverCheck`). The flag is dropped from every watch of the topic once a prompt reaches its
    agent again (`StateStore.endSleep`, at `forwardPromptToAgent`), and when the conversation is released (`/quit`, `/new`, leaving the folder —
    `clearAgentSessionIds`): from then on the watch wakes it as before. A worker `/sleep`
    CAN prove is an agent's is stopped (SIGTERM to its process group — `scheduler/workerStop.ts`) and its watch removed.
- **The status line of a passing check** (`checkStatus.ts`, `workerActivity.ts`, `updateCheckStatus` in `delivery.ts`). A
  check with a status source — `statusWorkerRunDir` (a worker's run directory) XOR `statusCommand` — makes the BOT post one
  short silent line into the topic («⏳ builder S2 · works 30 min · now: Bash: Run the unit tests») every
  `statusEveryMinutes` (5–240, default 15; the worker-watch recipe passes 15 and ticks every 5 min, so the line comes every
  third tick: a line is due an interval LESS A SLACK after the last one — `createdAt` before the first — because a tick
  lands a few seconds after the minute). It never touches `postToSession`: no agent wake, no tokens, so it keeps coming
  while the agent is idle, compacting or stopped.
  - **Source.** «now» is the worker's last text or tool call (whichever came last), read from the newest top-level
    `events*.jsonl` of the run directory (`events-2.jsonl` of a resume beats `events.jsonl`; mtime decides) — the last
    1 MiB of it, Claude `stream-json` and OpenCode `--format json` both; or the first output line of an exit-0
    `statusCommand`. Nothing readable → the line is still posted, without its «now». A relative run directory is read from
    the bound folder, like a check's cwd.
  - **One line at a time.** A new line is POSTED silently and recorded (`statusMessageId`, `lastStatusAt`, flushed), then
    the previous one is deleted (an edit in place would not bump the topic); a failed post changes nothing and the next
    run tries again; a failure of the whole status path is logged and never fails the check.
  - **Gate.** `checkIsCheckStatusShown`: a Telegram conversation whose view shows the stream (`stream`, `streamAnswers`).
    The answers-only view and a tracker conversation (Jira) get nothing — a line present when the topic turns
    answers-only is deleted at the next run, and the lines resume when it turns back.
  - **Stop.** The first failure (the worker finished or hung — the alert and the agent wake take over), the job's final run,
    a removal for good (`removeScheduleCompletely`: `schedule_cancel`, `/sleep`) and the topic leaving its folder (`/unbind`:
    `pauseSchedulesOnUnbind` parks the job BEFORE any run, so the pause itself deletes the line) delete the last line; a run that finds
    the topic unbound without an `/unbind` does too. The runs and the pause go through the one `clearCheckStatusLine`.
