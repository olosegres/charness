# `src/connectors/telegram/` — the Telegram connector

The only place that imports the Telegram library (`platformBoundary.test.ts` enforces it; `bot.ts` is the one
documented exemption). It translates telegraf updates into the core's `InboundEvent`s and the core's semantic
`OutboundContent` into messages, edits, pins, keyboards and typing actions. It owns the frozen
`"<chatId>:<threadId>"` key spelling (`sessionKeyCodec.ts`) and the HTML dialect.

- **Membership lookup must REJECT when it cannot answer**, never resolve `[]`: `AdminCache` stores an empty
  answer as fresh and would lock everyone out for the whole TTL. An admin-status change in the served space
  invalidates the cache at once (`checkShouldInvalidateAdminCache`).
- **An asterisk of an agent's text is emphasis only by the rules in `renderAsteriskEmphasis.ts`** (its header says why CommonMark
  is not enough): `19*21`, `*.ts`, `COUNT(*)`, `char *p` stay as written. Every agent text goes through it —
  `renderAgentHtml` for answers, `renderAgentEmphasisHtml` for the lines of a question. Never match a pair of `*` anywhere else.
- **`bindPicker.ts`:** the `/bind` folder keyboard (create row, folder grid, paging), a leaf module `/topic` reuses with its
  callbacks re-targeted (`BindPickerCallbacks`).
- **`groupWelcome.ts`:** the greeting General gets when the bot is added to the served group (`my_chat_member`). It opens with
  one sentence that greets and names the bot — no title line, never a version; no BotFather
  privacy step — a group admin receives every message — so `/doctor` checks the privacy flag only for a non-admin bot.
- **`telegramFileSource.ts`, `localBotApiFile.ts`:** a self-hosted Bot API server run with `--local` hands a voice note or a file over
  as the absolute path on its own disk; `getTelegramFileSource` keeps that path as it is (never through telegraf's `file:` link, which
  decodes a `%` in it into another path) and `fetchTelegramFile` copies it, giving up when nothing comes for the download's
  timeout and refusing new copies at once while a read that gave up is still blocked (`utils/download.ts` `copyLocalBotApiFile`;
  `downloadFile` itself refuses `file:`). When the bot cannot read it (that disk is not
  its own, or it may not read the folder), the voice or file answer says what to fix in plain words — never the path, which holds the
  bot token.
- **`bootTelegramCall.ts`:** the Bot API calls `bot.ts` makes at start (`getMe`, the command menus, the webhook reset) go
  through `callTelegramAtBoot`. The menus (one per language, `setCommandMenus`) are given in the background: Telegram may refuse them for
  many minutes (429) after a few restarts in a row, and the bot listens meanwhile. The reset is made just before `bot.launch`, which repeats it unguarded a moment later (a connection
  dropped on that second call still ends the boot); the `getMe` answer is handed to Telegraf, so `launch` does not ask for it again.
  A failure a send would retry (`telegramFailureRetry.ts`: network, 429, 5xx) is tried again after a pause doubling from 1 s to 30 s,
  for as long as it takes; 401 / 404 is a refused token (`BotTokenRefusedError`, stops the boot); any other answer is rethrown. A menu
  refused for good is only logged.
- **`outbound.ts`:** ordinary turn content streams through the chat-mode transport below; content carrying
  `keepVisible` or tappable `options` finalizes in-flight output FIRST, then posts as its own message, then pins.
  `setActivity` `working` drives the typing loader, `starting` is ONE typing ping.

## Incoming updates (`updateDispatcher.ts`)

Long polling enqueues updates without waiting for their handlers. Most updates share the serial
`"<chatId>:<threadId>"` queue. A new message that the bot itself recognises as a bare `/limits`, `/status`, `/whoami`
or `/help` uses `"<chatId>:<threadId>:readOnly"` instead (`checkIsReadOnlyLaneCommand`). The recognition is the command
trigger's own, `getTelegramCommand`: a `bot_command` entity at the start, addressed to no other bot (`@botname` of this
bot is fine), not a forward, no arguments. So a forwarded `/limits` (a prompt for the agent), a `/limits@OtherBot`
and `/limits switch x` stay in the normal queue. The four commands run in arrival order within the lane but don't wait
for long handlers such as `/compact` or `/sleep`. The middleware and command routing still run as usual, except that
a lane command ends no pending input step (`handleRoutedCommandMessage` skips `exitPendingInputModes` for it): it can
overtake the update that is the step's answer — a pasted key, a folder name —, and ending the step first would send
that answer to the agent as a prompt. Prompts, captions and callback queries stay in the normal queue.

What waits in a queue is in memory only: Telegram does not send it again. When the bot stops, the queues get 2 s to run on; then `close`
hands back the updates that have not begun and those no handler has taken over yet, none of them goes any further, and the sender of each
message among them (`waitingInputs.ts`: a text, a command, a voice note, a file, an album once) is told under that message to send it
again. A sender the bot would not have listened to is told nothing, and neither is a tap: its button is still there.

**A handler claims its update** (`updateDispatcher.claim(ctx.update)`) in the tick it acts on a message or puts it on a list of its own
(`trackArriving`, the album collector), with no `await` in between: a handler that begins with the check of the sender would otherwise lose
the message without a word when the bot stops during that check. `false` — its sender was told already: do nothing.

