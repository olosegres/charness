# `src/connectors/telegram/commands/` — Telegram command modules

Slash commands and their buttons that were decomposed out of `bot.ts`, one file per feature. A file exports
`create<Feature>(ports)`; `bot.ts` builds ONE ports bag (`BotCore` in `botCore.ts`: the telegraf instance, the
neutral `command` registrar, the topic send helpers, a state getter) and calls the factory and its `register…()`
functions where the handlers used to be registered. A module never imports `bot.ts` (guarded by
`__tests__/compositionRootImports.test.ts`).

- **Registration order is part of the contract.** Commands go through the neutral router, so only their names
  matter; telegraf runs the FIRST matching `action` / `on`, so a `register…Callbacks()` call keeps the position
  of its old registrations, and a module's patterns must stay disjoint from the ones registered after it.
- **A picker's keyboard is edited through the port `editThreadKeyboard`** (the paced send queue; a no-change edit is no
  failure, any other is logged under the module's tag), never through a module's own `try`/`catch` around
  `editMessageReplyMarkup`; `null` removes the keyboard.
- **`state` is assigned at boot, after registration:** read it through `getState()` when a handler RUNS, never
  copy it out of the ports.
- **State `bot.ts` also touches is passed in** (a map or set it owns); state private to a feature lives in its
  factory.
- A port-free helper is a plain export of its file (its test imports it without booting `bot.ts`).
- **A button's error or notice reaches the user whole.** A toast holds 200 characters, so an error/notice text goes through
  `callbackToast.ts`: `answerCallbackWithWholeText(ctx, text, postWhole)` (a text that fits IS the toast, a longer one is cut
  for the toast — between its lines, or one long line with an ellipsis on a grapheme boundary, so a family or flag emoji is never
  split — and posted in full as a message)
  or, built once per module from its `replyToThread` port, `createWholeTextAnswerer(replyToThread)` → `(ctx, key, text)`.
  Never `.slice(0, n)` a text into `answerCbQuery`, and no module keeps its own copy of the cut (`cb.model_error`,
  `cb.effort_error`, the display-mode errors, `/limits`, `/accounts`, `/stt` all use the helper). A text the thread already
  carries in full (the answer to an open question, `qs_…`: its message is edited to the question as asked plus "✅ Answer: <answer>"
  in place of the buttons) uses `answerCallbackWithFittedText` — the toast only, cut when long, no second copy; when that edit
  failed and the toast was cut, the label is posted whole, once. Telegram refuses a
  toast over 200 characters, so a bare `answerCbQuery(text)` of a user-visible label is a bug.
