# `openCodeV2/` — the bot's side of the OpenCode 2 API

The move to OpenCode 2. An instance runs it only with `DATA_DIR/opencode2/ACTIVE.json` naming the pin
(`pin.ts`), read once at start (`selectOpenCodeVersion.ts`); nothing writes that file yet, so every instance runs OpenCode 1.

## Scenarios

Built, on an instance with the activation file:

- `/opencode` starts a new conversation in the topic's folder; the words typed with the command are its first prompt. The topic gets
  the thinking, the text, the tool lines and results as on OpenCode 1; a failed turn posts one `OpenCode error: …` line.
  The «•••» line and the last tool's line are gone when the turn ends at the latest, also after one that wrote no text here.
- A message sent while a turn runs joins it. Esc and `/esc` interrupt it; no error line is posted. A message sent
  right after Esc starts the next turn.
- Every permission the server asks is allowed once, a sub-agent's too.
- A sub-agent runs on after the turn that started it. One line names it until it ends (under `/subagent full` its text and tool
  lines show instead), and the topic counts as working, so the bot's idle actions wait. Its report starts the agent's next turn,
  shown as usual.
- Esc, `/esc`, `/sleep` and `/quit` stop the sub-agents too. `/c`, and a message sent while the provider is being retried, leave
  them running.
- A command the agent left running in the background is treated as on Claude: Esc and `/esc` leave it running; `/quit`, `/new`, `/sleep`,
  `/fork` (the copy goes on, the original is left), another conversation from `/sessions` and a move to Claude end it, also one started
  while the turn is being stopped. The agent reads that it was cancelled if the conversation goes on.
- A sub-agent or a background command that died with its server: the agent is told once, with the bot's usual lost-work note.
- The bot's stream drops in the middle of an answer or a thought: no word of it is lost or shown twice, its rest comes in one piece
  when it ends. The bot restarts or is killed there: the same, in the message that has the beginning; words
  Telegram was too slow to take before a stop come first after the start, in a message of their own. What follows streams as usual.
  Only a bot that goes down before it has Telegram's reply to a message (killed, or stopped while Telegram takes longer than about 6 s) shows that message
  twice (`../utils/shownAnswers.ts`).
- What the agent wrote while the bot was away is posted when it is back, each text once. After more than 20 texts only the one that was
  cut is told to its end, and the usual recap tells of the others.
- What the agent wrote while the stream was down (a whole turn, or a text of one that goes on) is posted when the stream is
  back, each text once; a send it made then counts, so no reminder follows it.
- Two topics of one folder have a conversation each.
- The agent has the bot's send tools and scheduler by name, also after a server restart and an hour of silence. A tool server that
  does not connect holds a message back for 10 s at most: one wait for all topics of the folder. An Esc sent behind such a message
  waits with it.
- A send of the agent's own shows no tool line, only what it posted; a failed one shows «❌» until a send gets through or another
  tool shows its line.
- A message sent into a running turn that the agent answers only in plain text gets the same one reminder as on OpenCode 1.
- The agent's shell (and a sub-agent's) sees the person's own `XDG_*` and `TMPDIR`, not the server's, and no server password.
- With «Bot skills» on, the agent has the bot's skills.
- `/model` and `/effort` work as on OpenCode 1 and apply from the next message; a pick holds across the move. Before a start they
  offer what the topic's folder has, its own config's models too. A name the folder's list lacks is refused. A name given in part
  (`/model deepseek`) means a model of the person's own providers first, and one of the server's built-in provider (`opencode`, its models
  are remote) only where none of theirs has it; the whole name takes that one too. A saved model that left the list gives way, with the
  next message, to the one the conversation ran, else to the default: one line says it was not found, and the answer's
  `Model: <provider/model>` names what runs instead. Where the conversation keeps its own model, that is said once for a pick, also over
  bot restarts; a new conversation, and one whose own model is gone too, says it each time.
- A pick made while the conversation is being started or come back to, while its folder is loaded, or while a message is still being
  made ready is confirmed once the conversation is there, and the next message runs it: that very message, if it has not gone out yet.
  An effort picked then is checked against the model the conversation runs, not against the default. No start waits for a pick.
- The first answer after a `/model` pick posts `Model: <provider/model>`, and so does an answer on a model the topic was not shown (the
  default could not be read at the start, or another one ran) or was told is gone: a pick that is back in the list applies from the next
  start or resume. Any other start and resume says nothing.
- A conversation is started or come back to while the server loads the folder anew (its plugins changed, or the bot has just updated its
  own): it runs on its own model and effort all the same, never on a built-in one, and its first message goes out when that is over
  (some 100 ms). An effort dropped meanwhile gives way to the default one with the next message. A message that waited on the server
  through a bot restart runs on the model the conversation had; a `/model` pick made since applies from the next message.
- `/model`, `/effort`, the lists of models and a move to another model at a limit find the folder's models also while it is loaded anew: a
  list that lacks a model it had, or the one asked for, is read once more after a second, so a wrong name is refused a second later. A
  plugin that takes longer to start still costs such a pick its answer («not found», «no reasoning-effort levels»: the next try works),
  and at a limit the topic then waits for the reset.
- A folder that takes longer than 30 s to load: the start goes on without the list of models, and the pick and the effort are set with
  the first message. A list that cannot be read then either holds no message up: it runs on the model the server chooses, a line names
  it, and the next message sets the pick.
- `/status` shows the model of the last answer, its window and how full it is; the idle compaction gets the same figures.
- The server restarts and no longer has the conversation: one line says so and one that the session ended. The next prompt adds the
  usual «could not be resumed» line and starts a new conversation.
- A saved conversation is resumed (by the next prompt, after a restart, from `/sessions`) with the model it ran unless the topic has
  a `/model` pick; `/status` shows its last answer's figures. One the server does not have, an OpenCode 1 one too, is replaced by a
  fresh one with the usual «could not resume» line, and one line more when a message still waited in it; a server that cannot answer
  keeps it.
- `/sessions` lists the folder's conversations of every account once, without sub-agents, the one used last first; a change of the
  account does not count as use. An account whose store cannot be read is named under the list, one that was only created is not. A
  pick from another account brings the conversation to the topic's. Taking one another topic holds moves it here, its turn running on. A
  message that still waited in it, also while it was asleep there, does not run here: its own topic is told that it did not reach the
  agent.
- `/rename_session` names the conversation. A new one the server left unnamed gets the first real prompt's words as its name,
  also when the account was changed or the bot restarted before that prompt.
- Coming back to a conversation shows what was missed, as on OpenCode 1.
- `/model` lists the models of the topic's folder; the display commands work as on OpenCode 1.
- The server at the URL is not the pinned OpenCode 2 (OpenCode 1, another release, a page that is no OpenCode API) or refuses the
  password: one line says which (`serverCheck.ts`), on a start, a prompt and `/model` (a toast on its buttons). No answer at all:
  today's «server unavailable» line; `/model` then says no models are available.
- The bot restarts while its server is busy: the server is waited for and adopted with its running turns, never killed for being
  silent. Silent to the end of the retry budget (~1 min): the «server unavailable» line, the server left running.