**Nobody is passed over** (`utils/lostInputs.ts`). A stop first puts every message it cuts off on a saved list (`state.json` `lostInputs`:
topic, kind, message id, no words), in one save with the requests it closes, and only then sends the lines, for 1.5 s at most; also a stop
whose time ran out before that step saves the list. A message is struck off once its line is in the topic, or Telegram refuses it for good (a
deleted topic). The next bot tells the rest, one after another, once it knows which updates Telegram hands over again: one of those is struck
off, it reaches the agent after all. An album is known by its first photo: its line is under that one, and only that one strikes it off,
for with the later photos alone the agent gets a part of the album. A line that surely did not get into the topic is tried again each minute. One without an answer from
Telegram may be there already: it is sent once more and then struck off (`unansweredSendCount`, counted ahead of the answer, which a stop
may not live to see). A **start after more than a minute** puts on the same list what it leaves out of what waited (`waitingUpdates.ts`
`listMissedInputs`): per topic only the newest message of somebody the bot listens to there, with `isBotOff`, so the topic gets one silent
line for all of it (`message.missedWhileOff`). Not for a tap, a sticker, a command for
another bot (`/status@OtherBot`) or an answer that was taken.

A tap on a message Telegram no longer hands over (`InaccessibleMessage`: `date` 0, chat and message id only) does not name its topic
(`updateLocation.ts`, `messageOfUnknownTopic`). A missing thread id means General everywhere else, so such a tap never reaches a handler:
a middleware in `bot.ts` answers it with a toast (`cb.messageTooOldToast`), and `getThreadKey` resolves it to no conversation.
Two notices stay usable, because each can stand in one place only (`checkIsTapPlaceKnown`): the «Update to» button of an update
announcement (General) and the sign-in button of a private sign-out message (the private main thread, known by its message id).

## Output transport (`output/`)

Chosen once at boot by `CHAT_MODE` — an internal detail of this connector, not the platform seam.

Before any transport, every agent text passes `bot.ts` `handleAgentOutput`, which drops the one text the owner never sees: the
`Answered via MCP.` closing line of a turn whose answer already went through `send_messages_to_user`, or that had nothing left to send
(the reminder of a mid-turn message already answered in plain text; TGC-69, `utils/answeredPhraseFilter.ts`). A text that is only that
phrase — white space, backticks or quotes around it, any case, the final dot optional — is hidden on every backend, in every view and in DM and group alike; the bot logs `[Bot] hid the agent's «Answered via MCP.»
final text …` (in the output trace it is an `emit` with no `sendTry`). Streamed in parts, a text that STARTS a message and may still
become the phrase is held (at most 2.5 s after its last part) until a part shows it is something else — then it is posted whole, as
one text with its first part's hints — or a boundary settles it: a tool's status (json-stream flushes the text written before the call
first), the landing before a send's, an answer's or a question's own messages (`landStreamedOutputOfThread`: a text that reaches the
bot only then — OpenCode, whose tool status is debounced and whose question has none, or a json-stream question — still lands above
them, and the closing text after them is a new start), a question, json-stream's turn end, a teardown, a final
frame, a graceful shutdown (the held text joins the final send attempt). Text in the middle of a message (no boundary since the text
before it; a tmux delta that starts a new paragraph is a new start, as in the group transport) is never held, so the phrase inside a
longer answer, or with more after it, is posted untouched. Sub-agent chunks and a streamed compaction summary bypass it.