- **A late toast never changes what a handler does.** A handler that works first (a default-account change re-spawns every
  live topic, ~30 s; a model or effort pick re-spawns the session, and a re-spawn waits up to 5 s for the old process) answers
  after Telegram stopped waiting for the query, and the Bot API refuses it as «query is too old». RULE, for every tap handler
  that answers AFTER awaited work (a switch, a re-spawn, a write) and still has something to do after the answer (a re-render,
  an edit, a message): answer through `answerCallbackQuerySafely` (a refused late toast is only logged) — or
  `answerCallbackWithWholeText` / `createWholeTextAnswerer`, which post the text as a message when its toast was lost — never a
  bare `ctx.answerCbQuery`. So the re-render that follows always runs and the confirmation is never dropped. `/limits`,
  `/accounts`, the model pages and `/limits_autoswitch` (the limit notice's «🔁 Switch to …» included) use it for every toast
  (the access-denied answer, which nothing follows, is the one exception); `/model` and `/effort` use it for the answer after
  the pick. A handler that answers FIRST (compaction, the backend-switch question) needs nothing; so does a fast state write
  with nothing after it. The outcome text rides the toast on purpose: a query takes ONE answer, so answering early (before the
  work) would drop the outcome for every pick to spare the rare slow one.
- **A per-MESSAGE snapshot is keyed by chat + message id** (`buildMessageSnapshotKey` in `callbackMessage.ts`): a Telegram message id is unique only within one chat, so a map keyed by the bare id could answer a tap from another chat.

## `displayModes.ts`

`/thinking`, `/tool_results`, `/subagent`, `/verbosity`, `/timestamps` and the buttons `think_` `toolres_` `subag_`
`verb_` `view_` `verbsame` `tssame`. Nothing here reaches the agent but the time line `/timestamps` adds to prompts.
A pick goes through `state.pickTopicSetting`: in a topic it is the topic's choice, in General the value of every
topic without one (`../../../topicChoices.ts`); `verbsame`, `tssame` and `/timestamps same` drop the choice. A
button tap persists the value, answers the callback and re-renders the picker's text and keyboard so the ✓ and the
source follow. A view with requests off (`stream`) closes the open request of the topic — from General, of every
topic without a view of its own. `/status` renders the view through `formatTopicView`.

## `topicAccess.ts`

`/access` — who may talk to the agent in a topic (`../../../topicTalkers.ts`; General's own list is group-wide) — and its one `tlk_*`
pattern. Admins only: the command carries no `isTalkerAllowed` flag and every tap asks `authoriseContext` (a talker's tap is refused
earlier, by `bot.ts`'s button middleware, with its own toast). Pure half: `utils/topicAccessScreenPlan.ts` (screens, the typed
forms, the add decision and its refusals, the button codec — a list button bakes the list's REVISION, an add / confirm button the id
of its message's snapshot). The module owns the per-MESSAGE snapshots (the add screen's writers, a typed add waiting for «Add»),
keyed by chat + message id and bounded. The people who wrote and were ignored and the @usernames seen come from `bot.ts` through
`topicTalkerMemory.ts` (memory only). **The warning that a talker can make the agent run any command in the folder comes BEFORE a
grant takes effect:** on the add screen, and in the confirmation every typed add goes through — a grant is decided AGAIN at the
moment of «Add» (the person may have become an admin or been added since). A grant, a revoke and an invitation are flushed by the
store before the call returns.

## `sleep.ts`

`/sleep` and its one `slp_*` pattern (`slp_<drawing>_go` / `slp_<drawing>_no`). Admins only (no `isTalkerAllowed`; every tap asks
`authoriseContext`). Pure half: `utils/sleepPlan.ts` — which schedules go and which stay (`/reminders`, a job the person asked
for — `ScheduleRecord.isUserRequested` — and, of the jobs made before that mark, a one-shot more than a day ahead), which workers are stopped (a `claude` / `opencode` process
a watch of the topic names, started before the watch: never a recycled pid) and which keep a quiet watch, the entry (`getSleepEntry`:
refuse, already asleep, ask, or sleep at once), the texts, the codec and the agent's wake note. No choices on the screen (the owner,
2026-12-08): it asks only when a turn or workers run, with «💤 Sleep» / «Cancel»; the module keeps ONE confirmation per topic, per
MESSAGE (chat + message id) and by drawing, so an older or another drawing's button answers «Out of date» and is consumed. A tap reads the
topic again (`readSleepTopic`) before it sleeps. The command and a tap take ONE routing (`routeReading`): a turn or a worker to stop that the
operator was not asked about — running at the tap (`checkIsSleepQuestionCurrent`), or a turn found by `putTopicToSleep` right before its
window (`turnStarted`, read again and routed against the same question — `getSleepEntry` for the command, `checkIsSleepQuestionCurrent` for a
tap) — is never interrupted or stopped: the question comes (again in place on a tap). The sleep itself is `bot.ts` `putTopicToSleep`: it holds every prompt that comes meanwhile
in the startup window for ALL of it (the stop opens and replays no window of its own: `isPromptWindowHeld`) and replays them, with the
whole note, once it is over; inside (`runTopicSleep`) the armed retry and the open requests
go, the schedules are swept, a running turn is interrupted, the json-stream compaction runs when due (`compactBeforeSleep` of
`compaction.ts`), the process stops through `suspendThreadSession(key, { isForced: true })` (OpenCode: `stopSessionAndWait`, ids kept),
the schedules are swept again, and the note is kept in `state.json` (`sleepNotes`) until `forwardPromptToAgent` carries it.

## `reminders.ts`

`/reminders` and its seven buttons (add, hub, close, list page, card, delete, the wizard's own). A reminder is
bot-LOCAL: nothing reaches an agent, so it works in any topic, General and unbound ones included. The in-flight
wizards are memory and live in `bot.ts` (`reminderWizards`, passed in) because dropping a topic's wizard is also
the send-error path's job once the topic is gone. `bot.ts` reaches into the flow from the text and voice
handlers through `claimReminderTextCapture` (the single-use claim of step 4's wait — two concurrent messages
must make ONE reminder) and `finishReminderWizard` / `expireReminderWizard`, and from any command but a bare read-only-lane one
(`checkIsReadOnlyLaneCommand`: `/limits`, `/status`, `/whoami`, `/help`, which may overtake the topic's queue and so end no input step)
through `cancelReminderWizard`. The scheduler engine arrives through a getter: it is built after the handlers register.

## `claudeMode.ts`

`/claude_mode` and its `ccmode_*` buttons: a topic's mode, General's mode for all topics, «As in General». The live switch
stays in `bot.ts` (the `applyClaudeBackendSwitch` port). `getStartBackend` is the one rule for which mode a start or a wake
takes — the topic's choice, else General's, a conversation too old for per-turn keeping its own — and `bot.ts` asks it only
for a conversation that is not running. The picker names and ticks that mode; while a live session still runs another one it says so
(`topicSetting.valueNextStart`, as `/model` does), and a tap on the running one keeps it as the topic's own.

**The way back to General** is one button on every screen that names a value: `buildSameAsGeneralButton` (`utils/sameAsGeneralButton.ts`) leaves a value
a phone would cut off the button and returns it as a line for the message (`appendGeneralValueLine`).

## `modelProviders.ts`

`/model` (the provider → models picker), `/effort`, `/connect`, `/disconnect` and the sixteen buttons behind them. The
module registers in THREE places: `registerProviderCommands` (where `/connect` and `/disconnect` sat),
`registerModelCommands` (`/model`, `/effort`) and `registerModelCallbacks`; the neighbouring `/claude_mode`
(`claudeMode.ts`) registers between the first two. On an OpenCode topic the provider level opens with a "Recently used"
row (`mdlrecent`) — a flat list of the `provider/model` ids picked before, instance-wide, most recent first,
persisted in `state.json` (`recentModels`, written by the single `applyModelSelection` choke point) and filtered
against the live catalog at render time (`utils/modelRecentPlan.ts`); the row is absent when nothing is left.
Its buttons carry the position AND an identity hash of the entry (`mdlr_<i>_<hash>`), so a keyboard left in the
history applies the model printed on it or is refused, never a reordered neighbour. The per-thread picker state (`awaitingModelSelection`,
`threadModelLists`, the pending-connect and snapshot maps, the other input-mode sets) is owned by `bot.ts`,
which clears it on teardown and reads it in the text handler, and is passed in. A bare digit is read as a model
pick only while `awaitingModelSelection` holds the thread, and every numbered pick — typed or tapped — disarms
it. A pasted provider key is deleted from the topic as a secret only when it can be a real key; an implausible
one stays visible and the connect stays armed. The OAuth buttons reach the sign-in driver
(`../../../agentLogin/`) through the `startOpenCodeOAuthLogin` port.

**A change that breaks off.** A live json-stream Claude starts again for another model or effort, and `setModel` / `setEffort` / `clearEffort`
throw when it does not come up. Every way to pick (typed, a number, a button, «As in General», General's own agent) answers that with
`reportBrokenOffChange`: what was not changed, why, and that the next message starts the agent again. A tap gets it as the toast and in the
topic. The pick is not kept: the model choice is written only after the change, and the adapter puts the old effort back.
`applyModelSelection` itself still throws: a pick on `/limits` and `/accounts` is answered by `switchTopicByOperator`.

**`/effort` runs in the topic's queue** (`runInTransition`), after the wake, and so does its «As in General», with no wake: a start under
way has read the topic's own level already. A move to another OpenCode account or to the other program that comes while the level is
looked up waits, and starts the conversation with it. A move to another Claude account takes no turn there, as the adapter makes it: the
queue waits for its re-spawn first. A `/model` pick must not run there: it may move the topic itself (`moveOpenCodeAccount`), which takes
that queue. The bot's moves know of it by `runModelPick`.

**The sign-in method menu** (`showConnectMethodPicker(key, provider, profile?)`) serves every OpenCode account: `/connect <provider>`
and the store rows (no `profile`), and a named login (`profile`). Its methods come from the default server's `/provider/auth` (the same
plugins serve every login); OpenAI's three and OpenCode's one-field API key get the bot's own words and a line each
(`utils/openCodeAuthLogin.ts` `buildConnectMethodButtonLabel` / `getConnectMethodHint`), any other method its catalog label; a provider
with ONE method skips the menu. The menu is kept per MESSAGE (`connectMethodLists`, bounded), so an older menu signs in its own
account, never a newer menu's. `/esc` retires them (`takeConnectMenuMessages`): the buttons go and a late tap is told the menu is out of
date. When `/esc` had a sign-in to cancel, only the menus already tapped go; one that still waits for a pick stays. A named login's API key (`pendingProviderConnects` carries its `profile`) goes into that login's own
`auth.json` (`writeOpenCodeProfileApiKey`, `0600`, atomic) and its server reloads — never into OpenCode's store; a login removed since
the key was asked gets nothing.

An account that runs Claude Code (`claude-agent`, where the adapter has `connectClaudeAccount`: OpenCode 2) has no such menu: `claudeAgentPicker.ts`, below.

**The Claude screens** (`utils/claudeModelScreenPlan.ts`, pure; a topic on Claude and General share them, OpenCode keeps
the provider list). Scenarios: a person sees which version each short name stands for and picks one; picks an exact version that stays; types a name.

| Button | Callback | What it does |
|---|---|---|
| `Opus · now 5.6` | `mdl_…` in a topic, `mdall_<name>` in General | the short name |
| «Other version…», `Opus 5.5` | `mdlvers`, `mdlv_<id>` | the list of exact versions; the id itself is in the button, as the list moves on |
| «Type a name» | `mdltype` | the typed step (`typedStep.ts`, below), read by `utils/readTypedModel.ts` |
| «Back», «Cancel» | `mdlmain` | the first screen, also after a restart |

The ✓ is on the PICK, never on what runs: `opus` and Opus 5.6 are different picks that run the same model today. With a value of General in force the last
button has it. The screen is drawn from what `getClaudeModelsView` holds and never waits for a process. What the versions are read from: `utils/claudeModelVersions.ts`.
A refused or replaced pick (`src/claudeModels.ts`), a topic's own and General's alike: a model an account was refused is passed over there for a day, for the
one picked before it, and only a topic's pick that never answered on any account is taken back for good. The way back is one of the topic's moves
(`utils/topicMoves.ts`): a person's pick goes before it, a command that ends the conversation ends it, and nothing is sent into a wait for a limit's reset or for an account. `/limits`, `/limits_autoswitch` and `/workers` stay with the short names
and add one line, `model.versionsNow`; on `/limits` an exact version the topic holds is listed too, so its ✓ has a place.

**A typed Claude model name** is always taken and kept, in a topic and in General: a gateway names its models itself, and Claude Code adds aliases (one with a
space is refused: a sentence, not a name). For one
`checkIsClaudeModelName` (`utils/claudeModelPlan.ts`) does not know, the answer gets one more line (`model.unknownClaude`). The exception is General with an
OpenCode account connected (`checkHasOpenCodeAccount`): `provider/model` there points to `/limits`, a Bedrock ARN excepted. The model page compares what the
next start takes with the name the running agent was started with (`AgentAdapter.getLaunchedModel`): the id it reports does not contain `default` or `best`.

The model level of the picker is drawn by the SHARED model page (`modelPage.ts`, below): `buildModelPageRender` hands it the
`/model` callbacks (`mdlp_` arrows, `mdl_` picks, `mdlback`) and keeps the numbered list and the header for itself.

**OpenCode and General** (`../../../openCodeForAllTopics.ts`). A person's pick on an OpenCode topic is its OpenCode choice (the `keepOpenCodeChoice` port:
account and model together); a topic that only inherited General's named login records it first (`adoptInheritedOpenCode`), so a model-only pick keeps it.
The source line and «As in General (…)» (`mdsameoc` → `followGeneralOpenCode`) open the provider level and the model pages of a topic; General's `/model`
names OpenCode's model for all topics when an OpenCode account is connected (`hasOpenCodeAccount`). `/disconnect` of a store login drops the choices of it
(`forgetOpenCodeStoreLogin`).
A pick by hand (`runPersonPick`: `/model`, `/limits`, `/accounts`, a limit notice's button, a move that waited for the turn's end) holds the owed move back until it is
made, and one that was taken ends it; `/effort` holds it back and leaves it owed. A `/model` message remembers the login and the list it was drawn from (`drawnPickers`,
`numberedListLogins`): a tap or a number typed after the topic moved picks that model on that login (`moveOpenCodeAccount`), and one no longer offered there is refused.
General's pick is stored together with the topics it has still to reach (`openCodeOwed`), and each moves ahead of its next message. The end of its conversation (`/quit`,
`/new`, leaving the folder) takes it off that list. A topic stays owed until
the move is made or refused (one whose running model cannot be read yet waits too, even in a limit wait): a message, an album or a scheduled prompt that comes meanwhile waits behind it, one whose agent works again moves after
that turn, and a second pick made during the move is the one it ends on. Every move onto a login — this one, a pick by hand, the one at a usage limit — first
checks a model list no older than two seconds (`moveModelList`, `checkIsOpenCodeTargetOffered` in `bot.ts`): the remembered one outlives a lost sign-in.
Only a topic whose login is being removed goes by the remembered list: it has nothing to stay on. A topic refused by that check is kept in `openCodeRefused`; a sign-in through
the bot (the `onOpenCodeAccountSignedIn` port here and in `agentLogin/`) makes every refused topic owed again, and a refusal
asked for before that sign-in does not count. The refused mark outlives the conversation: that sign-in, General's next pick, a choice
or «As in General» in the topic and the removal of General's account take it off.

`/effort` has two faces (`utils/effortPickerPlan.ts` builds the text and rows, the module renders them). **In General** it
is the INSTANCE default effort: the picker says it is the default of every topic without an effort of its own, offers the
Claude levels with ✓ on the current one, and a tap (or `/effort <level>`) writes `defaultEffort` into `settings.json`
(`instanceSettings.ts`, path from the `getInstanceSettingsPath` port) — no adapter involved — then confirms that it applies
from each topic's next session start or wake-up (running sessions are not restarted); a write that fails is said
with the file's path and the errno code, on the button and in the topic, with no confirmation. **In a topic** it shows the
level its RUNNING session uses (`getEffortState().running`; with no live session, the level the next start takes), the next
start's level before it when that differs («medium — as in General (from the next start; still xhigh now)», the ✓ on `medium` — a
General change never reaches a running session) and the source of the next start's level (`getOwnEffort` ≠ null → «set for this topic», else «as in General»), a
button per level the backend offers (OpenCode: the model's variants; every level shown, the ✓ and the button's value
included, is the nearest variant when the model lacks it — `getEffortAmongLevels`) and, when the
adapter has `clearEffort`, «As in General (<value>)» (`effortsame`, disjoint from the `effort_<level>` pattern). A pick the
adapter stored but could not apply yet (no agent running → a notice) is a pick all the same: the tap or the typed `/effort <level>`
refreshes the banner and re-renders the picker, and the notice reaches the user whole — as the toast when it fits
(200 characters), else cut for the toast and posted in full as a message (`answerCallbackWithWholeText` in `callbackToast.ts`). A refusal changes nothing
and touches neither. Both screens re-render in
place, text and keyboard, after a tap. `/status`, the ready notice and the pinned banner show `getThreadEffortView`
(the running session's level, else the next start's; the banner and `/status` add the next start's level when it differs); other topics' banners are refreshed by their own lifecycle events, not by a
General change (a burst of edits would queue ahead of agent output).

## `compaction.ts`

The `/compact_on_idle` menu description and the General and bound-topic help lines share one translation per locale.
Telegram selects its menu by client language, so `bot.ts` registers complete language menus after the default one.

`/compact`, `/compact_on_idle` (its buttons `coi_on` / `coi_off`, `coi_gr_<tokens>` — a preset of
`compactGrowthPresetTokens` — for the growth threshold (`+100k` always on its own row so the ✓ fits), whose other values are typed (`parseCompactGrowthTokens`; per topic, General's value the default,
30 000 until set; the one write path is `applyCompactGrowth`), `coi_min_<minutes>` (json-stream idle lifecycle and OpenCode; `0` = no timer),
`coi_cap_<tokens>` (both json-stream modes; General's `0` removes the cap, a topic's `1000000` overrides it), and General-only
`coi_st_on` / `coi_st_off` (the skills-given-twice line). General writes `settings.json`; a topic writes `state.json` and `coi_same`
clears all six overrides, including hidden ones. Timer changes recheck the saved clock immediately; a General cap change staggers due timers;
plus `coi_sum_on` / `coi_sum_off` for the
`/compact_summary` switch and `coi_sr_on` / `coi_sr_off` for the `/compact_self_review` switch on the same picker), `/compact_summary` (`csum_on` / `csum_off`; OFF by default; read
when a compaction finishes, so it needs no live session — and `/compact_on_idle`, whose threshold and toggles are read when the idle mark fires, needs none either: only a plain shell is refused), `/compact_self_review` (`csr_on` / `csr_off`; ON by default;
read the same way; the one write path is `applyCompactSelfReview`), `noteSkillsGivenTwice` (the adapters' `skillsGivenTwice`: always logged, one silent
line in a topic only while `compaction.skillsGivenTwiceAlert` is on, never pinned, nothing for a tracker issue), the compact-on-idle
watchdog, the USER-IDLE mark (`armUserIdleTimer` / `onUserIdleTimerFired` over `getUserIdleCompactionDecision`: a live, warm,
idle conversation is compacted `compaction.idleMinutes` after a PERSON's last message — `notePersonClock`, stamped by the bot's person routes, never
by agent output, a scheduled run or a worker's wake; armed at a person's message, a session start or re-adopt (staggered when due), each turn end and
a change of the setting; a process under a stale launch window is compacted and then stopped through `suspendThreadSession`; a sleeping one is never
woken for it), the full-summary post (`postCompactionSummary`) and the deferred compaction the
`compact_conversation` MCP tool arms. In General a switch is the instance-wide default, in a regular topic that
topic's override. Both automatic stops go through `suspendAtIdle`: only a Telegram json-stream conversation still asleep after the stop
gets a silent explanation (`getUncompactedSleepReason`). The tracking entry remembers a failed attempt, whether a hold was announced,
and the last explanation's message id for best-effort replacement after the next successful send. A held mark is saved before sending;
only a definite refusal for that same session and mark clears its announcement flag. An unknown delivery may have landed.
General edits recheck only conversations inheriting the changed setting, so a timer edit cannot cancel another topic's cap stagger.
Execution always goes through
`runThreadCompaction`: only it marks the topic as compacting, so the summary a compaction produces is never
counted as a turn (a manual compaction used to push the idle stamp back and be compacted again one window
later). The start line (`compact.started`) goes out as the compaction starts, never ahead of a refusal: the agent's text lands first (`landStreamedOutput`),
the backend is asked whether it can compact now (`AgentAdapter.getCompactionRefusal`; an account that needs signing in is told by the sign-in notice alone), and nothing is waited for between that and the compaction,
not even the line's own send. One compaction per topic, from the landing on: a second `/compact` gets one line (`compact.still_running`), and only the
one that runs drops the mark; the agent's armed one is dropped silently, its wish is being met. One that fails after the person's own `/esc` or `/c`
(`noteCompactionStoppedByPerson`) reads as stopped (`compact.stopped`), not as failed; a backend that knows which it was
(`tellsStoppedCompaction`, OpenCode 2) says so itself. A conversation that ENDS while its compaction runs (`clearThreadCompaction`, which every end of a conversation
reaches: a stop, a process that died, a hand-over to another topic) gets no result line and no compaction stamp,
whatever the backend answers: the topic may hold another conversation by then. EVERY compaction summary OPENS with the open work of the WHOLE session (`compactionOpenWorkGuidance`: what was worked on at any
point, not only in the latest topic, what of it is unfinished, what the user deferred — carried over from an earlier summary too; no markers,
the bot reads nothing out of it, and the sentence itself says it goes ahead of any template section, e.g. the OpenCode fork's `## Goals`),
lists there the questions still waiting for the user with their message ids (`compactionWaitingQuestionsGuidance`: a later reminder replies to one) and
ends with a numbered «what to do next» checklist — item 1 «load these skills» with their exact names
(left out when none was loaded), then the next steps the summary already records, none invented. ONE text asks for both
(`compactionResumeGuidance` in `opencodePlugin/compactionGuidance.ts`: `compactionGapsGuidance` + the waiting-questions sentence + the open-work sentence + the skills sentences + `compactionChecklistGuidance`; with `/compact_self_review` OFF
`compactionResumeGuidanceWithoutGaps`, all but the first, picked by `getCompactionResumeGuidance`) and every path carries one of those two:
`getCompactionInstruction` here (manual `/compact`, the agent's `compact_conversation`, the idle compaction), the Claude
`PreCompact` hook and the OpenCode plugin (the CLI's / server's own overflow compactions). Only the idle compaction also asks for the
closing section (`compact.closingSectionInstruction`, wrapped in the `<<<WHERE_WE_STOPPED>>>` markers), whose LAST part, right before the
end marker, is that checklist; elsewhere the checklist ends the summary. The section text is the same English in all 12 locales but for
the reply language (`i18n.test.ts` pins that).
`compactionGapsGuidance` asks for one more section, wrapped in its own `<<<INSTRUCTION_GAPS>>>` markers (one `NO_INSTRUCTION_GAPS` line
when empty) — the agent's SELF-REVIEW (`/compact_self_review`; the user-facing name, the markers stay internal): its mistakes in the session, repeated ones above all, that a change of its standing instructions could prevent, each
with the proposed change and where it goes — a PROPOSAL, the agent never edits instructions itself, and it is written in the conversation's
language (the hook and the plugin are shared by all topics, so no locale is baked in). The older resume text (skills + checklist,
`compactionSkillsAndChecklistGuidance`) stays a contiguous substring of the new one — the self-review, waiting-questions and open-work sentences go AHEAD of it — because a
process started before a deploy keeps its `PreCompact` hook, which skips a compaction by finding exactly that (its CLI's own overflow compactions get its
old text, without the newer sections, until it stops at its idle mark); the current hook's own marker is that same shared part, so it also leaves alone a bot-issued instruction
WITHOUT the section. **`/compact_self_review` OFF** removes the request from the instruction the bot sends (`runThreadCompaction` reads
`checkIsCompactSelfReviewEnabled` once and uses it for both the instruction and the posting gate) and from the two prompts the agent's own process builds: the
hook and the plugin run INSIDE the agent, long after the bot started it, so they cannot be handed the setting — the bot keeps ONE EMPTY FILE per agent session
whose topic has the section OFF (`utils/compactSelfReviewFlags.ts`: Claude's in `DATA_DIR/compact-self-review-off/<claudeSessionId>`, OpenCode's in
`charness-compact-self-review-off/<opencodeSessionId>` beside OpenCode's plugin folder, found by the plugin from its own `import.meta.url`), and the hook (stdin
`session_id`) and the plugin (`input.sessionID`) look for it right before they add the request; no file means ON. A sub-agent (Task) session of OpenCode has an id of its
own that no flag names: the plugin asks the server for its `parentID` (`client.session.get`, bounded to 8 levels, no request while the flag folder is empty) and looks at the
parent's flag, so a topic's sub-agents follow it. `state.json` stays the one source:
`syncThreadCompactSelfReviewFlags` (a setting change in a topic; `persistSessionStart` for a new or resumed session id) and `syncAllCompactSelfReviewFlags` (the
General default; every boot) copy the resolved value into the files, only for the sessions of this instance's threads — the current ids AND the parked ones
(`StateStore.getAgentSessionIds`). `syncAllCompactSelfReviewFlags` also prunes the Claude folder (this instance's alone) of every flag no OFF topic owns (an id a topic left
with `/new` / `/quit`, a topic that is gone); the shared OpenCode folder is never pruned, an id this instance knows is the only thing it touches there. The `compactSelfReviewFlagDirs` port names the
two folders (the tests give temp ones — a test must never reach the real `DATA_DIR` or OpenCode config). The bot posts that section on its own, EVEN WITH `/compact_summary` OFF
(`checkShouldPostInstructionGaps` is the one rule, also false when the setting is OFF; `extractCompactionInstructionGaps` lifts it out by its marker lines): from `runThreadCompaction`
for the bot's own compactions on EVERY backend (the `/compact` seam, `compact_conversation`, the idle compaction — notice → section; OpenCode's stream is dropped in hide mode, so the section is read after the compaction through `getLatestCompactionSummary`, in order),
from `postOwnCompactionInstructionGaps` when json-stream reports the CLI's OWN overflow compaction (`contextCompacted`; nobody posts that
summary, so also with the setting ON), and, for the SERVER's own compaction on a backend that streams its summary (OpenCode), from the tails
`handleAgentOutput` hands to `routeStreamedCompactionSummaryTail` (`utils/streamedCompactionSummary.ts`: a per-topic tracker keyed on the summary
message id, `OutboundHints.compactionSummaryMessageId`; a summary the bot issued is marked `isBotIssuedCompaction` by the adapter and left to the seam;
the adapter also keeps a tail to ONE message at the edge of a summary — the agent's words before it and its answer after it in the same turn are never
tagged as the summary, so a hidden summary cannot swallow them — and the tracker keeps the newline a shown tail leaves behind for the next text).
Each of these ends in the one poster `postCompactionInstructionGaps`, which posts only the items the topic was not shown yet and nothing when there are none:
the agent carries unanswered proposals over from summary to summary, so the same list comes back at every compaction. `utils/selfReviewPost.ts` splits the section
into items and compares them by their words (a carried-over item gets shortened, extended and renumbered: 55 % shared words make a repeat, and a
posted item hides only the ONE item of the section most like it, so two alike items listed side by side stay two); the topic's posted items are kept as fingerprints, at most
200, in `state.json` (`postedSelfReviewItems`), written once the message is out. A section inside a SHOWN summary is not compared and not remembered.
A summary that is SHOWN has its scaffolding taken out and the section put under `compact.selfReviewHeader` — `formatCompactionSummaryForTopic`
for the one the bot reads, the stream display (a fragment that could still be a marker is held back) for the one OpenCode streams — both over
the one line parser in `compactOnIdle.ts`. Not covered: the deprecated tmux Claude backend (frozen; its TUI runs the compaction and the bot has
no completion to read a summary after).
`bot.ts` calls the returned hooks from the prompt path (`noteThreadActivity`),
the output path (`markThreadTurnProducedOutput`) and the session lifecycle (`rearmThreadIdleTimer`,
`clearThreadCompaction`), and reads `threadsCompacting` (the typing loop, the request probe). The factory must be built BEFORE the module-scope objects that name
its hooks (`routedCommandTriggerDeps`): a destructured `const` is not hoisted like the function it replaced.
**An open question has no part in any of it.** The agent went on right after it asked, so the idle mark compacts and stops such a conversation
like any other and says nothing of the question: it stays in the topic as it is, and its answer wakes the conversation (§ `openQuestions.ts`).

## `openQuestions.ts`

**Scenarios.** The agent asks something: the question stands in the topic with its option buttons and its pin (one notification), and the agent
goes on at once with whatever does not depend on the answer. Seconds or hours later the owner taps an option, or replies to the question with text or
voice: «✅ Answer: …» comes under it, the pin goes, and the agent gets the answer as a new message; a sleeping conversation is woken by it. Right below
the question a bare «1», or an option's own words, is enough. Any other message goes to the agent with a note that names the open questions; when it was
the answer, the agent closes the question itself («✅ Answered in your message»). An open
question looks the same from its first second to its end, and it survives a restart of the bot, a compaction and the idle stop. One nobody answers is
withdrawn after 24 hours, or what `/question_wait` says (§ `questionWithdrawal.ts`).

There is ONE state while a question is open: it is an `OpenQuestionRecord` of `state.json` `setAsideQuestions` from before it is posted until it is answered or
closed (`utils/openQuestionPlan.ts` holds the pure rules and the agent-facing texts). Everything about a topic's questions runs in one queue
(`runQuestionLifecycleOp`), so an ask, an answer and a close never overlap. The pieces:

- **The order of an ask** (`handleQuestionAsked` → `askQuestion`), so that the bot may die at any step: what the agent said before lands
  (`prepareQuestionPost`) → the record is saved with `messageId: null` → the question is posted, ONCE → its message id is saved with
  `pinDue` → it is pinned, with the notification, and `pinDue` goes → the agent is told through `AgentAdapter.setQuestionAside(key, requestId, text, givenAnswers)` → a sixth question closes the oldest
  (`maxOpenQuestions`; the agent reads that in the text of the sixth) → the server's OTHER question of the session is surfaced
  (`surfaceOpenQuestion`). After a death in between the agent still stands on its question, the adapter raises it again at boot, and it is found as
  «asked again»; a record that never reached the topic is posted then, and one whose pin was not made is pinned (`postUnpostedQuestions` does both when
  the agent no longer stands on it). A death while Telegram was taking the post leaves a second copy: a button on either answers.
- **The post** ends in one of three ways. `failed`: the agent reads that nobody saw the question, and the record goes. `unknown` (Telegram gave no answer,
  the message may be there): `isPostUnconfirmed` is saved and it is NEVER posted twice; the first tap that carries the record's id tells which message
  it is (`adoptTappedMessage`). `sent`: the usual way.
- **Asked again** (`getOpenQuestionAskedAgain`: the same question texts AND option labels, in order — the header does not count — as a record's whole
  call or as the questions it still has open): no second message, no pin, no record; the agent is told that it is in the topic already.
- **What the agent reads** closes with the question's message id, so that a later reminder can name it as `reply_to`. The id goes on the topic's record of
  the agent's messages (`recordAgentMessageIds`; the send service links only ids on it, `src/scheduler/README.md`). A record that cannot be written costs
  only that link.
- **Telling the agent failed** (OpenCode: the reply is sent, its outcome comes through `onSettled`; or the adapter holds no such question and the server,
  asked through `resyncOpenQuestion`, cannot say): the agent still stands. After `retryDelayMs` the server's own question is handed to the bot again and is
  told once more; a read that fails counts as one more failure, so the chain never ends silently. After `tellRetryLimit` tries the topic is told
  (`agent.set_aside_reply_failed_notice`) and the question gets a note (`agent.question_set_aside_not_taken_note`: the server did not CONFIRM the message —
  never a claim that the agent waits now, which no signal could take back reliably). A later telling that is taken removes the note.
  `questionTellRetryMs` (`CHARNESS_TEST_TIMINGS`) shortens the pause for a flow.
- **An agent that did not confirm that it goes on** is raised again with the same request, after a restart too (all three backends keep the request's id).
  `state.json` `untoldQuestions` holds such requests: the entry is saved with the record, gets the question's ending in the save that ends it, and goes once
  the agent's side took the word or holds no such question. Raised again after its question ended, it is not posted anew: the agent reads how it ended
  (`getQuestionOverText`). At most `maxUntoldQuestions` per conversation, the newest.
- **A conversation the start left unopened** (`openCodeReopening.ts`: its OpenCode server is silent): its questions can be answered, but its agent may have
  asked the same again while no bot ran, with a request nobody has seen. What ends there is kept by its words too (`asked` in the same list) until the
  conversation is open (`postUnpostedQuestions`): raised by then, it is no new question, the agent reads how it ended.
- **While a question is in work** (`checkIsQuestionInWork`: from the ask to the outcome of the telling) nothing needs to free the agent's turn.
- **Buttons**: `qs_<record id>_<option>`, and `_<question index>` behind it for a later question of a call. Record ids come from a per-topic counter that
  only goes up (`setAsideQuestionSequences`), so an old keyboard never answers a newer question, and a button counts on whichever message it is while its
  question is the open one. A tapped copy closes with the answer too.
- **The pin belongs to the record** and is set directly, not through the pin of a scraped question (`pinThreadQuestion`), which would release the one before.
- **An answer** is a tap (a topic member may tap, `utils/talkerAccess.ts`) or a REPLY to the question's message, typed or spoken: an option number in range, an
  option's own label, or — for the operator only (`canAnswerWithFreeText`) — any words. A topic member's other words, a forward and a slash command are no
  answer. The reply target is always `getTelegramReplyTargetId`: a client attaches the topic's root message to a plain message typed in a topic, and
  that is no reply.
- **An option typed or said right below the question** (`answerOpenQuestionByPlainWords`, the operator's and a topic member's alike): a message that replies
  to nothing and is ONLY an option number or an option's words answers the question that is the last thing the agent said. `lastSaidQuestions` holds that
  question, in memory: set when it is posted, dropped by `noteAgentSpoke` — any text of the agent the topic shows, a message or a file it sends, a compaction
  summary —, unknown after a restart. So a «1» below a list the agent wrote afterwards never answers the question above it. A message sent before the question
  was in the topic (a lower message id) does not count, and whatever else waits for a number goes first (`answerQuestionAboveByPlainWords` in `bot.ts`: a list
  the operator opened AFTER the question — posting a question drops the `/model` and `/sessions` lists opened before it —, a tool server's request, the web
  search question).
- **Any other plain message of the operator** (typed or spoken) goes to the agent as it is and leaves the question open; its context block names the open
  questions (`getOpenQuestionsNote`, added in `deliverPromptByState`), because only the agent can tell whether the words answer one. The message ids stand there only with several open, and every
  text about a question tells the agent to keep ids and closing to itself: it used to talk about both to the person. Not on a topic member's
  or a forwarded message, a command of the agent, or in a terminal topic. A stored prompt is shown without that note
  (`utils/stripOpenQuestionsNote.ts`, part of `getUserPromptWithoutGlue`).
- **The agent closes its question** (`closeQuestionByAgent`, the MCP tool `close_question`): `answered` — the person answered in ordinary words —, or
  `not_needed`. The message says which, buttons and pin go. An answer that is on its way wins; an unknown id, or none with several open, closes nothing and
  names the open ones. Answers a half-answered call has kept go to the agent in the tool's result, as they do when a sixth question closes the call
  (`formatEarlierAnswers`): nobody else would hand them over.
- **Giving it** (`giveOpenAnswer`): the questions of one call are answered in order. While another one is open the answer is kept: it is saved
  first (`answeredStep`, with the record as it was), then the next question is posted, silently, and only then does the answered one close. A start after a
  stop anywhere in between does the rest (`postUnpostedQuestion`). A post that fails takes nothing: the record is put back (live, the owner is told to try
  again). The last answer sends ONE message
  (`buildAnswerPrompt`) through `deliverLateAnswerPrompt` (`bot.ts`: written to the live session, buffered behind a start, or waking a sleeping one; it
  cancels an armed usage-limit wait first), and only once a session took it is the record over. With no session it stays open: a tap lost nothing, while
  the words of a reply are lost and the notice says so (`isTapped`). An answer is meant for the question it was given on (`LateAnswerTarget`: record, question
  index, and the message a reply names), checked inside the queue: the second of two taps is `gone`, never given to the next question.
- **Who answered** rides INSIDE the answer (`getAnswerWithAttribution`), never as an author mark ahead of the message, which would end at the bot's own header.
- **A request the agent works on** (`openRequestId`): once the question is in the topic it counts as a word to the requester, and while it is open the request is
  not chased (`src/requests/README.md`).
- **`/clear_messages`** (`showOpenQuestionsAgainWhenGone`): an open question whose message was deleted is posted again and pinned without a notification.
- **What an older version left**: `convertSavedQuestions` (boot, ahead of the reattach) turns `pendingQuestions` and `reAskedQuestions` into records, and
  `showConvertedQuestions` gives their messages the buttons and the pin of an open question. An agent that stood on one is told to go on by the way of
  «asked again». Its old buttons (`qa_<question>_<option>`, `reask_<option>`) answer the question whose message they are on (`handleOldButtonTap`).
- **Ends**: the release of a conversation's ids (`/new`, `/quit`, `/quitall`, leaving the folder), a switch to another backend or conversation, and a
  boot that finds the conversation released close every open question as «not answered» and release the pins (`closeOpenQuestions`: the list is emptied
  first, so a late tap finds nothing). A switch by hand while stopped work waits (a usage limit) closes them only once the agent on the other backend is up:
  one that does not start brings the topic back to them (`SharedMoveState.areQuestionsLeftBehind`). Esc, the idle stop, a suspend, an unexpected exit and an AUTOMATIC usage-limit move across backends
  (`isConversationKept`) do NOT: the answer goes to the agent that runs then, or wakes it. Esc in the moment before the agent was told to go on denies a
  Claude agent's call with words that say so (`questionInterruptedText`): nobody answered, and nobody declined. The end of a conversation also
  forgets its withdrawn questions.
- **The message of a question that is over** loses its buttons and its pin, however the question ended (`endMessages`: answered, closed, withdrawn, asked again, a sixth
  one, the end of the conversation, the answered question of a call). It is saved as still to be closed (`unclosedQuestionMessages`, the newest 20 of a topic) in the
  save that ends the question, and leaves that list once Telegram took both or gave a final answer (the message is gone). One it refused for now or never answered is
  tried again at the start and by every sweep of `questionWithdrawal.ts`, also after `/new`.

## `questionWithdrawal.ts`

**Scenarios.** Nobody answers for 24 hours: the question's buttons and pin go, «⌛ 24 hr without an answer — the question is withdrawn. You can still
answer: reply to this message» comes under it, and the agent, woken if it sleeps, reads one note and decides: ask again, drop it, or take the answer from
what the owner wrote. Who replies to the withdrawn question after that still answers it. Whether to ask an owner who is
away for a week again is the agent's decision: the note tells it that nobody was there, and a question asked again is withdrawn like any other. The bot was
off for hours and the owner replied to the question or tapped it meanwhile: the answer counts; of anything else written then the agent is told that it never arrived.

`utils/questionWithdrawPlan.ts` holds the rules and the note's words, `openQuestions.ts` what happens to a question (in its queue), this module the clock:

- **One sweep** a minute (`questionSweepMs`), wall clock, the setting read afresh (`readQuestionWithdrawHours`), no timer per question. ONE conversation a sweep, the
  longest overdue first; with its first due question go those due within a tenth of the period, an hour at most: one note, one wake.
- **What people wrote comes first.** A look that comes more than five periods after the last one (a boot, a suspended server), or while Telegram was not heard for three
  minutes, withdraws nothing, nor does any after it until a `getUpdates` SENT since then was answered and what it brought is handled (`firstUpdateBatchNote.ts`
  `checkHasHeardSince`, `checkIsHearing`): the poll that was open before a sleep may hang for minutes and says nothing.
- **A start after more than a minute leaves out what waited**, all but the answers (`waitingUpdates.ts`). The rest is noted, `questionWordsMissedTill` for all and
  `questionPersonWordsMissedAt` for a topic with questions where somebody the bot listens to wrote or tapped, and the note then says that instead of «nobody». A standstill
  of over 24 hours counts too: Telegram keeps updates no longer.
- **The time counts** from `countedFrom` — the notification of the question, a later question of a call from its own; an answer no session took starts it
  anew —, never from before `questionWithdrawSince`, the first start of a version that withdraws. One whose pin is still owed (`pinDue: 'notifying'`) is never due.
- **The bot has no rule about who is there**: every question goes when its time is up. The agent gets the facts instead: how long the question stood open, and
  whether a person wrote or tapped in the topic since it was asked (`questionPersonWroteAt`, noted by `noteAcceptedUpdate` in `bot.ts` behind both gates, by the time the
  message was sent, a tap by the time it came, only while the topic has questions). Of a question older than `questionWithdrawSince` silence is not claimed.
- **The order**: the record moves from `setAsideQuestions` to `withdrawnQuestions` in ONE save (`updateQuestions`) → the message is edited
  and unpinned → the note, which waits for neither. The message and the note
  name the time that passed (`getWithdrawnWaitHours`), not the setting. A question whose answer is on its way is left,
  and so is the whole conversation while its agent is being told to go on after another question. An agent that was never told of a question which is withdrawn by
  then reads that (`QuestionOver` `withdrawn`), and the question is not asked anew.
- **The note** is a post of the bot like the lost-work note (`createSessionPostDeps('bot')`: the wake queue, no request, no turn cut off). It is worded at the write from
  what is still untold (`isAgentTold`), so an answer that comes while it waits drops out of it, and nothing left means no note. `tellingFromIndex` marks one being handed over: a
  bot that stopped there leaves it to the next one. A usage limit, a pause, `/sleep` or an
  OpenCode that is not ready holds it WITHOUT a copy; the sweep posts it afterwards. A write that failed leaves the questions untold; the next try waits for a
  running agent.
- **A withdrawn question** (the newest five are kept) is no open one: the ❓, the cap of five and «asked again» never read it. A reply, a button that was on its way,
  and one on a second copy of its message still answer it (a bare number does not), at once and with the answers its call had got, unless the note carried them; the questions of the call after it
  stay for the note. The same question asked again takes its place, answers included, and the old message says «↓ Asked again below». `close_question` with its message id
  ends it too, in words of its own.
- **Read back**, the note is no word of the person: `getUserPromptWithoutGlue` cuts it (`stripWithdrawnNote`), so the recap, the hand-over and the session titles leave it out.

## `autoContinueLimits.ts`

The «wait for the reset and continue» setting (the `/auto_continue_limits` alias and the old buttons `acl_on` /
`acl_off`): whether the bot waits out a usage-limit window and resumes the agent by itself. Its screen is
`/limits_autoswitch` (`fallbackChain.ts`); here live the write path (`applyAutoContinueLimits`, exported to that module
through a port) and the alias: `on|off` apply, a bare `/auto_continue_limits` opens the `/limits_autoswitch` view
(`openAutoSwitchView` port). A regular topic sets its own override (`null` drops it, back to the instance
default), General the instance-wide default. Turning the EFFECTIVE value off drops the topic's armed resume and
stops waking its request, but only when a wait WAS armed. A tap on an old `acl_*` button consumes its picker into
a keyboard-less confirmation. The usage-limit notice appends the shared pointer through
`appendAutoContinueLimitsHint` and its own «skip once» button consumes the picker through the returned
`consumeAutoContinueLimitsPicker`.

## `botSkills.ts`

`/bot_skills` and the buttons `bsk_on` / `bsk_off` / `bsk_same`: the «Bot skills» switch (`utils/botSkills.ts` holds the precedence
and what OFF does). In General the picker is On / Off for the instance — the value shown is the one in force, with where it comes from
(«set in General» / «from settings.json» while General never chose / «the built-in default»); in a topic On / Off / «As in General (value)», the ✓ on the topic's own choice or on «As in General».
A ONE-SHOT picker: a tap writes the choice (`setBotSkillsGlobalValue` / `setBotSkillsOverride`, `null` drops the topic's) and EDITS the
message into its confirmation (keyboard gone, through `editThreadMessage`); the typed `on` / `off` (and `general` in a topic) apply at
once. Not gated on an adapter or a session — a topic may choose before its agent starts. Ports beyond the core: `readBotSkills`
(the reader `bot.ts` builds from `state.json` + `settings.json`) `readBotSkillsInstanceValue` (the instance value and its source) and `checkIsOpenCodeTopic`: an OpenCode topic's screen and
confirmations carry the OpenCode note INSTEAD of the Claude agent's «keeps its skills until its next start» — its listed skills
stay (one server serves every topic), the hint changes only when the OpenCode server next restarts, and the OpenCode topics of
the folder share it. The screen's text names no slash command (Telegram auto-links one, and a tap would run it).
Last row, «🛠 Worker models» (`bsk_wkr`): opens the `/workers` screen (`workerRoles.ts`, port `openWorkerRolesScreen`) as a message of its own;
the picker stays as it is.

## `topicStatus.ts`

`/topic_status` and the buttons `tst_<switch>_<1|0>` (a switch's data names the switch and its NEW value), `tst_off`, `tst_same`, `tsn_<threadId>`: the
switches of the status mark at the end of topic names (`utils/topicIndicatorPlan.ts` holds the marks, the switches and the rules, `connectors/telegram/topicIndicator.ts`
writes the names; the module only sets the switches and names topics). `utils/topicStatusPlan.ts` is the pure half — the codec, what a tap does to a set
(`applyTopicStatusTap`) and both screens (text + button plan). In General the picker is the instance default, written to `settings.json` `topicStatus` (only the switches
that differ from the defaults; a file that cannot be written is told in the toast and changes nothing) and it lists the bound topics whose own name the bot does not know
(`binding.topicName` absent) — a button for each that has a `topicNameCandidate` (`tsn_<threadId>`: a tap makes the candidate the topic's name, applied = candidate, and the
topic's mark is looked at at once), the rest counted; in a topic a tap copies the set the topic followed into `state.json` `topicStatusOverrides` and flips the one switch
(`tst_same` drops it). A REPEATED-USE picker like `/question_wait`: a tap toasts `✅ Saved` and re-renders in place. The topic screen's hints (the right to rename refused,
a name too long for a phone's list, an ending of the owner's own that was dropped — told ONCE, then cleared —, the «renamed» lines that stay) read `topicIndicator.getHealth`
and the binding. Every change tells the bot through `noteTopicStatusChanged` (one topic or all), which asks the refresher to look with `isOwnerChange` — the owner's own change
skips the settle time and the gap, like the edges of ❓. Not gated on an adapter or a session; admin-only (a talker never reaches it).

## `questionWait.ts`

**Scenarios.** An admin sets after how long a question an agent asked and nobody answered is withdrawn: in General for every topic, in a topic
for that one. A button for 1, 3, 6, 12 or 24 hours (24 is the default), «Never withdraw», or «My own time», typed: `6h`, `2d`, `1d 12h`, a bare
number is hours, 1 hour to 30 days (the unit words of all 12 languages are read, `utils/parseWithdrawTime.ts`). The screen also says that an
agent never waits on its question. Admin-only.

**Values.** Whole hours, `0` = never: General's in `settings.json` `questionWithdrawHours`, a topic's own in `state.json`
`questionWithdrawOverrides`; what applies is topic → General → 24 h (`utils/questionWithdrawHours.ts`), read in `bot.ts` through the one
`readQuestionWithdrawHours`. The sweep reads the setting at every look, so a new value holds for the open questions too. The retired `questionWait` /
`questionWaitOverrides` are accepted and dropped.

**Buttons** `qwd_h_<hours>`, `qwd_same`, `qwd_own`, `qwd_cancel`: a REPEATED-USE screen, one message re-rendered in place; the value is the
button's own data, so a stale keyboard means what it says. A button of the retired screen (`qw_…`) only redraws.

**The typed step** (`qwd_own`) is the shared one (`typedStep.ts`, below); `utils/decideOwnTimeText.ts` reads a text for it: a time within the limits is
saved and answered with «✅ after …», which says the agent did not get the text; a time out of the limits, or an attempt that is no time (it starts with a
number or is a reply to the prompt, and has at most one word besides numbers and units: «6 чсов», «3 bugs»), gets a hint; anything else is for the agent.

## `typedStep.ts`

A screen that takes a typed value («My own time» of `/question_wait`, «Type a name» of `/model`) opens ONE shared step: `bot.ts` builds
`createTypedSteps` once and hands it to each screen. The screen's message becomes the prompt with «Cancel»; the step lives in memory for 10 minutes and
looks at the next texts of the person who tapped. The screen brings the prompt, `read` (what a text means to it) and `redraw`; whom a text is for is
decided here, so words meant for the agent are never swallowed without a word:

| What comes while the bot waits | What happens |
|---|---|
| A text the screen takes | Applied; the screen shows the value; the answer, if the screen has one |
| An attempt the screen cannot take | A hint that says the agent did not get the text; the bot waits on |
| Any other text of that person, a reply to another message | To the agent as usual; the step ends |
| Another person's message, a forward, a voice note, a file | As usual; the step stays |
| Cancel, `/esc`, a command, 10 minutes, another typed step, a new question of the agent | The step ends; the screen takes its buttons back |
| A restart of the bot | The step is gone; Cancel still redraws the screen |

The text handler reads it before it cancels a pending retry (words for the bot must not end a wait for a usage limit) and before any route that
answers with a number. Arming this step ends every other wait for a typed text, and one armed later ends this (`typedTextWaits.ts`, below).
A command of the read-only lane (`/limits`, `/status`, `/whoami`, `/help` alone) leaves it, as it leaves every step.

## `typedTextWaits.ts`

**A topic waits for ONE typed text at a time.** The text handler asks the features that take a plain message in a fixed order, so with two of
them waiting a text goes to the one it asks first, not to the one the person answers. Whoever asks last is therefore the only one who waits: a
new question ends the older one and the topic says so (`typedText.replaced`; a sign-in says `login.endedByQuestion` itself, for a new account
with «not kept»).

`bot.ts` lists every such feature once (`createTypedTextWaits`): the sign-ins and an awaited API key, the account name, `/topic`'s names, the
`/stt` address or key, the reminder's text, `/bind`'s new folder, the `/runners` address, the typed step above. A module calls
`endOtherTextWaits` of `BotCore` right before it asks; when it asks its own question again, it drops its own wait first, so nothing is said to
be replaced. **A new feature that takes a plain message goes on this list and makes this call.** A device-code sign-in waits for the browser,
not for a text, and stays. A numbered list (`/model`, `/sessions`) is no question for a text and is not on the list.

A command ends the older question without a word (`exitPendingInputModes`); `/esc` says what it cancelled.

## `taskAgents.ts`

`/task_agents` and the buttons `tka_5` / `tka_10` / `tka_15` / `tka_20` / `tka_30` / `tka_0`: the cap on tracker task agents (`trackers/` holds
the precedence and the slots). ONE value for the whole bot, so it is changed in General only — the callback data IS the number, so an old
keyboard can only set a number it shows. In General the screen reports the value in force and its source (General's own value, `settings.json`'s
seed, the built-in default), what the cap limits, the slots in use (only on an instance that serves a tracker: the `readTaskAgentStatus` port is
`null` otherwise; while a waiting task has a priority, a line under it counts the waiting ones by priority, highest first, from the status's
`waitingByLabel` — the tracker's own names, «no priority» for the ones with none; `noteTaskAgentLimitChanged` tells the bot after every write, so a raised cap starts the waiting issues at once) and how to type another number; the picker is a ONE-SHOT picker (a tap writes `setTaskAgentsMaxConcurrentGlobalValue` and EDITS the
message into its confirmation) with ✓ on the number in force (a number typed by hand is on no button, so none is marked). The typed form takes digits
only, `0` or `off` for no limit, up to the bound; anything else is refused with the range and changes nothing. In a topic the screen only reports
the value and says it is changed in General; a typed number or an old picker's tap there is refused. Not gated on an adapter or a session. The text
names no slash command (Telegram would auto-link it). With a tracker served the screen also shows the running issues by project
(`Working by project: ABC 14 · DEF 4`, the status's `runningByProject`, while any runs) and the per-project balancer's line (on, with the
open offers, or off — S4c, `trackers/projectBalance.ts`); a paused issue ends the Waiting line `· paused: n` (S4b, `pausedCount`). In General
a row under the picker, `tkb_on` / `tkb_off`, writes `settings.json` `taskAgents.projectBalance` through the `writeProjectBalance` port (the
bot keeps the rest of `taskAgents`; turning it on wakes the poll) — a one-shot like the picker: a tap edits the screen into its confirmation,
a failed write says so; a topic shows the lines without the row, and a tap on an old row there is refused.

## `runners.ts`

`/runners` and the buttons `rnr_pair` / `rnr_refresh` / `rnr_aduse` / `rnr_adother` / `rnr_pg_<page>` / `rnr_<rev>_<i>_<p|r|x|xy|xn>`: the machines paired as
runners (`src/runners/` is the hub, `utils/runnersScreenPlan.ts` the pure text and button plan). General only; elsewhere a pointer to General.

- **The list** opens from `readOverview` (the registry, which links accept a connection, the last snapshots — no ssh) and is redrawn once `probeOverview`
  (the phase-1 probe through the link of every ONLINE machine, one 20 s deadline) answers. Its text is BOUNDED: what a machine reports about itself is
  clipped (`clipReportedText`), the machines are split over pages of at most `maxScreenTextChars` (`paginateBlocks`; ‹ Previous / Next › and a «Page 2 of 3» line
  only when there is more than one page), open pairing codes are one line. A runner button carries the registry revision AND the machine's place in the WHOLE
  list (not on its page): a mismatch is a toast and a fresh list, never an action on a neighbour; Remove is a question (`xy` / `xn`) on the same message,
  and Cancel returns to the page it came from.
- **Concurrent edits.** A message is CLAIMED for a render (`claimMessage`: a generation and the page) BEFORE its Telegram edit is awaited, and the live probe
  draws only if the message still carries the generation it started from — so neither a question whose edit is still queued, nor a list drawn again since, is
  drawn over by a probe that finishes late. The paced send queue is FIFO and there is no await between the probe's check and its edit being queued, so a
  claim made later queues behind it.
- **Pairing.** No saved `runnerHost` → the address step (a proposal from `listAddressCandidates` that `findProposedHubAddress` proved to answer with this
  machine's own ssh key; the keyboard's «Use» resolves against a per-message snapshot) and, after «Enter another address», the next General message
  (`handleRunnersAddressText`, called by the text handler before the startup buffer; `cancelRunnersAddressWait` ends the wait for any slash command) is the
  address, checked by `checkHubAddress`. A pairing is offered as ONE message (`buildPairingIntro` — the lifetime, the trust it gives, which word of the line is the account and
  what it must be, and how to pair without admin rights — then `buildAdminBootstrapLine`, ~2.8 KB with an ed25519 host key: together they must fit Telegram's 4096, which
  `runnersScreenPlan.test.ts` checks in every language), HTML with the line in a `<pre>` (tap to copy) sent with the `isSecret` option of `replyToThread`
  (`markOutboundTextSecret` keeps the text out of the output trace — length only). A failure to send it offers nothing and is told, and a message that cannot fit
  (`TELEGRAM_HARD_LIMIT`: an RSA host key of 4096 bits with a long host name or hub account, or any RSA host key larger than 4096 bits) is not even tried: the code is closed at once (`closeUnofferedPairing` →
  `cancelPairing`) and the failure names the length and `charness runners pair --host <address>` (`runners.pairLineTooLongReasonText`). WHERE it is sent: General is read by the whole group and the line is a secret, so a pairing
  started in a topic goes to the admin who started it (`senderId`: the presser of the button, or the author of the typed address) as a message of THEIR private chat (`createPrivateChatKey`; the main thread of a private chat
  has no topic, so `buildSendExtra` names none, whoever the person is); the topic gets one note. Only Telegram's 403 (`ThreadSendOutcome.isForbidden`) falls back to the line in the topic, after a hint naming the bot; a conversation that already is private
  (`checkIsPrivateChatMainKey`) gets it in place. The pairing message's own row is the one button accepted in an admin's private chat (`RunnersPorts.authorisePairingTap` → `getOwnPrivateChatKey`: a group admin in a chat that is theirs).
- **Settling the pairing messages.** The place of every message that offers a code is this INSTANCE's own record (`runnerPairingMessages.ts`,
  `DATA_DIR/runner-pairing-messages.json`; one entry per MESSAGE, named by `getPairingMessageId`) — not the shared hub registry, which is every charness's of the OS user and holds credentials only. `startRunnersWatcher`
  (every 5 s, one look at boot) edits each message to «paired» (a runner carries its code's id) or «expired» (the code is neither open nor a runner) and
  drops its entry ONLY after Telegram accepted the edit: a failed edit is tried again (5 s, doubling to 5 min; a restart tries at once), and one whose edits have
  been FAILING for a day (counted from the first failed attempt, which the entry records — a bot restarted after a long stop still tries a message of any age) is
  given up on. A look reads the record FIRST and the registry right after, with no await between (a message is recorded after its code exists, so the registry
  it is judged against always holds its code; the expiry sweep, which can wait for the hub lock, runs after both reads). So a code used or swept while the bot
  was down, or by another instance, still reaches its message; another instance never edits it. The watcher also sweeps
  expired credentials from the registry (shared hygiene, independent of the messages) and refreshes the `gate` wrapper at boot, only for an instance that has runners
  or open codes.

## `backendSwitch.ts`

The question before a MANUAL switch of a topic between the two agent backends (`bsw_ok…` / `bsw_no`): «🔁 Switch this
topic from OpenCode to Claude «work»?» + the shared line `handover.note` («The conversation context will be handed
over in compacted form.»), buttons `handover.continueButton` / `handover.cancelButton` (the same two for the `/limits`
questions). `utils/backendSwitchPlan.ts` decides WHEN it is asked (`checkNeedsBackendSwitchConfirmation`: the topic runs
the other backend AND holds a conversation) and words it; `bot.ts` is the single gate (`askBeforeCrossBackendSwitch`
for `/claude`, `/opencode` and the agent buttons, `switchTopicByOperator`
for every operator PICK of an account or model — the `/limits` and `/accounts` rows, the model pages, `/accounts use`) and owns the switch itself
(`executeBackendSwitch`: the usage-limit switch's cross-backend move — the bridge is built from the conversation being left, then the two
helpers the limit switch uses too: `moveTopicToOtherBackend` (account pick + `switchThreadAdapter`) and `resumeTopicOnNewSession` (ensure, model pin,
first prompt)). A Claude target carries `isProfilePicked`: an account tap / `/accounts use` records the account as the topic's own pick,
`/claude` only names the account the topic follows and leaves it following General. Both targets carry the `model` a pick names (a Claude alias, an
OpenCode `provider/model`): the question names it and `executeBackendSwitch` pins it after the move (`getBackendSwitchModelToPin`). A conversation
to hand over means an agent with at least one readable turn (`readConversationTurns`; an unreadable transcript counts),
so a just-started agent switches at once. A text typed with the command rides in the
bridge; when the target does not start, or the switch breaks off, the topic is told that the text did not reach the agent — and so, in one line for
both, of a message the bridge carried because the old agent had not read it, once that agent is stopped (`checkIsCarriedMessageLost`). The module keeps one snapshot per question MESSAGE (newest 20, one open
question per topic): a tap with no snapshot, on another topic, or after the topic changed backend only answers «out of
date». The typed text is in that snapshot only, so the data of ✅ Continue names the agent a text was typed for (`bsw_ok_claude`, `bsw_ok_opencode`;
plain `bsw_ok` without a text): once out of date, after a restart too, the tap adds that the text did not reach that agent. A question that could not be sent keeps
no text, and the topic is told so at once. A second tap on an
answered question gets the toast alone, so it never writes over the outcome. Continue edits the question into «Switching…» then the outcome (or the failure), Cancel into a line naming where
the topic stays; both drop the keyboard. An agent that did not come up is a failure too (`performBackendSwitch` resolves `false`;
`buildBackendSwitchNotStartedNotice`, also the answer to an operator's pick and to the limit notice's button), never «switched»; a pick or that
button whose move breaks off with an internal error is answered with its reason (`getBrokenOffPickNotice`), as the question is — a move within the
same agent too (another account, another OpenCode login), and a move that waited for the turn's end says so in the topic (an OpenCode login's: `announceFailed`; a Claude account's: the adapter's `error`). Continue holds the conversation as ending (`holdConversationEnding`) ahead of its toast and
the «Switching…» edit and hands the hold to the switch, so a stop under way drops what it held instead of resuming the backend being left
(`requests/README.md` § Turn starts). Ports: `getCurrentFamily`, `holdConversationEnding`, `performBackendSwitch`.

## `openCodeMoveOffer.ts`

The message of a picked OpenCode 2 account that waits, with no turn under way, for work the agent left running: it names the work
(`utils/openCodeMoveWait.ts`, the wording `/status` shares) and carries «Switch now» (`ocmv_<token>`). `utils/openCodePendingMoves.ts`
decides when it is posted (at the pick, or when the turn ends and leaves a command running; once per waiting move) and what the tap does:
the move is made, stops that work and names it in its word (a move that failed behind the stop does too), or waits only for a turn that runs again (the message then says so). The button, and the line that says what it does, go when the move is
made, cancelled or replaced; the token starts at the clock, so a button from before a restart is out of date, and
the move, which goes on waiting, is offered again. OpenCode 1 does not tell what
its agent left running, so nothing is offered there. Ports: `switchNow`, `getWaitingName`.

## `claudeAccounts.ts`

`/accounts` (hidden alias `/account`; `/connect` and `/disconnect` are hidden aliases of its OpenCode half, still
registered by `modelProviders.ts`): every Claude account profile (`utils/claudeProfiles.ts`) and every OpenCode account (`readOpenCodeAccounts`
port → `listOpenCodeAccounts`: the store login of each provider OpenCode has, and the named logins) on one screen, drawn by the pure
`utils/accountsScreenPlan.ts`. **Main screen:** the header (where the topic runs), the «Claude Code» and «OpenCode» sections — each account a
block (its line, its usage lines), blocks one blank line apart — three hint lines, then «Choose active account:» (`accounts.chooseActive`) after an empty line, right above the buttons; one full-width button per account, then `[⚙️ Manage] [➕ Add]`
(`acct_mgl`, `acct_addmenu`) and, while the topic has its own Claude pick, `acct_follow`. A Claude row is `acct_use_<name>` (signed out:
`acct_login_<name>`, `🔑 Claude · <name>`); an OpenCode row is `acct_oc_<rev>_<i>`: the REVISION of the account list the message was drawn
with (`screenSnapshots`, per message, the newest 50; every drawing of the message stores a new one) and the index in it. A button resolves anew
against the current accounts, and only while its revision is the message's current one — a second tap on «Yes, remove» after the first redrew the
screen, an account gone since, another chat's message or a message with no list is «out of date» and a re-render, never an act on whichever
account took that place. **⚙️ Manage** edits the message into «Which account?»
(`acct_mg_<name>` / `acct_ocmg_<i>`, ⬅️ `acct_back`) and then the account's own screen: Claude `acct_login_` / `acct_ren_` / `acct_rm_`, OpenCode
`acct_ocsi_` / `acct_ocrn_` / `acct_ocrm_` (→ `acct_ocrmok_`), all `<rev>_<i>`, ⬅️ `acct_mgl`. **➕ Add** edits it into the service menu (`acct_add`, `acct_addapi`, the
featured providers and every page of «More providers…» as `acct_addp_<i>` / `acct_addpg_<p>` into the provider list kept for that message,
`acct_octype` «✍️ Type a provider id»; with OpenCode's server down and no catalog known, the featured providers `featuredOpenCodeProviders`). The buttons of the screen before the redo (`acct_addchatgpt`, `acct_chatgpt_*`, `acct_dc*_`, `acct_ocuse_`, `acct_ocadd`,
`acct_renmenu`, `acct_login_menu`, `acct_rm_menu`) are registered FIRST under one pattern (`accountRetiredCallbackRe`) and answer «out of date» with a
re-render. The question before a Claude account's removal also names the OpenCode accounts that run on it
(`openCodeV2/README.md`), and the removal takes them off it (`takeOpenCodeAccountsOff`; ➕ does so for its new id). **Names** (`utils/claudeProfileLabels.ts`): every text and button names an account by its DISPLAY NAME (`formatLabel`:
the record's `label`, `default`'s localised «Main», else the id — a button cuts it to `claudeProfileButtonLabelMaxLength` with `…`, and an OpenCode
account's button drops the provider first when a phone has no room for both, `utils/phoneButtonWidth.ts`); a name is unique
across Claude and OpenCode accounts (`readAllNameEntries`: an OpenCode account answers as `getOpenCodeAccountKey`, never a Claude id). The Claude id
(`<name>` above) stays the record's key and the button data. «➕» captures a display name (free text, `checkClaudeProfileLabel`: ≤ 40 characters,
no other account's name or id, case ignored) and derives the id (`pickNewProfileId` → `deriveClaudeProfileId`; a number on a clash with an id,
`default`, another account's display name or a folder already on disk) unless `/accounts add <name> id:<id>` (`parseAccountAddWords`) types it
— a refused id names its bad character (`describeClaudeProfileIdProblem`, `account.invalidName`). An OpenCode provider of ➕ (or a typed id, `submitProviderId`)
arms the `openCodeName` capture with a one-tap «Name it «<provider id>»» (`acct_ocname_<provider>`, only while that name is free; refused unless the
topic still waits for that provider's name): the provider's FIRST account is its store login (its name kept in `state.openCodeDefaultLabels` unless it
is the provider id; `startOpenCodeConnect`), a further one a named login (`createOpenCodeProfile` → `showOpenCodeSignInMethods`); this choice reads the
accounts with the server allowed to start (a screen never starts it). A kept store name stays taken only while that provider's store sign-in is under
way (`checkIsOpenCodeStoreSignInRunning`: an OAuth flow, a key awaited, or its method menu posted within 15 minutes); otherwise, and after a disconnect,
it is released (`releaseUnusedStoreNames`) — but only on a COMPLETE listing (`readOpenCodeAccounts`' `isComplete`: the catalog known, the store's `auth.json`
read or missing, every named login read). A list read while the server is down lacks the logins an environment variable, `opencode.json` or nothing enables,
and a failed read lists nothing: a name the operator gave is never dropped on such a read. Any capture's answer shaped like a provider's key
(`checkIsProviderKeyShaped`: a known prefix, or a token of 32+ characters of both cases and digits — Google's 39-character key included) is deleted and never used as
a name or a provider id; the typed `/accounts …` with such a word is deleted with its message (`accounts.keyInCommand`). The trace log never keeps such a
word either (`getRecvTracePreview` replaces it with `[redacted: key]`), and a typed name the bot does not know is echoed back only when it is not one
unbroken word of 24+ characters — a key no shape check knows (lower-case hex) is answered with `account.unknownTyped`.
✏️ of a Claude account turns the screen back into the main one and arms the `rename` capture with the screen's message id: the next plain message is the new display name (same rules, its own name and id allowed — its id
drops the label), stored by `setClaudeProfileLabel`, and the screen is re-rendered in place; ✏️ of an OpenCode account (`openCodeRename`) rewrites a named
login's `label` file (`renameOpenCodeProfile`) or the store login's name in `state.json`; `cancelProfileNameCapture` returns the kind it
disarmed so `/esc` words the cancel (`account.renameCancelled`). Typed `use|login|remove <name>` resolve a display name or an id
(`findClaudeProfileByTypedName`; an account wins over an OpenCode `provider/model` reading of a `/`). Names are read off the whole
registry (`getAllClaudeProfileInfos`): `default` unrenamed reads «Main (~/.claude)» while another account answers to a «Main» of any locale,
and every command a message asks the operator to type (`{login}` in `account.notLoggedIn`, `account.login_failed`, `account.apiKeyRejected`,
`accounts.defaultRemovedNote`, `account.removedDefault`, General's alert) is `resolveClaudeProfileCommandName`: the name only where it finds
that very account, else the id. A Claude button BAKES the profile id into its
data (ids are slugs of at most 32 characters, so the data stays under 64 bytes) — an old keyboard can never act
on another profile, and a rename changes no button. `acct_signin_<name>` is the picker's 🔑 for a message that is NOT the picker — the operator's private sign-out message
(`bot.ts` `sendClaudeAccountSignOutDms`, `utils/claudeAccountAlert.ts`) and a signed-out `/limits` row: it starts the same sign-in (`loginProfile`) in the
chat it was tapped in and leaves its message as it is, where `acct_login_<name>` re-renders its message as the picker. A regular topic sets its own pick, General the account for all topics (`claudeProfileDefault`); the picker is meant for
repeated use and re-renders in place. The module owns no process: it asks the bot through ports to probe
`claude auth status --json` under a profile's directory (`readClaudeAuthStatus`; every render runs the shared scan
`syncClaudeProfiles` — `utils/claudeProfileSync.ts`, FORCED: every profile is probed and a profile folder signed in by hand that has
no record yet is adopted — so the list shows the CLI's truth; the usage poll runs the very same scan, unforced, with no Telegram needed), to start the sign-in relay for a profile (`startClaudeProfileLogin` →
`agentLogin/`), and to move live sessions onto a changed pick (`applyClaudeProfile` for one topic,
`applyClaudeProfileEverywhere` after a General pick, a removal or a finished sign-in). «Add» without a name arms a
per-topic name capture the text handler consults (`checkIsAwaitingProfileName` / `submitProfileName`; a slash
command or `/esc` disarms it through `cancelProfileNameCapture`). A pick on a topic goes through the `switchTopicByOperator` port (`bot.ts`, `utils/operatorSwitchPlan.ts` decides the move): the account changes on a Claude topic, a topic that runs OpenCode switches to Claude — after a question (`backendSwitch.ts`) when a conversation is to be handed over, the pick being recorded only then — and while a usage-limit wait is armed it is the limit move; `asked` posts nothing more, `switched` carries the line to say, `refused` why nothing moved. A profile that is not signed in cannot be picked; the instance default is refused until General picks another; «remove» of `default` signs `~/.claude` out (`signOutDefaultClaudeLogin`: only the stored `claudeAiOauth` login, never `projects/` / settings / skills / memory) and marks its hidden record `isRemoved`, which hides it from the rows and from `buildClaudeProfileUsageViews` (so the rankings) until a probe finds it signed in again (the `getHomeClaudeDir` port lets a test sign out a decoy); the layout calls of «Add», the sign-in and a pasted key (`createClaudeProfileLayout`) go through the same repair a launch does (`repairClaudeProfileLayout`: what stands in a link's place is moved aside, never deleted); removing a
profile deletes its directory FIRST and its record after (a record-less folder is what the scan adopts), and drops the topic picks that named it (the state returns them, so their sessions are moved at once).
Under each row the picker prints the profile's usage windows (`utils/claudeProfileUsageLines.ts`, shared with the `/limits` board: session, weekly, Fable
weekly — percent USED, a space, a relative reset `5h 5% 🔄 in 4h` (`formatClaudeUsageBucket`; no arrow; an unknown 5h reset shows the weekly one, no
reset at all the bare percent; the Fable part is written only when the snapshot has that window — `account.row.usageFable`)); an OpenCode account's
usage comes from the `getOpenCodeAccountUsage` port (the store's `openCodeProviderUsage`, a named login's persisted record). The usage hint
(`account.usageHint`, which says the percentages are used) is the first of the three hint lines above the closing «Choose active account:»; the `/limits` board carries the same figures on its buttons and says what they mean in its legend. The lines are read off the record's snapshot
after `refreshClaudeUsage({ maxAgeMs })` ran beside the status probes; the default profile's probe result
goes to its hidden record too, so the usage ranking and the CLI twin know whether it is signed in. The auto-switch-on-limit toggle left the picker for `/limits_autoswitch` (a pointer line stays); `/account autoswitch
on|off` and the old `acct_autosw_on` / `acct_autosw_off` buttons still work and write the same setting through the
`applyAutoSwitch` port (`fallbackChain.ts` owns the write and the confirmation). **Where the topic really runs.** The header (`accounts.header`: «This topic runs on: Claude «work»» / «OpenCode «Second» · openai/gpt-5» / «OpenCode» while its
model is unknown) and the ✓ come from the `getTopicRun` port — the backend family of the topic's agent and its rung, the rung's account included — not from the pick:
the ✓ sits on the account the Claude session RUNS on (which is not the pick while a switch is deferred), on the OpenCode account while OpenCode runs, and with
no agent on the pick the next start takes. General keeps its own header and the ✓ on the instance default,
and names and ✓-marks OpenCode's account for all topics (`generalOpenCodeName`; chosen in `/limits`, so a typed OpenCode pick there only says so). A topic with
an OpenCode choice of its own also has `acct_followoc` («As in General (…)», the `followGeneralOpenCode` port).

**An OpenCode account's tap** (`handleOpenCodeTap`, D17): General opens its own screen; a named login without its sign-in starts it; an unbound topic
is told to bind a folder; a topic that runs OpenCode on the same provider elsewhere moves the conversation onto it through `pickOpenCodeProfile`
(`bot.ts` `moveOpenCodeAccount`: busy → when the turn ends); anything else — another provider, a topic on Claude, the ✓ row — opens the account's model page
(the shared `modelPage.ts`, the models from `listOpenCodeModelsOfAccount`; `acct_ocpg_<p>` arrows, `acct_ocm_<i>` picks, ⬅️ `acct_back`; one model is picked at
once unless the topic runs on it), whose pick goes through `switchTopicByOperator` with the account in the rung (`refused` keeps the page, `asked` has no toast,
anything else re-renders the screen so the ✓ follows); the page's models are a second per-message snapshot dropped when the screen re-renders. **Removing**
a named login (`acct_ocrmok_` or `/accounts remove <name>`) goes through the `removeOpenCodeLogin` port (`bot.ts` `removeNamedOpenCodeLogin`, D21): its sign-ins
under way stop (`cancelOpenCodeOAuthLoginsOfAccount`), the topics on it move to the store login with their conversation, even mid-turn (a topic waiting on a
usage limit of that login takes the operator-pick path instead: the wait is dropped and the work continues at once), then its files go and its server stops.
A topic that cannot be moved stops neither the others nor the answer: the login stays while a topic is on it, and the message says how many moved and why it stopped
(an OpenCode 2 account: `openCodeAccountRemoval.ts`). It may take a while, so the tap is answered at once, the screen says «⏳ Removing …», and how it ended is a message in the topic;
the confirmation counts the topics and names where they go. A store login's 🗑 (the same button as every account's) disconnects it (`disconnectOpenCodeProvider`, `/disconnect`'s flow). Typed
`use|login|remove <name>` find a Claude account first, then an OpenCode one by its name; `/accounts use <provider>/<model>` (a value with a `/`; never in General)
is the typed model pick. The factory returns `pickClaudeAccount` (the `/accounts` pick, login check included) for the `/limits` board.

## `claudeAgentPicker.ts`

The sign-in of an OpenCode account that runs Claude Code, whoever starts it: which of the bot's Claude accounts pays (`connca_<i>`, ⬅️ `connca_back`).
Listed are those signed in, or not known to be signed out, with a subscription; one that pays per use never. Without an account of its own
(`/connect claude-agent`, `/login` in a topic on another provider) ➕'s name step comes first, and such an account is never the store login.
The question is one of the `connectMethodLists` with no methods and `claudeAccounts` in their place, so it holds a new account, and `/esc` ends it, as the
method menu does. A pick is taken once; the menu stays in the list until the connecting is over (up to a minute and a half). The picker writes nothing itself: the adapter's
`connectClaudeAccount` answers connected, waiting (work is under way; `tellClaudeAccountChange` tells the topic when it is done) or failed, and a failure never changes who pays.
A Claude account signed out since it was chosen gets a row of its own (`acct_signin_<name>`), and so does one found signed out when it is picked.

## `fallbackChain.ts`

`/limits_autoswitch` (hidden alias `/fallback`; `/auto_continue_limits` opens the same screen; `/limits` hands it the old text verbs through `runAutoSwitchCommand`) and the buttons
`fbk_op_<i>_<rev>` (open a rung's detail view in the same message), and in that view `fbk_up_<i>_<rev>`, `fbk_dn_<i>_<rev>`, `fbk_tg_<i>_<rev>` (include / leave out of automatic switching), `fbk_rm_<i>_<rev>`,
`fbk_add`, `fbk_addc_<profile>`, `fbk_addcm_<profile>_<model|->`, `fbk_addp_<i>`, `fbk_addpg_<page>`, `fbk_addm_<i>`,
`fbk_prop`, `fbk_propok`, `fbk_clear`, `fbk_back`, the two settings `fbk_asw_on|off|same` (auto switch to a fallback
model) and `fbk_wait_on|off|same` (wait for the reset; written through the `applyAutoContinue` port) with `fbk_set_asw` /
`fbk_set_wait` (a topic's button that opens the setting's sub-menu; the two settings are read through `utils/limitSettings.ts`, which the board shares), the third
setting `fbk_rem_open` (🔔 limit reminders, D25: its sub-menu in General too) with `fbk_rem_<pick>` (the `/limits_reminders` choices, codec and sub-menu in
`utils/limitRemindersScreenPlan.ts` — `buildLimitRemindersMenu`; read and written through the `reminders` port, `limitReminders.ts`' `readScope` / `applyPickAndWord`:
a choice answers with its confirmation and re-renders the screen, a `settings.json` that cannot be written says so and leaves the sub-menu open), plus `fbsw_<episode>_<i>` on a
usage-limit notice: the instance-wide priority chain of backend + account / provider + model a topic continues
on when its agent hits a usage limit (`utils/fallbackChain.ts`). The list is edited from EVERY topic (one instance-wide list; a topic also gets ✓ on its own position, a
sub-menu per setting — on / off / as General — for the two settings' overrides, and «skip once» while a limit wait is
armed). Each setting is ONE short full-width button on the main screen (`buildSettingRow`; the setting's name and its
effective value, `limits.switchButton` / `limits.waitButton` — the source, «as in General» / «set for this topic», is one
line of the message text (`limits.sourceLine`, emoji-keyed to the buttons) and the ✓ of the sub-menu, never on the button,
which a phone would cut again): in General a tap flips the value, in a topic it opens `renderSettingMenu` in the same
message — the setting's name (`limits.switchMenuTitle` / `limits.waitMenuTitle`), then ON / OFF / «As in General (<General value>)» as
full-width buttons (the topic's own choice marked ✓) and Back. The three options are the setting's own `fbk_asw_*` / `fbk_wait_*` callbacks, which
apply the choice and re-render the main screen; three buttons on one row would split the width evenly and cut every label.
The main screen is one full-width button per rung (`formatRowButtonLabel`, the one place the label is built: `[✓ ]<n>. <program> · <account>[ · <model>]` / `<n>. OpenCode · [<login> · ]<provider>/<model>` + the state suffix — an account by its display name, `getClaudeProfileLabel`, cut with `…` to fit a phone; the rung view, the «add» steps and every notice that names a rung (`formatFallbackEntryLabel` with the `profileLabel` and `openCodeAccountName` words) name it the same way — an OpenCode rung by its named
login's name, or by the name the operator gave the provider's store login (`Team · openrouter`, `getOpenCodeRungAccountName`; an unnamed store
login shows only its provider), the log and the agent's context bridge by its id — the ✓ at the start); its message
text is deliberately SHORT — a title (`limits.autoswitchTitle`), what the topic runs on + where its settings come from (General: a one-line
note that they are the defaults; a topic's source line names the 🔔 setting too), the one line on what the reminders are (`limits.remindersLine`) and the list's heading last, right over the rungs — no usage block (the `/limits` board shows usage), no numbered list, no legend, no how-it-works prose (the rung view
and this README carry those). The usage snapshots are still refreshed through the `refreshClaudeUsage` port when the screen OPENS (`refreshUsageWithinBudget`: a minute's cache, waited
for at most `limitsUsageRefreshBudgetMs` — a slower poll lands at the next render) because a rung's availability reads the windows; a tap re-renders off the cache. A tap opens `renderRungDetail` in the same message (⬆️ hidden on
the first rung, ⬇️ on the last; up / down / toggle re-render the view at the rung's new place, remove returns to the list); a rung with `disabled: true` is skipped by
`pickFallbackCandidates` and kept disabled by a rebuild (`proposeFallbackChain(detection, previous)`); the screen is meant
for repeated use and re-renders in place. Every edit button BAKES the chain's content revision (8 hex digits of
an FNV-1a over the entries): a keyboard posted before a later edit is refused as stale and only re-rendered, so
an old index can never act on another rung. The two-step «add» keeps a snapshot per picker MESSAGE
(`addSnapshots`: the ACCOUNTS listed — `listLimitsBoardOpenCodeAccounts`: each provider's store login and every signed-in named login with a model, in the
`/accounts` order (providers by the catalog's names, the `peekOpenCodeProviderCatalog` port) and wording — then the chosen account's models: the store catalog, or the named login's own; a rung added from a named login carries its
`account`, its model page's ⛔ marks are that login's) that the index buttons resolve
against (the models are listed by the shared model page, `modelPage.ts`, with a ⛔ mark on a limited one); a Claude account bakes its name and model in the data. The module owns no detection or switch: it
asks the bot through ports for what is connected (`detectFallbackOptions` — the profile views, the OpenCode
catalog, the recent `/model` picks, the limit marks), the topic's current rung (`getTopicPosition`) and the
switch a notice button triggers (`takeSwitchOffer`: the bot checks the episode is still the topic's open one and
the index is inside that episode's remembered candidates, moves the topic and resumes the work; the notice is
edited into the confirmation, a stale tap only answers the callback).

**A rung of a new backend asks first.** Adding a rung whose backend the list does not use yet (rungs in automatic
switching; a non-empty list — `checkIsNewBackendForChain`), or including a 🚫 one that does that, replaces the picker /
detail view in the SAME message with `limits.addConfirm` / `limits.enableConfirm` + `handover.note` and ✅ Continue /
✖️ Cancel: `fbk_addok_<rev>` (the rung rides in the question message's snapshot `pendingAdds`; a tap whose revision no longer
matches, or on a message with no snapshot, re-renders and adds nothing) and `fbk_tgok_<i>_<rev>` (the toggle's own index +
revision), Cancel being `fbk_back` / `fbk_op_<i>_<rev>`. A rung of a backend already in the list is added / enabled at
once. «🔄 Fill from connected» keeps its own confirmation; when the draft holds both backends (`checkIsMixedFallbackChain`)
its text gains the same `handover.note` line. The draft (`proposeFallbackChain`) puts the PAID rungs last and 🚫 unless the
list being replaced had that account in automatic switching: a Claude account billed to API credits, and an OpenCode account billed per use
(`checkIsOpenCodeAccountMetered`: signed in with an API key — OpenRouter included — or a store login whose key comes from the environment; the
detection's `meteredOpenCodeProviders` and `openCodeAccounts[].isMetered`). A ChatGPT subscription is drafted like any other rung. While the server's own
list is not there (slow or down), a provider without a stored login counts as billed per use too: only the server knows a key from the environment.

## `limitsBoard.ts`

`/limits` — the SWITCH BOARD — and its buttons `lim_c_<rev>_<i>` (a Claude account row), `lim_o_<rev>_<i>` (an OpenCode ACCOUNT row: a store login or a named login, or a
named login's sign-in row; a signed-in named login that offers no model has no row — its usage entry stays), `lim_pg_<p>` /
`lim_m_<i>` (the open model page's arrow / model) and `lim_back`; a row of an older build's board (`lim_c_<i>` / `lim_o_<i>`, no revision)
answers `accounts.stale` and redraws. The MESSAGE carries every figure; the BUTTONS carry none (they do not fit a phone's
button). Text, joined by blank lines: the usage block (`formatLimitsUsageBlock` in `utils/limitsBoardPlan.ts`: the heading `limits.usageHeading`, then — one blank
line apart — `<name> — <first usage line>` per signed-in Claude account that has a figure or a limit, then per OpenCode account that reports usage
or is at its limit
(the `getOpenCodeAccountUsage` port: the store's per-provider record, a named login's own; the limit is that of the Claude account behind a Claude Agent login, any other OpenCode limit belongs to one model and stands on its button) `openai (ChatGPT) — …`, `Second (ChatGPT) — …`; the lines are `formatClaudeProfileUsageLines`, the ONE renderer `/accounts` uses, so the wording — `⏱ 5h … 🔄 in 3h · week …`,
`⛔ at its limit until …`, `(stale)` — is never a second copy; an account that CANNOT WORK has a line by why (`<name> — 🔑 not signed in` = `account.row.loggedOut`, `🔑 sign-in expired`, `🔑 refused by the API (401/403)`, `🚫 its organization turned it off`; `limits.signedOutMark` / `rejectedMark` / `orgDisabledMark`, by `getClaudeProfileUsability`) so it never vanishes from the board; no line at all ⇒ no block and no heading), the two automatic-switching settings (read through
`utils/limitSettings.ts`, with a link to `/limits_autoswitch`; General prefixes «Defaults for all topics:») and the caption `limits.boardCaption`
(«Choose the active model:»; General `limits.boardCaptionGeneral`, «Accounts for all topics, Claude and OpenCode separately:»). Every Claude account (in `/accounts` order)
and every OpenCode account (`listLimitsBoardOpenCodeAccounts`: each provider the store serves models of and every named login of the detection, in
OpenCode's provider order, store login first — the `/accounts` order) is one full-width button labelled by `buildLimitsBoardRows` as `[✓ ]<program> · <account>` (an
OpenCode account as `/accounts` names it, `formatOpenCodeAccountButtonName`; a named login without its sign-in is `[✓ ]🔑 OpenCode · <name> · <provider>`, kind
`openCodeSignIn`, whose `lim_o_` tap calls the `startOpenCodeAccountSignIn` port) (an account by its view's display name, cut with `…` past 24 characters; the usage block names it whole; a Claude row's model page names it too, `providerName`) — the ✓ on
the active row only, no model, no usage, no ⛔; an account that cannot work and that a sign-in mends (`checkIsClaudeUsabilityMendedBySignIn`: not an organization's switch) is the row `🔑 <program> · <account>` (kind `claudeSignIn`) whose button is NOT an indexed `lim_c_` one but
`/accounts`' sign-in callback `acct_signin_<name>` (name baked in, handled by `claudeAccounts.ts`: it starts the same sign-in as 🔑 and leaves the message as it is) — never a switch target. «⏭ Skip once» (the shared `buildSkipArmedRetryCallbackData`) ends the board while a limit wait is armed.
The usage is refreshed through the `refreshUsage` port when the board OPENS (bounded, `refreshUsageWithinBudget`); a tap re-renders off the cache.
The bare command opens the board in the dispatcher's read-only lane, even while `/compact` holds the normal queue;
its taps and argument forms stay in the normal queue.

A tap in a topic: an unbound topic is told to bind a folder first; a Claude row goes through the `pickClaudeAccount` port (the `/accounts` pick: login check, then the
switch path), except the ✓ row, which opens the shared model page of the topic's account (the adapter's aliases, from `listClaudeModels`); an OpenCode row opens
that ACCOUNT's page (its models: the store catalog, or the named login's own from the detection; `handleProviderTap` with the account: one model is
switched at once unless the topic runs on it; a pick carries the account in its rung); a page pick is `handleModelPick` (see `modelPage.ts`: the short toast, `refused` keeps the page, `asked` has no toast, anything else returns to the board with the ✓ moved). In General a Claude row sets the default account (the same pick
with `isGeneral`); an OpenCode row picks for all topics (`handleGeneralOpenCodeTap`: the account's model page «… for all topics», one model at once unless it
carries the ✓, «Not set» = `lim_unset`; the `setOpenCodeForAllTopics` port → `openCodeForAllTopics.ts`), the ✓ per program, the chosen account and model in a line above the caption. Every button indexes a per-MESSAGE snapshot (`buildMessageSnapshotKey`, the newest 50); a row
button also carries the REVISION of the board drawing (every drawing stores a new one), so a tap queued from an older drawing never resolves against rows that changed
since. A tap on a message the board knows nothing about — a restart, another chat, an older drawing — answers `accounts.stale`, re-renders and never acts, and a row
button on a page (or a page button on the board) is stale too. Providers outside OpenCode's featured ones are ordered by their display name (the `peekOpenCodeProviderCatalog`
port, never starting the server), as on `/accounts`.
`/limits rebuild|clear|switch|wait …` (the old text forms) go to the `runAutoSwitchCommand` port with the board's own usage text.
The reminders setting left the board (D24); an older board's `lim_rem` row still answers and calls the `openRemindersPicker` port — the `/limits_reminders`
picker as a message of its own, the board neither edited nor re-rendered, no account touched.

## `limitReminders.ts`

`/limits_reminders` (hidden alias `/limit_reminders`) and the buttons `lrm_<minutes>` / `lrm_0` (Off) / `lrm_g` («As General»): how often an agent that launches workers is
told where the accounts' limits stand (`limitNotes/`). The screens, the codec and the value in words are `utils/limitRemindersScreenPlan.ts` (pure, in every locale); the
choices and `resolveLimitRemindersMinutes` are `limitNotes/reminderChoices.ts`. In General the picker writes `settings.json` `limitReminders.everyMinutes`
(`saveInstanceSettingsChange`; Off as `0`; a file that cannot be written is told in the toast and changes nothing, the picker keeps its buttons); in a topic it is that
topic's own choice (`state.json` `limitRemindersOverrides`, `setLimitRemindersOverride`, `null` drops it) with «As General» — the ✓ on its own choice or on «As General».
A ONE-SHOT picker, like `/bot_skills`: a tap answers and EDITS the picker into the confirmation line (`… (this topic).` / `… (all topics without their own choice).` /
`… as General — <value> (this topic).`) with no keyboard. The choice is the button's own data, so a keyboard that has gone stale still means exactly what it says;
`lrm_g` means nothing in General. Not gated on an adapter or a session; admin-only. The module also hands an older `/limits` board's reminders row `openPicker`, and
`/limits_autoswitch`'s 🔔 setting `readScope` (what a scope holds now) and `applyPickAndWord` (the one write path: the confirmation, or the unwritable file).
Nothing is told to the notes after a write: they read the interval at the moment a note is due (`getConversationLimitReminderIntervalMs` in `bot.ts`).

## `workerRoles.ts`

`/workers` (hidden alias `/worker_models`) and the buttons `wkr_*`: the bot's default CLI, model and effort per worker role an agent launches
(`utils/workerRoles.ts`; agents read it through `claude_profiles` with a `role`). ONE value for the whole bot, from any topic or General
(admin-only, not gated on an adapter or a binding); `/bot_skills`'s last row opens it too (`openScreen`). The screens and the codec are
`utils/workerRolesScreenPlan.ts` (pure, in every locale): the overview (a row per role with its value, ⚠️ on an OpenCode role whose provider or
model the catalog no longer lists, a line when the bot's skills are off, «All to built-in values» only when a role differs), a role (the four
Claude models, the OpenCode row, the five launch efforts or — for an OpenCode model with variants — «model's default» (`wkr_n<role>`, ✓ while
no variant is set) and the variants, «Built-in» only when the role differs, «Back»), the OpenCode providers (none connected → a toast that
names `/accounts`, no empty list) and the shared model page (`buildModelPageButtons`). A REPEATED-USE screen: every tap writes `settings.json` `workerRoles`
(`saveInstanceSettingsChange`; only the roles that differ from their built-in value; a file that cannot be written is told in the toast and
the screen keeps its buttons) and EDITS the message in place. A Claude model / effort button carries its value (`wkr_m<role>_<alias>`,
`wkr_e<role>_<level>`), so a stale keyboard still means what it says; a provider, model or variant button carries an INDEX into the list
remembered for that message (`rememberBoundedSnapshot`, with the role and, for variants, the model): a keyboard whose list this message no
longer holds answers «out of date — open /workers again» and changes nothing, as does a Claude effort button of a role that runs on OpenCode by
now. Ports beyond the core: `readWorkerRoles` / `saveWorkerRoles` / `getSettingsPath`, `listOpenCodeModels` (the catalog, `[]` when unread),
`getOpenCodeModelVariants` (`AgentAdapter.getCatalogModelVariants`) and `readIsBotSkillsEnabled` (the bot-wide value).

## `modelPage.ts`

The model page — one provider's models as full-width buttons, `modelPageSize` (10) to a page — shared by `/model`, the «add a fallback model» step, and the provider pages
of `/limits` and `/accounts`. `buildModelPageButtons` draws only buttons: the screen hands in the `callback_data` of its own pick (an absolute index into the provider's
list), page-arrow and back buttons (`ModelPageCallbacks`), optionally what a model is called (`formatModel`: «Opus 5.5») and a per-model suffix (`formatOpenCodeModelLimitSuffix`: ` ⛔ 14:00`); the ✓ and the arrows and the
page pill (only with more than one page) are the page's. What a tap DOES stays the screen's, so one page cannot act on another screen's snapshot.

The module also owns what the two screens that PICK A PROVIDER (`limitsBoard.ts`, `claudeAccounts.ts`) must decide identically, so a rule changes in one place:
`decideProviderTap` (no model → out of date; exactly one model and the topic is not on that provider → switch at once; else the page), `buildOpenCodeProviderPage` /
`buildProviderModelPage` (the title «<program> · <provider> — pick the model for this topic:», ✓ on the model the topic runs — `getRunningModelOfAccount`, the one «is this
provider active, with which model» rule — and the ⛔ marks), `handleProviderTap` and `handleModelPick`. A model pick goes through the `switchTopicByOperator` port and is
answered with the SHORT toast `limits.switched` («✅ This topic runs on <where>») built from the outcome's `label` — never the route's own long line, a refusal with its reason (and the
page stays), an asked hand-over question with no toast; anything but a refusal returns to the screen. Each screen keeps only its snapshot maps (bounded: `rememberBoundedSnapshot`
in `callbackMessage.ts`, the newest 50) and its callback data.

## `stt.ts`

`/stt` (hidden aliases `/voice`, `/speech`) and its buttons `stt_<action>[_<arg>…]_<revision>` (every button matches
`sttCallbackRe`, at most 64 bytes): the voice-recognition settings, instance-wide, from any topic. The main screen holds only
what is about recognition as a whole (the engine list with the local engine's short state on its row, Add engine, Language,
Close); each engine has a CARD — the common controls plus what its kind adds (a key; or, for the local engine, status, RAM, idle
exit, workers, try again, remove from list, remove model files). Idle and workers are on the local card and nowhere else. The
module renders and runs effects; WHAT a tap does is decided by pure code in `src/stt/` — `sttScreenPlan.ts` (the
screens as data, the callback codec, `reduceSttAction`: a tap → show a screen / save a config / arm an input /
run an effect) and `sttConfigEdit.ts` (the edits, validated by the same schema as a hand edit). Every callback bakes in
the content hash of the settings (`computeSttRevision`), so a keyboard from before a hand edit answers «settings
changed — refreshed» and re-renders; back / close / cancel are exempt. A save writes `stt.json`, then
`applySettingsChange` stops a sidecar the change invalidates (never starts one). The settings read through
`getResolvedSettings` (the file re-read when it changed). The text of the install progress is `stt/sttInstallReporter.ts`'s.

**Typed input** (a custom server's address, an API key) is the `/connect` pattern with its own state, private to the
factory: the next plain message of the topic answers the armed step (`checkIsAwaitingSttInput` /
`submitSttInput`, hooked into the text handler after the profile-name capture). A plausible key
(`checkIsPlausibleProviderApiKey`) is deleted from the topic the instant it is accepted and is never echoed, logged or
put into an error; an implausible one stays visible (not a secret) and the step re-arms; an address with a login in it
is deleted and re-asked. A slash command, the cancel button, a topic teardown or a 10-minute timeout (which retires the
prompt message) ends the step. While a step is awaited (`getAwaitedSttStep`) the output-trace `recv` preview is
`[redacted: speech engine key]` (key) or `[redacted: speech engine address]` (address, which may carry a login).

**Install**: «Add engine → GigaAM (local)» (offered whenever it is not in the list) — installed: it joins first and its card
opens; an install running: attach to it; not installed: a confirm screen with the cost (Cancel returns to where it was reached from: the main screen from the add menu, the local card from its «⬇️ Install») → `Install` hands the SAME message to the
install job (`installJobs.start`, the progress is edited into it and remembered in `state.json` with `shouldEnableOnDone`); the
tap handler never waits for the job. EVERY end — the tap's own continuation, a boot re-attach to a running job, a job that
finished while the bot was down — goes through `finishInstall`: on success the local engine joins the list first and the message
becomes its card (a full list or an unwritable file is said in the message, never «ready»), on failure the message shows the
error, the log tail and `Retry`; the message is forgotten last. `resumeSttInstallAtBoot` / `startSttAutoInstall` are the
boot and `stt.json`-edit entries `bot.ts` calls (`getGeneralKey` names where an `stt.json`-driven install reports). On the local
card «🗑 Remove model files» asks first (Cancel returns to the card), stops the sidecar, deletes the install and drops the engine
from the list (refused while an install runs — the card is shown again); «Remove from list» keeps the files.

## `openCodeSwitch.ts`

`/opencode2` and its buttons `oc2_start`, `oc2_anyway`, `oc2_dismiss`, `oc2_cancel`, `oc2_retry`: moving the instance to OpenCode 2, once and with no
way back. In General and for admins; elsewhere «Only in General». No menu lists the command yet. The text and the buttons for every state are one pure
plan, `utils/openCodeSwitchScreenPlan.ts`; the accounts it names come from `utils/openCodeSwitchAccounts.ts`; the work is `src/opencodeSwitch/`.

- One message follows what goes on, edited in place, over the restart too. `/opencode2` typed meanwhile takes the progress over, and the message
  before it says so.
- A tap is answered first and never waits for what it starts: the move may take hours. A button that does not fit what is now only draws its message anew.
- «Switch anyway» counts only right after the bot said that conversations cannot be read.

## `selfUpdate.ts`

`/update` and its buttons `upd_mode_<on|notify|off>`, `upd_notes_<on|off>`, `upd_check`, `upd_go_<target>`: the self-update screen of
the instance (what it runs, the automatic-update mode, the what's-new switch, what the last check saw, check now, update now). The text
and the buttons are ONE pure plan, `utils/updateScreenPlan.ts`, so the first render and the re-render after a tap cannot drift; the
module renders it, edits its own message in place and runs the effects. The controls are General's: in any other topic the same text
comes without buttons and with «Change it in General», and a write tap there is refused. A mode or switch tap writes `settings.json`
(`saveInstanceSettings` — a failed write is said whole, with the path and the errno, never swallowed); the typed forms (`/update on|
notify|off`, `/update whatsnew on|off`, `/update check`, `/update now`) do the same, a bare `/update` opens the screen. Engine
actions go through the `getUpdateEngine` port (the engine exists only after boot built it: `/update` typed before that says the
updater is still starting). «Update now» bakes the target into the callback data (`upd_go_<version or commit>` on the screen, `upd_ann_<…>` under an announcement in General — that tap answers and leaves the announcement alone instead of overwriting it with the screen), so an old keyboard never
installs another version than the one on its button; the handler answers after the work with `answerCallbackQuerySafely`. Logic that
decides WHAT updates is in `src/selfUpdate/`, never here.

## `topicCommand.ts`

`/topic [name]` and its five buttons (`topic_here_` / `topic_other_` / `topic_folder_<i>` / `topic_page_<n>` / `topic_create_`, each
with the WIZARD id baked in): open another forum topic on a folder. One in-flight wizard per `/topic` run, kept in MEMORY (a restart
drops it and its old keyboards answer «out of date»; the newest 20 live, each for half an hour). The questions are one message that
changes shape: the name (a plain message, `/topic <name>` skips it), the folder question («as here» in a bound topic, the picker at
once in General or an unbound topic), the picker, and finally the answer with the «Open topic →» link — the message is edited, so a
keyboard is always consumed. The picker is `bindPicker.ts`'s `buildBindKeyboard` — `/bind`'s own layout, create row included — with
its buttons re-targeted (`BindPickerCallbacks`) at the wizard; its folders are indexes into the list the wizard listed, so a folder
created meanwhile cannot shift them. The next plain message of the origin topic is the answer to a name question (the topic's, or the
new folder's) while the wizard holds the capture: the text handler asks `checkIsAwaitingTopicInput` / `submitTopicInput`; any
command but `/esc` — and but a bare read-only-lane one (`checkIsReadOnlyLaneCommand`), which ends no input step — ends that capture
silently (`cancelTopicInput`, called from `exitPendingInputModes`, `typedTextWaits.ts` and the
text handler's slash branch) and leaves a question that waits for a tap alone. The way out of a wizard at ANY step is the «✖️ Cancel»
row (the picker's last row, the folder question's third) and `/esc`: `cancelTopicWizard` ends the topic's newest wizard that is not yet
creating its topic, consumes its message into the notice and returns `false` when there is none — then `/esc` is the interrupt of the
agent. Asking for a name ends whatever else waits for a typed text (`typedTextWaits.ts`), `/bind`'s own folder-name question too. The folder work is the bot's: `createWorkFolder` (the validation and `mkdir` `/bind`'s «create new folder»
does) and `bindNewTopic` (`applyBinding` with the topic's name, then the usual binding welcome — no agent starts, and no collision
warning for a folder the person chose on purpose) come through ports. `createForumTopic` is the Bot API call; its refusal for want of
`can_manage_topics` shows the existing `error.tg.perm.manage_topics` hint. The link is `t.me/c/<chat id without -100>/<topic id>` (a
public group: `t.me/<username>/<topic id>`) — the topic id is the id of its creation service message, which a client opens as the
topic (`buildTopicLink`). The owner's private chat has no topics: `checkIsDmKey` answers it with a line. Whether Telegram also
delivers the bot the `forum_topic_created` service message of its own topic is not documented; the existing handler is harmless
either way: the binding exists by then, and the admin list skips bots, so nothing is auto-bound or greeted for the bot's own topic.

## `todo.ts`

`/todo` — the shared todo registry (`../../../todos/`) seen from Telegram. In a bound topic: its published list
(`renderTodoTopicView` over `getTodoListView` — in work with its clock, the queue numbered, done today; an empty list
says the agent adds items when it starts work). An unbound topic gets the bind refusal. Read-only: an item is changed
by telling the agent. The view ends with the topic's project line and «Project ▸» (`todo_prj`): the picker — «Automatic» (`todo_prj_auto`),
«Join the project of …» (`todo_prj_join_<i>`, indexes into a per-message snapshot of the candidates; an index whose
topic is gone or unbound is refused, never a neighbour joined), «Own project» (`todo_prj_own`), pages (`todo_prj_page_<n>`)
and «‹ Back» to the list (`todo_list`); a pick is stored in `state.json` `todoProjectOverrides` and re-renders the
picker. In General: every project's board and «Settings ▸» (`todo_cfg`) — the switch (`todo_on` / `todo_off`)
and the reminder's intervals (`todo_rem_<minutes>`, only the offered values are accepted), written to `settings.json`
through `saveInstanceSettingsChange` (only the tapped field), re-rendered in place; a tap outside General is refused.
