# Agent backends

Charness is a proxy between a chat (a Telegram topic, a Jira issue) and an agentic CLI. This page describes the backends it
drives — **Claude Code** (three interchangeable backends) and **OpenCode** — how they behave when the bot restarts, and the
tools the bot injects into every agent session. Alongside the agents there is one non-AI backend, the raw shell of
[`/terminal`](commands.md#terminal). The last section is about the two Telegram surfaces a topic can live on: a forum group or the bot's DM. The commands are in [commands.md](commands.md); installing and configuring is in
[SETUP.md](../SETUP.md); the overview is the [README](../README.md).

## Claude Code backends (`/claude_mode`)

"Claude Code" in a topic is one user-facing choice with three interchangeable
backends:

- **json-stream** (`/claude_mode json`) — `claude -p` in stream-json mode as
  an external tmux-hosted process emitting structured events. Cleaner
  output, and it survives bot restarts (the bot re-adopts the process and
  replays what was produced during the downtime). After ~55 min idle
  (`AGENT_IDLE_MINUTES`) the process is stopped — right after the idle
  compaction when `/compact_on_idle` allows one (its context grew enough; while it is on, Claude Code's own early
  compaction is moved to the model's full window, or to the topic’s cap or General’s default, see [`/compact_on_idle`](commands.md#compact_on_idle)); a
  live process is also compacted 30 min (by default) after a person's last message, worker wakes or not — but never while the agent's
  own work is pending: a background command, Monitor or sub-agent it started, a
  finished task's result it is about to read, a `CronCreate` job or a `/loop`
  wakeup it scheduled.
  That work keeps the process for up to 6 h after the agent's last turn, so a
  task nobody hears from does not keep it forever. A message you sent that the agent has not
  taken in keeps it for 30 seconds only. The idle **compaction** is
  not held back and run later: it belongs to the idle mark (the prompt cache is cold after it),
  so a process that is working at the mark is not compacted — the topic gets one line saying why
  when it is background work or a message not taken in — and the later looks only decide its stop;
  a bot that was down past the idle window does not compact on its way back either, it only stops
  the idle process. When that work is lost
  anyway (a crash, a process gone after a restart, a `/model` / `/effort` /
  account restart, a task let go after 6 h), the topic gets one plain line and
  the agent is resumed with a note to check that work again — or, after a
  forgotten task or a second loss within 10 minutes, your next message carries
  the note. The **default**.
- **per-turn** (`/claude_mode per-turn`) — the same host, stopped right
  after every answer. Nothing is lost: the conversation sleeps and your next
  message resumes it. Needs Claude Code 2.1.287 or newer; the switch is
  refused when the topic's last known version is older.
- **tmux-scrape** (`/claude_mode tmux`) — **deprecated**: frozen, no longer
  developed (no new features, only keeps working as it is), so use json-stream
  instead. The picker and `/status` mark it «deprecated»; it stays selectable
  and a topic already on it keeps working — nothing migrates it. The classic
  TUI driven by keystrokes inside tmux; output is scraped from the pane. Never
  stopped automatically.

A stopped json-stream conversation **sleeps**: `/status` says so, and the next
message, file, voice note, `/compact`, `/model` or `/effort` resumes it by
itself — same session, prompt cache still warm, no "started" notice. A
process is never stopped while it works (a running turn, a background task,
a message not yet taken in) — with one automatic exception on a Jira instance:
a Highest-priority issue that finds every task-agent slot busy pauses one
working issue, whose turn is interrupted after 5 minutes and whose own
background work is stopped with its process (see
[`/task_agents`](commands.md#task_agents)). Only `/quit`, `/new` and leaving
the folder end the conversation.

`/login` works on all three backends. tmux-scrape hosts the sign-in inside its
TUI; the json-stream backends (which have no TUI) run it **out-of-band** — the bot spawns
`claude auth login` in a pty, posts the sign-in link into the topic, and takes
your pasted code back (the code message is deleted and a 🔐 confirmation is
posted). While the sign-in waits for the code, a message that is not a code
is answered with a waiting hint instead of being swallowed; `/esc` cancels
the pending sign-in (the link message says so).

All three drive the same `claude` CLI against the same on-disk
transcript, so `/claude_mode` switches a live topic seamlessly — the
conversation resumes on the other backend. The pick persists per topic
(▶️ Claude and `/claude` reopen it; on a sleeping topic they resume it); a topic
with no pick of its own takes [the mode chosen in General](commands.md#claude_mode).
Billing note: the json-stream backends strip `ANTHROPIC_API_KEY` from the
agent's env, so usage bills to your Claude subscription rather than an API key.
Only the main account beside an `ANTHROPIC_BASE_URL` that is not Anthropic's keeps it, when it is that gateway's key: one that
begins with `sk-ant-` is Anthropic's own and is always stripped.

No agent gets the bot's own secrets (`TELEGRAM_BOT_TOKEN`, `OPENCODE_PASSWORD`): the tmux server the agents and terminals
run on is started without them and cleared of them before each new session (a server an older bot started still had
them — without `TMUX_SOCKET_NAME` that is your default tmux server), and the agent's command starts under `env -u` for
them as well; the OpenCode server is started without them. This keeps them out of what agents print and log; agents run
as the bot's own user, so it is not a wall against one that goes looking for them. The same goes for the variables `charness hot`
hands its worker (`CHARNESS_HOT_RELOAD`, `CHARNESS_OPENCODE_PROCESS_FILE` and their `TELEGRAMCODE_*` names, and the speech
engine's owner `CHARNESS_STT_OWNER_PID` / `CHARNESS_STT_OWNER_START_TOKEN`): with them a test or a script an agent runs passed
for the bot and took over its OpenCode server files. `DATA_DIR` does reach the agents (their `charness claude-profiles` reads
the bot's state through it); a process that is not the running instance never adopts or stops the instance's OpenCode server,
and the bot's code it runs writes nothing into that data dir anyway — what `charness claude-profiles` records there on purpose aside (see troubleshooting, "belongs to the running instance").

### Whose sign-in Claude uses

Claude Code takes a credential of the machine before the sign-in you made with `/login` or `/accounts`: the switches of the
cloud providers (`CLAUDE_CODE_USE_BEDROCK`, `…_VERTEX`, `…_FOUNDRY` and the others), `ANTHROPIC_AUTH_TOKEN`,
`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_PROFILE`, the federation pair, an `Authorization` line in `ANTHROPIC_CUSTOM_HEADERS`
([its own order](https://code.claude.com/docs/en/authentication)). So:

- **An account you added with `/accounts`** always runs on its own sign-in, and that sign-in goes to Anthropic only. Its
  processes start without these variables and without `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` and `ANTHROPIC_CUSTOM_HEADERS`.
  What Claude Code's settings files set (the `env` block or an `apiKeyHelper` in `~/.claude/settings.json`, which the accounts
  share, or in the project's `.claude/`) is overridden at the start of each session; the files stay as they are. The model
  names of a gateway or a cloud provider (`ANTHROPIC_MODEL`, …) are left out with it. A proxy that only passes the sign-in on is
  left out too: an added account always talks to `https://api.anthropic.com`. When such an address is set, `/accounts` says
  once, under the Claude accounts, that added ones go around it; `/status`, the account's own screen and the answer to
  `/accounts use <name>` say it of that account.
- **What the agent of an added account runs** inherits that address, on every machine: `ANTHROPIC_BASE_URL=https://api.anthropic.com`
  stands in the environment of its commands. A program of your project that takes its own `ANTHROPIC_BASE_URL` from a `.env` file
  usually does not override a variable that is set already, so it would send its key to Anthropic. Name the address in the command
  itself (`ANTHROPIC_BASE_URL=… npm test`), or run that topic on the main account.
- **A `claude` that an agent or its script starts on an added account by itself**, without what `claude_profiles` or
  `charness claude-profiles` names for that launch, is not covered: an `ANTHROPIC_BASE_URL` in a settings file is in force
  there, and the account's sign-in goes to that address.
- **The main account (`~/.claude`)** keeps them, so Claude Code goes through your gateway as you set it up, with the
  gateway's `ANTHROPIC_API_KEY` that stands beside its address too (never a key of Anthropic's own, `sk-ant-…`). `/accounts`, `/status` and the answer to picking the account
  say which setting is used instead of its sign-in, and the file it stands in. Keep a gateway's address and its token in one place:
  with the token in `settings.json` and the address only in the environment, a worker that an agent on an added account starts on the
  main one gets the token without the address, sends it to Anthropic and fails.
- **An organization's managed settings** win over everything the bot can pass, for an added account too. The same three places
  say so.

## OpenCode

OpenCode runs as a local HTTP server (`opencode serve`) that the bot talks to on loopback: prompts go to its HTTP API and one
SSE event stream carries the output of every topic. One server serves all topics; a topic's bound folder selects the server
instance it works in. Nothing listens on a public port, and the server the bot starts requires a password on every request (a
random one per start, or your `OPENCODE_PASSWORD`): loopback is open to every account of the machine, and the server runs the
agents as the bot's user. A server on that port that answers without a password is replaced: at its start the bot asks it
once without a password and, if it answers, replaces it as soon as no topic works in it — one a bot from before passwords
left running, and also one you run yourself (only the bot's topics count as working, so a turn of yours in that server's
TUI ends with it); never a process that is not an `opencode serve` of the bot's own user. To run your own server on that
port, start it with `OPENCODE_SERVER_PASSWORD` and set `OPENCODE_PASSWORD` to the same value. The model is picked with [`/model`](commands.md#model) (the effort
with [`/effort`](commands.md#effort), which OpenCode encodes as the model's variant), the providers are connected, switched
and disconnected in [`/accounts`](commands.md#accounts), and a usage limit is handled by
[`/limits_autoswitch`](commands.md#limits_autoswitch). How the server survives a bot restart is described in
[Restart behaviour](#restart-behaviour); the MCP server the bot registers with it in
[Bot-injected agent tools](#bot-injected-agent-tools).

## Restart behaviour

Bot restarts are designed to be invisible: agents run in external
processes (`tmux`, `opencode serve`), so the bot re-adopts them instead
of killing them. In hot mode the long-lived supervisor starts the initial
`opencode serve` before `nodemon`, outside the replaceable worker's process
tree. If a worker later starts a replacement server after a crash, credential
reload, or late install, a one-shot host reparents that generation outside the
same tree before startup completes. An endpoint-bound process identity file
under `DATA_DIR` records a bot-started generation as `starting` before its host
releases it, then promotes it to `ready` after health succeeds. A successor can
therefore stop a pre-bind startup by its process-group identity, while `ready`
or adopted ownership is revalidated against the exact hostname and port before
a signal is sent, without trusting a reused PID or assuming an adopted listener
owns its process group.
A source rebuild therefore does not terminate an in-flight OpenCode turn.
When `opencode serve` itself dies, the bot brings it back the same way a session
start does — installing the binary first if it is missing, retrying a failed
start for about a minute — and restores the sessions silently: only a topic whose
reply was in progress is told it was lost, and a message sent meanwhile is held
and delivered once the server is back. Only if every attempt fails does a topic
get one short line saying the next message will try again (the error itself goes
to the bot log).
A turn's failure is posted once, although OpenCode reports most failures twice
(the session error and the failed message); a provider plugin's `[Debug Info]`
block (opencode-antigravity-auth appends one with your Google project id) is kept
out of the topic and stays in the bot log. Gemini's "Requests ending with a model
turn are not supported" — OpenCode v1's agent loop sends a history that ends on
the model's own turn, fixed upstream only in v2 — gets one short line and the
bot's "continue" at once, which is a user turn; the same refusal right after it
ends with the usual give-up line.
The supervisor reads the same checkout `.env` as the worker before the initial
start. Hot mode supports Linux and macOS; it refuses to start on Windows because
nodemon cannot gracefully drain its worker tree there.
On boot the bot:

1. Loads `state.json` (archives to `state.json.corrupted-<ts>` if parse
   fails, then starts fresh and notifies in General) and classifies the
   boot as a hot reload vs cold start from the persisted heartbeat gap.
2. Re-adopts live sessions per backend:
   - **Claude tmux-scrape** (`claude-…`) and **terminal** (`term-…`)
     sessions still in `state.json` are re-attached; orphan bot-owned
     tmux sessions are killed. The current pane seeds the baseline, so
     nothing is re-flooded into the topic.
   - **Claude json-stream** (`cjson-…`) runs as an external process
     (stdin held on a FIFO, stdout appended to a file), so the restart
     never kills it: the bot adopts it and replays the downtime tail
     from the persisted offset — an in-flight turn is delivered
     end-to-end, and a question the agent asked in that moment is taken up:
     it stands in the topic once, and the agent goes on. An open question
     keeps its buttons and its pin, whether the process runs or the
     conversation sleeps; the answer wakes it.
     A topic whose process is gone (stopped at the idle
     mark, or after its turn in per-turn mode) is NOT restarted at boot:
     it sleeps, and your next message resumes it. An adopted process
     started under an earlier bot build keeps that build's bot tools, so it
     is stopped once idle and resumed with the current ones.
   - **OpenCode** threads re-resume their stored session ids over the
     shared SSE stream. `opencode serve` itself is reconciled: a dead
     server is auto-restarted and the sessions restored (the in-flight
     reply is lost); a live server running an outdated binary is killed
     and respawned on the current one. An answer the restart cut in two,
     also a crash, goes on where the topic was shown it last, and what the
     agent wrote meanwhile is posted, each word once (only a message
     Telegram had not confirmed yet when the bot went down can come twice:
     the bot cannot know that it arrived. A bot that is stopped, updated or
     reloaded waits for it, about 6 seconds at least; one that crashes or is
     killed cannot). The rest of a text
     that was being written comes in one piece, when the agent ends it.
     A question or a permission asked meanwhile, by a sub-agent too, waits
     for its own topic to be back and is taken up there.
3. Re-arms pending API-error retries and scheduler timers; a run missed
   during the downtime fires one catch-up annotated with the missed time.
   A usage-limit wait that the previous process never recognised is also
   picked up: for a Claude json-stream topic the bot re-reads the tail of
   the session's output log and arms the resume itself (only for a limit
   error younger than 12 hours, only when nothing is armed already, and
   never the same one twice — a resume you skipped stays skipped).
4. Stays silent on a quiet hot reload; a bounded recap of missed output
   is posted only when the agent kept working while the bot was down and
   the bot did not post what it wrote (see OpenCode above). It shows the
   last messages of the conversation, about three Telegram messages at
   most: a longer one loses its beginning and says so. Once the first of
   them is in the topic it counts as shown, also when the bot restarts
   before the last one.
5. Schedules `setMyCommands` so the Telegram client picks up the menu.

Explicit `/quit`, `/quitall`, and leaving a folder (the `/bind` «leave
current dir» button) release the persisted session ids — those sessions
are not auto-reattached on the next boot (they stay reachable via
`/sessions`).

Closed-but-not-deleted topics keep their binding; only `400: message
thread not found` from a send triggers binding cleanup. Closed topics
are detected by `TOPIC_CLOSED` errors and surface a friendly message
asking the user to reopen.

In the Docker container (see [Run with Docker](../SETUP.md#run-with-docker)) the same holds for a bot restart
inside the container; a restart of the container itself ends every agent process, and each conversation
resumes with its next message.

If you run the bot under `systemd`/`systemd-run`, set `KillMode=process`.
The default `control-group` mode kills tmux and `opencode serve` children,
which defeats restart/reattach. Process restarts intentionally leave agent
sessions alive; use `/quit` or `/quitall` when you want to terminate them.

## Bot-injected agent tools

The bot injects its own MCP server, named `charness`, into every bot-started session
— for Claude via a generated `--mcp-config`, for OpenCode via runtime
registration. The agent sees its tools as `mcp__charness__<tool>` in Claude Code
(`mcp__charness__schedule_create`) and `charness_<tool>` in OpenCode. It is loopback-only (`127.0.0.1`, on an OS-chosen free port unless
`SCHEDULER_MCP_PORT` explicitly pins one) and authenticated with per-session
HMAC bearer tokens scoped to the thread / directory. Every generated registration
also carries a unique client identity, so cancellation affects only the originating
agent even when two clients use the same JSON-RPC request id. Every tool takes a CLOSED
input: a key the tool does not list — at the top of a call or inside an item — is a tool error
that names the key, hints at the nearest allowed one (`filePath` → `path`) and lists the allowed
keys, instead of being dropped unseen. It exposes:

- `schedule_create` / `schedule_list` / `schedule_cancel` — the agent-side
  scheduling API behind `/schedule`, offered in Telegram topics and Jira issues alike. In an issue the tools have no `threadKey`
  (the session's token names the issue), and the bot posts nothing there for a scheduled run, a check or a status — a Jira
  comment always notifies the requester and the issue's watchers: a fire resumes the issue's own session behind a header that
  names the open request it rides, so an agent can launch a worker, arm its watch, answer `progress` and end its turn
  (see `src/connectors/jira/README.md`, «Scheduled runs and watches in an issue's conversation»);
- `todo_update` / `todo_read` — the agent's published todo list (see [Shared todo
  lists](commands.md#shared-todo-lists)), offered in Telegram topics and Jira issues alike;
- `compact_conversation` — lets the agent compact its OWN session when you ask it
  to in plain words ("compact our conversation"). It arms the compaction and
  returns immediately; the bot runs the real compaction the moment the current
  turn finishes (never mid-turn);
- `send_file_to_user` — lets the agent push files from the bound folder into the
  topic. A single MP4 uses Bot API `sendVideo`; eligible all-video and mixed
  photo/video albums use `sendMediaGroup`, with each MP4 represented by an
  `InputMediaVideo` entry. `as_file:true` explicitly forces documents. An image goes as a photo only
  while Telegram keeps it as it is: its longest side up to 2560 px (measured: Telegram stores a bot's photo at its own
  size up to 2560 px and shrinks anything bigger to that, as a JPEG of about quality 87;
  [MTProto files](https://core.telegram.org/api/files#image-thumbnail-types); only "as a file" keeps the original,
  [Telegram FAQ](https://telegram.org/faq)), at most 10 MB, a side ratio of at most 20
  ([`sendPhoto`](https://core.telegram.org/bots/api#sendphoto)); anything else — a 4K or retina screenshot above
  all — goes as a document, whole and unshrunk. The size is read from the file header (PNG, JPEG, WebP; one that
  cannot be read goes as a document). The success answer says
  what was actually sent, per kind — `Sent 3 files: 1 photo, 2 documents.` — so a photo that went
  out as a document (`as_file`, a big image, over Telegram's photo size limit, or an album that fell back to
  documents) is visible to the agent. A file is
  opened so that a path swapped after validation cannot reach outside the bound
  folder: on Linux component by component beneath a pinned folder descriptor
  (`/proc/self/fd`); on Windows and macOS by its canonical path, held to the
  validated file's device/inode identity and resolved again inside the folder
  after the open. Existing
  path, count, caption, and size caps apply; canonical upload basenames have
  control characters and quoted-string metacharacters replaced before they enter multipart headers. Cancelling
  the MCP call removes queued work. While part of the file has not been sent yet,
  cancellation destroys the streams and aborts Telegraf, then returns
  `AbortError` after terminal cleanup. Once the whole file was sent,
  cancellation is too late to abort safely: the operation awaits Telegram's
  response, and any returned message IDs are durably recorded before success.
  An upload has limits of its own, so a stalled connection does not hold the
  topic's later messages: it is given up when nothing was sent for 60 s, or when it takes longer
  than 30 s plus the file's size at 64 KB/s (about 3 minutes for 10 MB, 14 for
  50 MB). Telegram cannot have such a file, so this is a plain failure and the
  file may be sent again. After the file was sent, Telegram has 30 s to answer,
  and up to 64 s more by the file's size for what the system may still be sending.
  Directory-scoped
  calls re-check the topic binding both before opening files and inside the
  per-topic delivery queue immediately before dispatch, so a queued call cannot
  continue after the topic is rebound elsewhere. Delivery and its durable
  `/clear_messages` tracking update share one per-topic queue transaction; the
  complete response-ID batch is on disk before success is reported. If Telegram
  has accepted a delivery but local tracking/cleanup then fails, the tool returns
  success with a warning and never retries. If the whole file was sent and
  Telegram's response never arrives, or Telegram answers with a server error (it
  may have taken the file all the same), the tool returns a
  machine-readable, non-error `deliveryUnknown` outcome with `retryable:false`
  and the reason in `message`, preventing accidental duplicates. In a Jira issue's session the tool has the same name and arguments (no
  `threadKey`): the files, taken from the issue's folder by the same path rules, are attached to the issue and shown
  in ONE comment — see `src/connectors/jira/README.md`, «Files the agent shows on an issue»;
- `send_messages_to_user` — delivers a batch of DISCRETE messages into the topic,
  each item posted as its OWN Telegram message in order (never merged) — for a
  per-item digest and similar, and for the answer to a user message (with no
  `[Request]` header) that arrived mid-turn: plain text written mid-turn can be
  lost into the model's hidden reasoning. What it delivers IS the agent's reply:
  the agent never repeats it in plain text, sends anything more through the tool
  again, and marks its LAST message `end_turn: true` — on Claude Code
  (json-stream and per-turn) the bot's hook then ends the turn right after a full
  delivery, with no further model request; a failed or partial delivery never
  ends it (the result says so). A turn that goes on after its last send anyway
  (no mark, OpenCode, the tmux backend) ends with exactly `Answered via MCP.`
  (`src/scheduler/sentReplyRule.ts`); the bot never posts that line to the topic
  (`src/utils/answeredPhraseFilter.ts`). Each item is either a plain text string OR an
  object `{text?, path?, as_file?}` that may carry ONE attachment: a `path` item
  reuses the SAME secure `send_file_to_user` pipeline (path relative to the bound
  folder, photos up to 2560 px inline (a bigger image as a document), `.gif` as animation, `.mp4` as video, everything else a document,
  `as_file` forces a document), with `text` used as the media caption (trimmed to
  1024 chars — send long prose as its own text-only item). Items are validated up
  front (an empty object is rejected and nothing is sent). Then every item is
  tried, whatever happened to the ones before it, and each is reported on its
  own: the result has a line for every item that did not land, with its number,
  what it was and why (`Item 2 (b.png): delivery unknown — …`), and lists the
  numbers of the items that did. An item that failed for a
  reason that may pass (no connection, an upload that stopped half-way, a text
  Telegram answered with a server error) is sent once more in its place. A file
  Telegram answered with a server error is of unknown outcome. An item of
  unknown outcome may already be in the topic, so it is never sent again: the
  result is then the same non-retryable `deliveryUnknown` as `send_file_to_user`,
  with these lines in `message`. The bot's log names each item that did not land, with the
  cause. If nothing landed and nothing is unknown, the result is an error; a partial failure stays
  successful. The success answer says what was
  actually sent, per kind — `Delivered 3 messages: 1 text, 2 documents.` — in the same
  wording as `send_file_to_user`. Capped at 50 items per call.

  A result also names the ids of the messages that landed, attachments too (`Message ids: 101, 102.`), and says how to
  remind of one later (`Reminding the user of it later → reply_to: 101.`; not after a call that was
  itself a linked reply, and not past ten messages, where only the first and the last id are named).
  The call takes `reply_to`: one of those ids, or the id of a question the bot showed. The first text message of the call that lands is then
  a reply to it — a reminder of an earlier question opens with one tap; attachments and the other texts go out as usual. The
  bot keeps the latest 200 ids of each topic and links only those. A reply that is not linked never loses the message: it
  goes out without the link and the result says why (not one of the agent's messages in this topic, most likely deleted, or
  no text in the call). A Telegram topic's `answer_request` reports the id of its first message and takes `reply_to` the
  same way; a Jira issue's takes neither;
- `close_question` — the agent never waits on its [question](commands.md#the-agents-questions), so an answer given in ordinary
  words reaches it as an ordinary message. With this tool it then closes the question («✅ Answered in your message»), or closes
  one it no longer needs («✖️ The agent no longer needs an answer»). Telegram topics only.

A send answers before the agent's CLI gives up on the call. The bot registers
its server with a call timeout of 290 s (OpenCode ends any call at about 300 s,
and both CLIs give up after 60 s without a timeout of the server's own). 25 s
before that the bot stops sending, takes back what has not left yet, and tells
the agent what was delivered, what is unknown and which items were not sent, so it
sends only those in another call. For a long text cut between its messages it quotes
where the unsent rest starts. For a file whose upload did not finish it says so, since
a slow connection would cut it off again. An agent started before this version keeps its
60 s: its batches stop after 35 s. A long answer through `answer_request` follows
the same rule.

This server is bot-owned plumbing; if its port fails to bind, the bot still
boots — only these agent-facing tools go inert. (Your own MCP servers still work
independently: Claude auto-loads them from `~/.claude/settings.json` and a
project's `.mcp.json`; inspect what's active in a thread with `/mcp`.)

The name `charness` belongs to the bot. An entry of that name in `DATA_DIR/mcp.json` or
`DATA_DIR/threads/<key>.json` is left out of the copy Claude is given (the bot logs a warning
naming the file), so the bot's own registration is the only `charness` an agent sees; rename
your server to keep it. A server named `charness` in your own Claude configuration (`~/.claude.json`, a project's `.mcp.json`) is not
the bot's to filter: rename it too. In OpenCode the bot registers its own `charness` over a same-named server of your `opencode.json`
in each folder's instance (a recreated instance brings yours back, so the bot registers again at every boot) and logs one warning per
folder: rename yours to keep it.
A custom permission allow-list that names the bot's tools uses the prefix `mcp__charness__`.

Third-party OpenCode MCP servers, including a separate `telegram-mcp`, belong to
the OpenCode configuration of the Linux user that runs the bot. They are not
injected by Charness; run `opencode mcp list` as that user to verify them.

## Messages you send while the agent works

A message you send while the agent is in the middle of a turn is not held back: Claude Code (the stream-json backends) and OpenCode
take it into the running turn, and the agent answers it as it goes. The bot makes sure that answer reaches you:

- every agent is told to answer such a message through the bot's send tool, not in passing text (a model sometimes writes such an
  answer into its hidden reasoning, and the topic shows nothing);
- when a turn that took your message in ends without the agent sending an answer through the bot's tools (a message it sent to the
  topic, or its answer to a request), the bot at once asks the agent, in one line, to send its answer that way. The agent's plain text
  does not count: it cannot be told apart from the agent's running commentary on its work, so an agent that answered in plain text is
  asked too. It is then told that you already have that text and is to send only what is not answered there. A promise to answer later
  («I'll get to it after this») is no answer, unless you asked to leave it for later yourself: the agent is asked for the answer at once.
  The agent decides what is answered itself, so now and then you may still see an answer twice. The bot asks once; never after you
  stopped the turn (`/interrupt`), nor when the turn failed.
- a message that needs no reply («thanks», «also run the tests»), or one you asked to leave for later: the agent is told to acknowledge
  it through the send tool. When it does not, the bot asks it the same way, but what comes of it is up to the agent: such a message can
  stay without any sign in the topic, and one you asked to leave for later can be answered at once.

This applies to the `/verbosity` view «Stream only». In a view with answers («Stream + answers», «Answers only») your message is a
request, and a request the agent leaves unanswered gets the bot's own reminder already. The deprecated tmux backend stops the turn before it types your message, so nothing is taken in
mid-turn there.

## Two surfaces: group topics, bot DM, or both

The bot serves two Telegram surfaces:

- **Forum supergroup** — every topic is a tab. The most familiar UX: a visible
  topic list, per-topic names and icons, quick switching between agents. The
  trade-off is Telegram's group throughput cap (about 20 messages/min per
  group), so the bot paces and coalesces heavy output streams.
- **The bot's own DM** (owner only) — the private
  chat runs in topic mode too, so you get the same thread-per-agent tabs
  there, and live output streams through Telegram's native draft "cursor":
  the reply grows in place in one message instead of arriving as a flood of
  separate messages.
