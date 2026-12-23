# `openCodeV2/` — the bot's side of the OpenCode 2 API

The move to OpenCode 2 (TGC-83; this part TGC-88). Not wired into the bot yet: the OpenCode adapter still speaks OpenCode 1
until the 5.0 switch.

## Scenarios

- A topic runs OpenCode: the bot talks to the pinned OpenCode 2 server (`pin.ts`) over its `/api/*` routes through ONE
  `OpenCodeV2Client` (`client.ts`) — sessions in the topic's folder, prompts with the bot's own message id, the model catalog of
  the topic model picker and `/workers`.
- The server at the configured URL is not the pinned OpenCode 2 (OpenCode 1, another release, a page that is no OpenCode API):
  `serverCheck.ts` says which, and the topic is told in one line instead of failing silently.
- A prompt is tracked by `promptTracking.ts` from before its POST to its execution's end, so a dropped stream or a restart
  never runs it twice or loses it (the same id is sent again only when the server shows it nowhere).
- A form the agent asks (`form.created`) is asked field by field in the topic by `../utils/openCodeFormFlow.ts`: buttons, typed
  values checked against the field, a bare number for option N, the set-aside after the question wait.
- The event stream is read by `events.ts`: one raw frame → one event the adapter acts on, its session, and the class of a
  provider error (usage limit, hiccup, sign-in) from V2's structured error.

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
- A folder's catalog loads on its first request: `/api/model` answers an empty list for some hundred milliseconds after a
  server start and for each new folder (then `model.updated` with the location). The client asks again while it is empty.
- `GET /api/session/active` → `{ data: { <sessionID>: { type: 'running' } } }`.
- `/global/health` (OpenCode 1's health route) answers no health JSON on OpenCode 2, so a V2 server is never taken for V1.
- After a server restart on the same port, the first call may meet a pooled socket of the stopped process (ECONNRESET): the
  client retries a connection error that came before any answer, for a GET and for a POST that carries the bot's own id.
