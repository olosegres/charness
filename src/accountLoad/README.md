# `src/accountLoad/` — the load the bot puts on the Claude accounts

The wake queue (plan `2026-12-14-account-load-and-context-caps`, scope S2), the 30-minute re-check of the limit marks, and the places
per account and the workers per conversation (S3). Nothing here reads `state.json` by itself: `bot.ts` passes the accounts' views, the
conversations and the instant, and wires the callbacks; the one process listing is `/proc` (`workerProcesses.ts`).

## Why

When one account's five-hour window resets, every conversation that waited on it used to resume in the same minute (the resume of a
limit wait is `resetAt + 60 s`), each re-reading its whole context on a cold prompt cache: 200–600k tokens apiece, the new window burnt
in minutes for nothing. The queue lets those wakes go one per account per two minutes, and onto other accounts that can take them.

## The wake queue (`wakeQueue.ts`, `wakeAdmission.ts`)

ONE gate, awaited by every cold wake the bot itself starts of a SLEEPING Claude conversation, before it ensures or spawns anything:

| Bot wake | Where it waits |
|---|---|
| a usage-limit wait's resume (the retry kick) | `apiRetryKick.ts` `runApiRetryKick`, before its claim — the wait stays ARMED meanwhile |
| a scheduled run, the lost-work note, the note about withdrawn questions | `postToSession.ts`, before each ensure (`createSessionPostDeps('bot')`) |
| a wake-up of an open request (re-prod, restart wake), an answer-tail reminder | `requests/wakeUpEngine.ts` `coldWakeGate`, outside the sweep |
| an account wait's release | `bot.ts` `releaseAccountWait` |

A PERSON's message is never queued (a Telegram message, a command, a tracker requester's comment or hand-over): its cold wake is only
logged. `coldWakeCallers.test.ts` names every caller that brings a session up; a new one fails it until it is named.

