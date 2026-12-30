# OpenCode 2 live harness

The ONE real-binary test harness for the move to OpenCode 2: the adapter, the Charness OpenCode plugin, the accounts and the
switch all prove their contract against the pinned binary here, and the fast fake server (`openCodeE2e/`) is recorded from it.
No second harness: a piece of work that needs more extends this one.

## Scenarios

- A developer changes code that talks to OpenCode 2 and runs `yarn test:live` before the push: every `*Live.test.ts`
  outside `src/__tests__/live/` (other real services, run directly) runs on the real pinned binary, a few minutes, offline (only loopback).
- A test drives a real server: it starts one on a throwaway store, queues what the "model" answers, sends prompts over the V2
  API, waits for V2 events and asserts on what the server sent to the model (captured requests) and on the events it emitted.
- A test of the plugin loads it by path (`plugins`) and answers its own model calls (`startScriptedModel({ respond })`).
- A test of anything that runs Claude Code inside OpenCode (`claude-agent`) passes `createFakeClaude(dir).environment`, calls
  `connectFakeClaude`, and reads what the stand-in was sent; nothing reaches Anthropic.
- A test of the bot's own Claude accounts imports `fakeClaude/useAsClaude` first, makes each account's folder one of the stand-in's
  (`setFakeClaudeAccount`: ready, signed out, limit used up) and changes it while the conversation runs.
- The server does not start, or dies in the middle of a test: the start rejects, or the wait for an event fails, at once and with
  the reason; no process and no store is left, also when the test run itself is killed.
- `CHARNESS_OPENCODE2_BIN` unset: the file fails with a message naming the variable; on CI (`CI` set) it is skipped.

## Files

- `binary.ts` — the pin (`pinnedOpenCodeV2Version`) and `resolveOpenCodeV2Binary`: the variable, executable, `--version` equal to
  the pin (read with a throwaway home), else a clear error; `offlineEnvironment`: a proxy nobody listens on, for all but loopback.
