# `src/trackers/` — what every tracker connector shares

Today: the cap on tracker task agents (decision D10), the priority order of its wait list, the top-priority PAUSE (S4b) and the
per-project BALANCER (S4c). Nothing here
knows Jira, Telegram or a connector's wire format: a connector passes a `SessionKey` (and a priority it mapped itself) and gets a decision.

## The cap (`taskAgentLimit.ts`)

`/task_agents` (General) and `settings.json` `taskAgents.maxConcurrent` set how many tracker conversations may work on a hand-over at
once, for the WHOLE bot. One value, read in this order, the first that is set wins: General's value (`state.json`
`taskAgentsMaxConcurrent`), `settings.json`, the built-in default `5`. `0` = no limit (a value, not «never chose»); a typed or hand-edited
number is a whole number up to `taskAgentsMaxConcurrentUpperBound` (100). The cap is read at every question, so a change applies at the
next hand-over with no restart.

## The slots and the wait list (`taskAgentSlots.ts`)

**A scheduled fire holds no slot and is not held by the cap, on purpose.** A job an agent armed (a watch, a one-shot) resumes the
issue's agent in its conversation whether or not the issue holds a slot — after the hand-over's final answer, or during a request that
holds none (a mention, one the rules gave up on) — as a Telegram topic's fires have no concurrency cap either. The cap bounds
hand-overs; the number of scheduler wakes is not limited at all (a separate, later task if it ever must be).

- **A slot is a tracker conversation with an open hand-over request** (origin `trackerEvent`) — or an open mention request that may
  act (`trackerMention` whose origin carries `actingMentionAttribute`, `mayAct: 'true'`: it may start a build like a hand-over;
  `checkIsSlotHoldingOrigin`) — counted off the request ledger on every question — nothing about the running agents is stored, so a
  restart cannot get the count wrong. One conversation holds ONE slot however many requests it has open; a mention request that
  answers only holds none; a request the wake-up engine gave up on (`isWakeStopped`) holds none (its alert is out and the issue handed back);
  a PAUSED request (`isPriorityPaused`, below) holds none (`checkIsSlotHoldingRequest`).
- **`checkIn(key, triggerId)`** → `granted` (the conversation holds a slot already, or it is within the free slots counted from the head of
  the list) or `queued` (it joins the list; `isNewlyQueued` is true once — the moment to say so). A grant is a RESERVATION until
  `noteStarted` (the request is open: the ledger counts it) or `noteStartFailed` (opening it failed), so two connectors polling at once
  never share the last slot. A failed start gives the slot back and keeps the place, but a place whose last start failed does not count as
  AHEAD of the places behind it (one broken issue never holds the others up), and the `taskAgentStartFailureLimit`th (3) failure in a row moves
  it to the end of the list — behind the other places of its priority —, logged once (`[tasks] … failed to start 3 times in a row`); the failure counts are memory only, so a restart gives
  every place a fresh start.
- **The list is ONE for every connector**, `state.json` `taskAgentWaitList` (`TaskAgentWaitEntry`: conversation key, the waiting
  trigger id, when it joined), flushed when it changes — a restart keeps the order. It is kept in the order the places came; every
  question orders it by priority first (below), so FIFO holds within a priority. A place whose conversation holds a slot already does not
  count; `pruneWaiting(platform, …)` and `dropWaiting` take out what a connector no longer vouches for (`dropWaiting`'s optional filter on
  the waiting trigger id lets a connector that waits on several kinds of trigger — a hand-over, a comment, a mention — drop only the kind it
  decided on); `dropUnserved` takes out the places of a connector this process does not serve (they could never start and would hold up the
  others). `listWaiting(platform)` names a connector's places with their triggers, in the order they start.
