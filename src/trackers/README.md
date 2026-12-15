# `src/trackers/` — what every tracker connector shares

Today: the cap on tracker task agents (decision D10) and the priority order of its wait list. Nothing here knows Jira, Telegram or a
connector's wire format: a connector passes a `SessionKey` (and a priority it mapped itself) and gets a decision.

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
  answers only holds none; a request the wake-up engine gave up on (`isWakeStopped`) holds none (its alert is out and the issue handed back).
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
raising the priority is the lever. A working conversation is never stopped, re-queued or moved for a higher priority.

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

Wired in `bot.ts` once the request ledger is loaded; the Jira side is `connectors/jira/README.md` («The cap on task agents»), the screen
`connectors/telegram/commands/README.md` (`taskAgents.ts`).