- **group** — the `queueOutput` edit-in-place path. A continuation appends to the message being rendered: the
  FULL accumulated text is re-rendered (so `**` / `` ` `` pairs split across flushes re-pair) and edited in
  place, spilling into a new message past the cap (`outputFlushPlan.ts`). A topic's unsent text is ONE ordered,
  numbered backlog sent by ONE loop from its head (`utils/groupOutputBacklog.ts`, whose header lists what it
  keeps): a leftover that failed for now (a 429, the network) goes back to the head — words an edit could not add stay
  words of that message, so what it shows is not sent again —, one Telegram refused for good
  (a closed topic, another 4xx) is dropped with a log line, a send whose outcome is unknown is never sent again, and
  nothing captures a slice of it. `finalizeInFlight` is a landing: it seals the newest segment and waits until every
  segment up to it has settled, so a question, a tool call's status frame, an `answer_request` answer and the
  messages of `send_messages_to_user` — posted straight to the topic — land BELOW the text the agent streamed
  before them. Each of them waits for at most `streamedOutputLandingLimitMs` (60 s,
  `utils/streamedOutputLanding.ts`), then posts anyway. A stop gives the backlog ONE final attempt (a 429 then
  drops what it keeps, logged; words their message cannot take now go out as a message of their own first; when the bot itself stops, what has not begun to go out after 2 s waits for the next bot) and drops only the pending status frame (`utils/clearStatusCoalescer.ts`).
  A process that only goes to sleep (after its turn, after the idle time, `/sleep`, an OpenCode account move) is no such stop: its text goes out
  at once and, refused for now, goes on waiting ahead of the next answer (`clearThreadQueues`, `isAsleep`).
  The boundary of a turn is the adapter's to report: a forwarded prompt marks that the next text opens a message of its
  own, but a prompt forwarded before its predecessor turn ended sets the mark early and that turn's closing text spends
  it, and a turn Claude starts by itself (a background task ended, its own cron job fired) has no prompt of ours at all. So
  every end of a turn marks it (`handleAgentTurnEnded`, for an adapter whose output is deltas; one that ended in an error too),
  after the ending turn's closing text was queued. Without it the next turn's first text, a delta continuation, was appended to
  the ended turn's last text by an edit - above what that turn had sent after it.
  Within a turn, a text the agent writes after a tool call is a message of its own, below whatever was posted since: json-stream
  marks the first text after a call, and every «Claude error» line (`OutboundHints.startsNewMessage`), and
  `deliverAgentOutput` starts a message for it. A «🔧» line on screen when the text arrives still does the same (the only sign the tmux scrape gives), but it is not relied on: the
  line of a tool that ended at once is never posted, and a send's is taken down before its messages go out.
  **A code block stays one block** in both modes (`utils/codeBlocks.ts` holds the rules). Cut over messages it is closed at the end of one and
  opened again in the next (`messageSplit.ts`); a fence the split added is not the text's own, so what Telegram refused is cut from the agent's own
  text (`sendOutcome.ts`), not joined from the chunks, and what the next piece is appended to ends as the agent's text does
  (`getLastChunkAsWritten`: its line breaks too, which no message shows). A piece that goes on inside of a block says so (`OutboundHints.openCodeBlock`), and
  where it cannot join the message with the beginning — a restart, a person's message in between, a draft finished at a pause — the block is opened
  again (`output/withShownAnswers.ts`); where Telegram gave no answer for that message, which only the send finds out, by the send
  (`outputFlushPlan.ts`). A block still being written is shown as a block (`renderAgentHtml.ts`).
- **dm** — a live "cursor": ONE accumulating native `sendMessageDraft` holds the whole current reply and is
  FINALIZED to a permanent `sendMessage` on boundaries (idle, 4096 overflow, `isFinal`, a new response, status,
  teardown). The permanent messages go through the topic's ONE backlog, as in a group (`queueWholeOutput`): a finished draft,
  what a full one spills, a one-shot (a recap, what the bot before could not send) and the lines of an agent without a draft
  leave in the order they were written, and one that failed for now is sent again in its place (TGC-148). Only a
  sub-agent's marked message goes by itself. Claude's scrape adapter emits deltas with no continuation meta, so the transport synthesises it
  (`getDmDraftContinuation`, gated on `outputsDeltas`). The Claude liveness heartbeat stays a no-op while a
  draft is active, or its status frame would chop the draft mid-answer.
- **both** — a dispatcher routing each per-thread call by `checkIsDmKey(key)` to a once-built DM or group
  implementation.

## Send pacing (`../../rateLimiter.ts`)

ONE process-wide `GlobalSendPacer` releases at most one send per `globalSendIntervalMs` across ALL chats,
first-come-first-served, CLOCK-based and non-blocking (a slow send never head-of-line-blocks the others). Each
topic coalesces its own stream with a 3 s output debounce; when a topic backs up
(`backlogGlueThreshold`) the flush glues the backlog into the fewest messages (`outputBacklogGlue.ts`).
Cancelling rejects a send still parked in the queues; once a send has started, the caller awaits it and its
cleanup. Each Bot API call of a topic's queue is bounded by `telegramSendOperationDeadlineMs` (30 s; the pacer's
and a 429's waits do not count): at the deadline the request is aborted — the client passes the queue's abort signal
to it (`botApiConnection.ts`) — and settles as `SendOutcomeUnknownError`, so one hung call never holds the topic's
later sends. Its outcome is unknown, so no caller sends it again (`sendOutcome.ts`): an output chunk counts as sent
(the next text opens a new message); an edit counts as made for every caller, so none posts the content anew (a
status or thinking frame keeps its message, a screen is not posted again); a question is not posted again as plain
text, and a pinned notice (logged out, limit reset, a runner's link — `pinnedNoticeSlot.ts`) not at all; an
`answer_request` answer is reported delivered with a plain warning that it may not have reached the user and what happened to
each part, the part known to have landed pinned; a `send_messages_to_user` batch goes on with its other items and ends as `deliveryUnknown`,
which names the item, with the ids that did land. A batch message whose connection broke once the request could be on its
way counts as unknown too (`getMessageChunkOutcome`), while the output backlog sends such a text again rather than lose it.
A batch text sent as a reply (`replyToMessageId`) is never lost for its reply: it goes out with `allow_sending_without_reply`, keeps the
reply when it is sent again without the markup Telegram could not parse; after a refusal that trying again would not mend, its LAST
plain attempt (`bot.ts` `replyChunkDetailed`) goes without the reply. A message that landed unlinked says so (`isReplyLost`), and the agent is told.
A file upload opts out: `fileSendGateway.ts` bounds it by the file's size, by each pause in its progress and by the wait for
the answer (§ Agent → user file sending).

- **Unpaced on purpose** (`sendUnpaced`: 429 retry kept, no pacer permit, no per-thread FIFO): the typing
  indicator (not a message, yet it ate ~60% of the budget) and the voice acks (the transcript echo and the
  retry notice — the user's own input must not queue behind agent output). Agent output NEVER goes unpaced.
- The old post-cooldown redelivery was retired: at one send per 2 s a 429 is nearly impossible and the late
  re-send was the OUT-OF-ORDER cause. `withRateLimitRetry`'s single retry-after wait is the floor.

## Bot API connections (`botApiConnection.ts`)

The bot pools keep-alive connections to the Bot API and a server closes an idle one after a while. A client that has not yet
read that close (a process starved of CPU) writes its next request onto it: «socket hang up» / `ECONNRESET` / `EPIPE` for a
request the closed connection never delivered.

- **The agent** (`createBotApiHttpsAgent`; `createBotApiHttpAgent` for the `http://` root of the process-level tests, where
  Telegraf drops its own agent) closes a pooled connection that idled `botApiFreeSocketTimeoutMs`, far below the server's
  limit. Node applies that socket timeout to FREE sockets only, so a 50 s long poll is not cut. A client stalled past the
  server's limit is not helped by it: its timers do not run either. What it meets then depends on the Node: since 22.23.4 the
  http agent itself looks for what the server already sent on an idle socket before it reuses it («http: ensure agent data guard
  works without I/O», CVE-2026-105481), finds the close and opens a fresh connection; an older one (`engines` allows 22.12) writes
  onto the closed connection. On every Node a server can still close a pooled connection as the request is on its way, which no
  client sees coming — the retry below covers that, and the older agents' case.