- `scriptedModel.ts` — a loopback OpenAI Responses endpoint (`POST /v1/responses`, SSE): a WebSocket is refused; plays queued turns (`text`, `toolCall`,
  `error`, `cut`, `hang`), captures every request whole (headers incl. the credential, body; `gzip` / `zstd` bodies decoded;
  what was played to it and when its answer closed) and
  tells four kinds of call apart: `primary` (the script's queue; an empty queue is answered 500 and listed in `unscripted`),
  `title`, `compaction` (its last message starts a summary prompt) and `generate` (a one-off generation: no session header).
  `hangingCount` tells whether the client left a hanging stream; `contextOverflowError` is the refusal of a context too long.
  The last three are answered by themselves unless a test queues an answer (`enqueueCompaction`, `enqueueGenerate`).
- `eventStream.ts` — one `GET /api/event` subscription: parsed events in order, `waitFor(predicate)`, `ofSession(id)` (routing by
  `data.sessionID`, `data.form.sessionID` for forms), `toJsonl()` for fixtures. A stream that ends (server gone, malformed
  frame, closed) fails every wait at once with the reason; a predicate that throws fails only its own wait.
- `fakeClaude/claude`, `fakeClaudeSetup.ts` — the stand-in for Claude Code (the Agent SDK's stream-json protocol) and its setup: a turn,
  a summary, a call of a tool of OpenCode's (a message ending in `CALL <tool> <JSON>`), a refused turn; `readStarts` and
  `readSentMessages` tell how each process was started and what it was sent. `fakeClaude/useAsClaude.ts` puts it in place of `claude`.
- `scriptedModel.test.ts` — the scripted model alone; part of `test:unit`, no pinned binary needed.
- `httpRequest.ts` — the one way requests go out: once, on a connection of their own (no pooled sockets, no retries).
- `server.ts` — `startOpenCodeV2Server`: `opencode serve` on `127.0.0.1` with a free port and a random password (Basic
  `opencode:<password>`), `HOME` + XDG folders in a fresh temp folder, git project folders for session locations, a global config
  with the scripted provider (`scripted/scripted-model`, package `@ai-sdk/openai`) as the default model and updates off, plus the
  test's `config` / `plugins` / `environment`. `request`, `events`, `model`, `changePlugins` (a reload of every folder), `restart` (same store and port), `kill` (a crash), `stop` (process
  group, then every process carrying the store's `XDG_DATA_HOME`, e.g. the PTY daemon; the store is deleted).
- `botServerBinary.ts` — for the servers the BOT starts: the pinned binary at its managed path, a data dir switched to OpenCode 2.
- `charnessPlugin.ts`, `pluginSessions.ts` — the Charness plugin in a live test: a folder installed as the bot installs its
  copy (broken and changed builds too), its RPC, and the usual session steps. `say` ends with the execution that took its own prompt
  in: a compaction ends an execution too, a moment after `session.compaction.ended`, and that end is not the prompt's.
- `summaryProvider.ts` — a second provider of the scripted model (`openai`, with a `gpt-luna` model) for the summarizer.
- `slowMcpServer.js` — an MCP server whose call takes as long as asked.
- `elicitingMcpServer.js` — an MCP server whose tool asks the user for input (the form its argument picks) and answers with what
  it was told.
- `fakeSearchPlugin/` — a plugin with two web search providers that answer from the machine; used with
  `-opencode.websearch.*`, which switches the server's own off, so no search leaves it.
- `slowPlugin/` — a plugin that takes 3 s to start: it makes a reload of the folder long enough to act in.
- `fakeAccountPlugin/` — a plugin with the provider `fakeai`, signed in by OAuth at the loopback token endpoint named by
  `FAKE_TOKEN_URL`: a test plants an expired sign-in (`POST /api/credential`) and has its renewal answered or refused.
- `fakeAccountRig.ts` — a conversation on that provider for the sign-in files: the server, the scripted model, the adapter and the
  token endpoint, which a test takes down, makes refuse a renewal or makes short-lived (`renewal`).
- `harnessLive.test.ts` — the harness's own proof: pin, text turn, tool turn, retried provider error, interrupt, restart, compaction,
  no call to a remote model, no process left, a `claude-agent` turn on the stand-in.
- `serverLifecycle.test.ts`, `eventStream.test.ts`, `pluginSessions.test.ts` — failed starts, killed runs, broken connections, whose
  turn has ended, on stand-in binaries and
  servers (`fakeServeBinary.ts`, `startedServerOwner.ts`); part of `test:unit`, no pinned binary needed.

## Rules

- The environment of the server is built from scratch: nothing of the caller's `OPENCODE_*`, provider keys or real XDG folders
  reaches it; `~/.claude` is not read.
- Every server of the pinned binary runs with `offlineEnvironment` (`binary.ts`), one a test starts by itself too: the binary has
  remote models of its own (`opencode/…`) that need no sign-in, and a session that lands on one sends it the prompt and the
  project's files (it happened on a loaded machine, 2026-12-25).
- The bot reads where `claude` is as its modules load: a `CLAUDE_BIN` set later starts the machine's own Claude Code (it happened,
  2026-12-26). `fakeClaude/useAsClaude` is the first import, and the test checks `getClaudeBinary()` before it starts anything.
- Assert on captured requests and real events, never on what the script answered.
- Queue no reply for a turn the test stops: the next turn takes what is left in the queue.
- One scripted model over several servers keeps every server's requests: read them from the test's own first one.
- A test that expects no model call leaves out the server's title request, which lands on its own time.
- Live tests are named `*Live.test.ts` (left out of `test:unit` and `test:flows`); run one file with the global setup:
  `CHARNESS_OPENCODE2_BIN=<pin> node --import tsx --import ./src/__tests__/globalTestSetup.ts --test <file>`.
- The harness never repeats a request: a connection error does not say whether the server took it. A test that wants a retry (a
  lost answer, the same message id) sends it itself.
- Waits are generous (minutes): a turn on a loaded box takes tens of seconds; a wait names what it waited for when it fails.
- The server calls the model and tells the bot about it on two connections, and either may land first (the model's was ahead by
  1–13 ms in 19 of 20 runs): wait for what the bot must have heard, never take the model call as proof of it.
- What a test holds back (a reconnect, a read) is let go at the start of its clean-up, and the clean-up has a time limit: ending a
  conversation waits for the server, so a hold left by a failed test would take the suite's whole time.
- A test that signs an account out, or stops its server, takes an account no other test of the file uses, or puts the state it needs
  up itself; and a new test counts as green only after its whole file ran. Why: twice a file failed for what a neighbour left (2026-12-26).