**No slot needed** (the gate returns at once, `goNow`): a conversation that is live or starting, not on a Claude backend, with nothing
to resume, or WARM — its model called less than 55 minutes ago (the later of its last turn's end and its last compaction; with neither
kept, its transcript's last model call) — on an account that can take the wake.

**The account tests** (`wakeAdmission.ts`):
- `checkIsAccountUsable`: signed in, not refused by the CLI, no limit mark ahead, API credit left — decides whether an operator's pick
  still pins, and the source a move is recorded with;
- `checkCanAccountTakeWake`: usable, the five-hour window below 90 % (`claudeLaunchSessionCeilingPercent`) and no weekly window the
  conversation's model drains used up — decides admission and the warm no-op.

**One pass** (`planWakeAdmission`): in the order priority rank first (a tracker issue's, `trackers/priority.ts`; a topic ranks `0`), then
the moment the wake was held (a limit wait: when it fell due; an account wait: when it began; any other: when it came), each wake goes on
the first of its candidate accounts that admitted no cold wake in the last two minutes. Several accounts admit in parallel; a wake none of
whose accounts is free waits and holds back nobody. Its candidates (`getWakeCandidateAccounts`): a conversation that KEEPS its own
account — the OPERATOR pinned it there (a pick of `/limits`, `/accounts` or during a limit wait, on a usable account), or its automatic
switch is OFF on an account it can still sign in to — has only its own, as soon as that can take a kept wake
(`checkCanAccountTakeKeptWake`: usable, no weekly window the model drains used up): the five-hour ceiling does not hold it back, the
toggle means «stay on this account»; its spacing still applies (agent, decided by the manager in review 1 of S2). Any other: its own account (or, for a limit wait aimed at another rung, that rung's) while it can take the wake, then every other
account that can, in the `/limits` list's order (a list with no Claude rung: the launch rank of the subscription accounts).

**A wait for an account has a rule of its own** (`ClaudeAccountWaitRule`, kept with the wait in `state.json`; TGC-149). An account on
which no agent started is left out for an hour (`failedStartHoldMs`; a round of the accounts comes every few minutes), and while it is the
one the conversation resolves to, the account its work stopped on counts as the conversation's own. After a person's pick that failed, no
account paid per request is a candidate: the topic was told that the bot goes to none by itself. The wait ends once an agent is up, never
before the start: a start that fails leaves it standing, with that account left out.

**Who made an account pick** (`state.json` `claudeProfileOverrideSources`): `operator`, or the bot's `limit`, `signIn`, `spread`. Only
`operator` pins. A pick made before the sources were kept reads as the operator's in a topic and the bot's in a tracker issue. A wake
admitted on another account than the one the conversation resolves to records that account as its own pick before the spawn (`signIn`
when its own is signed out or refused, `limit` when limited or out of credit, else `spread`), so it stays there like after a limit move
and the per-spawn sign-in move never fires behind the queue. The retry kick records it itself: a wait aimed at a Claude rung takes the
admitted account with the rung's model.

**When a pass runs**: on every wake that joins, when an account's two minutes end, when a limit mark ends, after every usage poll, when an
account is usable again (a sign-in, a refusal ended — a new login, or a real model answer of a process started after a signed-out / bare 401 / 403 refusal: on a one-account instance a wrongly refused account would otherwise hold every bot wake until a sign-in), when the re-check clears a mark, and every 30 s while anything waits. A conversation
that needs no slot any more (a person woke it meanwhile) is let go without one. A pass reads the accounts' views once for every waiting
conversation (`beginPass`), and nothing when nothing waits; a conversation whose reading throws is logged and left waiting, a callback that throws is logged, and a pass
that fails arms the next one: nothing a pass meets stops the queue or reaches the bot's process as an uncaught error.

**What ends a wait**: a person's message to a conversation waiting for an account (its wait ends; the queued release resumes nothing),
`cancelApiRetry` (a person took over a limit wait, a release), a release (`/new`, `/quit`, `/quitall`, leaving the folder:
`releaseConversationIds`, which also clears the account wait). A waiter told `cancelled` resumes nothing of its own; a scheduled run or a
wake-up goes on with its ensure as before.

**Restart**: the queue is memory only. After a boot it admits nothing for 10 s (`wakeQueueBootSettleMs`): the restored limit waits' kicks
and the persisted account waits (`claudeAccountWaits` now keep when each wait began; an older bare key reads as begun at the boot) join
first, so the oldest still goes first. The two-minute spacing starts afresh.

**The wake-up engine** delivers a queued wake on its own, never inside the sweep that decided it, and does not sweep that conversation
while it waits: a queued wake is an await — no failed wake is counted and no give-up is raised meanwhile.

**Visible**: nothing in a Jira issue. In a topic, once a wake has waited 10 minutes, ONE silent line, `⏳ Waiting for a free account: N
ahead`, edited when N changes and deleted when the wait ends. Its steps run one after another per topic (a change while the first post
still waits for the send pacer edits that post); its message id is kept in `state.json` (`wakeWaitNotices`), so a line a restart left is
reused by the same conversation's wait, and deleted once the queue opens if that conversation no longer waits. A new line is posted only
when the old one is gone; an edit that failed otherwise keeps the id for the next change.

**The lost-work note** (`utils/lostWorkResume.ts`) is a bot wake too: its record stays in `state.json` while the post waits for its slot
and is taken only at the write; the topic's lost-work line is posted before the resume, never behind the queue. It is told ONCE: a
person's prompt may carry it meanwhile, so the post is still due only while the record is there and no prompt carries it right now
(`checkIsStillDue`, read before each ensure, each limit hold and the write — a note told meanwhile is neither held, nor written, nor worth
a second ensure); a limit hold keeps the note as the record is at the hold. A resume is marked in flight in `state.json`
(`lostWorkResumesInFlight`) while it runs, and the mark goes when it ends, whatever the outcome: a boot starts again, through the queue,
exactly a resume a restart cut short (the mark and the record still there) — never one that failed, whose note the topic's edited line
leaves to the next prompt; a mark whose record is gone is dropped.

**Log** (`[account-load]`): each admission (`admitted after <s> s: <key> on <account>: context <n> tokens, five-hour <p> %`) and each
person's cold wake, then at the next usage poll the account's five-hour window again; each move the queue records; each re-check that
clears a mark and each limit wait it fires.

## The limit re-check (`limitRecheck.ts`)

At most every 30 minutes (after a usage poll; the poll itself stays every 10 minutes), an account marked limited whose usage figures —
fresh, read after the mark was set (`ClaudeProfileRecord.limitedAt`; an older mark without it counts as set at the boot) — show both
shared windows (five-hour and weekly) below 100 % loses its mark. Then the conversations waiting for an account go on, and every armed
limit wait that may resume on a cleared account fires now — one on it, one aimed at it, and, with its automatic switch ON, one whose chain
holds it (`listLimitWaitsToFire`); with the switch OFF a wait keeps its own account. All of them through the wake queue. Switching stays
per conversation: nothing here moves a conversation that runs.

## Places per account and workers per conversation (S3)

Two settings (`settings.json` `accountLoad`, `/limits_autoswitch` in General; both Off in the package): `maxPerAccount` — at most this
many **places** in use at once on one Claude account; `maxWorkersPerConversation` — at most this many detached **workers** one
conversation runs at once. `0` = off.

**What counts** (`occupancy.ts` `countOccupancy`, the ONE count the bot and the CLI both make, over the same ITEMS):
- a place: a conversation of the bot's whose turn runs (`checkIsWorking`: a turn, background work, input not taken in, a compaction) on
  the account its process runs; a live `claude` worker process started under the account; a live reservation of it. A sleeping or idle
  conversation counts nothing;
- a conversation's workers: its live marked worker processes (any CLI; its workers' workers inherit the mark) plus its live
  reservations. The conversation itself never counts.

**A worker is one agent, not one process** (`workerProcesses.ts` `readWorkerCommand`, the ONE classifier — `/sleep` asks it too,
`utils/sleepPlan.ts`): `claude` in print mode (the binary, or `node` / `bun` running Claude Code or a `claude[.js|.mjs|.cjs]` launcher)
that is not a json-stream conversation (`--input-format stream-json`: a topic's or an issue's own agent, this instance's or another's), or
`opencode run` (the native binary, or `node` running the npm launcher) — never a shell (`bash -c '… claude -p …'`), an interactive
`claude`, `claude auth status` or `opencode serve`. Two processes with the same session id (`--session-id`, `--resume` / `-r`;
`--session` / `-s`) are one worker, and so is a process whose DIRECT parent is a worker of the same CLI with the same mark (or both
none): the npm launcher and its native child. A sub-worker launched through a shell or `setsid` counts on its own. Its id: the session
id, else `pid:<top pid>`. Its account: `CLAUDE_CONFIG_DIR`, unset: `.claude` of the process's OWN `HOME` (the bot's `~/.claude` =
`default`, a profile folder = its id, any other folder = no account of the bot's: another instance's or a test's worker), `claude`
only — an `opencode run` worker holds no account place. The bot's own conversations never count (their session ids; a `--settings` file
inside the data dir). Only this OS user's processes; off Linux no workers are counted (one log line). The listing is cached 10 s.

**The mark** (`conversationMark.ts`): `CHARNESS_CONVERSATION_ID` = the first 16 hex of sha256 of the conversation's key — opaque, no
chat id in a process listing. The json-stream / per-turn wrapper sets it (`buildWrapperScript`), so every process the conversation
starts inherits it. OpenCode (one server per folder) and the frozen tmux backend get it in the `claude_profiles` answer's
`workerEnvironment` (the asker named by the token's `thread:` scope, the folder's one bound topic, or `threadKey`); the delegate skills put it
on the launch line. An ask that cannot tell its conversation (a folder of several topics, no `threadKey`) gets a pick with no mark and no
cap (one log line). A worker with no mark (`env -i`, a tmux server) counts for no conversation (logged once).

**Reservations** (`reservations.ts`, 3 min, memory, the MCP tool only): an answer a worker launches from — a Claude pick, a resume's
account, an OpenCode ask (no Claude place, `account: null`) — holds its place until the worker it was asked for is listed, or 3 min
lapse; nothing for no pick, a busy reason, `worker.unavailable` or a hand-over (the re-ask reserves). Used up by: `replaces` set (a
resume) — the first NEW process carrying that session id (same id, new pid is new); else the owner's first new marked worker, on any
account or CLI; with no owner, any new `claude` worker on its account. Another conversation's worker never uses one up; each worker uses
up one at most (the one that replaces its id first, else the oldest). A reservation stands in for its `replaces` worker only while no
listed worker carries that id (in its account's places: while none runs on the same account) — one worker counts once at every moment.

**One ask** (`claudeProfilesAsk.ts`, pure, wired by `bot.ts` `listClaudeProfilesForAgent` and shared with the CLI): its kind (an
OpenCode ask, below), its asker (the mark; its own running turn), the load it ranks with, what the answer carries (`workerEnvironment`;
`claudeAccountSettings`, the `--settings` that keep a worker on the account's own sign-in, and `claudeUnsetEnv`, the metered
`ANTHROPIC_API_KEY` unless it is the key of the gateway the main account goes to, and the asking agent's own `CLAUDE_CONFIG_DIR` when the
main account is picked for a worker of an added one, `utils/claudeAccountSettings.ts`; at
the workers cap no `worker` and no OpenCode accounts) and the place it holds (`planClaudeProfilesReservation`, the rules above).
The main account counts as signed out for an agent on an added one whose workers would find no sign-in there
(`getClaudeViewsForAsker`: only the machine's environment signs it in).

**One ask's exclusions**: the worker it resumes (`resumeSessionId` / `--resume-session`, any non-empty id, never UUID-checked) and a
reservation that replaces it; the MCP asker's OWN running turn on its account (it ends right after the launch). At most one place over
the cap, for the seconds until that turn ends.

**The rank with places** (`utils/claudeUsage.ts`, optional inputs of `getClaudeLaunchOrder` / `getClaudeLaunchPick` only; the shared
`sortClaudeProfilesByLaunchRank` and every limit / sign-in move are unchanged — a place count never refuses those): full accounts
dropped; fewest places in use → the own account (tie-break) → the soonest weekly reset → five-hour room. Only places stop a launch →
`accountsBusy`, `nextAvailable` null. A warm resume whose own account is full waits 10 min after its last run (`accountsBusy`), then is
handed over — the plan's ONE warm wait, `claudeWarmPlaceWaitMs`, which a warm bot wake waits too. The asker's workers at the cap → `workersBusy`, checked first: no pick, no resume advice, no `worker`, no OpenCode accounts.
An OpenCode ask (a role whose default is OpenCode, or `model: "<provider>/<model>"`) ranks without places and never meets `accountsBusy`.
The accounts note (`limitNotes/`) ranks by limits only: a place churn never changes it.

**Where an account is chosen with places**: a bot wake in the queue (candidates ranked by places, full ones left out; a WARM wake whose own
account is full waits 10 min for it, then is ranked like a cold one; an operator's pin runs there over the cap; auto-switch OFF waits for
a place on its own account); a PERSON's start or cold wake (`accountChoice: 'person'` of `ensureAgentSession` — a message, a voice note, a
file, a tracker requester's post, `/claude` — and a first `/claude` on a topic with nothing to resume; `wakeAdmission.ts`
`getPersonStartAccount`: never held — a warm one keeps its own account while that has a free place, else the head of the rank, or its own
over the cap; recorded `spread`; its cold wake is logged on the account it then runs on); `claude_profiles` and `charness
claude-profiles`. The bot's wakes and a person's start rank the same way as a worker's pick — the places step is the ONE
`rankClaudeAccountsByPlaces`, the order behind it `getWakeMoveOrder`: fewest places in use → the own account → the launch order the workers
get (the list's API-billed accounts first, then the soonest weekly reset, then the most five-hour room), over the accounts the `/limits`
list allows. With no per-account cap the queue keeps S2's order (the own account, then the list's order). Either way an API account past
the operator's expiry day (`listExpiredApiProfileNames`) is never a move target, as the launch order never names it. The person routes:
a message, a voice note, a file, a tracker requester's post, `/claude`, `/new`, a `/resume` pick (the same conversation keeps its account; another one is warm off its own
transcript), `/schedule`; not `/compact`, `/model`, `/effort` on a sleeping topic (they act on the conversation, like the re-spawns the plan
keeps on their account); a BOT prompt that finds the conversation asleep after its
own gate (`deliverPromptOrBuffer`'s wake told `isPersonInput` false) takes the plain ensure — never a person's choice.

**A person's start holds its place** (`service.ts` `holdStart`): the account chosen counts as a running turn from that moment — before
anything awaits — until the conversation's turn is listed running (then the turn counts), its turn ends, or `personStartHoldMs` (2 min)
lapse. So person starts that come together (a tracker poll handing over several issues) each see the places the ones before them took.
A conversation's OWN hold is left out of the count that decides its own next start (`count`'s `leaveOutStartHoldOf`): a `/resume` back
within 2 min of a `/new` is judged with the place its `/new` held, and the decision's hold replaces it. Never on any other spawn: a live
conversation's next turn, a `/model` or `/effort` re-spawn, an operator's switch, a limit move keep their account.

**The snapshot** (`snapshot.ts`): `DATA_DIR/account-load.json`, the ITEMS (turns by account, workers `{ id, mark, account }`,
reservations `{ account, mark, replaces }`) and the caps in force, rewritten every 30 s while the bot runs and at once on a change. The
CLI counts it with the same function, the asker being the mark in its own environment; missing or older than 60 s → limits only, one
stderr line. The CLI reserves nothing.

**When a place frees** (`service.ts`): a turn end (`noteTurnEnded`, which also drops that conversation's start hold), a start hold
lapsed, a worker gone (the 30-s tick re-reads `/proc`), a reservation lapsed — the wake queue
runs a pass. **Log**: `[account-load] places <account> <n>/<max>` and `[account-load] workers <conversation> <n>/<max>` on each change.

## Files

- `wakeAdmission.ts` — pure: the account tests, the move order, the candidates, a person's start, the source of a move, the pass, the constants.
- `wakeQueue.ts` — the service: entries per conversation, waiters, the pass timer, open / cancel / requestPass, the waiting line.
- `limitRecheck.ts` — pure: which marks to clear, which limit waits fire.
- `workerProcesses.ts` — which processes are workers (the one classifier, `/sleep`'s too) and how each counts once; the `/proc` reader.
- `claudeProfilesAsk.ts` — pure: one ask for a worker — its kind, its asker, its load, its answer, the place it holds.
- `occupancy.ts` — pure: the places per account and the workers per conversation, with one ask's exclusions.
- `reservations.ts` — the held places, who uses one up.
- `snapshot.ts` — `account-load.json`: write, read, freshness.
- `conversationMark.ts` — the conversation mark.
- `service.ts` — the live count: cache, reservations, person starts' holds, logs, the snapshot, the wake queue's nudge.

Test windows (`CHARNESS_TEST_TIMINGS`): `wakeSpacingMs`, `wakeQueueTickMs`, `wakeWaitNoticeMs`, `wakeQueueBootSettleMs`,
`limitMarkRecheckMs`.