- **The retry** (`wireBotApiClient`) sends a `callApi` again ONCE on a fresh connection, only when its request rode a REUSED
  connection (`ClientRequest.reusedSocket`, read through an `AsyncLocalStorage` probe because node-fetch drops the request
  from its error), the error came within `staleConnectionFailureWindowMs` of the reuse (a closed connection fails within a turn of the event loop;
  a server that held the request for long and then reset it is not retried), the socket read NOT A SINGLE BYTE since the reuse
  (`socket.bytesRead` — also true of a TLS socket's application stream; the `response` event would miss half a head), and the
  error is a `checkIsConnectionResetError` one.
  Never after a timeout, an abort, an answer that began, or on a fresh connection; never for a payload with a stream (the file
  send path keeps its own `deliveryUnknown` rules). It is a heuristic: a server that took the request and dropped the
  connection at once, before any byte of its answer, looks the same, and there the retry posts twice. It runs below the FIFO, the pacer
  and the 429 retry — no extra permit, the thread's order is kept — and above the trace, which shows both attempts.
- **An error does not repeat the request.** Telegraf puts the whole request on the error of a refused call, the text it was sending
  too; the wiring leaves the method, the code and the reason, so an error printed whole into the log holds no words of a person.
- **Wire EVERY client.** Telegraf builds a NEW `Telegram` for every update (`ctx.telegram`, behind `ctx.reply`,
  `ctx.answerCbQuery`, `ctx.editMessageText`) from `bot.telegram.options`, which already lack the agent of an `http://` root.
  `bot.ts` wires `bot.telegram` once (after the trace wrap) and the FIRST `bot.use` wires `ctx.telegram` per update.
- Proof: `botApiConnection.test.ts` (real sockets, every rule), `botApiConnectionStall.test.ts` (the fake hanging up on a
  pooled connection under the client — every Node —, and a stalled client against the fake closing idle connections, held to
  what this Node's agent does with it), `staleConnectionRetryE2e.test.ts` (the whole bot, a `bot.telegram` send and a `ctx.*` picker edit).

## Agent → user file sending

User-visible behaviour (limits, albums, cancellation, `deliveryUnknown`) is in the public `docs/backends.md` (Bot-injected agent tools). What a
maintainer must not break (`fileSendGateway.ts` with `../../utils/fileSendService.ts`, `fileSendPlan.ts`):

- The service pins ONE canonical root for the whole operation and, on Linux, traverses from a root descriptor
  with per-component `O_NOFOLLOW`; it checks the opened file's device/inode identity and size and keeps every
  descriptor open until the gateway returns. Windows and macOS have no descriptor-relative lookup: there the
  `verifiedPath` strategy opens the canonical path, holds the opened file to the validated identity and resolves
  the path again (still inside the root, still that file) before it is used. `fileSendService.test.ts` runs the
  shared contract under both strategies on Linux — keep a new file-send test in `sharedTest` unless it watches
  the root descriptor itself.
- Each gateway attempt builds a FRESH bounded stream. A failure after the whole request body left the process is
  `deliveryUnknown` and is NEVER retried automatically (Telegram may already have accepted it). A failure before that —
  the upload's deadline, 60 s with no byte sent, a broken connection — is `FileUploadUnfinishedError`: Telegram cannot have
  the file, so a batch sends it once more, as it does after a 429. A 5xx answer to a file is `deliveryUnknown` too: a gateway in
  front of Telegram may give it after the file was taken (a text keeps its one resend after a 5xx).
- "Left the process" is read from the HTTP request (`uploadRequestWatch.ts`: `finish`, with `drain` as progress), never from
  the file stream: Telegraf's multipart body reads the whole file into memory at once, so the stream has ended while not one
  byte was sent. What the OS still buffers (up to 4 MB) falls into the wait for the answer, which grows with the size for it.
- Once the gateway returns, delivery is final: a later recording or cleanup failure is a warning on an
  `ok:true` result, never a reason to retry.
- After the whole body left, caller cancellation is deliberately NOT forwarded (Telegram may hold the
  upload); a response deadline applies instead.
- A directory-scoped call re-resolves the topic binding before opening files and again inside the delivery
  queue, refusing a binding that changed meanwhile.

## Requests in a topic (`../../requests/`)

- A topic opens requests only in the views with requests on (`/verbosity stream_answers|answers`,
  `utils/topicView.ts`). They are opened at the USER entry points — text, voice, file, album, `/schedule`, the
  scheduler's forward — never inside the prompt choke point, which also carries non-requests (the API-retry
  nudge, wake-up reminders, replays). A slash command forwarded to the agent, and an answer to the agent's own
  native question, never open one.
- The request header leads the per-message body (ahead of the reply quote, never in the once-per-change thread
  preamble) and says the plain text and the thinking are hidden only in the answers-only view (the line is
  per prompt, so it stays true when the view is switched mid-conversation). A prompt buffered behind a session
  start carries its header and its reply quote from capture time (a typed text and a voice transcript alike).
  A file or an album sent as a reply carries the quote too (an album takes the first member's).
  The ledger keeps that prompt with its message context (the quote, the forwarded mark) folded in
  (`openTopicRequest` → `buildTopicRequestPrompt`): the stored prompt is what is posted again after a failed post, a restart or a
  usage-limit wait, and a bare text would come back without them.
  A reply TO a file names it (`[photo, saved to: …]`): the path is the thread's saved copy
  (`findSavedFileName`, matched exactly by the intake's file name). A reply to an IMAGE the thread has no copy of (a photo the
  bot sent, one never taken in or purged, an image document — `checkIsImageFile`) makes `bot.ts` `getMessageContext` fetch one
  first (`repliedImageFetch.ts`, through the intake's own download `saveTelegramFileToThread` with a shorter deadline — 8 s, one
  retry): the agent gets the image the way a photo sent to it arrives, by its saved path. ONE fetch per replied file at a time —
  the items of an album sent as a reply, or a voice job and the next typed reply, share it — and a failure is remembered for a
  minute, so an album's other items go on at once instead of each waiting. A failed
  fetch never drops the message: the quote says `could not be downloaded` (`SavedFileLookup` `isFetchFailed`). The text and talker
  handlers read the context BEFORE choosing a route (the route is read on the state after the wait); the voice handler starts the
  read (its failure caught at creation) and the job awaits it after recognition, inside its own error reporting. Every file the
  bot takes in reaches its saved name only once whole (`botFileStorage.ts` `writeFileWhole`: a `.…part` name first), so a file
  still downloading or cut off by a crash is never taken for a kept copy. An ALBUM item is named by its place (`[photo 2 of 7 of an album, …]`) and, with no caption of
  its own, carries the album's (`The album's caption: …`): Telegram embeds only the replied item, so the bot keeps its own
  record per conversation (`state.json` `mediaGroups`, `utils/mediaGroupRecords.ts`, capped at 50 albums) — fed by the album it
  sends (`recordSentMediaGroup`, from `sendMediaGroup`'s answer) and every album item sent to it (before the intake gate). An
  album it never recorded reads as a lone photo. The intake gate itself answers once per album (`utils/albumIntakeGate.ts`): its first
  item may wake a sleeping conversation, and when that fails the whole album is refused, never handed over without that item.
  An album is handed over once no new item came for 2 s and none is still downloading (`utils/mediaGroupCollector.ts` `expectItem`): a topic's
  updates run one by one, so its files download one after another, and a slow one used to split the album. One file holds it for 5 minutes at
  most; what arrives after that is handed over as a prompt of its own. An item whose file cannot be saved still gives the album its caption,
  reply quote and forwarded mark (`fileIntake.ts` `getAlbumPrompt`); with no file saved nothing is handed over. The album is in memory until then: it holds an automatic update back
  (`getIdleVerdict`, `isInputArriving`), and a stop of the bot asks under its first photo to send it again (`gracefulShutdown`'s `noteLostInput` and `tellLostInput`)
  — from its first file on, the wake of a sleeping agent included. A file that came alone, a voice note and a text are treated the same
  (`utils/arrivingInputs.ts`), from the start of their handler to the hand-over to the agent, the recognition of a voice included; their
  line is a reply to the message itself. So is what still waits in line behind them (`updateDispatcher.ts` `close`, above, with the list that
  makes sure everybody is told). What a stop cut off is not handed over any more.
  Whoever answers a message in another way — refused during a move, an agent that does not start, no agent to take it, a file not
  downloaded, a voice not recognised — claims its ticket first, so nobody is told twice, and closes the request opened for it. An album
  has no ticket while it comes in: its intake gate knows it as refused, with the items still in line. A file of an album that cannot be
  downloaded is told of while the album goes on, so a stop still asks for that album. A text typed with `/claude` or `/opencode` is on the list as well: it may wait out a move of the topic and the start of its agent.
  One kept by the hand-over question is not; after a restart the question says that it is out of date.
- **Message context** (`inbound.ts` `getTelegramMessageContext`, folded by `utils/messageContext.ts`): ONE reader
  turns how a message arrived into the block that leads its prompt — the reply quote (`[Replying to an earlier
  message · from: …]`, `utils/replyQuote.ts`), then, for a FORWARDED message (`forward_origin`: user, hidden user, chat or
  channel), the mark `[Forwarded message · from: <kind> "<name>" · originally sent: <local ISO>]`
  (`utils/forwardedMark.ts`; the names, titles and signatures are a stranger's, so they are quoted and stripped of brackets and
  control characters by the shared `utils/stripControlCharacters.ts`) next to the words it describes. The reader works off the message, so a text, a caption, a
  voice transcript and a file announcement are marked alike, and every route (live forward, startup buffer, file, album)
  folds it with the same rule. There is NO coalescing of text or voice: each message is its own prompt with its own
  block, so a burst of forwards plus the operator's own words stays distinguishable; the two coalescing sites are an
  album (one block, the first member's) and the prompts held over a usage-limit wait, which follow the folded text of the
  prompt that releases them under a header line of their own (`heldPromptsHeader`) and so never read as part of a forward. A slash command the operator TYPED never carries the block. A terminal topic's
  shell is typed no prompt at all, only a text (forwarded or not) and what the person said or captioned themselves; the words of a
  forwarded voice message or caption are left out and the topic says so (`utils/shellInput.ts`; `typeIntoShell` in `bot.ts` is
  the one write into a shell): whatever the bot puts into a prompt — the topic's name included, which anyone who may rename the topic
  chooses — a shell would run. What a message may be handed to is fixed when it ARRIVES (`ArrivingInput.isForShell`): right before each
  write to an agent or a shell `refuseIfTopicSwitched` (`bot.ts`) compares it with what the topic is now, and a message of a topic that
  went from an agent (or none) to a terminal meanwhile, or back, is told as not handed over instead — once, and without the advice to send it
  again, which would give the other side what was not meant for it. A terminal closed by `/quit` still names the topic, but a message sent
  after it is nobody's (`null`) and goes to whatever opens next. A FORWARDED message is content, never control input (`MessageContext.isForwarded`,
  `checkIsTelegramForward`): `getTelegramCommand` returns `null` for it (Telegram keeps the original's `bot_command` entity), its
  text starting with `/` is folded under the mark and decorated like any prompt (`checkIsSlashCommandPrompt`), and it answers no
  pending question, option pick or selector, starts no agent and wipes no context; the routes that take text as an ANSWER the bot
  asked for (a pasted code, a name, a key, a reminder's text) still take it. A terminal topic types a forwarded TEXT like any other. A reply TO a forwarded message names who first wrote it in the quote's header
  (`from: user, forwarded from channel "Ops Alerts"`), read off the replied-to message's own `forward_origin`.
- A scheduled run held over a usage-limit wait rides the resume as plain text, without a request.
- **Answers only** (`utils/topicView.ts` `checkIsAgentEventShown`, applied per event in `bot.ts`): the agent's
  text, status/progress frames, thinking, tool results and sub-agent frames are dropped; a native question with
  its buttons, the typing indicator, files and messages the agent sends through the bot MCP, the pinned
  answers and the bot's own notices stay. A real answer still retires a pinned logged-out notice. The gate is
  read per event, so a view switch applies to the next one; a frame on screen at the switch is not removed.
- **Answers are pinned** (`answerSink.ts`): every delivered `answer_request` answer is pinned WITH a
  notification; only the latest answer of a topic stays pinned — the previous one is unpinned silently (its
  message stays), and the record of the pinned answer is persisted (`state.json` `answerPins`) so a restart
  does not leave two pinned. A failed pin changes nothing. Native question pins and scheduled-run pins are
  separate records. An answer is the LAST message of its turn: the shared message sender
  (`utils/messageSendService.ts`, also behind `send_messages_to_user`) lands the text the agent streamed ahead of
  it — still unread in the CLI's output, in the adapter's batch window (`flushPendingOutput`), in the 3 s output
  debounce or already going out — before it posts (`landStreamedOutput` of `utils/toolSendLine.ts`); a landing that fails, or that has not
  ended after `streamedOutputLandingLimitMs`, never holds the messages back. Then the topic's tool status line goes
  (`dropToolStatus`) — on Claude the «🔧» of the send's own call; on OpenCode, whose send tools show none, an earlier tool's line or the
  «❌» of a send that failed —, so no status line stands between the text and a pinned answer: a frame still waiting for its turn in the send
  queue is never posted (nor is a waiting edit of one on screen made), one on its way is deleted before the messages go out, which then
  leave one send later (`utils/statusFrameSend.ts`; the «•••» thinking line and the sub-agent line are taken back the same way when they are
  cleared). None follows the answer either: OpenCode's adapter shows no status for a send
  that worked, and takes back the «❌» a retry to another topic would leave (`src/adapters/README.md`). The turn's end takes down
  whatever status line is still up, in every display mode and view (the `thinking` event's `turnEnd`, which the tmux Claude backend
  never sends): a turn may end on a tool, or on a text the bot hides. A file (`outbound.ts`
  `deliverFile`, behind `send_file_to_user`) goes the same way: the text written before it, the status line, then the file.
- **Calls made together keep their order** (`utils/toolSendLine.ts`): files, messages and answers stand in ONE line per topic — the topic
  they are sent TO —, and a call is posted whole (every message of a batch, every part of a long answer, a message sent again) before the
  next one starts. The streamed text is landed when a call is made, not in its turn, so a stuck landing costs all waiting calls one limit.
  The turn passes on when the call is over, at once when the agent's client gives up on it (an answer is still posted) or its
  time runs out, and after `toolSendTurnLimitMs` (90 s) in which nothing of it got done. A waiting call's own time runs: it answers before its client gives up and
  names what it did not send. The agent's text, statuses and questions do not stand in the line, and the line only orders what enters the
  topic's send queue (§ Send pacing), so a landing that posts there never waits for a send.
- An answer with `reply_to` is a reply to that message of the agent's (§ Send pacing
  says how the link can be lost); the sink returns how it ended as `replyOutcome`.

## Topic status marks (`topicIndicator.ts`)

The mark at the END of a bound topic's name (`❓ ❗️ ⏳ 🟢 💤`, optionally `⚙️N 📋N`; switched by `/topic_status`, see `commands/README.md`). `utils/topicIndicatorPlan.ts`
is the pure plan (which status holds, `composeIndicatorName` — `<base> <status> <counts>`, the BASE cut to Telegram's 128, never the mark —, `stripIndicatorSuffix`, and
`planIndicatorRename`: a name must have been the wanted one for the settle time and two renames keep a gap, except the edges of ❓ and the owner's own change);
`utils/topicIndicatorSources.ts` turns what `bot.ts` reads (adapter, question maps, schedules, retry timers, todos) into the facts; this module keeps, per topic, the name it last
wrote (`binding.indicatorAppliedName`, persisted) and since when the wanted name has been wanted, and writes it with `editForumTopic` — **the name only, the icon is the owner's**,
through the one send gate (`enqueueSend`). `bot.ts` asks `requestRefresh(key)` at every change signal (`updatePinnedStatus` at the agent's start / stop / suspend / close, a turn's first output
and end, a question asked / answered / closed, a retry armed or cancelled, the logged-out notice, a watched worker created / paused / failing — `StateStore.setStatusSourceChangeListener`, which also refreshes the pinned banner's worker part (`scheduler/workerWatch.ts` is the one reading of a worker watch) —,
a todo list change), a 5-minute sweep covers what no event announces, and the boot's wave looks at every topic once the updates that waited while the bot was down are handled (an
owner's rename made meanwhile is learned first). That wait is the **boot gate** — EVERY look (not only the wave) waits until the waiting updates are handled, capped at 30 s from `start()`: a boot signal such as a dropped question or the
pinned-status refresh wave would otherwise write the old base before the owner's offline rename was learned. `firstUpdateBatchNote.ts` decides «handled»: the first `getUpdates` was answered and the dispatcher is
empty — OR that first poll is still open after `firstPollHoldMs` (3 s), because Telegram answers at once when updates wait and holds the long poll (50 s) when none does: without that rule the marks, ❓ included,
would wait the whole cap after almost every restart. A COLD start (downtime over a minute) hands nobody the updates that waited; `waitingUpdates.ts` reads them once (`getUpdates`, `timeout: 0`, each call tried again while Telegram cannot be reached,
`allowed_updates` = the bot's whole list `botAllowedUpdates` — Telegram REMEMBERS the list a call names, so a partial one would unsubscribe the rest until the launch's first poll resets it —, pages of 100 until an empty one, whose `offset` confirms all that was read, at most 50 pages; what is
kept is picked out in code) and `bot.ts` applies only the `forum_topic_edited` messages of BOUND topics by an authorised sender through `applyOwnerTopicRename` — the path of a live rename — and deletes
the bot's own «renamed» lines. It runs before `start()`, so the gate is no issue there. The same read keeps the answers to the agent's questions — a text or voice reply to an open or withdrawn
question's message, a tap on one or on a button whose data names it —, which go through `bot.handleUpdate` like live ones; everything else is left out, told to its topic once (§ «Nobody is passed over») and noted for the withdrawal (`commands/README.md` § `questionWithdrawal.ts`).
After a read that got to the end the launch does NOT drop, so what is written while the bot starts comes in live; only after one that failed or hit the 50 pages it does (`dropPendingUpdates`).

- **The base is the owner's own name** (`binding.topicName`); a topic whose base the bot does not know is never written. It is learned from `forum_topic_created` / `forum_topic_edited`
  (`getOwnerRenameOutcome` cuts the bot's own trailing marks), from `/topic`, or by the owner's confirmation of `binding.topicNameCandidate` — the name on the root message a client
  attaches to the owner's plain posts (`getTopicCreationName`); the preamble and the topic rows read the base.
- **The bot's own rename comes back as a `forum_topic_edited` service message** (measured on the live bot, 2026-11-18): the handler checks «sent by the bot» FIRST, never stores it as a name
  or logs it as a stranger's, and deletes the line at once (`handleOwnRenameLine`; deleting it also reverts the unread badge and the topic's preview). A refused delete (no «Delete messages»)
  leaves the lines and shows a hint in the picker.
- **Failures are never error reports.** A refused right (`not enough rights`) stops the marks of THAT topic (`renameRefusals`, per topic — a topic the bot made itself needs no right, so one refusal must
  not cost it its marks) — one log line per chat per boot, the picker says why. The refusal is kept with the binding (`indicatorRenameRefused`, cleared by the next rename that is written, loaded on first use), so
  a restart does not send one failing call per refused topic; a refused chat is re-probed with ONE topic per sweep (`chooseRefusalProbes`, the oldest refused), the others only after it succeeds — a probe that ended
  WITHOUT a verdict on the right (`isProbeSilent`: its look found nothing to write because the topic wants no mark, the topic is gone, or its rename failed in a way no retry can change — `checkIsTelegramFailureRetryable` says no: a Bot API rejection other than 429 / 5xx, or an error that is neither an answer nor the network's, such as a bug of ours) is dropped from
  the refusal and the next refused topic is probed, never the whole chat released and never kept for ever on a topic that cannot answer; a probe that has no result yet — its call still queued on
  the send gate, its name still waiting for the settle time, its call failed with no answer / a 429 / a 5xx and its retry is armed — stays the probe for another round (an outage hits every topic alike: dropping one probe per sweep would only spend a failing call on each), so the picker's hint does not flicker — so a rights-less chat costs one failing call per round on the shared send gate, never one per topic. «TOPIC_NOT_MODIFIED» means the topic already has the name; any other failure is logged once per cause and
  retried by a backoff timer (`scheduleRetry`: the gap, doubling to a sweep, or the 429's `retry_after` as the floor) that looks again, so the LATEST name is written; `retryNotBeforeMs` keeps the backoff
  against every change signal — the plan holds all names back until it ends, a ❓ edge and the owner's own change excepted. A 429 is also `enqueueSend`'s own retry.
- **A name Telegram does not keep is never believed.** Telegram drops a trailing ✅ (also ☑️, ✔️) from a topic name — measured live 2026-11-19: a rename to `<name> ✅` is answered ok when the title changes and `TOPIC_NOT_MODIFIED`
  when it already reads `<name>` — so the marks are ones read back as KEPT (`topicStatusMarks`: ❓ ❗️ ⏳ 🟢 💤; 🆗 was kept too). When the answer is `TOPIC_NOT_MODIFIED` for a name that differs from the one the bot believed
  (and is not the owner's plain base, which «not modified» then proves), `writeDesiredName` stores it as `runtime.unkept` — NOT as the applied name —, logs one line per topic and name per boot, and the planner returns `none` for that
  (applied, desired) pair, so no sweep, wave or signal asks again; another applied name, a name the owner saved, or a change of a switch of his (`isOwnerChange`) ends it, and he is answered (`isOwnerChangePending` cleared). Any OTHER wish is
  planned against `unkept.desiredName`, the name the topic is known to read as, not against the belief: «not modified» may mean the belief was stale, and a wish equal to a stale belief would never be written. A restart tries once more.
  The case no answer shows — Telegram answers OK and stores another name — is read from the bot's OWN «renamed» line, which carries the stored name (`handleOwnRenameLine(key, id, storedName)` → `judgeOwnRenameLine`): each ok
  ask waits in `pendingAsks` (30 s) and the lines, which arrive in order, are matched with them synchronously; a line whose name is a REDUCTION of its ask (`checkIsNameReduction`: Telegram only takes characters out) makes that ask
  not kept — the stored name becomes the belief and `unkept` is set with `isTitleKnown`. That BELIEF part runs under the topic's `writeLock`, not awaited (telegraf's polling waits for a batch's handlers): the line can come back
  BEFORE the answer of its own call is read, and the in-flight write stores the asked name as applied when its answer comes — a verdict taken earlier would be overwritten by it; under the lock it runs after that success block, and a
  newer write queued ahead of it still makes the line history. A line with no ask behind it (an earlier life), or no reduction, is nobody's to judge. The fake Bot API
  drops configured endings (`strippedTopicNameEndings`) so a flow can show this; `topicStatusE2e` runs against a fake that drops ✅ all through.
- **A topic that is being unbound is never written** (`checkIsUnbinding`, the guard `updatePinnedStatus` uses): `restoreBaseName` waits on the send gate and a late ❓ edge must not land after it.
- **`/topic` binds the name Telegram stored** (`createForumTopic`'s answer, not the typed name): a ✅ typed in it is dropped by Telegram, and a base the topic does not carry would make «not modified» prove a name that is not there.
- **The own rename's delete** marks the chat «no Delete messages right» only for a rights error (`checkIsMessageDeletionRefusedError`); a network blip leaves the picker alone.
- **The owner's rename** is cut of the bot's own trailing marks (`getOwnerRenameOutcome`); the «your ending was dropped» hint is told only when the saved ending is not one of the names the bot applied
  last (`getRecentAppliedNames`) — a mark the bot changed while the owner was typing is not his.
- Out of scope: General (never renamed), Jira conversations, terminal topics (no agent states); the tmux-scrape backend shows only the states its adapter already reports (no question mark — its questions have no
  open-question record).

## Testing against a fake Bot API

`TELEGRAM_API_ROOT` points the telegraf client at another Bot API host. The process-level Telegram test
(`src/__tests__/telegramViewsE2e.test.ts`; `telegramCommandsE2e.test.ts` for the slash commands, their
buttons and the voice path through a fake OpenAI-compatible engine `telegramE2e/fakeSpeechEngine.ts`, driven through
`telegramE2e/topicDriver.ts`; `sttBootE2e.test.ts` for the voice settings at boot and the end of an interrupted install; `fallbackSwitchE2e.test.ts` and `fallbackSwitchOpenCodeE2e.test.ts` for the usage-limit switch and its notice — the latter against a fake OpenCode server and CLI, `openCodeE2e/fakeOpenCodeServer.ts`, that serves only what the bot calls and lists the rest as `unhandled`; `pickDuringLimitDecisionE2e.test.ts` for a pick made while the bot still decides where a limited topic goes on; `openCodeAccountsE2e.test.ts` for the OpenCode accounts of `/accounts` and `/limits` — sign-ins, moves between logins, removal — against the same server with OpenCode's own sign-in store modelled and the fake CLI of `openCodeE2e/fakeOpenCodeLogins.ts`, which signs logins in by the browser or a device code and relays each named login's server) runs the built bot against
`telegramE2e/fakeTelegram.ts` on loopback with a placeholder token (in its `localMode` it answers as a `--local` server, files on its
«disk» — `telegramLocalBotApiE2e.test.ts`) (it also answers `editForumTopic`, echoes the bot's own «renamed» line and refuses a rename that carries an icon — `topicStatusE2e.test.ts`); unset, the client talks to `api.telegram.org`. Telegraf drops its https
agent by itself for an `http://` root; the bot then wires its own http agent onto every client (`wireBotApiClient`, see «Bot API connections»).

## Guards

- `telegramCallGuard.ts`: an instance without the telegram connector still builds the client but wraps
  `callApi` OUTERMOST so every Bot API call rejects with `TelegramDisabledError`, logged once per method.
- `foreignKeyFallbacks.ts`: what the Telegram side of `bot.ts` does with another platform's conversation —
  locale default, no group title, and `createTelegramPrimitiveGuard`, which every Telegram I/O primitive calls
  first and returns early on.
- `topicIsolationGate.ts`: the topic isolation (`devOnlyTopic` / `ignoredTopics`, the rule in `../../utils/topicIsolation.ts`). Two
  gates: an update of a topic this instance does not serve stops before every handler, and a Bot API call into one is refused on every
  client. An edit, a delete or a pin names a message only, so the gate places it by the conversation the send was made for: send
  through `enqueueSend` / `sendUnpaced`, or wrap a direct call in `runAsConversationSend` (`rateLimiter.ts`) — otherwise it is refused
  under `devOnlyTopic` for every message this process has not seen, which after a restart is all of them.
  The guard above skips such a topic too and logs it once. What ACTS on its own in a topic asks `checkIsTopicServed` (`bot.ts`):
  the session ensure, the prompt delivery, the scheduler (a due job is held, not spent), the limit retry, the idle compaction, the
  topic's name; a new such path has to ask it as well.
- `updateLocation.ts`: the one walk that says where an update happened, for the dispatcher's queues and the isolation gate.
- `../../utils/linkPreviewSuppression.ts` defaults every outgoing text to NO link preview at the shared
  `callApi` choke point; a caller that sets its own preview option wins.