- Esc or `/esc` with a message still waiting, also one on its way to the server: it does not run, also after a bot restart, and the
  topic reads idle; the next message takes it along. A compaction meanwhile (`/compact`, the idle one, the agent's own) does not
  start it either.
- `/sleep` with a message still waiting: the next message wakes the conversation and takes it along, each run once. In a view that
  answers each message it is said not to have reached the agent instead, and never runs.
- `/quit`, `/new` or another conversation from `/sessions` with a message still waiting, also one held by Esc, a limit or `/sleep`:
  one line says it did not reach the agent, and it runs in no later resume, also when the server did not answer at that moment.
- A move to Claude, the bot's own at a limit or the person's, hands over every message the agent has not read: it is not to be sent
  again, and nothing says so. When Claude then does not start, the hand-over is lost with them: one line more says that a message did
  not reach the agent.
- The stream drops, the bot restarts or the server dies with a message on its way: the message runs once. A turn the server
  died in is not run again; one line says its reply was lost. A turn that failed meanwhile posts its error line.
- The server refuses a message: the topic is told in one error line and the message is gone. Any other failure (no answer, an error
  of the server's own) keeps it, and it goes out by itself once the server takes it. One that has not got through after 30 s is
  told in one error line that says why, each message once.
- A provider hiccup the server retries by itself posts one notice; a message sent meanwhile stops the waiting turn and starts
  its own. A used-up limit or a lost sign-in stops the turn and takes the bot's usual path (limit wait, next account or
  model, sign-in notice). A failed turn does too, after its one error line. A renewal of the sign-in that failed for an
  outage is a provider hiccup, not a lost sign-in; no access to the Go plan is neither. The pinned sign-in notice goes only
  when the agent's own words arrive: the adapter's own lines carry `isBackendNotice`.
- A message is waiting when the limit stops the turn: it is not started on the used-up model. It runs once, with the bot's
  "continue": on the next model, or after the reset when there is no other account. On a move to Claude the hand-over carries it.
- A turn that ends without any answer from the model is recovered as on OpenCode 1 (send again, fork, restart), unless another
  message is on its way, whose turn reads both. A message sent while the conversation is forked goes along into the copy;
  one sent before a blank conversation takes the place of the stuck one (the last try, or a fork that failed) is told not to have
  reached the agent, also when a turn had just read it, and is not sent again.
- The server crashes: it is started again and the conversation goes on in the same session; one that cannot be started posts
  the «server unavailable» line and closes the conversations, their unsent messages kept for the next resume, those sent while it
  was being started too.
- A named account runs on a store of its own: its own sign-ins, conversations and server, which starts at the first use. The logins OpenCode 1 keeps in `opencode-profiles/` are not read.
- `/accounts`, `/limits`, `/status` and `claude_profiles` show who each store is signed in as, with the server up or stopped;
  usage figures are kept over restarts and renewed tokens. A store that cannot be read is never shown as signed out. With an
  external server there are no sign-ins or figures to read. No detached worker can run on these accounts yet: `claude_profiles` says so
  and sends the ask to Claude.
- A topic changes its account (`/accounts`, `/limits`, General's choice, the switch at a usage limit): its conversation comes along,
  with every turn, tool result, title, model, effort and its sub-agents' sessions. An idle topic takes it at once, a sleeping one with
  its next message, a working one when the turn ends. Messages nobody has read come along and are answered once, on the new account.
  On the old one nothing is left of it. The agent's earlier thoughts stay readable in the history, but an OpenAI model does not get
  them again: their encrypted form belongs to the old login.
- A command the agent left running in the background is work of the conversation: a change of the account by hand waits for it as for
  a sub-agent, at most 6 h after the last turn (a dev server never ends). With no turn under way the topic is told what it waits for
  («Switches to «Work» when this ends: «npm run dev».», `/status` too) and offered «Switch now», which stops it and moves at once; the word of the move then names
  what was stopped («OpenCode account for this topic: Work. Stopped: «npm run dev».»), also when the conversation could not be moved after all. After a bot restart the pick still waits, and is offered again. It does not come along: a move that does not wait (a usage
  limit, another topic that wakes) ends it, and the agent reads that on the new account.
- The automations of OpenCode 2 itself are off on the bot's own servers: the bot has its schedules.
- A move that takes longer than 5 s says so with one line («⏳ Moving the conversation to «Work»…»); a usual one is silent.
- An account is removed (`/accounts` › ⚙️ Manage › 🗑): the screen says that it is under way, the topic gets the result. Every conversation
  goes on elsewhere, those no topic holds too: a topic with another setting (its own choice, General's) is on that account, any other on the
  default login. The question before it says where the topics go. A turn or a background command is cut, and the topic goes on by itself with the «continue» prompt, as does one that waited
  for a usage limit; each of these is told in one line that the account was removed and which one it continues on. A message sent meanwhile waits and is answered on the new account, also in a topic
  that was just waking up or starting at the tap; a pick of the account is refused («is being removed»). A conversation that cannot be moved, or a store that cannot be read: the account stays, with the reason, and its topics go on
  there. Afterwards its logins, conversations and settings are off the disk, and nothing saved names it: a
  new account of the name starts afresh, outside the auto-switch list too. A long output the history only points to is still read at its old path. A topic on another account whose usage-limit wait would have ended on
  the removed one waits for its own account and is told the new time. Killed in the middle, the
  work that was cut goes on after the restart, wherever the topic is then, also when a person has written there meanwhile, and «Remove» again finishes
  it. `/quit`, `/new`, `/sleep`, a terminal or another agent started there meanwhile ends that work for good. An update of the bot waits for a removal, 15 minutes at most.
- The account cannot take the conversation (its server does not start, a full disk): the topic stays on the old one and says so with
  the reason. A sleeping topic whose conversation cannot be brought gets that line instead of a fresh one; its next message tries again.
- A person, or General, picks an account nobody is signed in to: the topic goes there, and its next message is kept for the sign-in. At a usage
  limit the bot passes such an account by. A model of another provider does not come along to a named account: that one chooses its own after
  the sign-in. A model picked with `/model` on the account itself stays, another provider's too, and `/login` opens the ways of the
  provider the pinned notice names.
- **The topic goes on by itself after the sign-in.** It was stopped in the middle of work, or a message was written meanwhile: the
  person taps «🔑 Sign in again» on the pinned notice (or signs the account in from `/accounts`, `/login`), and every topic that
  waited for that account goes on once, with «↻ Resuming…»: after a refused turn the agent is told to continue where it stopped;
  where nothing ran, it gets the written messages alone. The wait holds over a bot restart, and the old notice's button still works; so
  does a sign-in the bot had no time to act on before it stopped. A cancelled or failed sign-in changes nothing. The button opens the
  ways of the provider the topic waits for, also when that is not the account's own.
  - Moved to another account or provider, to Claude or to another conversation, put to sleep, quit or started anew: the notice
    loses its button and its promise, and nothing is sent, also when that comes right after the sign-in, up to the moment the agent
    gets its prompt. Another model of the same provider keeps waiting.
  - A topic that cannot go on at once (a turn, a start, a compaction or a command runs) goes on when it can. A turn that ran
    meanwhile and was not refused ends the wait, and nothing is added to it: it may be about the person's newest message. A scheduled run
    or the report of a background command in that moment does the same, so the refused turn is then not continued by itself.
  - A command the agent left running in the background does not hold the topic back and is not stopped.
  - The session does not start: the topic is told why, and the notice loses its button and its promise.
  - General's choice moves a waiting topic that follows it: it goes on there at once when that account can answer.
  - While it waits, the reminder of an open request and of the to-do list stay silent; a scheduled job still runs.
  - A tap on the button of a wait that is over answers «This button is out of date — run /login».
- Two topics on one conversation: it goes to the account of the one that wakes, and the other finds it there. A turn of the other is
  stopped for it; when the move fails after that, the other takes its work up again by itself.
- A turn runs on over a bot restart and the topic's account is another one by now: nothing moves until the next message, which brings
  the conversation with what was written meanwhile (`isAtBotStart` leaves it where it is, `isBotRestart` alone only tells what was missed).
- With an external server a named account is refused with one line: that server has one store.
- `/connect`, `/disconnect` and an account's «sign in» work on the account's own store: the ChatGPT ways (browser, the legacy
  Codex browser, device code) and an API key, in the words used on OpenCode 1, each with a line of explanation (the legacy one keeps its own name on the
  button); other providers' ways by the server's own names.
  A way that asks a question first takes its default, else its first choice (GitHub Copilot: github.com). A wrong code, `/esc`,
  an attempt left for 10 minutes and a server that stops end the sign-in with its line; a server silent for a moment does not. A sign-in works from the next message
  with no restart, clears the pinned notice and sends on the topics that waited for it. Signing in as another person keeps the login before it in the store, inactive, and the
  account's conversations go on (`../opencodePlugin/README.md` § The answers of a former login);
  `/disconnect` and removing the account delete every login of the provider.
- `/disconnect` while something runs on that provider's login: the work is stopped first, sub-agents and background commands included,
  also in a conversation no topic has awake or one where only such a command runs. Its topics get the sign-in notice, or go on by themselves where a key from elsewhere still pays.
  What cannot be stopped within 10 s keeps the login: «Failed to remove …», with the reason; so does a folder of the account that is
  slow to load for as long. The topics whose work was stopped by then go on by themselves all the same.
  On an operator's own server (`externalUrl`) this also stops conversations of its other clients: those on that provider, and those
  whose model it does not name. The login goes for them too, and nobody tells them.
- A message for an account that has nothing to pay with (signed out, never signed in; for the default login, a provider listed in
  `signInFirst` or with no login, key or model) reaches no model and no other model is chosen: the topic gets one pinned
  «📌 «Work» (OpenAI) needs signing in again.» per outage, with the button and «After that this topic goes on by itself.», and the
  message is kept, over bot restarts too, to be read once after the sign-in. A store that cannot be read and cannot be asked holds nothing back. The same when the topic's
  pick of another provider is gone, so that the account's own model would run: «Model "…" not found», then the sign-in notice.
  With a provider in `signInFirst` this holds for the first message of a new conversation too, whose model the server would choose:
  the bot reads what that is, in the server's order (the agent's model, the last one run, the default; `serverModelChoice.ts`),
  and sets it before the turn.
  A conversation in place of one on OpenCode 1 whose model nobody knows (it could not be read) runs on nothing but a model of a
  provider in `signInFirst`, the one the person's config names, or a `/model` pick: else a key that lies around would pay for a
  topic that ran on a subscription. It waits until all those providers are signed in, and one notice names every one still missing
  («Sign in to all of these for OpenCode 2: …»). With all of them back and no model among them, or with nobody signed in before,
  the notice asks for a pick. While it cannot be told whether a login is there, the message waits and is asked about again.
  That nobody knows its model is kept in `DATA_DIR/opencode2/unknown-former-models/`, one file per conversation, whose presence alone
  counts, until the server has a model for it; a conversation it cannot be saved for does not start.
- On the default login that notice names the other way on too: «Or go on without signing in: pick a model with /model, then send
  one more message.» A provider OpenCode 2 has no sign-in for that the bot can carry through holds up no topic: one that ran on it
  is asked for another model, with the messages kept. Where that cannot be read, a sign-in is asked for.
- Nor is such an account's conversation compacted: `/compact` (and the agent's own request) ends with the same pinned notice, or, with
  the notice up already, with its sentence as an ordinary line; a compaction the bot starts by itself says nothing and is due again after the sign-in.
  The sign-in after a refused compaction alone sends nothing: no turn was stopped. So that notice ends «Then run /compact again.» in place
  of the promise; a message held back, or a turn refused, while it is up gives it the promise.
- A named account with no model picked, or whose model is gone, takes the model of its own provider the person's config names, else
  the bot's default for that provider (`../utils/pickDefaultOpenCodeModel.ts`): `gpt-6.2-sol` for OpenAI, else the newest general one
  (not one for a field of work, as `gpt-6.2-sol-healthcare`); never another provider's, whatever another topic of the account ran last. An account whose provider offers no model gets the sign-in notice.
- The person's own OpenCode config works on every account: `AGENTS.md`, instruction files, agents, commands, skills, modes,
  providers, tool servers, a `{file:…}` key, the file `OPENCODE_CONFIG` names. OpenCode 1 plugins, custom tools and themes are
  not handed over. A change takes effect at the next server start.
- A tool server of the person's sees their own `XDG_*` folders and `TMPDIR`, and no server password.
- A named account never runs on a key lying around for its provider: not one in the bot's environment, not one in the person's
  config. The default login takes keys as on OpenCode 1, except for the providers `ACTIVE.json` lists as `signInFirst`.
- An account that runs Claude Code on a Claude subscription (`/accounts` › ➕ › «Claude Agent», `/connect claude-agent`): after the name the person
  picks which of the bot's Claude accounts pays, in place of a way to sign in. Only accounts with a subscription that are not signed out are
  listed; with none, one line says to add one, and without Claude Code on the machine one line says that before a name is asked for. The topic works on from its next message.
- Only that subscription pays, whatever the machine, the person's config or the project's names: a key, a token, another address, another folder.
- Such an account shows its Claude account's email, plan and usage, and is signed out when that one is. Several may run on one Claude account.
- Another Claude account chosen for it («sign in» of the account): the next message runs there, and Claude reads the conversation so far. When
  that one cannot be connected, the account stays on the one before, and the topic hears so and why; signed out, it gets the button to sign it in.
- Chosen while any topic of the account works: the answer says that the work ends on the account before, which pays until then. The change
  comes when nothing of the account works, a background command included (for 6 h from its start at most: a dev server never ends), and the topic it was chosen in is told. The last choice counts; one
  that fails leaves the choice before it waiting.
- That Claude account is removed: the question before it names the OpenCode accounts on it. The work on them stops and their topics are asked for a
  sign-in; one whose change to another Claude account was waiting goes on there at once. A change that waited for the removed one is off,
  and the topic it was chosen in is told. A new Claude account of the same name is not theirs until it is picked.
- No model picked: Opus. A model is one of Claude Code's own names (`claude-agent/opus`, `/haiku`, …).
- The subscription's limit is used up: as at any usage limit, with the time Claude names. The Claude account and the OpenCode accounts on it share that
  limit, whichever of them met it: the bot switches from one to another of them only for a model the used-up window does not cover, and the lists of models show ⛔ on each.
  «Credit balance is too low» marks the Claude account too (💸, until a person picks it or signs it in again); the OpenCode accounts on it are tried again an hour later.
  A pause of Claude's servers, which OpenCode reports as a used-up limit too, is a short retry on the same account and marks nobody; so is a limit that ends within five minutes.
  A limit the bot has no word for («your org's monthly spend limit») and that names no reset holds the OpenCode account alone for an hour, not the Claude account.
- The Claude account is signed out in the middle of the work: the topic gets the pinned sign-in notice, not Claude Code's own advice to type a command in
  a terminal. From then on no conversation of the bot starts on that Claude account. Once it is signed in again, from `/accounts` or from
  the account's own menu, the notice goes and the topic goes on as above.
- The account is removed, or the topic goes to another one: the conversation comes along. A named account of another provider goes on with a model of its own,
  as at any change. On the default login, or with a Claude Agent model picked with `/model`, the next message is kept with a pinned «Your model
  claude-agent/… is not available any more — pick a model again» — no button and no going on, as no sign-in could bring that model there;
  the first message after a new pick takes the kept one along.
- What OpenCode ran on a Claude subscription is no conversation of the Claude backend: a Claude topic's `/sessions` does not list it.
- A tool server's request and the web search question belong to the server of the topic's account. Each account's server asks
  its web search question once.
- The bot starts: it waits for no server and no download, so the topics on Claude work at once. The conversations are opened in the background, each
  account's one after another once its server answers (`../openCodeReopening.ts`), with their open question, what was missed and their requests. What a
  person does in such a topic waits up to 5 s for that; after them a message is kept (`../openCodeHold.ts`), and a button of a question and `/esc` say that OpenCode is
  not ready; so do `/claude`, `/model` and `/compact`, which then wait for the server. `/quit` or a move ends what waited for the opening at once. A server that stays down is tried again every 5 minutes while something waits for it.
- The pinned binary is not at its managed path, of another version, or damaged (it ends without naming its version): it is downloaded again, apart from everything else (`opencodeProvision/mendBinary.ts`).
  A topic with something waiting gets one line when that begins and one when it fails, and its message goes by itself once the server is there. On a system the bot has no build for: the «server unavailable» line, the path in the log. `/doctor` names the path, and its version line says
  whether the Charness plugin works in the default login's server; it starts none to find out.
  An operator's own server (`externalUrl`) is asked for its version itself, and named by its address. `--version` is asked in folders of its own (`binaryVersion.ts`).
- The agent asks with its question tool: the topic asks it as on OpenCode 1 (buttons, a typed option number, the same people may
  answer), the pin and `/question_wait` included. A message written instead of an answer closes the question, ends its turn and
  is run once. Set aside, the agent reads that there is no answer yet, with the parts already answered, and goes on; a late
  answer reaches it as a new message.
- The bot restarts with a question open: it is still answerable. The server restarts: the question is closed as not answered.
- An answer does not reach the server: the topic says so and the question is asked again. The agent and a sub-agent ask at the same
  time: the second question is shown once the first is closed.
- A tool server asks the person for input (MCP elicitation): the topic of the conversation that uses the server asks it, one
  field per message, pinned: «deployer asks: …», buttons for options and yes / no, toggles and «Done» for several choices, a
  typed number or text. The default is marked, «Cancel» stands on every field and «Skip» on every one not required. A value that
  does not fit is told and the field stays open; an answered field's message says what was chosen, but never repeats what was
  typed: it only says that it is answered. A field that takes typed words says which server gets them. Topic members may answer
  (a button or a bare number), and the message names them.
- A tool server asks to open a page: the message says who asks and why, names the site on its own line, warns of a name in another
  alphabet, and shows the address whole, with «Done» and «Cancel». An address of the agent's own computer is no link, and the message says to open it there. Closed without
  an answer, the message no longer has the address; done, it says for whom and on which site.
- A form of several fields counts them («2/5»). An option's name that a phone cuts on its button stands whole in the message, the
  default marked there too; so does a suggested text.
- One thing at a time waits for a person in a topic: a question of the agent and the requests of tool servers stand in one line,
  first come first shown, the next once the one on screen is over. A message that is no answer cancels all that waits.
- A tool server's request is cancelled, and its server reads it as cancelled: nobody answered within the question wait (under
  «don't wait» after 10 minutes, as it cannot be answered later; counted from when it was shown), a message is written instead
  (which then reaches the agent as usual), Esc, `/quit`, `/new`, a change of the backend or the folder: whatever ends the
  conversation, one that did not come back after a restart included. It stays answerable over a restart of the bot, and one not shown yet is
  shown then. When the server cannot be started again, its buttons are closed.
- A message written before the request was shown (a voice note still being transcribed) goes to the agent and leaves it open. A
  text with a `/` first is no answer unless it is a reply to the field's message; one typed with a command that starts an agent never is.
- The message of a request was deleted, by hand or with `/clear_messages`: the next message goes to the agent, never to the tool
  server, and the request is posted again.
- A tool server does not take the answer: the topic says so, and the request is cancelled.
- A tool server that asks too much (more than 5 requests in line or 10 a minute in a topic): the rest are cancelled, with one line.
- The agent searches the web with no provider chosen: the server asks which one, and the topic of the first such search asks it
  once for the whole server, with the server's own choices. Only an admin's tap chooses. The search waits one minute; the
  question, which says that the choice is for all topics, and its buttons stay after it, and a later choice becomes the server's
  default. The list of providers leads back to the first question. A message within that minute rejects
  the question and ends the turn, as with any question; one after it, or written before the question, interrupts nothing. Another
  topic searches later: the question moves there, and the old message names that topic (one of another group is not named). Its
  message was deleted: it is asked again. While agents of two topics search in turn, the moving question notifies once an hour.
- A request or a question the bot cannot show whole (a field type it does not know, an unreadable field): it is cancelled, the
  asker is told the chat cannot show it, the topic gets one line, and the turn goes on. So is one in a chat without buttons.
- `/compact` (and the agent's and the idle compaction) posts «compacting», the summary as it is written (under `/compact_summary`)
  and one «compacted». Asked while a compaction the server started by itself runs or waits, it starts after that one. Esc on a turn
  with a compaction waiting behind it stops the turn only: the compaction starts.
- A slow `/compact` holds the topic's next messages for 30 s at most. After that Esc stops it («compaction stopped», once), and a
  message goes to the server, which reads it when the compaction is over. The message after one that was stopped or refused is answered.
- A second `/compact` while one runs is told that the context is still being compacted. `/new`, `/quit` or a change of the backend in
  the middle of one ends it, also after a restart of the bot: the topic hears no more of it.
- A compaction is reported as failed only when it failed, after two more tries; one the person stopped says it was stopped; with
  no end after 15 minutes one line says it has not finished. With nothing new since the last one, or
  a model the server refuses, `/compact` says so at once.
- The bot or its server restarts in the middle of a compaction: the topic still gets its one reply, and the summary (under
  `/compact_summary`) or its self-review: after a server restart what it has not seen of it, after a bot restart all of it, the
  words the old bot had posted too. A server that cannot be started again posts the
  «server unavailable» line and nothing of the compaction; it is asked for again when the conversation is resumed, and then told once.
- The Charness plugin does not answer for 5 s: `/compact` fails with one line that says so.
- `/compact_self_review` OFF reaches the compactions OpenCode makes too, and a change applies to the running conversation.
- A skill given to the agent twice after a compaction is noted as on OpenCode 1, once, when the turn ends.

## Mechanics

| File | What it is |
|------|------------|
| `openCodeV2Adapter.ts` | The `AgentAdapter` (name `opencode`, label `OpenCode`), kept thin. A member that is not built yet is an optional one and absent. |
| `eventStream.ts` | The one `GET /api/event` subscription of all topics: reconnects, takes a socket silent past the heartbeat as dead. No replay: after a reconnect the adapter asks what runs, what waits and what is asked; an event that comes meanwhile is newer than those answers and wins. |
| `events.ts` | One raw frame → one event the adapter acts on, and its session. |
| `forms.ts` | A form → the built-in question of `../openCodeQuestionFlow.ts`, its answers → the reply; whose a tool server's form is. |
| `formRequests.ts` | The open requests that are no question (a tool server's, the web search consent): taken up, answered, cancelled, closed. What the topic shows: `../connectors/telegram/commands/toolRequests.ts` (field rules `../utils/openCodeFormFlow.ts`, screens `../utils/toolRequestScreen.ts`) and `webSearchConsent.ts`. |
| `turnRenderer.ts` | One topic's events → `output`, `status`, `thinking`, `toolResult`; batched and worded as OpenCode 1 (`../utils/openCodeRenderRules.ts`, `../utils/openCodeErrorText.ts`). It remembers what it showed of each message, so the history fills a gap without a repeat. |
| `pluginRpc.ts` | What the bot asks the Charness plugin (`../opencodePlugin/rpc.ts`), at the session's folder, and what its refusals mean. |
| `compaction.ts` | One compaction the bot asked for, from the request to its end; its file header has the rules. |
| `botToolServer.ts` | The bot's tool server in a folder, looked at before every prompt. |
| `sessionInputs.ts` | What the bot sent into one session and whose turn has not ended. |
| `promptStore.ts` | Those records on disk (`DATA_DIR/opencode2/prompts/`, one file per topic, mode 0600), the compaction under way (`compactions/`), and the given-up messages the server has not taken back yet (`left-behind.json`, ids by session), and the sub-agents' reports of conversations whose account was removed, for the topic that comes back to them (`kept-reports.json`). |
| `promptDelays.ts` | When a topic is told that a prompt does not get through: 30 s after it was sent, or, a call still unanswered then, when that one gives up. |
| `promptTracking.ts` | What the server's answers say to do with one saved record. |
| `turnGuard.ts` | May a turn run on the login its provider has now? Its «yes» is what every call that starts one takes. |
| `midTurnWatch.ts` | Whether a message that joined a running turn was answered with a send tool. |
| `stopRunning.ts` | Ends what conversations of a server do, awake or not: sub-agents from the bottom up, the turn, and what a late report starts again. Used by a sign-out and by removing an account. |
| `subagents.ts` | The sub-agents of one conversation: which run, which report is on its way, which were lost; stopping them. |
| `modelChoice.ts` | Which model and effort (variant) a session runs; picks are `../utils/openCodePrefs.ts`, shared with OpenCode 1. |
| `serverModelChoice.ts` | Which model the server will run for a session without one of its own, known before the turn. |
| `history.ts` | The stored messages → recent turns, the recap of what a topic missed, the last answer's figures, the compaction summary. |
| `contextTokens.ts` | The context figures, from a step and from the history; the sums are `../utils/openCodeTokens.ts`. |
| `openCodeV2Server.ts` | One server on one store: binary, environment and life: start, adopt, replace, crash restart, `externalUrl` (checked, never started). Its file header has the paths. |
| `userConfig.ts` | The person's own config in a store: links, rewritten copies (paths made whole, tool servers given the person's folders, a withheld provider's `apiKey` dropped) and the provider key variables a server keeps. Its fingerprint is part of the server's settings, so a change replaces an idle server. |
| `signIn.ts` | The ways to sign in, one attempt (`/api/integration/:id/connect/*`), the API key, deleting a provider's logins and the provider catalog. Every call names the store's `config/opencode` folder: an attempt is found only there. |
| `claudeAgentLaunch.ts` | How the server of a Claude Agent account starts Claude Code: the launcher `stores/<name>/claude`. Which Claude account that is: `../utils/claudeAgentAccounts.ts`. |
| `storePaths.ts` | Where the stores lie (`DATA_DIR/opencode2/stores/<name>`: `default` and one per named account), and which data dir a sign-in folder belongs to. `../utils/openCodeProfiles.ts` lists the accounts there. Their sign-ins are read by `../utils/openCodeStoreCredentials.ts`: the `credential` table of the store's database, read only. |
| `moveConversation.ts` | Where a conversation lives, and its way from one account's store to another's. Its file header has the steps and why no broken-off move needs a repair. |
| `removeStore.ts` | The end of a removed account's store: moved aside to `DATA_DIR/opencode2/removed/` in one step, then deleted with its server; what is left there goes at the next start. Full outputs its history names by path (`tool-output/`, `shell/`) go to the default store and are cleared by OpenCode after 7 days; `stores/<id>/data/opencode/` keeps a link to them, so the id is not given again. The steps ahead of it: `../openCodeAccountRemoval.ts`. |
| `failureReason.ts` | A failure in the few words a chat gets: no credentials, no paths. |
| `storeDatabase.ts` | Read-only looks into a store's database, with its server up or down. |
| `client.ts` | The `/api/*` client. |

- **V1 is left as it is** (`../adapters/openCodeAdapter.ts`, its profile server, plugin, fake and flows) until it is deleted. The V2
  class follows it through «a message stopped before it reached OpenCode was sent to the agent all the same» (TGC-101). Each
  further step of the build starts with `git log -- src/adapters/openCodeAdapter.ts` down to that commit, carries the newer changes over and moves the mark.
- **A prompt's record** `{sessionId, messageId, text, isParked, isNote, isFromPerson}` is saved before its POST and dropped when its
  turn ends or the server refuses it: a 4xx, those about the credential, a right, a deadline or the pace apart; the end of the
  conversation drops them all. After a reconnect, on a resume and after a call that failed any other way, and before any
  further prompt goes out, every record is decided from one read (inbox, active sessions, `GET …/message/:id`, newest messages):

  | The server shows it | Done |
  |---|---|
  | in the inbox, session active | keep |
  | in the inbox, session not active | the same id posted again, which starts it; a parked one is left |
  | nowhere | the same id posted again; a parked one is held back for the next prompt, but for a note whose turn still runs |
  | in history, session active | keep |
  | in history, an `idle` message after it | over: a `failed` one posts its error, a turn with no step is recovered if it read the newest prompt read; drop |
  | in history, not active, no `idle` | read again a second later; still so → «reply was lost», once; drop |

  A check that fails anywhere is made again, after 1 s, 2 s, … 60 s, and before the next prompt; what it had found by then (a lost
  reply, a dead sub-agent) is kept and told once. What is to be posted goes last, in the order it was sent.
  A failure heard live after a reconnect is not posted again when a later check finds it in the history.
  The first two rows are also looked at after every turn's end: a prompt sent while a turn was being stopped can stay in the
  inbox unstarted. A 409 on the POST means the id belongs to something else: the prompt goes once more under a new one.
- **Parked** (`isParked`) says only what starts a message: the next prompt, the bot's "continue" after a limit too. The person's
  Esc, a used-up limit, a lost sign-in and a stop the conversation goes on after park every message not yet taken in; a note into a
  running turn is parked from its start. A parked message does not hold the topic busy (`checkHasUnconsumedInput`), or one with no
  next message would read as busy for good. It is still unread: `checkHasUnreadMessage` counts it, for the line a person gets when
  the conversation ends. A resume after a limit does not post a request's prompt again while it is held here (`checkIsInputKept`).
- **Held back** (`isHeldBack`): a parked message only the bot has. The inbox keeps no mark of `resume: false`, and the turn of a
  compaction goes on to run whatever is there, so every call for a compaction, whoever asked and however often, first takes the
  parked messages and notes out of the inbox (`takeParkedOut`), newest first: an id posted again goes to the end of the inbox, so
  a cut between two deletions leaves only older ones there. The next prompt posts them ahead of itself with `resume: false`:
  its turn reads them all. The mark is not saved: a restarted bot sees that the server does not have a parked record. While a
  compaction of the bot's is pending no note is queued: nothing but a turn of its own would read it.
- **A conversation goes where its topic runs.** A topic's record names the account only; no caller moves anything. `resumeSession` on the account's
  adapter brings the conversation (`OpenCodeV2Conversations.bring`) before it takes it up, all of it in one `hold` per conversation over every
  account. A resume at the bot's start brings nothing: a turn may still run where the conversation is. What cannot be brought throws
  `ConversationNotMovedError`: any other error of a resume would be read as a lost conversation and start a fresh one. What is read of a sleeping
  conversation or deleted from its inbox goes to the store `locate` names: asked of another server, a 404 would count as done, and a
  given-up message would run later. A move that failed gives back the work it had stopped (`resumeStoppedWork`): to the topics that had the
  conversation awake, unless it still runs or a message of theirs that waits starts it anyway.
- **Where a conversation lives** is read in the stores' databases (`locate`), as most servers are down. The table is OpenCode's own: a live
  test reads it with the pinned binary. For one the bot cannot read (another table, Node 22.12 without `node:sqlite`), the store's server is asked,
  started when it is down and no other store has the live copy: the topic's own account first, and at a bot start that one alone. Where the
  conversation is stays open then, and the topic sleeps until its next message. A locked database is no reason to start one. A bot start
  asks twice, the second time within the hold.
- **Two stops.** `stopSessionForResume` (`/sleep`, the move to another login) parks what waits and keeps it, saved and in the
  server's inbox. `stopSessionAndWait` (`/quit`, `/new`, a move to Claude) ends the conversation: every saved message is dropped ahead
  of the interrupt and taken out of the inbox after it, whatever became of the interrupt or of the others. Another conversation from
  `/sessions` drops them once it was found. What the person is told is one of four readings (`../requests/conversationEnd.ts`): ended, handed over, asleep, stuck.
  Where no command ends it (the server lost it, another topic picked it), the adapter names the messages itself: `messagesLost`.
- **Given up is given up.** A message told as lost must not run later: its id is saved by session before the deletion is asked for, so
  a bot restart meanwhile keeps it, and removed once the server took the deletion or refused it for good. One still saved is deleted
  again ahead of the next prompt posted there, whichever topic posts it. No answer to it holds that prompt back as well; an error the
  server answers with does not.
- **A limit belongs to the model of the failed call** (`session.step.started` names it, in the history the turn's last assistant
  message). When the topic is on another one by then, it is not reported: what waits goes on there, else the bot's short retry does.
  One Claude Code reports is kept with the Claude account that paid (`limitedClaudeAccount`), not with the model: moved to another Claude account,
  the OpenCode account is free at once. Only one in words the bot does not know and that names no reset stays with the OpenCode account. Every reader of the limit marks adds those of the Claude account behind (`addClaudeAccountLimits`).
- **Sub-agents** are not the conversation's turn: `checkIsBusy` is its own turn, `checkIsWorking` also a running sub-agent. A turn
  with no input of the bot's read in it or on its way is the agent's own (`checkIsCliOwnTurn`). Those that run are saved with the
  records; after a gap one that is not running and has no `idle` message is lost, announced by `started`.
- **A background command** (`backgroundJobs.ts`) is followed by its events and counts as work until the turn its report starts. Whoever
  lets nothing run on (`stopRunning.ts`: a move, a sign-out, a removed account, a topic that leaves its conversation or puts it to
  sleep) ends the commands first and waits until each has reported: the report starts a turn, in an archived conversation too, which
  nobody would see. `/esc` leaves them.
- **The copy left behind is deleted** once the new store holds the conversation: an archived one runs a turn whenever something of it
  wakes it. A deletion that fails is only logged, and the next move there replaces the copy: every session it brings is deleted there
  by its own id first, as the server deletes the parent and then its sub-agents one by one, and one killed in between leaves these.
- **Stopping a conversation** with sub-agents interrupts them first, deepest first, waits until the reports of its own ones are
  in its inbox (3 s at most), then interrupts it, and once more if a report started it meanwhile. The other order would let a
  report start it again.
- **A question is a form** (`metadata.kind: "question"`): it takes today's `question` event and `answerQuestion` /
  `rejectQuestion` / `setQuestionAside`. A rejected one is cancelled with no message (its turn ends), a set-aside one with the
  bot's text (the agent reads it). The forms are read with every other check after a gap: one not shown yet is shown, one the
  server no longer holds is told to the bot (`questionLost`, which closes its message). A question the bot closed is skipped by
  later readings, its close maybe still on the way. Reading the questions waits behind no other call: a person's message waits
  for that read (`checkIsWedgedOnQuestion`), which counts only a question of the conversation's own session: stopping its turn would
  not close a sub-agent's.
- **Closing a form that failed.** An answer or a cancel goes again after a connection error; a repeat of an answer that was taken
  reads the form's state and is no failure. An answer the server did not take is told and the question asked again. A cancel is made
  again after 1 s, 2 s, … 60 s until the server has the form closed, its line posted once: the asker waits for it.
- **Two questions open at once**, the agent's and a sub-agent's: the topic shows the newest, and the other once that one is closed; while
  the conversation's own turn is being stopped, only a sub-agent's (the server closes what the turn asked after it took the interrupt).
- **A tool server's form names no conversation** (`sessionID: "global"`): it goes to the one topic of the folder whose
  running call is that server's (direct or inside `execute`), else to the one that works; with no single answer it is
  cancelled without a line. A form of a folder no topic is in is left alone. While a boot still takes conversations up, or a topic of the
  folder reads what runs after a dropped stream, nothing is decided: the form waits, or it would be cancelled, or asked in another topic,
  only because its own was not back (TGC-127).
- **A tool server is foreign code.** Its words go out under `code` and `pre` entities (`../utils/entityText.ts`), in which Telegram
  looks for no address, command or mention, on one line but for a description, control and direction characters removed, lengths cut between words
  (`../utils/toolRequestScreen.ts`). A form of more than 20 fields, 30 options or 32 KB, or with a member of another type than the
  server's own, is not shown. An address (`../utils/formLink.ts`) is `https:` (`http:` only on this machine), without a user name,
  at most 2000 characters, and is shown as parsed. Its `pattern` is run
  as the server runs it (no flags), only if at most 1000 characters long and under a 100 ms limit (`node:vm`), else the value
  does not match.
- **Nothing else ends a tool server's wait**: an interrupt of the turn does not cancel its form, so every stop of a
  conversation cancels what its topic was asked. The open requests of a topic are saved (`state.json` `toolRequests`) and held
  by the adapter before the sessions are taken up at boot, so a reading of the server's forms does not ask them again.
- **The line of a topic** is the saved requests in the order they came; the first one is on screen once it has a `messageId`. A
  question of the agent that comes behind it is held in memory (the server gives it again after a restart). A request without a
  message takes no text; one whose message did not land is posted again after 5, 15, 30 and 60 s, then cancelled, and one Telegram
  refuses is cancelled at once. Telegram tells no bot of a deleted message, so the field is drawn again before a typed text is taken
  as its answer. A send that got no answer may have landed, and is posted again: only the message the record names takes a tap.
- **At most one pin a minute notifies**, since the topics are muted. A request that comes sooner is pinned silently and, still
  unanswered when that minute is over, unpinned and pinned with a notification (a second pin of a pinned message makes no event). Its
  record keeps `isNotified`, so a restart of the bot within the minute loses no notification.
- **A request belongs to its conversation**: what ends or replaces one calls `endRequests`, whether its session is up or not, and
  only a topic on the backend that holds the requests puts a question of the agent in line behind them.
  A cancel the server did not take is repeated while a topic is up; given up on, the form is asked again when a topic of its folder comes back.
- **The web search consent** is a form of the asking session (`metadata.kind: "websearch.provider"`): `choice`
  (allow / choose / disable), then `provider`. One record for the bot (`state.json` `webSearchConsent`), cleared once the server
  has the choice. A choice tapped while a form waits answers every waiting one; with none waiting it goes to the Charness plugin
  (`setWebSearchDefault`), which sets the server's default provider. Without the plugin the bot keeps it and answers the next
  form. It stands outside the topic's line: only its buttons answer it, and a text that answers the agent's question leaves it open. A
  tap that answers that question while a voice note rejects the search counts: the turn is not interrupted. The server asks for one search at a time, and a search that
  waited behind another has only the rest of its minute: the question moves to a topic whose search still waits after 5 s.
- **A compaction** is saved (`{sessionId, id, instruction, attempt, isStopAsked}`) before its call, and a resume takes it up, with its
  full 15 minutes: the bot then tells its end through `compactionRecovered`, as no call waits for it. An aborted one was stopped only
  when the bot had asked for a stop since it was last sent (`isStopAsked`); a server that shuts down aborts it too, and it is asked
  again. The topic reads busy while it is pending. Leaving the conversation gives it up and takes it out of the inbox; a server that
  stays down puts it off to the next resume, its caller told so (`isPostponed`) and posting nothing.
- **A compaction's summary** comes with its deltas, whole again with its end, and from the history when the bot asks the server how its
  own compaction ended; the renderer shows what is missing, once. One the server makes by itself is not looked up: when its end is
  lost in a gap, the topic keeps the words it got.
- **The model of a conversation** (`chooseModel`, `closeModelChoice`, `postInput`). On the default login the bot sets one a person picked, and leaves
  the rest to the server: a default it reads may be a built-in, remote model (§ Contracts, a folder loaded anew) and is only shown.
  On a named account it sets every one (`findAccountModel`), before the turn: the server's default follows the store's last
  conversation, whatever provider that ran on. A model of another provider the conversation ran is not kept there, unless it is the
  topic's pick, and no turn starts without a model of the account (`findProviderWithNoModel`).
  The Charness plugin stores what the server chose, with the topic's effort, before the first call; the bot takes it over at the
  first step, and stores it itself on a server without the plugin (the first call then has no effort, unless a person picked one: the
  bot sets the server's choice with it ahead of the turn, `checkIsPickedEffortUntaken`; an effort picked or dropped
  while the server stores it goes out with the next prompt). Until the bot has it the choice is open (`isModelOpen`), so where the list
  lacks the model at that step, or a call fails, the next prompt sets it with the effort of then. A picked or stored model
  missing from the list is not given up: the session stays as it is (`isModelOpen`), and the next prompt goes in with
  `resume: false`, which the server answers only when it is done with the folder. Then the list is read once more, the model is set
  or given up, and the prompt is started. The same is done when the plugin has not taken the effort yet, and after the topic went back to
  the default effort while the model was missing (`clearEffort`): its levels are not known then. Only a prompt new to the server
  proves that much: one it has already (`checkIsKnownToServer`: it waited through a bot restart, or its answer was lost) is
  answered at once, so it is started as it is, on the model the conversation has, and the choice waits for the next new prompt. A
  stored model that is gone is replaced by the default as read right then: the server cannot unset one. A pick is never dropped
  from the saved ones, so the one the topic was told is gone is noted in `DATA_DIR/opencode2/told-missing-models.json` until the
  next `/model` pick, or until an answer on it has been named.
- **The check before a turn** (`turnGuard.ts`, `clearTurn`). The calls that can start one, a prompt that is not only left in the
  inbox and a compaction, take a clearance only this check gives: a new path that forgets it does not compile. It asks about the provider the turn is
  expected to run on, and names it: once the server holds the turn's model, one of another provider (the pick is gone, or was changed
  meanwhile) is asked about as well (`clearModelOfTurn`). The store alone answers for a withheld provider. Any other one is also
  missing from the list of a folder that is being loaded, so it is taken for signed out only if it is still missing once a prompt
  new to the server, posted with `resume: false`, was answered. A message the server does not have yet is that prompt itself. For one
  it has (a post with no answer, a bot restart) the bot posts a prompt of its own and takes it back; while a turn runs, which would
  read it, the check is made again later. Coming back to a conversation with such a message lasts until the folder is loaded, at most as long
  as one call may take; a starting bot does not wait for it (`resyncAtTakeUp`), or each such topic would hold up those behind it. A message of a signed-out provider is first kept with the bot, then taken off the server: a
  deletion that fails leaves it kept, and it is read once with the next prompt after the sign-in.
- **Going on after a sign-in** (`../openCodeSignInWaits.ts`, wired in `bot.ts`). A stopped topic's wait is a record in `state.json`
  (`openCodeSignInWaits`: provider, account, the notice's message, whether a turn was refused, whether the account is signed in by now),
  ended in one function. A sign-in only marks the wait, and `goOn` looks at the topic every half a second (`readStanding`) until it can go on; the
  wait ends in the tick its prompt goes out (`claim`, called by `carryOn` with the session up). So whatever ends a wait before that tick —
  every command and pick does — is also what keeps the prompt from going: nothing is decided ahead of an `await` and acted on after it.
  While the bot changes its OpenCode version (`../openCodeHold.ts`) no session may start, so the topic goes on once that is over.
  A move the bot makes itself (General's choice, a limit) takes the wait along (`moveAlong`) and ends it the same way. A Claude account that is
  back marks only the OpenCode accounts on it that may send again (`checkIsOpenCodeProfileSignedIn`, the question the hold asks too). The adapter
  tells a refused turn from a message held before anything was sent (`isNothingSent`): the first gets the «continue» nudge, the second
  only what is held (`sendHeldInputs`). A notice about a model left behind by a removed account is no wait and is kept in memory only.
- **A sign-out** (`signOut`). A running turn makes its next calls without asking the bot, and with the login gone would take a key of the
  project's own config. So the calls of every awake conversation are held (`sessionCalls`), what runs on the provider is stopped, the
  logins are deleted, topics that came up meanwhile get the same, and only then are the calls let go: a message sent during it meets
  the check above with the login gone. Whether it ends or fails, a topic whose work was stopped hears of it (`tellWorkStopped`): the
  sign-in notice when its next turn's provider has no login, else its work is taken up again. A sign-out of a withheld provider
  stops what runs also with no login left: one that failed behind the deletion is finished by another try.
- **A Claude Agent account** is a named account of the provider `claude-agent` with one more file, `claude-account`: the id of the bot's Claude account
  that pays. OpenCode itself keeps only a mark that Claude Code may be used, which says nothing of a login that ended since, so who is signed in is
  always read from the bot's Claude accounts; not known is not signed out.
  - Claude Code is started through a launcher (`OPENCODE_CLAUDE_PATH`), as OpenCode hands on its whole environment and whatever a config adds to it. It
    drops `claudeNamedAccountUnsetNames` (`../utils/claudeSignInEnvironment.ts`, the one list, shared with the Claude backends), for `~/.claude` too, sets the
    account's folder and runs last, so nothing comes after it. The server's config names the folder as well, `~/.claude` included: OpenCode finds
    the conversation's file there, and a project's config cannot name another. It is written only when a server
    is started, and `server.json` names the Claude account it was started for, so the file, the launcher and the server never name different ones.
  - Who pays changes in one place, `connectClaudeAccount`: Claude Code is asked first whether the picked account is signed in (`askClaudeAgentTarget`, nothing is
    touched when not); then, with nothing at work and every call of the account held, the file, the server and OpenCode's own sign-in change together, or
    all go back. With work under way the pick waits in `claude-account-next`: looked at at every turn's end, every 2 s and at the bot's start. While the account's topics work
    without any pause between them, it goes on waiting: work is never cut short for it.
  - OpenCode keeps one Claude conversation per Claude folder: on another Claude account it starts a new one there and sends the history it has not seen along.
  - A Claude account that is removed is left by `leaveClaudeAccount` (all of them: `takeOpenCodeAccountsOffClaudeAccount`, `../adapters/createAdapter.ts`), ahead of its folder: its id, and so
    the folder, may go to a new account. The same is done when a new one is added, for what a folder deleted by hand left behind.
    An account is found by its file or by the Claude account in its running server's `server.json`: a removal that broke off has cleared the file only. Calls that
    cannot be held, as with one that hangs, do not keep the work alive: the server is replaced all the same.
  - A refusal marks the Claude account the server of the turn was started for (`turnClaudeAccount`) as `../utils/claudeAuthRefusal.ts` does for the Claude backends, and nobody
    when that is not known. Only Claude Code's own words count (`checkIsRefusedByClaudeCode`): a project's config that puts another package in its place gets that one's error shown, nothing more. Refused on one that was changed since, the turn goes on on the one chosen now. The account's topics are told of a new sign-in by the bot's round over its Claude accounts (`noteClaudeAccountsBack`).
    A refusal Claude Code gave wrongly holds the account until a new sign-in, or until a turn of the Claude backend ends well on it: a turn in OpenCode does not clear it.
  - `claude-agent` never belongs to the default login, whose server therefore needs no launcher, and a topic with such a model on any other account is asked for a
    model instead of a sign-in (`checkIsModelLeftBehind`).
- **The list of models** (`listEnabledChatModels`, the one way the bot reads it) has a second look for the same reason. What a list should
  hold: what the folder listed last; for a folder not read yet (the server's own, which `/limits_autoswitch` reads) what all the others
  have in common. A model gone for good is waited for once.
- **A pick at any moment.** A topic's picks go one at a time (`picks`), so that one that looks twice never undoes a later one. A pick
  looks its model up freely and takes effect in turn with the topic's starts (`starts`, `applyPick`): a session being made has read the
  picks already and is not there yet to be told. So a start never waits for a pick, a pick waits for the start. An effort is looked up again
  when the topic runs another model by then, or a new conversation whose model is not known yet (`applyEffortPick`). A prompt being made
  ready is made ready again when a pick took effect meanwhile (`pickCount`); one the server has got runs as it went out.
  Both queues are of one account's adapter, so they do not hold a move of the topic to another account: `/effort` runs in the topic's own
  queue for that (`runInTransition` of `../connectors/telegram/commands/modelProviders.ts`).
- **What the plugin is told and asked besides `compact`**: the self-review setting, and the efforts for a session with no model of its
  own, when a session is created or taken up and when they change, again before a prompt if it did not take them (a new server process
  is told again); the note of a skill given twice at
  the end of every turn, as a model request writes it after the compaction, and again before the next prompt if that failed.
- **A restarted server that no longer has a session** drops it with a line; the bot keeps the saved id, so the next prompt
  tries it once more and says if it cannot be resumed.
- **The server outlives the bot**, so nothing stops it at shutdown; the next bot adopts it. Only a definite answer (another version,
  OpenCode 1, no OpenCode API, a refused password), another pin or a missing password replaces it at once; other settings, once it says
  that no work runs in it (a session, a background command). A timeout, a refused connection or a 5xx is no answer: the start fails and is tried again, the process stays.

## Contracts (measured on 2.5.1, `src/__tests__/openCodeV2Harness/*Live.test.ts`)

- Credential: HTTP Basic `opencode:<OPENCODE_PASSWORD>`. Every answer is `{ data }`; lists add `cursor.{previous,next}` (a later
  page takes only `cursor`, which carries the first page's filters).
- Location: a create takes `location: { directory }` in the body; a folder's view (`/api/model`, providers, config, MCP, skills,
  RPC) takes `location[directory]=` in the query. A folder that does not exist: 404 `LocationNotFoundError`.
- A prompt with the bot's id: a retry with the same id in the same session answers 200 with the item admitted first; the same id
  in another session answers 409 `ConflictError` (the id belongs to something else: post under a new one).
- A conversation in another store: `GET /api/experimental/session/:id/export` hands over the record and the history, the import keeps ids, title,
  model and variant, cost, tool results and the provider's own data, and renews only the update time. That data (`native` of a message
  and of each part: `itemId`, `reasoningEncryptedContent`, …) goes out again with the next turn, and a 400 `invalid_encrypted_content`
  fails that turn, every later one and a compaction. A move leaves it behind (`providerData.ts`); a thought without any is not sent. A provider behind the chat API sends its thoughts in a field
  of its choice (`reasoning`, `reasoning_content`), which `reasoningField` names for the way back: that one goes along. An id that is there already: 409; a
  sub-agent's session before its parent: 404; no `location`: it lands in the server's own folder. A `DELETE` takes the sub-agents' sessions
  along; forks are conversations of their own. An archived one is still listed, takes prompts and answers them. An export right after an
  interrupt lacks the answer: only once the conversation has left `GET /api/session/active` is it whole.
- A prompt with `resume: false` waits in the inbox and starts no turn. A waiting item is listed by
  `GET /api/session/:id/inbox` and is not in the history yet (`GET …/message/:id` → 404 `MessageNotFoundError`);
  `DELETE …/inbox/:id` answers 204, also for an item the inbox no longer holds; its id can then be posted anew.
- A create with the same session id returns the existing session.
- `POST …/fork` copies the messages under new ids, titles the copy «<title> (fork #1)» and leaves a fork notice in its inbox.
- A folder's catalog loads on its first request, in steps: `/api/model` answers an empty list, then only the server's built-in
  models, then also those of the config (then `model.updated` with the location). Until then `/api/model/default` names a built-in,
  REMOTE model (`opencode/…`), whatever the config says. The middle step takes ~50 ms on a free machine and up to 1.1 s on two busy
  cores, so two equal answers prove nothing. `GET /api/plugin` answers an empty list until every plugin of the folder has started: a
  model list read after it named any was whole in all 107 FIRST loads measured. The client waits for that.
- A folder loaded ANEW (`plugins` changed in the config, a plugin's `index.js` rewritten) keeps its old plugin list, while the config's
  models are gone and the default is the built-in, remote one: 46–111 ms on a free machine, 121–234 ms on two busy cores, 3.1 s with a
  plugin that takes 3 s to start. The Charness plugin's calls fail for a part of that time and answer again before the models are back.
  No read tells: all 62 GET routes asked meanwhile answered at once, and so do a create and a change of the model.
- What waits until the folder is loaded, the first time or anew: a turn, and the answer to a new prompt, one with `resume: false` or
  into a running turn too. An id the session has is answered at once, so that answer says nothing about the folder; one whose first
  post was cut off is new to it and waits again.
- A session with no model: the server chooses in the turn, after that wait: the agent's own model, else that of the conversation's last
  answer, else the config's `model`, else that of the conversation changed last in the whole store, else the first available. It asks
  for no effort. A session's model that the catalog lacks fails the turn («Model unavailable»); it can be changed, not unset. A
  sub-agent takes the model and the effort of its parent session, when that has one.
- `GET /api/session/active` → `{ data: { <sessionID>: { type: 'running' } } }`.
- `/global/health` (OpenCode 1's health route) answers no health JSON on OpenCode 2, so a V2 server is never taken for V1.
- After a server restart on the same port, the first call may meet a pooled socket of the stopped process (ECONNRESET): the
  client retries a connection error that came before any answer, for a GET and for a POST that carries the bot's own id.
- A turn: `session.inbox.delivered` (the bot's id) → steps with their text, reasoning and tool parts →
  `session.execution.succeeded | failed | interrupted`, the only end of a turn (`session.status` and `session.idle` are declared and
  never sent). A text and a thought are announced (`session.text.started`, `session.reasoning.started`, with an `ordinal` in their
  message, counted per kind: a message's second text is 1, whatever stands between) before their first words; their `ended` carries the whole part, also when an interrupt cut it short. A text that the
  provider breaks off (an error in the stream, a lost connection) gets its `ended` with every word so far too, before `step.failed`.
- A provider retry: `session.step.started` then `session.retry.scheduled {attempt, at, error}` for each try, `attempt` counting
  the failed call as 1 (the first retry says 2); the session stays in `/active` while it waits, and an interrupt ends it. An
  exhausted quota (`insufficient_quota`) is not retried: `step.failed` and `execution.failed` with `provider.quota`.
- A sub-agent runs in the background: the `subagent` tool returns at once, the parent's execution ends, and the child's end puts its
  result into the parent's inbox, which starts another execution. The child is a session with `parentID`.
- A background job (a command, a sub-agent): `GET /api/experimental/job?sessionID=` lists it, with `experimental.job.updated` at its
  start and end; `POST …/job/:id/cancel` ends it (204). Its end goes to its session as a report and starts a turn, an archived session's
  too. A cancelled one stays listed until that report has arrived. One that died with its server stays listed as running for good and
  cannot be cancelled: the bot tells it by its start, ahead of the server's (`startedAt` of `server.json`). A deleted session's jobs end without a report.
- `automations: false` in the config: the agent has no tools for them, and creating one over the API is refused.
- A sub-agent's report is a `synthetic` inbox item, later a `synthetic` message, naming it in `metadata.childID`; an interrupted
  sub-agent reports too. A server that dies takes its sub-agents: their parent never hears of them.
- `POST …/interrupt?resume=false` ends the execution and answers `{interrupted}`: `false` when none ran, and then no end follows. A
  prompt posted with `resume: false` stays in the inbox.
- The stream sends a `: heartbeat` comment every 15 s and replays nothing.
- A form: `form.created { form }`, listed by `GET /api/form?location[directory]=` (session and tool-server forms),
  answered by `POST /api/session/:id/form/:form/reply { answer }` (a key left out is unanswered) or cancelled by
  `DELETE …/form/:form?message=`. With a message the model reads it and the turn goes on; without one the turn ends. A settled
  form answers 409 `FormAlreadySettledError`, also to the same answer again; `GET …/form/:form` tells its state and answer for 10
  minutes more. The server keeps forms in memory only.
- A tool server's form (MCP elicitation) has `sessionID: "global"`, names the server in `metadata.server`, and is answered
  under `global` with the folder's location. Cancelled, the tool server reads `{ action: "cancel" }`. Interrupting the turn
  leaves it open. The server checks an answer: a `required` field must be there, an external field must be `true`, a `pattern`
  runs with no flags and no time limit.
- The web search consent waits one minute, its two forms and the wait for another search's form together: after it nothing is
  saved and the search fails. The choice made by the form is the server's for every folder (key-value `websearch:provider`,
  kept over restarts); the API cannot change it, a `websearch` of the OpenCode config overrides it. A default a plugin sets
  (`websearch.transform` → `default.set`, then `websearch.reload()` per folder) is used with no form asked; a configured
  `websearch` wins over it.
- A call inside `execute` is named `<server>.<tool>` in the `toolCalls` of the progress event, `<server>_<tool>` when direct.
- Permissions: `permission.asked {id, sessionID, action}`, answered by `POST /api/session/:id/permission/:id/reply {decision: 'once'}`.
- A tool server added with `PUT /api/experimental/mcp/:name` lives in the folder's loaded instance: a server restart and an idle
  unload (`experimental.location_idle_timeout`, 60 min by default) drop it. `codemode: false` offers its tools to the model as
  `<server>_<tool>`; without it they sit behind `execute`. One whose server is gone still reads `connected`.
- `PUT /api/session/:id/environment {variables}` replaces the environment of the session's shell commands; the server keeps it in
  memory only, so it is sent again after every drop of the stream, ahead of the next prompt. A sub-agent's session inherits none and
  can be given none at its creation: it has it ~65 ms after `session.created`; a command run sooner sees the server's own folders.
- A folder's skills load on its first request, like its catalog.
- A session keeps one model and variant: given at create, changed by `POST …/model`, used from its next model call, kept over a
  restart. The server takes any name. A choice without a variant is stored as `default`.
- A model with no efforts configured gets the server's own list (`none` … `xhigh` for an OpenAI-shaped provider).
- `GET /api/model/default` (of a folder) is what a session without a model runs: the config's `model`, else the one the store's last
  conversation ran, else the first listed. The list is ordered by release, newest first; no provider names a default of its own.
- `GET /api/config` answers its documents with no envelope; `info.model` is `{ providerID, model }`.
- `GET /api/experimental/session/:id/context/usage` → the model's window (`window.limit`).
- A plugin's method: `POST /api/rpc/<id>/<method>?location[directory]=` with `{ input }` → `{ output }`; a refusal is HTTP 400
  `{ _tag: "RpcError", type, message, data? }`, `rpc.unavailable` while the folder's plugins are not loaded (its first request).
- A compaction is an inbox item of type `compaction` until it starts, then a history message of that type with `status`
  `running` → `completed` | `failed`. `session.compaction.started` names it (`inputID`; the server's own has none), `.failed`
  too, `.ended` does not. A failed one ends its execution as succeeded; an interrupted one, by a call or by the server's
  own SIGTERM, fails with `aborted`, then `execution.interrupted`. One asked while a turn runs starts at its next step; interrupted while it still waits, it stays in the
  inbox, and the same id asked again starts it. A prompt that waits, one posted with `resume: false` too, is delivered after it. With nothing said since
  the last one it fails with `compaction.unavailable` («Nothing to compact yet»).
