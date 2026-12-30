# `src/agentLogin/` — out-of-band sign-in drivers

`createAgentLogin(ports)` returns the drivers behind the json-stream `/login` (`claude auth login --claudeai`, or
`--console` for an API account) and the OpenCode `/connect` OAuth (`opencode auth login`). Each runs its CLI in a pty
owned by the bot and relays it through the topic; an OpenCode 2 sign-in (a way with an id) has no CLI: an attempt on the
account's own server, asked every second how it stands, in the same flow with the same messages and busy rules. `bot.ts` wires the ports (`replyToThread`, `deleteThreadMessage`, `clearAuthNotice`,
`execFileAsync`); nothing here imports `bot.ts` or the Telegram library.

- **The link goes out only once the CLI's "paste the code" prompt (or a device code / wait line) is on screen** —
  never a chunk-split half-URL.
- **The pasted code is a single-use secret:** the user's message is deleted, then the code is typed into the pty.
  The relay notice names the CLI receiving it, including when a localhost callback is replayed for OpenCode.
  Gate on `checkIs…Awaiting…` before taking a plain message for a code: a flow that has not relayed its link yet
  must not swallow the user's text, and an OpenCode reply that is neither a callback link nor a plausible code is
  never consumed (`submitOpenCodeOAuthReply` returns `false`; the flow stays armed).
- **A pending flow never swallows the topic.** Every message that leaves a flow waiting for pasted input (the link,
  the paste / loopback prompt, a rejected reply) ends with the localized `/esc to cancel` line; a plain message that
  is not a plausible code is answered with the waiting hint and kept (`submitClaudeAuthLoginCode` returns `false`).
  `cancelPendingLogin(key)` is the one `/esc` step for every flow: it kills whichever pty the thread has and returns
  whether one was pending — `/esc` with nothing pending keeps its ordinary meaning (interrupt the agent).
- **One sign-in at a time in a topic** (`endPendingSignIns`): a sign-in that starts ends every other one still waiting there — Claude's,
  OpenCode's, an awaited API key (the optional `dropApiKeyStep` port) — so a pasted text can only reach the newest. The drivers call it
  themselves and the API-key step of `modelProviders.ts` calls it too, so a new way to start a sign-in needs nothing of its own. It ends
  everything at once and returns the step that tells the topic (`login.replaced`): call that only when the new sign-in is registered, or
  a login a ➕ Add just created is removed while another method of it starts. A refused sign-in has not started and ends nothing.
  Any other question for a typed text ends a sign-in too, and the other way round (`endSignInsForQuestion`, the `endOtherTextWaits` port;
  `connectors/telegram/commands/README.md` § `typedTextWaits.ts`).
  The `/login` of the deprecated tmux Claude runs in the agent's own window: the rule neither sees nor ends it.
- **The outcome comes from whoever runs the sign-in:** `claude auth status --json` (exit code as the fallback), OpenCode's
  `auth.json` (plus a provider-auth reload), an OpenCode 2 attempt's status (five reads in a row with no answer end it). A success also retires the pinned logged-out
  notice.
- **A pty is a bot child and is not restart-safe:** a restart drops the flow. `cancel…` (`/quit`, session release,
  teardown) kills the pty and forgets the thread's entry; a cancelled flow never reports.
- **A Claude sign-in may target an account profile** (`startClaudeAuthLogin(key, { name, configDir })`, from
  `/accounts`): the pty AND the `claude auth status` probe run with that profile's `CLAUDE_CONFIG_DIR`, the link
  message tells the operator to open it as the other account, the confirmation names the account (email, plan),
  and the parsed status goes to the bot through the optional `onClaudeProfileAuthStatus` port. Only the
  `default` profile (no directory of its own) retires the pinned logged-out notice — it IS the `~/.claude` login.
  When the `/limits_autoswitch` list names Claude accounts but not this one (the optional
  `checkIsProfileMissingFromLimitsList` port), the confirmation ends with one prose line saying to add it there —
  workers and topics are only pointed at accounts in the list (`appendLimitsListNote`, also used by the stored-key reply).
