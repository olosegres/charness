# `openCodeV2/` — the bot's side of the OpenCode 2 API

The move to OpenCode 2 (TGC-83; this part TGC-88). An instance runs it only with `DATA_DIR/opencode2/ACTIVE.json` naming the pin
(`pin.ts`), read once at start (`selectOpenCodeVersion.ts`); nothing writes that file yet, so every instance runs OpenCode 1.

## Scenarios

Built (part 1), on an instance with the activation file:

- `/opencode`, or a prompt to a sleeping conversation: the bot brings its server up and checks it, then says «OpenCode: not built
  yet, part 2»; `/sessions` and `/c` answer the same. The saved conversation is kept, never replaced by a fresh one.
- `/model` lists the models of the topic's folder; the display commands work as on OpenCode 1.
- The server at the URL is not the pinned OpenCode 2 (OpenCode 1, another release, a page that is no OpenCode API) or refuses the
  password: one line says which (`serverCheck.ts`), on a start, a prompt and `/model` (a toast on its buttons). No answer at all:
  today's «server unavailable» line; `/model` then says no models are available.
- The bot restarts while its server is busy: the server is waited for and adopted with its running turns, never killed for being
  silent. Silent to the end of the retry budget (~1 min): the «server unavailable» line, the server left running.
- A named login is refused with one line (its accounts come later).
- The pinned binary is not at its managed path: the «server unavailable» line, the path in the log.

Modules ready for the next parts, not wired yet:

- A prompt is tracked by `promptTracking.ts` from before its POST to its execution's end, so a dropped stream or a restart
  never runs it twice or loses it (the same id is sent again only when the server shows it nowhere).
- A form the agent asks (`form.created`) is asked field by field in the topic by `../utils/openCodeFormFlow.ts`: buttons, typed
  values checked against the field, a bare number for option N, the set-aside after the question wait.
- The event stream is read by `events.ts`: one raw frame → one event the adapter acts on, its session, and the class of a
  provider error (usage limit, hiccup, sign-in) from V2's structured error.

## Mechanics

| File | What it is |
|------|------------|
| `openCodeV2Adapter.ts` | The `AgentAdapter` (name `opencode`, label `OpenCode`), kept thin. A required member of a later part throws `OpenCodeV2NotBuiltError`; an optional one is absent. |
| `openCodeV2Server.ts` | The server's binary, store, environment and life: start, adopt, replace, crash restart, `externalUrl` (checked, never started). Its file header has the paths. |
| `client.ts` | The `/api/*` client. |

- **V1 is left as it is** (`../adapters/openCodeAdapter.ts`, its profile server, plugin, fake and flows) until it is deleted. The V2
  class follows it through `main`'s `5fabe7c1`: each further step of the build starts with
  `git log 5fabe7c1..origin/main -- src/adapters/openCodeAdapter.ts`, carries those changes over and moves this mark. Still to carry,
  with the turn: `isStartTextTakenOnFreshStart`, the line for the agent's own send.
- **The server outlives the bot**, so nothing stops it at shutdown; the next bot adopts it. Only a definite answer (another version,
  OpenCode 1, no OpenCode API, a refused password), another pin or a missing password replaces it at once; other settings, once it says
  that no session runs in it. A timeout, a refused connection or a 5xx is no answer: the start fails and is tried again, the process stays.

## Contracts (measured on 2.5.1, `src/__tests__/openCodeV2Harness/*Live.test.ts`)

- Credential: HTTP Basic `opencode:<OPENCODE_PASSWORD>`. Every answer is `{ data }`; lists add `cursor.{previous,next}` (a later
  page takes only `cursor`, which carries the first page's filters).
- Location: a create takes `location: { directory }` in the body; a folder's view (`/api/model`, providers, config, MCP, skills,
  RPC) takes `location[directory]=` in the query. A folder that does not exist: 404 `LocationNotFoundError`.
- A prompt with the bot's id: a retry with the same id in the same session answers 200 with the item admitted first; the same id
  in another session answers 409 `ConflictError` (the id belongs to something else: post under a new one).
- A prompt with `resume: false` waits in the inbox and starts no turn. A waiting item is listed by
  `GET /api/session/:id/inbox` and is not in the history yet (`GET …/message/:id` → 404 `MessageNotFoundError`);
  `DELETE …/inbox/:id` answers 204, also for an item the inbox no longer holds.
- A create with the same session id returns the existing session.
- A folder's catalog loads on its first request, in steps: `/api/model` answers an empty list for ~300 ms, then only the server's
  built-in models, ~60 ms later also those of the config (then `model.updated` with the location). The client asks again until two
  answers are the same.
- `GET /api/session/active` → `{ data: { <sessionID>: { type: 'running' } } }`.
- `/global/health` (OpenCode 1's health route) answers no health JSON on OpenCode 2, so a V2 server is never taken for V1.
- After a server restart on the same port, the first call may meet a pooled socket of the stopped process (ECONNRESET): the
  client retries a connection error that came before any answer, for a GET and for a POST that carries the bot's own id.
