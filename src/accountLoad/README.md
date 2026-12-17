# `src/accountLoad/` — the load the bot puts on the Claude accounts

Today: the wake queue (plan `2026-12-14-account-load-and-context-caps`, scope S2) and the 30-minute re-check of the limit marks. The
places per account and the workers per conversation (S3) come later. Nothing here reads `state.json` or the clock by itself: `bot.ts`
passes the accounts' views, the conversations and the instant, and wires the callbacks.

## Why

When one account's five-hour window resets, every conversation that waited on it used to resume in the same minute (the resume of a
limit wait is `resetAt + 60 s`), each re-reading its whole context on a cold prompt cache: 200–600k tokens apiece, the new window burnt
in minutes for nothing. The queue lets those wakes go one per account per two minutes, and onto other accounts that can take them.

## The wake queue (`wakeQueue.ts`, `wakeAdmission.ts`)

ONE gate, awaited by every cold wake the bot itself starts of a SLEEPING Claude conversation, before it ensures or spawns anything:

| Bot wake | Where it waits |
|---|---|
| a usage-limit wait's resume (the retry kick) | `apiRetryKick.ts` `runApiRetryKick`, before its claim — the wait stays ARMED meanwhile |
| a scheduled run, the lost-work note | `postToSession.ts`, before each ensure (`createSessionPostDeps('bot')`) |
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

## Files

- `wakeAdmission.ts` — pure: the account tests, the candidates, the source of a move, the pass, the constants.
- `wakeQueue.ts` — the service: entries per conversation, waiters, the pass timer, open / cancel / requestPass, the waiting line.
- `limitRecheck.ts` — pure: which marks to clear, which limit waits fire.

Test windows (`CHARNESS_TEST_TIMINGS`): `wakeSpacingMs`, `wakeQueueTickMs`, `wakeWaitNoticeMs`, `wakeQueueBootSettleMs`,
`limitMarkRecheckMs`.