- **An API account** (`{ billing: 'api' }`, billed to a Claude Console organization's API credits) signs in with
  `claude auth login --console` (`buildClaudeAuthLoginArgs`) — the subcommand always CREATES an API key and keeps it
  in the profile's own `.claude.json`; it never takes the keyless Console sign-in, which lives outside
  `CLAUDE_CONFIG_DIR` and signs the subscriptions out. Its paste may be an existing API key instead of the code.
  `/login` names no profile; the optional `checkIsMainAccountApiBilled` port makes it this sign-in when the main login is an API
  account. That one's link message offers no key to paste: a pasted key is kept only in an added account's own directory.
- **Any text that carries an Anthropic credential (`sk-ant-…`, also inside `ANTHROPIC_API_KEY=…` or a sentence — such
  a text would otherwise pass as a code or be left in the topic) is a secret in EVERY Claude sign-in:** the message
  is deleted before anything else and never typed into the pty. An API account hands the one usable key it carries
  (`sk-ant-api…`) to the bot through the optional `onClaudeProfileApiKey` port (which verifies and stores it for that
  profile only) and the Console login is stopped; any other credential, or a key in a subscription sign-in, is refused
  and the flow stays armed.
- The parse and decision helpers are `../utils/claudeAuthLogin.ts` and `../utils/openCodeAuthLogin.ts`.
- **An OpenCode sign-in signs in one account** (`startOpenCodeOAuthLogin(key, provider, method, profile?)`; `profile` absent = OpenCode's
  own store): a named login runs the CLI with its own `XDG_DATA_HOME` and none of its provider's key variables from the bot's environment (`getOpenCodeProfileEnv`), by the method the operator picked (browser, device code, any
  other); its success requires an OAuth record in that directory AND exit 0, and reloads that login's server only. Every message names
  the account (`«Second» (OpenAI)`, the optional `getOpenCodeAccountTitle` port); the confirmation carries a ChatGPT subscription's plan
  and email (read off the token's claims, `readOpenCodeAccountIdentity`) and the `/limits_autoswitch` note through the optional
  `checkIsOpenCodeAccountMissingFromLimitsList` port; a failure gives the CLI's own reason (`parseOpenCodeAuthLoginFailure`: its last
  `Failed to authorize: …` line).
- **An OpenCode sign-in that succeeded** is reported through the optional `onOpenCodeAccountSignedIn` port, after the reload and before the
  confirmation: the sign-in notices it answers go, and the topics that could not follow General onto a signed-out account try once more (`../openCodeForAllTopics.ts`).
- **A named login's sign-in that ends without a sign-in** — `/esc`, the busy refusal below, a failure — is reported through the optional
  `onOpenCodeSignInEnded` port (the bot then removes a login a ➕ Add just created: `utils/openCodeNewLogins.ts`); such a login's failure
  line says it was not kept (`checkIsNewOpenCodeLogin`, `connect.oauth_failedNewAccount`).
- **Busy rule:** another topic's flow of the SAME account (both would write one sign-in file), or a browser flow of the same provider
  and method that waits for its callback (OpenCode's callback port is fixed, one per machine), refuses a new sign-in with a line naming
  that topic (the optional `getTopicLabel` port); the check and the claim of the flow run with no await between them. A browser flow
  that has not relayed its link yet is not caught: the second CLI's `listen` fails and that reason is reported.
- **The loopback replay goes only to the CLI's own callback address** (`planLoopbackReplay`): the port and path the CLI printed in its
  authorize URL, on `127.0.0.1`; the paste gives the code and state only. A pasted link naming another port or path is a link from
  another sign-in: it is deleted (it carries a code) and refused, and the flow stays armed.
- **A sign-in never writes into a removed login.** `startOpenCodeOAuthLogin` re-reads the named login (`rereadOpenCodeProfile`) before
  it spawns; removing a login first calls `cancelOpenCodeOAuthLoginsOfAccount(id)`, which stops its flows and tells their topics; a flow
  that still ends after its login went removes what the CLI wrote there and reports the removal, never a success.