- **`onSlotFreed`** wakes the listeners — a connector polls at once instead of at its next interval — while somebody waits, when a slot may
  have freed or room appeared: the ledger's `onRequestClosed` (through `noteRequestClosed`: a hand-over closes for good; one merely replaced
  by a newer one of its conversation frees nothing), the ledger's `onRequestWakeStopped` (through `noteRequestWakeStopped`: the wake-up engine
  gave up — the request stays open but holds no slot), and a raised cap. The cap is read at every question; a read that is not a poll's own
  check-in (`getStatus`, which the `/task_agents` screen calls, and `noteLimitMayHaveChanged`, which `/task_agents` calls after writing
  General's value) wakes the listeners when the cap went UP since the last read. A hand edit of `settings.json` is found by the first such read,
  or by the next poll's check-ins, which honour it directly.

## The priority order (`priority.ts`, `notePriorities`)

The places start by PRIORITY, then oldest first. No new setting, and no aging: a low priority waits as long as higher ones keep coming —
raising the priority is the lever. A working conversation is never stopped, re-queued or moved for a higher priority — except by the TOP
level (below).

- **The rank** (`TrackerPriority` `{ rank, label, isTop }`, `types.ts`): a connector maps its tracker's priority to its place in the
  tracker's ORDERED list, counted from the middle — `createTrackerPriority(index, count, label)`: Medium of Highest … Lowest is `0`,
  above it `-1`, `-2` (sooner), below it `1`, `2`; of an even list the lower of the two middle levels is `0`, so an issue without a
  priority never ranks above an explicit upper-half one. `isTop` marks the list's first entry. No priority, a priority the list does
  not name, a connector that tells none and a Telegram topic all rank `0` (`defaultTrackerPriorityRank`).
- **The order** (`compareWaitPlaces`, `orderWaitPlaces`): rank, then the place in the persisted list. A NEW place is appended to the
  list, so it lands behind every place of its priority or a higher one and ahead of every lower one; its position, the grant and the
  queued answer's `aheadCount` count from there. The 3-failed-starts move goes to the end of the list, i.e. the end of its own priority.
  `checkIn`, `getStatus` (`waitingByLabel`: the waiting places by priority, highest first) and `listWaiting` read the same order.
- **`notePriorities(readings)`**: a connector's poll tells the slots each issue's priority as it read it, BEFORE it decides those issues,
  so a change and a freed slot in one poll are decided with the new priority — and it asks for the slots in this same order (by
  priority, then as read), so a higher-priority newcomer is decided before a lower place that waits already and takes a slot freed in
  that poll. A change is stored in `state.json` `trackerPriorities` (by conversation key, with `seenAt`; flushed; absent = no
  priority), so a restart orders the list the same before the first poll; a waiting conversation whose rank changed is logged with
  both ranks (`[tasks] <key> priority Low (rank 1) → High (rank -1), re-ordered`; after the site's list is read at last, only the
  rank moves: `High (rank 0) → High (rank -1)`). A conversation the poll does not read keeps its last-read priority. `prunePriorities` (at boot) drops the record of a conversation with no wait place, no open request
  and no session record.
- **`getConversationPriorityRank(key)`**: the rank a conversation waits with — the port other queues order by.

## The top-priority pause (`priorityPause.ts`, `taskPause.ts`, S4b)

The one exception to «a working issue is never stopped»: a TOP-level place (the tracker list's first level, `isTop`) the free slots do
not reach PAUSES one working conversation in its own `checkIn` and takes the slot that freed — no setting, no question to anyone.

- **Who may pause**: `checkIn(key, triggerId, { mayPause: true })` — a connector passes it for a hand-over's and a comment's place, never
  for an acting mention's (that place waits first in line). Once per place (`isPauseSpent`, written with the taker's place): a top place
  whose start then fails pauses nobody again and waits by the list order, so a start that keeps failing never pauses issue after issue.
  Several top places pause one victim each, in whatever order the poll meets them; a place that a free slot reaches simply starts.
- **The victim** (`pickPauseVictim`, pure): a conversation whose slot comes from a HAND-OVER the poll under way or the last complete one
  found handed (`notePriorities` readings carry `isHanded` and the poll's `pollId`; `pruneWaiting` completes a poll; memory only), not of
  the top level, ranked strictly below the taker, not protected — first one of a crowded project (two or more running: its project keeps
  running), then the LOWEST priority, then the LATEST start. Its own start never protects it (the newest start has worked least); a
  person's word stamped after its start (`lastPersonWordAt`, by the request ledger at a person's request and by a requester's comment), or a
  resume (`resumedAt`), protects it for `taskPauseProtectionMs` (30 min). The start (`startedAt`) is carried by a request that replaced one
  of the same requester. None eligible → `queued`, first in line, and every poll looks again.
- **The step**: ONE synchronous step marks every open request of the victim paused (`isPriorityPaused`; its slot-holding ones are the pause
  place's `pausedRequestIds`), writes the victim's PAUSE PLACE (`triggerId` `pause:<first id>`, `pauseReason`, `isNoticePending`) at the
  head of its rank behind that rank's earlier pause places (the first paused resumes first), writes the taker's place spent and reserves
  its slot — then one flush, then `onConversationPaused` (the wind-down, never awaited). `[tasks] <key> paused for <taker> (top): …`.
- **A pause place** is never known by its trigger: a newer trigger of its issue rides it (keeping the ids); `dropWaiting` only puts its
  `pause:` trigger back; `pruneWaiting`, `dropUnserved` and `cancelPause` remove it — the cancel path, told through `onPauseEnded`
  (`isCancelled`) after the change; a paused request that closes by itself (not superseded) leaves its ids, and the last one gone ends the
  place (`onPauseEnded`, not cancelled); `noteStarted` (its resume, or a newer request's start) removes it and ends nothing. `listPaused`,
  `getPausePlace`, `restorePausePlace` (boot), `getStatus().pausedCount`.
- **The rest of its life** is `taskPause.ts` (`TaskPause`, over ports): the 5-min wind-down (the in-turn notice — Claude's mid-turn inbox
  `pause` section, OpenCode a queued note, tmux an interrupt — then the interrupt as `/sleep` does it), the stop step once no turn runs
  (a context above 200 000 tokens compacted once, never in a limit wait; the FORCED stop; with the agent's own background work the stop
  first and the compaction through a resume; the lost-work note kept for the resume; a non-limit retry cancelled), the pause comment
  (retried at the next polls, 5 tries per process), the RESUME (one flushed step, then ONE continue prompt — `isResumePromptPending` until
  it is written: the turn probe blocks every engine wake and every post is held for it; through S2's wake gate unless a person's word
  rides it; into an armed limit or account wait no prompt, the pause note rides that wait's resume), the LIFT for a newer slot-taking
  request (before it is created), the END without a resume (flags cleared, paused requests closed `cancelled` on the cancel path, every
  held item released to its own path by kind) and the boot's checks. After a resume, a lift and
  an end, what was kept meanwhile because OpenCode was not ready (`../openCodeHold.ts`) goes on (`handOnKeptPrompts`): nothing else
  opens that queue then. Nothing wakes a paused conversation but its resume: its posts are held
  (`utils/limitHeldPromptQueue.ts`, pause items with their kind), the wake-up rules read it as stopped, S2's gate and the limit kick wait
  for the pause (`awaitPauseLifted`). The stop step runs one recheck (5 s) after the turn's end or the wind-down's interrupt: the CLI
  reports a background task the turn left running only after its result, and nothing in the stream orders that frame before the
  interrupt's end. After the interrupt that recheck stops the process even if the turn still runs, as `/sleep` does. Once the wind-down
  ran out, the recheck a turn's end armed ends the wait too: a turn that started again by then is interrupted, never waited for. The
  interrupt runs once per wind-down: a recheck due while it is awaited does nothing, and its own end arms the final recheck. At boot a
  live paused process is decided only once its adopted process replayed the downtime (`awaitAdoptReplay`), and a turn running then gets
  only what is left of the 5 minutes, counted from the earliest `pausedAt` of its paused requests — none left: it is interrupted at
  once; a restart never grants them again. The boot's checks run, awaited, before the adopted sessions are read (`runSessionBootPhase`):
  from that read to the MCP heal nothing may wait, or a replayed turn end stops an adopted per-turn process before the heal asks it.

## The per-project balancer (`projectBalance.ts`, S4c)

`settings.json` `taskAgents.projectBalance` (absent = off; General's `/task_agents` row writes it, `getIsProjectBalanceOn` reads it at every
question). Off: today's order, no offers, `decideOffer` answers `off`. A project is `platform:space`; a STARVED project has a place in the
list and no running issue (a slot held, a reservation counted); a CROWDED one runs two or more.

- **The fair order** (`orderBalancedWaitPlaces`, used by `checkIn`, `getStatus`, `listWaiting`, `listPaused`): rank first, then a starved
  project's places, then the list order. A pause place keeps the head of its rank among the places of projects that run something.
  A queued answer carries `isProjectBalanceOn` (the queued comment's clause).
- **The offer**: `listOfferPlaces(platform, checkIsHandOverPlace)` names, per starved project, its first hand-over place of an issue a poll
  found handed (`findOfferPlaces`), with no offer (open or failed) and no «wait» — none while another place of the project has one pending; a
  «wait» passes it on to the next place; never a top-level issue (A1's), never a place with no issue to pause. The connector writes the offer
  through the place's own agent and records it (`noteOffer`, persisted with the list, flushed: `TaskAgentOffer` — `offeredAt`, the
  requester, the request and the comment, `state` `open` / `failed` / `ended`, the answer, the victim). The victim (`pickBalanceVictim`): a
  running hand-over issue of a crowded project, not top, NOT of a higher priority than the waiting issue, not protected (Terms of
  `priorityPause.ts`) — the NEWEST start (`getOfferVictim`).
- **The offered victim stays** (`pickOfferedBalanceVictim`): the issue the offer comment named (`victimKey`) is the one the queue picture
  shows, a «take» chooses and the take pauses, as long as it may still be paused (`listBalanceVictims`) — after a «wait» too; once it no
  longer qualifies, a fresh pick stands in for it.
- **The answer** (`decideOffer(key, 'take' | 'wait', by)`, the `task_queue_decide` tool): `taken` (the victim chosen now, kept on the offer; the
  listeners woken), `waiting` (the offered victim kept on the offer), `notNeeded` (a free slot reaches the place, or its project runs an issue), `noCandidate` (a «take» stays and acts
  once a victim qualifies), `off`, `noPlace`. A place with an unspent «take» that no free slot reaches, its project still starved, pauses ONE
  victim in its own `checkIn` (the chosen one while still eligible, else a new pick; reason `balance`) and takes that slot — even behind places of
  a higher priority, which keep their turn for the free slots; then the take is spent.
- **Ends**: an open offer and a «take» end (`state: 'ended'`, a «wait» kept) at a check-in that finds the project running an issue again, or
  with the balancer off — logged `[tasks] <key> offer: ended (…)`; the place may get a new offer later. The offer goes with its place (a start,
  a prune). `getQueuePicture(key)` is what `task_queue` shows (`taskQueueText.ts`) — its offer names the issue a «take» would pause now; `getStatus` adds `runningByProject`, `openOfferCount`,
  `isProjectBalanceOn`; `describeWaiting(key)` is a queued answer for a place's plain queued comment, nothing reserved.

Wired in `bot.ts` once the request ledger is loaded; the Jira side is `connectors/jira/README.md` («The cap on task agents»), the screen
`connectors/telegram/commands/README.md` (`taskAgents.ts`).
