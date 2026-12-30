# Moving a bot from OpenCode 1 to OpenCode 2

An instance does it once, and there is no way back. An admin starts it with `/opencode2` in General (`connectors/telegram/commands/openCodeSwitch.ts`);
no menu, help or user doc names the command yet. A bot where nobody does works on OpenCode 1 as before.

## Scenarios

- **It goes through.** An admin starts it in General. OpenCode 2 is downloaded and tried beside the version in use, the agents finish
  what they do, then every OpenCode topic is held for the moment of the restart. Afterwards the topics go on: same folder, same accounts, the
  last turns told to the new conversation, the messages written meanwhile answered. Claude topics notice nothing but the restart.
- **It does not.** Whatever fails up to the restart, a cancel, a stop of the bot, or a kill ends with the bot as it was, on OpenCode 1. A hot bot whose
  worker is not replaced within a minute too.
- **A conversation cannot be read** (its server does not start, or does not give it on a second, longer try either). Nothing has changed yet: the screen
  names the accounts and the topics that would begin without a summary, and only «Switch anyway» goes on, for those it named.
- **Something fails after the restart.** No OpenCode topic runs on a wrong account: messages are kept, the topic says why, and «Try again» does the rest.
  An account whose server does not start holds only its own topics. A binary of OpenCode 2 that is lost or damaged is downloaded again before a server
  starts.
- **An API key** is stored on OpenCode 2 before the first message of its topics goes on. A browser sign-in is made anew by the person.
- **A lost or damaged file** (`ACTIVE.json`, `switch.json`) never brings a bot whose topics were taken over back to OpenCode 1.

## The job (`switchJob.ts`), up to the restart

`checks` → `binary` → `trial` (OpenCode 2's default server beside the version in use) → `idle` (up to 2 h) → `collect` (the topics are held from the tick
that finds the bot idle) → `commit` → `restart`. It can be cancelled up to `collect`. The commit saves `switch.json` as `committed`, then writes
`ACTIVE.json`: that one renamed file decides. Both are synced to the disk, with their folder. The bot is not updated while a job or a set-up runs.

Once the bot is told to stop, no further step begins, nothing is taken back and the topics stay held: the next start does what it does after a kill.

## Every start (`startStep.ts`)

`carryOver` before any session is taken up, `finish` with the polling on. What is done is taken off `switch.json`, so a killed start is gone on with.

| Found | The start does |
|---|---|
| `ACTIVE.json` cannot be read, no `state.openCodeSwitch` | runs neither version, holds every OpenCode topic. «Try again» writes the file anew from a `committed` `switch.json` and restarts (a bot that cannot restart itself asks for it); without one it has to be mended by hand |
| `ACTIVE.json` lost or damaged, `state.openCodeSwitch` there | runs OpenCode 2, writes the file anew |
| `switch.json` is `committed`, OpenCode 2 runs | what its `open` lists: a accounts, b topics (one save of `state.json`), c keys, d OpenCode 1 servers stopped |
| any other `switch.json` | stops the trial server, deletes what was read and the file; the last try counts as `interrupted` |
| OpenCode 2 runs by an `ACTIVE.json` of a switch, no `state.openCodeSwitch` | all of a–d. What was read is found by the id in `ACTIVE.json`; a topic whose part is lost too says that its last conversation could not be read |
| the older `{ pin }` file | nothing |

- a and b are local writes: a bot away for more than a minute drops what was sent meanwhile. When one fails, c and d wait for it.
- c takes each account by itself. A topic waits for the first attempt only, and as long as its server is silent; a key that waited is tried as
  soon as the server answers. A sign-in by the person takes the key off the list, and theirs stays the one in use.
- d also runs at a start with nothing open, once the bot has switched: a server may have outlived its stop.
- OpenCode 1's own files are never written or deleted.

## For the screen

- `getStatus()` has everything to draw; the `redraw` port is called after each change of it, one call at a time.
- `start({ message, withoutSummaries })`: `null` when nothing was begun. After a failed try it is `start` again. `withoutSummaries` is what the
  person agreed to lose, after a failure of that name: accounts whose server does not start, and topics whose own conversation could not be read. What came
  up since ends the try with a failure that names it too, never taken as agreed to.
- `job.isWithDownload`: OpenCode 2 is being downloaded; not set when it is on the disk already.
- `retry()` is for `setup.failure`, `setup.silentAccounts` and `setup.openKeys`; not with `setup.isRestartNeeded`.
- `cancel()`, `listProblems()` (what `start` would refuse), `showIn(message)` and `getMessage()`: `switch.json` keeps the message shown last, and the
  start draws in it. It is the only message that is redrawn: after «Try again» on another one, the former says that it goes on there.
- `noteEndShown()`: `switch.json` keeps that the person has seen how it ended (`isEndShown`). A message deleted before that is posted anew,
  one deleted after it is not, at no later start either. `start` and `retry` begin with it unseen.
- While OpenCode 2 is being got ready the screen reads no accounts. After that it waits for them a few seconds and goes on without: a server may
  run and never answer (`openCodePeekLimitMs`, for `/doctor` and the other screens too). Before the switch it waits for the read to end, as the
  person decides by it.
- The job waits for «restarting the bot» to be shown before it restarts, 5 s at most: a message left with a «Cancel» that does nothing would stay so
  until the bot is back.
- A start redraws as soon as the polling is on, before any server is waited for: the message still says that the bot restarts.
- «Try again» on a damaged `ACTIVE.json` is `setup.isRunning` with no version running, until the restart; a second tap does nothing.
- `noteSignedIn` redraws also for an account with no key brought along: the screen names those nobody has signed in.
- The command that starts it must not count as work of the bot while the job waits for idle.

## Tests

The screen: `openCodeSwitchScreenPlan.test.ts` (every state), `openCodeSwitchCommand.test.ts` (who may tap, two taps, old messages, a cancel at any
moment), `openCodeSwitchAccounts.test.ts` (the accounts it names), `openCodeSwitchScreenE2e.test.ts` (a person's way through the built bot).

`openCodeSwitch.test.ts` kills the bot before and after, and fails, every port (`openCodeSwitchWorld.ts`); `openCodeSwitchDisk.test.ts` the files and
checks, `openCodeSwitchWiring.test.ts` what a restart waits for. The built bot, over the kit `openCodeE2e/openCodeSwitchFlowKit.ts`:
`openCodeSwitchE2e.test.ts` the way there, `openCodeSwitchStartE2e.test.ts` kills after the commit and lost files, `openCodeSwitchTroubleE2e.test.ts`
what fails after it, `openCodeSwitchHotE2e.test.ts` hot mode.
