# Commands

Every command of the Telegram bot, one section each — what it does, its text forms and its aliases. The features behind a
command (accounts, usage limits, scheduling, todo lists, …) are described inside the section of the command that drives
them. How the agents run (the Claude Code backends, OpenCode, restarts, the bot's own tools for the agent) is in
[backends.md](backends.md); installing and configuring is in [SETUP.md](../SETUP.md); the overview is the [README](../README.md).

- **Commands available in any topic**
  - [`/claude`, `/opencode`, `/oc`](#claude-opencode-oc)
  - [`/terminal`](#terminal)
  - [`/claude_mode`](#claude_mode)
  - [`/login`](#login)
  - [`/model`](#model)
  - [`/accounts`](#accounts)
  - [`/effort`](#effort)
  - [`/verbosity`](#verbosity)
  - [`/thinking`](#thinking)
  - [`/tool_results`](#tool_results)
  - [`/subagent`](#subagent)
  - [`/sessions`](#sessions)
  - [`/rename_session`](#rename_session)
  - [`/quit`, `/q`](#quit-q)
  - [`/sleep`](#sleep)
  - [`/new`](#new)
  - [`/status`](#status)
  - [`/output`](#output)
  - [`/c`, `/y`, `/n`](#c-y-n)
  - [`/enter`, `/up`, `/down`, `/tab`](#enter-up-down-tab)
  - [`/interrupt`, `/esc`, `/escape`](#interrupt-esc-escape)
  - [`/schedule`](#schedule)
  - [`/stt`](#stt)
  - [`/todo`](#todo)
  - [`/reminders`](#reminders)
  - [`/clear_messages`](#clear_messages)
  - [`/clear`](#clear)
  - [`/compact`](#compact)
  - [`/compact_on_idle`](#compact_on_idle)
  - [`/compact_summary`](#compact_summary)
  - [`/compact_self_review`](#compact_self_review)
  - [`/bot_skills`](#bot_skills)
  - [`/question_wait`](#question_wait)
  - [`/topic_status`](#topic_status)
  - [`/task_agents`](#task_agents)
  - [`/limits`](#limits)
  - [`/limits_autoswitch`](#limits_autoswitch)
  - [`/limits_reminders`](#limits_reminders)
  - [`/bind`](#bind)
  - [`/topic`](#topic)
  - [`/access`](#access)
  - [`/mcp`](#mcp)
- **Info and ops (work anywhere)**
  - [`/start`](#start)
  - [`/help`](#help)
  - [`/ls`](#ls)
  - [`/list`](#list)
  - [`/doctor`](#doctor)
  - [`/version`](#version)
  - [`/update`](#update)
  - [`/whoami`](#whoami)
  - [`/trace`](#trace)
  - [`/timestamps`](#timestamps)
  - [`/language`, `/lang`](#language-lang)
  - [`/timezone`](#timezone)
  - [`/pair`](#pair)
- **General-only**
  - [`/quitall`](#quitall)
  - [`/runners`](#runners)
- **Plain messages, voice and files**
  - [Who may write in a topic](#who-may-write-in-a-topic)
  - [Plain messages and voice](#plain-messages-and-voice)
  - [File intake](#file-intake)
  - [Reply context](#reply-context)
  - [Forwarded messages](#forwarded-messages)

## Commands available in any topic

Most commands work in any topic; a binding (`/bind`) is required only to
actually start an agent or terminal in the folder.

A command the bot does not have goes to the topic's agent: Claude Code has many of its own, and it says itself when it does not
know one. With no agent in the topic the bot answers «I have no command /…. All commands: /help.» and how to start one. It answers
the same to the names of its old commands (`/where`, `/stop`, `/cancel`), which never go to the agent; `/unbind` in a topic with a
folder is told where to leave it now. Capital letters do not matter: `/Status` is `/status`. The name of a command of the bot, old
or new, addressed to another bot of the group (`/start@other_bot`) is not answered; any other one (`/play@music_bot`) goes to the
topic's agent as `/play`, or gets the hint how to start one.

**A topic waits for one typed answer at a time.** Some screens ask you to type something: a sign-in code, a name, a time of your own.
Your next message answers the question the bot asked last; a new question cancels the older one, and the topic says so.

**General is a chat with an agent too.** It needs no `/bind`: it works in the folder that holds all projects, so
`/claude` or `/opencode` there starts an agent that can read and change every one of them. From then on General is used
as a topic is (messages, voice, files, questions, `/new`, `/sessions`, `/claude_mode`, `/sleep`), and admins and the
people on General's [`/access`](#access) list talk to its agent. `/bind <folder>` in General moves it to one project,
`/bind .` back. The bot's own notices still come to General and are not sent to the agent; a reply to one reaches the
agent with the notice quoted. The main thread of the owner's private chat with the bot works the same way.

### `/claude`, `/opencode`, `/oc`

Start agent in this topic's bound folder. Text typed after the command (`/claude fix the failing test`) goes to the
agent like any message you send: as the first message of a new conversation, to a sleeping conversation the command
wakes, and to an agent that is already running, even in the middle of its work. Without a text, a running agent only
answers that it is already running. Without a text the command also wakes a sleeping conversation, or one kept from before a
switch of agents, and the topic says that it goes on, in which folder and on which model and effort. When the topic runs the other agent and has a conversation, the bot asks before
switching, and the text, with the message it replies to, goes along with the handed-over context. When the agent does not
start, the topic says why and that your text did not reach it: send it again. The same goes for an ordinary message, a voice
note or a file that was to wake a sleeping conversation.

### `/terminal`

Open a raw `$SHELL` in the bound folder.

#### Raw terminal

`/terminal` binds the topic to a real interactive `$SHELL` (in tmux) in the
bound folder — a third backend alongside the agents, mutually exclusive
with them. Every text you send is typed in as a command, one you forward too;
output streams back as one rolling message per command. What you say in a voice
message of your own runs as well, and so does your own caption of a file or an
album; nothing the bot adds for an agent is typed. A forwarded voice message or
caption is not run, it may be somebody else's words: the topic says so, and you
can send the words as text. Where the files were saved, forwarded ones too, is
said in the topic, to use in a command of yours. A message goes only to what the
topic was when it came. If you switch between an agent and the terminal while a
voice message is still being recognized or an album is still coming in, it is not
handed over; the topic says so, and that what you send now goes to what is open
now. A text or a single file is
handed over before the switch, which then stops the agent or closes the terminal:
sent right before `/terminal`, `/claude` or `/opencode`, it can stay unanswered, or
its caption not run. If nothing had come back for it by then, the topic says that
the switch cut it off, so that you can send it again. There is no agent here, so
`/schedule` answers that the topic has none; a schedule set while the topic had
an agent is not typed into the shell either (`/reminders` works, the bot posts
those itself). Raw keys reuse the TUI commands:
`/c` (Ctrl-C), `/up` `/down` (history), `/tab` (completion), `/enter`.
Restart-safe like the agents: the shell survives a bot restart and is
re-adopted. Known v1 limitation: full-screen TUIs (vim, htop, less) render
messy; normal commands, builds, and logs stream cleanly. The shell comes
from the `SHELL` env (fallback `/bin/bash`).

### `/claude_mode`

Switch this topic's Claude backend (json-stream ⇄ per-turn ⇄ tmux, deprecated); bare shows a picker. The backends themselves are described in [Claude Code backends](backends.md#claude-code-backends-claude_mode).

A mode you pick in a topic is the topic's own; «As in General (⚡ JSON-stream)» under the picker gives the topic back to General. While the agent still runs in its old mode, the screen names the new one first: «🔁 Per-turn — as in General (from the next start; still ⚡ JSON-stream now)».

**In General** `/claude_mode` picks the mode for all topics. Every topic without a mode of its own takes it from its next start or wake-up, with the same conversation; a running agent is not restarted, General's own included. A conversation last run by a Claude Code too old for per-turn keeps its mode.

### `/login`

Signs in the agent the topic runs. On Claude it works on all three Claude Code backends; the json-stream backends run the sign-in out-of-band, posting the link into the topic and taking the pasted code back — see [Claude Code backends](backends.md#claude-code-backends-claude_mode). On the json-stream backends it always signs in «Main», the login in `~/.claude`, also when the topic runs on another account: sign that one in from [`/accounts`](#accounts). When «Main» pays per request, the link is the Claude Console's, not the subscription's. A stopped topic goes by the mode it will wake in, its own or General's. On OpenCode it opens the sign-in menu of the topic's account, which is General's while the topic has none of its own: the provider of its named login, else of its model (OpenAI when neither is known) — the same menu a 🔑 in [`/accounts`](#accounts) opens. A finished sign-in by link or code, or a new key of a named login, restarts the OpenCode server it belongs to, so turns running on that server are cut. On both, a step still waiting for your next message (an API key, a name) is cancelled first. Only one sign-in waits in a topic at a time, however it was started: a new one cancels the earlier one and the topic says so, so what you paste always goes to the newest. More accounts are added from [`/accounts`](#accounts).

With OpenCode 2, a topic that stopped because its account's sign-in ran out gets one pinned notice with **🔑 Sign in again**, and goes on by itself once the account is signed in: the agent is told to continue where it was stopped, or gets the messages you wrote meanwhile. Instead of signing in you can also pick a model of another account with `/model` and send one more message. A command the agent left running in the background keeps running. A topic you moved, quit, started anew or put to sleep in between is left alone, also right after the sign-in. If only a `/compact` was refused, nothing goes on by itself: the notice asks you to run it again.

### `/model`

Switch model through a two-level picker: providers, then that provider's models (10 per page). On OpenCode the first row is 🕘 Recently used — a flat list of the models picked before, across providers (bot-wide, most recent first, up to 10), one tap to switch; it appears once something has been picked. Each provider row has a 🙈 to hide it from the picker (bot-wide, persisted; 👁 brings it back) — `/model <provider/model>` still reaches a hidden provider. If OpenCode is waiting on an old provider's retry, the next prompt interrupts that wait and starts with the selected model instead of sitting queued behind it.

On Claude a model you pick in a topic is the topic's own: it stays over `/new`, and with no agent running it applies on the next start. «As in General» under the model list gives the topic back to General. While the agent still runs its old model, the screen names the new one first: «Sonnet — as in General (from the next start; still Haiku 5.5 now)». A running Claude starts again for another model or effort. When it does not come up, the topic says that the change did not go through and why, and keeps what it had; your next message starts the agent again.

The Claude screen offers two kinds of model. A **short name** (Opus, Fable, Sonnet, Haiku) moves to the new version when one comes out; its button says which one it is now, «Opus · now 5.6». An **exact version**, under «Other version…», stays when a newer one comes out. The ✓ is on what you picked, so Opus and Opus 5.6 are two different picks although both run the same model today. «Type a name» waits up to 10 minutes for a name you send («Opus 5.5», `claude-opus-5-5`); a name the bot does not know is taken when you send it as a reply to that message, and any other text goes to the agent as usual. Sending 1 to 4 picks a short name in a topic, until the agent asks a newer question.

The versions come from Claude Code itself: it names them at every start. Until it has started once on an account, and again after an update of Claude Code until its next start, a short name shows no version. (When `CLAUDE_BIN` is a script of your own that starts Claude Code, the bot sees an update only at the next start or `/version`.) An account behind a gateway, on Amazon Bedrock or on Google Vertex never shows one and has no «Other version…»: type the name your provider uses. A version an account was refused leaves its list for a day, or until the account or its plan changes.

Claude Code takes any name at its start, so whether your account has a model shows only at the first answer. If it is refused, the topic says so, goes back to the model it had, and the agent goes on with your message and with those you sent behind it. When the model answers one of those after all, nothing changes and nothing is said. When you moved the topic to another account meanwhile, or picked the model again, it is tried there with your message. `/quit`, `/new` and `/sleep` end the way back: the agent is not told to go on. Some old versions Claude Code replaces with a new one without a word: the topic says which one runs, and the pick goes back as well; an agent that is at work then takes it at its next start.

A model that has answered before, on this or another of your accounts, stays your pick, as a refusal can be a passing fault: the topic runs the one you had before it, and tries your pick again after a day, or when the account or its plan changes. `/model` says it in its first line: «Haiku 4.5 — instead of your Opus 4.6, which does not work on this account». Picking the model again tries it at once.

A model picked in General stays picked in the same way. Only the topics on the account that does not have it run a model General had before, or what Claude decides when those are refused there too. General is told once for each such account, and its `/model` screen names them: «On the account Main it does not work. Topics there: Sonnet.»

On this and every other screen the button names General's value, «As in General (Sonnet)». When a phone would cut it, the button is only «↩ As in General» and the value stands in the message above: «In General: …».

`/model <name>` on Claude takes any name: an alias (`opus`, `sonnet[1m]`, `best`, …), `default` (Claude Code's own default for the account), a full Claude id, also as Amazon Bedrock or Google Vertex writes it, and a name of your LLM gateway's own. When the bot does not know the name, the answer has one more line: «I don't know this Claude model. If it is a typo, pick another: /model.» The name is kept all the same. A name with a space in it is refused. Only in General, while an OpenCode account is connected, `provider/model` is read as an OpenCode model, and that one is picked in [`/limits`](#limits).

**In General** `/model` picks the Claude model for all topics: the same buttons and «Claude decides». Every topic without a model of its own takes it from its next start or wake-up — a running agent is not restarted, except General's own idle one, which takes it at once. «Claude decides» leaves new conversations on Claude Code's own default. With a connected OpenCode account the screen also names OpenCode's model for all topics, picked in [`/limits`](#limits).

On OpenCode a model or account you pick in a topic is the topic's own as well; «As in General (openai · gpt-5.5)» under the list gives back both at once.

### `/accounts`

Every account the bot works with, on one screen, in two sections. **Claude Code**: each profile with its email, plan (personal Pro/Max or corporate Team/Enterprise), how many topics run on it (a topic on OpenCode counts under its OpenCode account only) and its usage windows. **OpenCode**: OpenCode's own sign-in of each provider (`openai`, `openrouter`, …, also one enabled by an environment variable — `key from OPENROUTER_API_KEY` — or needing no sign-in, like OpenCode Zen) and every **named login** you added (a second ChatGPT subscription, another OpenRouter key), each with its provider and how it is signed in (`ChatGPT plus, me@example.com`, `API key`), a ChatGPT subscription with its ~5 h / ~7 d usage windows. A line under a Claude account says when this machine's settings are used instead of its sign-in, or that an added account goes around the gateway's address ([whose sign-in](backends.md#whose-sign-in-claude-uses)). Every account is a block of its own, one blank line between blocks, and one full-width button; the header says where the topic really runs (`Claude «Work»`, `OpenCode «Second» · openai/gpt-5.5`) and the ✓ sits on that account. The message ends with «Choose active account:» on its own line, right above the account buttons.

**Tap an account** to move this topic to it. A Claude account: the running session is restarted under it, same conversation — at the end of its turn if it is working; on a topic that runs OpenCode the topic switches to Claude, after a confirmation when there is a conversation to hand over. An OpenCode login of the provider the topic already runs: the same conversation moves onto it with its model; if OpenCode is working, the switch happens when its turn ends (the bot says so; `/esc` cancels the switch, a newer pick replaces it; when that turn ends in a usage limit the topic moves to your pick — before the `/limits_autoswitch` list and even with auto switch off — or, if the pick has hit its limit too, the bot says your switch is cancelled). Any other OpenCode account — or the one the topic runs on — opens its model page (✓ on the model it runs, ⛔ on a limited one; an account with one model is picked at once). An account that is not signed in shows 🔑 and its tap signs it in. In **General** a Claude account becomes the account for all topics ([topics with their own pick keep it](#several-accounts)), and an OpenCode account opens its own screen: OpenCode's account for all topics is chosen in [`/limits`](#limits), and this screen names it and marks it with ✓. A topic with an OpenCode choice of its own has «As in General (openai · gpt-5.5)»: it takes General's account and model again.

**⚙️ Manage** asks which account, then shows its own screen: **🔑 Sign in again** (as the kind the account is — a subscription account gets the claude.ai link, an API account the Claude Console one or a pasted key), **✏️ Rename** (its display name only; topics, the `/limits_autoswitch` list and agents keep using it), **🗑 Remove** (after a confirmation; for «Main», which IS `~/.claude`, it signs it out — see below; a named OpenCode login is deleted and the topics on it move to the provider's own OpenCode sign-in with their conversation, even mid-turn — a topic waiting on that login's usage limit continues at once — the confirmation says how many and where, the screen that it is under way, and a message in the topic how it ended; when a topic cannot move, for example because the provider has no other sign-in, the others still do, the login stays, and the message says why; OpenCode's own sign-in of a provider: its 🗑 asks «🗑 Remove «openrouter» (OpenRouter)?» like every account's and removes its sign-in from OpenCode's own store, which `opencode` run by hand uses too; one enabled by an environment variable holds nothing to remove: its 🗑 screen says it stays active while that variable is set and how to drop it, with ⬅️ Back only).

**➕ Add** opens the service menu: **Claude Code · subscription**, **Claude Code · API credits 💳** (billed to a Claude Console organization's API credits, see [An account billed to API credits](#an-account-billed-to-api-credits-claude-console)), OpenCode's featured providers in OpenCode's own order, **OpenCode · More providers…** (all of them, 10 a page, by name; while OpenCode is not running only the featured ones are offered) and **✍️ Type a provider id** (a provider only `opencode.json` defines). Then send the account's name (any text up to 40 characters, unique across all accounts; for an OpenCode provider a one-tap **Name it «openrouter»** while that name is free) and sign in. A provider's first account is OpenCode's own sign-in of it; a further one is a named login with its own sign-in. OpenAI offers **🌐 ChatGPT in the browser** (open the link and sign in with the intended ChatGPT account; the browser then fails to open a `localhost` page — send that page's address, or just its `code`, within a few minutes: the bot deletes it and finishes the sign-in on the server, at the local address this sign-in waits on (an address from another sign-in is refused); only one such browser sign-in can wait at a time on the machine, a second is told which topic holds it), **📟 ChatGPT with a device code** (enter the code on OpenAI's page; ChatGPT must allow device codes) or **🔑 API key** (the key goes into that account's own sign-in, its message is deleted). The confirmation names the account with its plan and email, and says to add it to the `/limits_autoswitch` list when that list holds entries of its kind but none for it; a failed sign-in gives the reason the CLI reported. A key pasted where a name or a provider id was asked is deleted and never echoed or used as a name, however short. A name given to a provider's first account stays reserved only while its sign-in is under way (`/esc` at its method menu says the new account was not kept and frees the name; an account OpenCode already runs — on an environment variable, say — is never taken for a new one). A further account whose first sign-in you cancel (`/esc`, at its method menu too), or that fails or is refused (another topic's browser sign-in waits), is removed at once, so the same name can be given again — its failure line says it was not kept; one whose method menu is left untapped goes after 15 minutes; one that signed in once stays.

The usage lines give each window's percentage USED and when it resets as a time from now (`5h 5% 🔄 in 4h · week 20% 🔄 in 5d 8h · Fable 4% 🔄 in 5d 8h`; «🔄 in 2h», «🔄 in 2d 1h», «🔄 in 30m»; Fable only on a plan that has its own weekly window); when the 5h window's reset is unknown the weekly one is shown in its place, and with no reset at all only the percentage. Each named OpenCode login has its own usage figures; a usage limit marks only the account that hit it, and the `/limits_autoswitch` list can hold a named login, so a topic can move on to another login of the same model. What happens when an account hits a usage limit is set in `/limits_autoswitch`. Text forms: `/accounts add <name>`, `/accounts add <name> api`, `/accounts add <name> id:<id>` (choose the internal id yourself), `/accounts use <name>`, `/accounts use <provider>/<model>` (an OpenCode model, in a topic), `/accounts login <name>`, `/accounts remove <name>`, `/accounts autoswitch on|off` — `<name>` is any account's display name (Claude first, then OpenCode) or a Claude account's id, case ignored. `/account`, `/connect [provider [key]]` and `/disconnect [provider]` still work as hidden aliases (the menu lists only `/accounts`).

For detached workers, agents read the OpenCode lines of `claude_profiles` (or `charness claude-profiles`): every signed-in OpenCode account of every provider — OpenCode's own login of each provider and every named login — with a ChatGPT login's plan and usage, and the environment a worker on it runs with: the data home and the variables to unset, the ones every account shares once in the section's header (a named login's worker never takes its provider's key from the agent's environment). The full records (`openCodeAccounts`, with a ChatGPT login's email) come with `verbose: true` or `--json`. They choose by provider; a worker resumes with the same account environment.

#### Several accounts

If you hold more than one Claude subscription (a personal Pro/Max and a
corporate Team/Enterprise seat, say), the bot keeps each signed in as its own
**profile** and lets you choose, per topic, which one a Claude session runs on —
so one account's usage limit does not stop every topic.

- The account in `~/.claude` is your existing login (its fixed id is `default`; it is shown as
  «Main» — in the chat's language — until you rename it); nothing is migrated.
  An added profile is a Claude config directory of its own under
  `DATA_DIR/claude-profiles/<id>/` (the CLI gets it through
  `CLAUDE_CONFIG_DIR`): it holds that account's login, while the transcripts,
  settings, skills, plugins and your user memory are symlinks back into
  `~/.claude` — every account sees the same hooks and skills, and a conversation
  started under one account resumes under another.
- **Names:** an account has a **display name** you choose and a fixed internal **id**. The
  display name is free text up to 40 characters — capitals, dots, spaces, `@`, any language,
  emoji (`Alex.Example@work`, `Работа`) — and is what every screen and notice shows (`/accounts`,
  the `/limits` board, the `/limits_autoswitch` list, the switch and limit notices, the account
  alerts and private sign-out messages, the sign-in messages, `/status`, a Jira issue's comment —
  where it reads as written: its Markdown characters are escaped); the bot log and an agent's
  context keep the id. ✏️ in `/accounts` changes it at any time. The id names the account's folder, its buttons, every
  topic's pick, the `/limits` list and what agents record, so it never changes: the bot
  derives it from the first name (`Alex.Example@work` → `alex-example-work`, `Работа` →
  `rabota`, a number added on a clash) and does not show it on the screens (`charness
  claude-profiles` prints both). `/accounts add <name> id:<id>` picks the id by hand
  (lowercase Latin letters, digits, `-` and `_`, a letter or digit first, at most 32
  characters; capitals become lowercase — a refused id names the character it cannot
  hold; an id that is already an account's, or names a folder already in
  `DATA_DIR/claude-profiles/`, is refused, and so are `default` and `menu`, words the bot's
  own buttons use — a name like «Menu» gets the id `menu-2`). No two accounts share a display name (case ignored), and a display name may not
  be another account's id; while `~/.claude` has no name of its own, «Main» in every one of
  the bot's languages (`Основной`, `Principal`, …) counts as its name, whatever the topic's
  language. A typed `/accounts use|login|remove <name>` finds one account: an id first, then
  a display name. An account added before display names existed, or adopted from a
  folder, shows its id until you rename it; renaming an account back to its id gives it no
  display name of its own («Main» again for `~/.claude`). Where an older account already
  answers to a «Main» (an id `main` or `principal` from before display names), `~/.claude`
  reads «Main (~/.claude)» until `~/.claude` is renamed or that account is removed (renaming
  the older account does not end it: its id still answers to «main»), and each answers to
  its own name.
  A message that asks you to type a command (`/accounts login …`) names the account so that
  the command reaches it: its display name, or its id where that name would find another
  account first (a folder `work` adopted next to an account called «Work»).
- **Adding an account:** `/accounts` → «➕ Add» → «Claude Code · subscription» (or `/accounts add Work`) — give it
  a name, then open the sign-in link the bot posts **in a browser that is
  signed in as that other account** (an incognito window or another browser
  profile keeps your current login out of the way), finish the sign-in and paste
  the code back into the topic. The code message is deleted; the bot confirms
  with the account's email and plan.
- **An account signed in by hand is picked up on its own — no Telegram needed.**
  A folder under `DATA_DIR/claude-profiles/` whose name is a valid account id
  (lowercase letters, digits, `-` and `_`, at most 32 characters, not `default`) and
  that the bot holds no record of is adopted at the bot's start and at every usage
  poll (every 10 minutes): make the folder (`/accounts add <name>` makes it; by
  hand an empty folder of that name will do — the bot adds the links back into
  `~/.claude` that it lacks, the transcripts above all, so that a conversation can
  resume under it) and sign it in with
  `CLAUDE_CONFIG_DIR=<that folder> claude auth login`. The bot records it, asks
  the CLI who is signed in (`claude auth status`) and offers it like any other
  account. This is how an instance that serves only a tracker (`CONNECTORS=jira`,
  no `/accounts`) gets its accounts. A folder that is not signed in is listed as
  signed out and cannot be picked. The scan is cheap: a signed-in account's status
  is read again after an hour, a signed-out one — so that a sign-in by hand shows
  up — at most every five minutes, and a poll that finds nothing due spawns no
  process; `/accounts` re-reads every account whenever it opens. A profile you
  removed is gone with its folder and is not brought back; `default` signed out
  through `/accounts` stays out until it is signed in again. An adopted account is shown by its
  folder name until you rename it.
- **Switching:** tap a profile in `/accounts` or an account on the `/limits`
  board (or `/accounts use <name>`). A
  running session on the default (stream) backend is restarted under the new
  account with the same conversation — right away when idle, at the end of its
  turn when it is working; a sleeping topic simply resumes under it. The
  tmux-scrape backend is reopened the same way when idle and waits for the next
  start when busy. In the **General** topic the pick is the account for all
  topics; a topic with its own pick keeps it («As in General (Claude · Main)» drops it).
  Topics the bot had moved to another account by itself (a limit, a lost sign-in) are not
  picks: they come along, and a topic waiting for a limit to reset goes on with the account
  for all topics, unless that account or the topic's model is at its limit there too.
  That button works during such a wait as well, and the topic follows General from then on.
  A profile that is not signed in cannot be picked. On a topic that runs OpenCode the
  pick is a switch to Claude on that account (see [*A manual switch between Claude and
  OpenCode asks first*](#limits_autoswitch) under the fallback models). While a usage-limit wait is armed a
  pick is the limit move: the wait ends and the work continues on the account you tapped.
- **An account that is signed out or refused is left at once.** A conversation — a
  topic or a tracker issue alike — never starts or resumes on an account known not to
  work: one its last `claude auth status` found signed out, or one the CLI refused on a
  turn (no login, a login that expired or was revoked, «Your organization has disabled
  Claude subscription access for Claude Code», a bare 401 / 403). It goes to the account
  the `claude_profiles` tool recommends for it — of the accounts the `/limits` list holds
  (an API-credit one first), else of all, the subscription whose weekly limit resets
  soonest — and keeps that account as its own pick, as after a usage limit; a sleeping
  conversation resumes there, same conversation. A turn the CLI refuses moves the
  conversation the same way and continues the turn there (a topic gets one line, `🔁
  Account «Main» is signed out or its sign-in was refused — this topic continues on
  «work». Switch: /limits`; a Jira issue gets a comment in plain words — «The AI's Claude
  account «Main» is signed out: its sign-in expired or was revoked. I moved this issue to
  «second» and will continue.»). With no other usable account the conversation WAITS: a
  topic gets the pinned logged-out notice as before, a Jira issue the comment «No Claude
  account of the AI can work right now (…). The operator has been told; the work continues
  once one is signed in again.»; it is not reminded meanwhile (so it never ends in «gave no
  answer»), and it goes on by itself as soon as an account can work again. An account on
  which no agent starts does not end the wait: it is left out for an hour. After an account
  you picked for that work did not start, the bot goes on only on one that is not paid per
  request. «🔁 Auto switch» does not govern it: a refused account comes back by
  no wait. Until it is signed in again the account counts as not signed in everywhere
  (`/accounts`, `/limits`, the recommendation; `charness claude-profiles` prints
  `sign-in refused at <time>: <why>`): signed in again means a new login in its folder
  (`/accounts login <name>`, or `claude auth login` by hand), which the usage poll
  notices within ten minutes, or at once when you sign it in through `/accounts`. A
  signed-out or bare 401 / 403 refusal also ends by itself once a process the bot started
  after it ends a turn with real model output on the same login — a refusal the CLI gave
  wrongly then holds nothing, not even the bot's own wakes on an instance with one account
  (an organization's switch never ends so: the CLI refuses it on every turn). A bare
  401 / 403 also ends once the hourly status check finds the account signed in — but only
  once: the same login refused that way again within six hours is held until a new sign-in
  (the CLI reports some refused logins as signed in, so the account could otherwise swing
  between refused and usable every hour), and such an end is no sign-in, so you are not told
  «signed in again» (the pin goes quietly). The bot log says each change once:
  `[accounts] profile default: not signed in — new sessions go to second`,
  `[accounts] profile default: signed in again — usable for new sessions`. The
  deprecated tmux-scrape backend is moved at start only; a refused turn there keeps the
  notice.
- **You are told once when an account needs you.** When an account stops working because
  of its sign-in — its status check finds it signed out, or the CLI refuses it on a turn —
  the bot posts one message in **General**, pinned (the pin is what reaches you in a muted
  chat): what broke (`⚠️ Action needed: Claude account «Main» is signed out: its sign-in
  expired or was revoked.`, then `The CLI said: …` with the CLI's own words), what to do
  (`To fix it, sign it in again: /accounts login Main`; for an organization that turned
  Claude subscription use off: ask its admin, or sign the account in with another login) and
  what the bot did (`Its conversations continue on «second», and new ones start there.`, or
  `No other Claude account can work right now: the conversations wait and go on once one is
  signed in again.`). **An account that is signed out is also told to you in a private message from the bot**
  — one line (`🔑 Claude account «work» is signed out — its sign-in expired. Tap the button to sign it in
  again.`) with a **🔑 Sign in again** button that starts the same sign-in as the 🔑 of `/accounts`, in that
  private chat (the message stays as it is): a muted General is easy to miss, a private message is not. It
  rides the alert, so it is sent once per sign-out — not per refused turn — and again only after the account
  was signed in again and signed out again; General's notice is unchanged. When the account is signed
  in again that private message turns into `✅ Claude account «work» is signed in again and takes
  conversations.` and loses its button. It is sent to the owner
  (`OWNER_USER_ID`) when the bot serves their private chat (`CHAT_MODE` `both` or `dm`; with `dm` General IS
  that chat, so it is not told twice); a person who never opened a private chat with the bot cannot be
  messaged (Telegram refuses it) — the log says so, and General's notice, which then stands alone, ends
  with one more line: `To be told about this in a private message next time, open a private chat with
  @your_bot and press Start.` An organization's
  switch and a bare 401 / 403 refusal stay in General only. It is said once per change — not per turn, and not again after a
  restart; an account seen for the first time is told only when it is the one new
  conversations start on or the CLI refused it on a turn (a folder whose sign-in is still
  under way is not news). When the account is signed in again one line says so and the pin
  goes. An instance without Telegram posts the same, in English, on its Jira **operator
  issue** (`jira.json` `operatorIssue`, see SETUP.md § Jira setup), mentioning the
  operator's accounts; without one it goes only to the log.
- **Removing:** «🗑 Remove» deletes the profile's login directory. The account
  for all topics cannot be removed (pick another one in General first); topics
  that had picked the removed profile go back to the account for all topics and
  the confirmation says how many. For «Main» (`~/.claude`
  itself) «remove» means **sign out**: after a confirmation that says running
  sessions on it will stop working, only the stored subscription login
  (`claudeAiOauth` in `~/.claude/.credentials.json`; MCP tokens beside it stay)
  is deleted — `projects/`, settings, skills, plugins and memory are never
  touched — and the account is hidden from the list, the recommendation and the
  fallback ranking until it is signed in again (`/accounts login Main` — its
  display name or `default`).
- A child `claude` the agent starts inherits the same `CLAUDE_CONFIG_DIR`, so
  it runs on the topic's account too.
- **A profile folder is put back in line before every launch under it.** The
  folder is writable by the user the bot and every agent run as, and Claude Code
  loads a good deal of it as *your* configuration — so an agent on an account
  could plant rules there that every later session on that account would follow.
  Right before a Claude process starts under a profile (a topic's session, the
  `claude auth` status and sign-in calls, and the account a worker is pointed at
  through the `claude_profiles` tool or `charness claude-profiles`) the bot checks
  the entries Claude Code loads as user-level configuration: `settings.json`
  (permissions, hooks, `apiKeyHelper`), `skills`, `plugins`, `projects` (the
  transcripts and auto memory) — always — and `CLAUDE.md`, `rules`, `agents`,
  `commands`, `output-styles`, `workflows` and `dev-mods` (mods Claude wrote, loaded
  again when that session is resumed) wherever `~/.claude` has them. Each must be
  a link to `~/.claude/<entry>`. Anything else standing there — a real file or
  directory, a link elsewhere, an entry `~/.claude` has no counterpart of — is
  **moved aside, never deleted**, as `<entry>.moved-<UTC time>` (one log line
  each, `[accounts] profile work: settings.json was a file of its own, … moved aside
  to settings.json.moved-20261118T184305Z`), and the right link restored. It costs
  a few `stat`s and writes nothing when the folder is already right. A real
  `settings.json` or `CLAUDE.md` an account kept of its own is therefore replaced
  by the shared one from the next launch on; the old file stays beside it. The
  account's own state is never touched: `.credentials.json`, `.claude.json`,
  `backups/`, history, `todos`, shell snapshots, caches, `agent-memory/`, and
  what is behind the `projects` link. Not covered, because the docs give them no
  instruction or executable role at the user level: `keybindings.json`, `themes/`,
  and `settings.local.json` (a project's file, not the user directory's).
  **A folder another user owns** (an operator locked it) is not chmod'ed, and
  one the bot's user cannot write is not written to: when its layout is right
  nothing is said; when it is not, one warning per profile per process says so and
  the launch goes ahead — the agent runs as the bot's user, so a folder the bot
  cannot write is one the agent could not plant in either. A locked folder the
  bot's user can still write (its group or an ACL lets it) is repaired like any
  other, since an agent could add entries there too; a link of the operator's
  that it may not move (the folder has the sticky bit) stays, with the same one
  warning.
  `.claude.json` also holds the account's MCP servers (the docs keep them there),
  and the bot does not edit it: when it holds MCP servers (or settings-style keys
  such as `hooks`, whose effect there the docs do not describe) the log names them —
  names only, once per finding — so you can check they are yours.
  *Limits:* the links point into the shared `~/.claude`, which an agent can write
  just as it can on the `default` account; the repair is not a sandbox. It acts at
  launch: a session that is already running has read its configuration, and the
  docs say Claude Code reloads settings files while a session runs, so a file
  planted mid-session can take effect until the next launch puts the folder right.
  For a hard guarantee, lock the folder instead: owned by another user, the links
  and config entries owned by that user, and writable by the account's user only
  where Claude Code keeps its own state (`.credentials.json`, `.claude.json`,
  `backups/`, `session-env/`, …); if the account's user must still create files in
  the folder itself, give it the sticky bit, so that user cannot move the
  operator's links (what it adds is still moved aside at the next launch). The
  bot does not write to a folder it cannot write (checked with a simulated owner;
  not run against the real CLI under a lock).
- **Usage per account.** Under each profile `/accounts` shows how much of each
  subscription window is used and when it resets:
  the 5-hour session window, the weekly window (all models) and Fable's own
  weekly window (left out entirely on a plan without one). A line reads
  `5h 5% 🔄 in 4h · week 20% 🔄 in 5d 8h · Fable 4% 🔄 in 5d 8h` — the
  percentage is USED. A reset is shown as a time from
  now (`🔄 in 2d 1h`; the two largest units, minutes only under an hour); an
  unknown 5h reset shows the weekly one, and with no reset at all only the
  percentage is shown. `charness claude-profiles` prints
  the same relative form; its `--json` and the MCP tool keep ISO instants. The bot reads the figures with
  each profile's own login every 10 minutes, when `/accounts` or `/limits` opens and when an
  agent asks (the ChatGPT subscription of an OpenCode provider is read the same way, see [`/limits`](#limits)); a json-stream session's own rate-limit events keep them current
  between polls. A token the CLI has not renewed yet shows the last figures as
  `(stale)` — the bot never renews it itself, and re-reads the token at every poll, so the
  first poll after the CLI ran on that account shows fresh figures again. Stale or not, a window
  whose reset has passed since it was read is shown as a bare `0%` — no countdown, since nothing says when its
  next period ends — never as the old figure with a reset «in 1m»: an account no CLI runs on (a used-up one waiting
  for its reset) has an expired token, so its last reading would otherwise stay at 100 % for good. `0%` means the old
  window is over; what the account has used since, through a login on another machine or another host user, is not
  visible to the bot (`(stale)` says the figures were not re-read). On an OpenCode account such a window reads `?`
  instead: a ChatGPT account is often used elsewhere too, so nobody can tell. The recommendation, the `claude_profiles`
  figures and the switch of a topic read the same way. A profile whose session was refused on a window is marked
  `⛔ at its limit until …` and is skipped by the recommendation below.
- **Another account takes over on a limit.** When a topic's account hits a
  usage limit the bot looks at the [fallback chain](#limits_autoswitch);
  without one it moves the topic to the signed-in profile whose weekly limit resets
  soonest (fresh figures — or stale ones whose every window has passed its reset: the old windows are over, use since then by another login is unknown —, not marked limited, below 100 % on the windows the topic's model
  drains and with the five-hour window under 90 % — the order a new agent's account is picked in, see below). The limit
  notice carries «🔁 Switch to &lt;entry&gt;» buttons, best first: a tap moves the
  topic there (the running session is restarted under the new account with the
  same conversation), drops the wait for the reset and tells the agent to
  continue right away. With **switching** on («🔁 Auto switch to a
  fallback model» in `/limits_autoswitch`, or `/limits_autoswitch switch on`; in General the default for all
  topics) the bot does the same by itself and posts one short line — «Account
  «a» hit its usage limit — this topic continues on «b». The limit resets
  &lt;time&gt;. Switch: /limits». The target is named by its account alone
  and gets its model only when the switch changes it («b» (Sonnet)); an
  OpenCode rung is written without quotes on either side — the target as
  «OpenCode provider/model», the side that hit its limit as «Model
  provider/model». It is ON by default, also with a single signed-in
  account: with no other account and no list there is nothing to move to and the bot waits for the reset, but a list with another
  account or an OpenCode entry is used from the first limit on — an OpenCode entry hands the conversation over in compacted form,
  across backends. Turn it off in `/limits_autoswitch` (in General, or for one topic) and the notice offers the buttons instead. The exhausted profile is marked
  limited until its window resets, so it is not picked again before then. The
  reset itself does not move the topic back: `/limits`, which the notice names,
  lists every account and provider with its usage and one tap moves the topic
  (see [`/limits`](#limits)). Only a wait that ends on another entry
  moves a topic by itself (see [`/limits_autoswitch`](#limits_autoswitch)). When nothing can take over the bot waits
  for the reset as before. A Claude session that works when a limit hits is
  moved at once (the turn is dead; background tasks it started are stopped and
  the notice says so); only a tmux Claude session with nothing to resume yet is
  left to the end of its turn. **A conversation that is not a Telegram topic** — a
  Jira issue's — takes the automatic move too: with switching ON it continues on
  the next signed-in Claude account by the same rules (the chain's Claude entries
  when there are any, else the soonest weekly reset), the same conversation resumed
  under that account, and the requester hears nothing — the work simply goes on
  (the bot's log has the line). With no account free it waits — and says so to the
  open request — for the Claude account that comes back FIRST of those same accounts,
  not only for its own: the comment names that time, and then the conversation moves
  there by itself; if that account refuses after all, the limit is planned again
  (another account with room, else the next reset). An account billed to API credits
  whose credit runs out («Credit balance is too low») is left the same way: with no
  account free the issue waits for the subscription that comes back first and
  continues there, rather than stopping (see *When the credits run out* in
  [`/accounts`](#accounts)). It has no topic to carry the
  buttons or the switch notices, so with switching OFF it waits for its OWN account's
  reset (switched OFF while a wait is already aimed at another account, it stays when
  that wait ends and waits on for its own), and on OpenCode for the reset as before; an OpenCode entry of the chain is
  skipped, also when it comes back first (a list with no Claude entry restricts no
  account). Such a conversation
  has no settings of its own: the account it starts on (General's `/accounts`
  default), the `/limits_autoswitch` list, «Auto switch» and «Wait for reset» are
  ONE set for the whole bot, whatever the connector, and are set in Telegram's
  General topic (an instance that serves Jira and Telegram together uses the same
  values for both; a Jira-only one keeps them in `state.json`). After an automatic
  move the conversation stays on the account it moved to, as a topic does.
- **Which account for a child process.** An agent that launches a detached
  `claude` (a worker, a reviewer) asks the bot's `claude_profiles` MCP tool
  — optionally with the model it will run, or with the worker's **role** when nothing
  it follows names the model ([`/workers`](#workers): the answer then leads with the
  role's CLI, model and effort) — and gets a **short answer**, like your `/limits`: the
  verdict on its first line (the account to start under with its `CLAUDE_CONFIG_DIR`, a
  hand-over, or that nothing is usable and which account frees up when), then one line per
  account — its id, the name you gave it, usable or why not, its windows or API credit — and one
  line per signed-in OpenCode account with the environment a worker on it needs. No emails, no
  empty fields. The whole report (every field named below) comes only with `verbose: true`, the
  shape of `charness claude-profiles --json`. Asked again within the hour with nothing changed that
  would move a pick (an account's state, a weekly window by 10 points, the five-hour window past
  90 %), the tool answers the fresh first line and one line saying the accounts are as in that call;
  a compaction or a new session of that conversation makes the next answer full again, and an agent that no longer
  has the lines (a sub-agent of it, say) gets them back with `full: true`.
  **Your `/limits_autoswitch` list says
  which accounts an agent may be pointed at:** once it holds any Claude account, only
  the accounts with an enabled entry there are recommended (to a new worker and to a
  resumed one alike); an account the list leaves out or has only 🚫 entries for says so on
  its line (`chainExclusion` `notListed` / `switchedOff` in the report, and the first line of
  the answer names it) and is never `recommended`. A list with no Claude entry (empty, or OpenCode
  only) restricts nothing: every signed-in subscription account is open, an account billed
  to API credits is not. Among the open accounts, an account billed to API credits goes
  **first** while it is signed in, not limited, its credit is not marked used up and the
  expiry day you gave (`charness claude-profiles credit … --expires`) has not passed (the
  bonus credit is spent before any subscription; several of them keep the list's order);
  then a **new** agent goes to the usable
  subscription whose weekly limit resets soonest, so what would burn soonest is spent
  first; usable means signed in, not marked limited, below 100 % on the windows the
  model drains (the session window and the shared weekly window bound every model;
  Fable additionally drains its own weekly window, and Fable's window at 100 % takes
  out Fable only) and the five-hour window under 90 % — a profile above that waits,
  the next reset is taken. Resets less than a minute apart count as one moment and
  the lower five-hour percent decides; an unknown reset ranks after every known
  one. A **resumed** worker
  passes `currentProfile` (the profile it last ran on), `lastRunEndedAt` (the last write of its
  log; left out it counts as cold) and `resumeSessionId` (its session id). The answer then says `resume: …` or opens with `hand over: …`
  (`resume` in the report): the old worker is **never
  dragged onto another account** — `handOver` says to ask again for a **new** worker and launch it from
  that answer (a reviewer already running on the account it names may apply its own findings, then a fresh
  reviewer checks the result), `resume` to continue the session under the account named. It hands over when the
  worker's account is signed out (or its sign-in was refused by the CLI on a turn), marked limited, out of
  credits, left out of the list or at 100 % on a window the model drains — and when its last run ended
  55 minutes ago or more (the prompt cache is cold, a resume re-reads everything anyway) and the rule
  above now names another account; otherwise it resumes where it ran and keeps its account (the 90 % ceiling does not apply
  to it). The first line of the answer then reads `hand over: …`. A topic's own conversation
  keeps the warm rule unchanged. One that
  broke off **mid-run** on a usage limit — or on «Credit balance is too low» — is the exception: a new
  worker would redo the unfinished run, so it passes `isStoppedByLimit` too and the bot re-reads that account's usage (an account billed
  to API credits has none: the bot checks it with one tiny request on the account's own
  key — the credit is marked used up only if the API really refuses for the balance, and
  the daily recheck lifts that mark when the credit is back; if the API answers instead,
  or the key cannot be read, or the check gives no answer, the account is only kept off
  agents for an hour — topics are not affected — and an answer from an account whose
  credit renewal was still awaited records the renewal) and leaves it out whatever the
  figures say, and the worker resumes the same session at once on the answer. With nothing usable `recommended` is `null` and
  `nextAvailable` names the account and the instant that frees up first, for a
  one-off resume (an account a limit just stopped, whose figures show no blocker
  yet, frees up at its five-hour reset); when no account names a time, the manager
  asks you and retries in about 30 minutes — except `accountsBusy` (every place in use: `nextAvailable`
  is null; the agent retries in about 5 minutes, through a one-off scheduled run, and asks you nothing)
  and `workersBusy` (the agent waits for one of its workers, else retries in about 5 minutes). `launchOrder` lists the accounts a launch
  would go to, best first (for a new agent `recommended` is its head; the account a
  resumed session leaves is not in it). The first line of the answer states why:
  it stays on the warm account, moved (the account stopped on a limit or can no
  longer run), API credit first, soonest weekly reset, or none usable. The agent then
  starts the child with what that line names: the account's `CLAUDE_CONFIG_DIR=<dir>` (none for
  the default profile) and, as `env -u …`, what the child must not inherit: an API key that would pay
  for it, or the agent's own `CLAUDE_CONFIG_DIR`. The main account is not offered to an agent on an added
  one when only this machine's environment signs it in: that agent's workers do not get it. Each account's line starts with its fixed id (`name` in the report:
  what an agent records and passes back as `currentProfile`), then, as `«label»`, what you call
  it in `/accounts` (its display name; «Main» for `~/.claude` until renamed; left out when it
  is the id) — the word an agent uses when it tells you about the account;
  `charness claude-profiles` prints it the same way. The bot refreshes the usage figures before it answers, and
  the tool answers within 10 seconds from the last figures instead of hanging: a
  slower refresh goes on in the background, each profile says when its figures
  were read, and a profile whose usage poll was given up on (it ran past 30
  seconds; its request is cancelled) is marked stale until the next poll succeeds.
  `/accounts` and the switch of a topic that hit a usage limit wait for the same
  refresh two seconds at most, like `/limits`.
  A ChatGPT account that was refused for its usage limit counts as used up, for all its models, until its reset or until its figures can
  be read again: agents see it marked `✗ … limited until …` and are told to launch nothing on it, and one whose usage reads `?` is
  offered only when no other is left. Asked for a worker role that runs on OpenCode, the answer opens with that too when no account of its
  provider is left, and sends the worker to Claude. When it was an agent's own worker that was refused, the agent reports it, and only agents are kept off. The same answer from a shell, for a worker without
  MCP: `charness claude-profiles [--best] [--model <name>] [--current <name>
  [--stopped-by-limit] [--last-run-ended-at <ISO>]] [--resume-session <session-id>] [--json]` — a hand-over prints
  a `hand over: …` line (on stderr with `--best`, `resume` in `--json`) instead of the
  `recommended` line, and the `✓` marks the new worker's account; on a hand-over `recommended` in the
  `--json` stays the old worker's own account (the warm rule), so **on a hand-over a script asks again
  for the new worker** (no `--current`, no `--resume-session`) and takes that answer, not `recommended`;
  `--best` prints just the directory (an empty line for the default; exit 1 and
  `next: …` on stderr when nothing is usable). **A hand-over makes `--best` exit 3** — stdout is still the
  directory the pick names, for information; do not launch from it: ask again for the NEW worker; stderr the
  `hand over: …` line — so a script that would resume the
  old session under that directory (`set -e`, a status check) stops instead of dragging the worker onto
  another account; pass `--last-run-ended-at` for a worker that is warm, which resumes (exit 0) where it ran. For a new worker
  `CLAUDE_CONFIG_DIR="$(charness claude-profiles --best --model fable)"`
  works as is, with what a `start it with:` line on stderr names (the settings that keep the worker on that
  account, and `env -u …` for what it must not inherit) on the launch too.
  Run it in the folder the worker works in: the settings go by that folder. It reads the bot's cache off `DATA_DIR/state.json` and cannot
  re-read an account's usage, so `--stopped-by-limit` only leaves the account out.
- **Places per account (`accountsBusy`).** With «Per account at once» set in General's
  `/limits_autoswitch` (`settings.json` `accountLoad.maxPerAccount`; Off by default), each Claude
  account takes at most that many **places** at once: a conversation of the bot whose turn runs
  there, a detached `claude` worker started under it, and a pick `claude_profiles` handed out in the
  last 3 minutes for a worker that has not shown up yet. A new conversation, a cold wake (yours — a
  message, a voice note, a file, a Jira hand-over, `/claude`, `/new`, a `/resume` pick, `/schedule` — or
  the bot's own) and a new worker go to the account with the fewest places in use (the conversation's own wins a tie, then an
  API-billed account the list holds while its credit lasts — not one past the expiry day you gave it —, then
  the soonest weekly reset); a full account is skipped, and conversations started together (a Jira poll
  handing over several issues) each take the next free place. A **person's message is never held**: with every
  account full it runs on its own account over the cap; only the bot's own wakes wait for a place, and
  an account you picked for a topic keeps it even over the cap. With every account full,
  `claude_profiles` answers `accountsBusy`: the agent launches nothing, schedules a one-off retry about 5
  minutes ahead and asks you nothing. A warm worker resume whose account is full waits up to 10 minutes,
  then is handed over to a new worker. `/limits` shows «in use n of m» under each account.
- **Workers per conversation (`workersBusy`).** With «Workers per conversation» set (`accountLoad.maxWorkersPerConversation`;
  Off by default), one topic or issue runs at most that many detached workers at once, on any accounts and
  either CLI; the conversation itself always starts and answers. Every process a json-stream conversation
  starts carries its mark, `CHARNESS_CONVERSATION_ID` (an opaque hash), and its workers' own workers inherit
  it; an OpenCode or tmux conversation gets it in the answer's `workerEnvironment` and puts it on the launch
  line — in a folder that serves several topics the agent passes `threadKey`, else the answer has no mark and
  no cap. At the cap `claude_profiles` answers `workersBusy`: nothing launches, of either CLI; the agent waits
  for one of its own workers (a watch), else retries in about 5 minutes.
- **An OpenCode worker by model.** `claude_profiles` with `model: "<provider>/<model>"` (or a role whose
  default is an OpenCode model) needs no Claude account: no places apply, only the workers cap; its account
  comes from the answer's OpenCode lines, and `charness claude-profiles --best --model <provider>/<model>` exits 4.
- **The command line and both busy answers.** `charness claude-profiles` reads the bot's occupancy snapshot,
  `DATA_DIR/account-load.json`, rewritten every 30 seconds: fresh → the same places and caps the bot counts
  (the worker `--resume-session` names left out; the asker is the conversation whose mark its own environment
  carries); missing or older than 60 seconds (the bot is down) → limits only, one stderr line. At either busy
  answer `--best` exits 1 with an empty stdout and stderr «launch nothing; do this part yourself in this
  process» (a worker has no scheduler); `--best --json` prints the report and exits 1, `--json` alone exits 0.

#### An account billed to API credits (Claude Console)

Besides subscriptions, an account can bill the **API credits of a Claude Console
organization** — useful as a fallback when every subscription is at its limit.
Such an account pays per request (no 5-hour or weekly windows: its limit is the
balance), so the bot never uses it without you choosing it.

- **Adding one:** `/accounts` → «➕ Claude API account (Console credits)» (or
  `/accounts add console api`) — give it a name. The bot runs
  `claude auth login --console` for it: open the link, sign in to the Console
  organization whose credits it should spend and paste the code back. Claude
  Code then creates an API key in that organization's workspace and keeps it in
  the account's own directory (`DATA_DIR/claude-profiles/<name>/`), where only
  that account's sessions read it. Your Console role must allow creating a key
  («Claude Code» or «Developer»).
- **Or paste a key:** while that sign-in waits, paste an existing API key
  (`sk-ant-api…`, on its own or as an `ANTHROPIC_API_KEY=…` line) instead of the
  code. The message is deleted at once (so is a key pasted where the name is
  asked, or typed on the `/accounts` command line), the key
  is checked with the API (a refused key is not stored), then kept in the
  account's directory (`0600`) and handed to its sessions only, through an
  `apiKeyHelper` in that account's launch settings — never in `state.json`, never
  in an environment variable an agent or a child process could read, never in
  the trace (any `sk-ant-…` text is redacted from it). `/accounts login <name>`
  of an API account runs the same flow again; a later Console sign-in replaces
  a pasted key.
- The Console's keyless sign-in («Sign in with your Console account» in
  Claude Code's own `/login`) is **not** used: it is stored outside the account's
  directory, for the whole machine, and signs the subscriptions out.
- Every other account stays a subscription exactly as before: the bot still
  removes any `ANTHROPIC_API_KEY` from the environment of every session and of
  every sign-in; only the main account keeps a gateway's own key that stands beside
  the gateway's address. An added account, of either kind, starts without the rest of the
  machine's Claude credentials too
  ([backends.md](backends.md#whose-sign-in-claude-uses)).
- **Recognising one:** `/accounts` shows it as `console — you@example.com, 💳 API
  · pay per use` (`💳 API key · pay per use` for a pasted key), `/status` names
  the account the same way, and picking it — in a topic, or as the default in
  General — says that every request is billed. The bot reads the billing from
  `claude auth status` each time it checks the account, so a mistaken
  subscription login shows as a subscription.
- **Never used unless you include it.** It has no windows, so to every headroom rule it
  would look inexhaustible: the within-Claude switch (the one without a list) never
  offers it, and «🔄 Fill from connected» in `/limits_autoswitch` puts it LAST in the
  fallback list and left out of automatic switching (🚫) — and an account the list leaves
  out is not one an agent is pointed at either. To use it, tap it on the `/limits` board
  (`Claude · console 💳`) — or include its entry («✅ Use») so a limit notice offers it,
  switches to it by itself with switching on, **and the `claude_profiles` recommendation
  (and `charness claude-profiles --best`) names it FIRST for every new agent while its
  credit lasts**, before any subscription; when it stops answering (the credit is used
  up) the agents move on to the subscriptions in the list. A rebuilt list keeps it included
  once you did.
- **When the credits run out** («Credit balance is too low») the bot does not
  wait for a reset — there is none — and never retries hourly. The topic gets
  one `💸` notice, the account is marked as out of credits (`💸` in
  `/limits_autoswitch` and `/status`; `/accounts` and `/limits` show it as the
  credit line «🎁 API credit probably used up», see the bonus-credit bullet
  below — only a subscription account a refusal landed
  on keeps the `💸` line there) and the fallback
  list decides as for a limit: switching on moves the topic at once, otherwise
  the notice carries «🔁 Switch to …» buttons. If nothing can take over now but
  another entry comes back at a known time (a subscription's weekly reset), the
  topic waits for that and continues there; otherwise the notice is all. A Jira
  issue does the same with «Auto switch» ON, among Claude accounts only: it waits
  for the subscription that comes back first (its requester told when) and
  continues there; with the switch OFF, or nothing coming back, its requester is
  told the work stopped. The
  mark lasts until you act: pick the account again (after topping the balance
  up), or sign it in again — or until a request on it goes through again. Your
  pick, sign-in or pasted key ends the mark and lets the account work, but the
  bot keeps the refusal as «unconfirmed» (`🎁 API credit: refused 07.11 — the next
  turn that goes through shows it is back`): the first turn that goes through is
  then the renewal like any other — the spend counter starts at 0 from it — and
  the daily recheck keeps asking meanwhile. A new refusal marks the account
  again. A rate limit of the API (429) is still a short retry.
- **What it spent.** On the default (stream) backend every turn reports the
  conversation's running cost; the bot counts the part each turn on the API
  account added (a subscription turn of the same conversation is never
  counted) and shows the total under the account in `/accounts` and `/limits`
  (`💳 $12.34 spent since 23.10 · last turn $0.21`), on `/status`, in the line a
  limit switch onto the account adds («billed per request … $X spent through
  the bot so far») and in its «credits used up» notice. It is what the bot
  saw, not the organization's balance — that one is on the Console's Billing
  page. The tmux backend reports no cost.
- **The bonus credit.** A Max, Ultra or Team subscription comes with a monthly
  credit for the Claude API, and it lands in the Console organization the API
  account bills. No credential the bot has can read that balance — only the
  Console's Billing page shows it — so the bot tells what it SAW, and the figure
  you give adds to it. Under every API account that has spent anything,
  `/accounts` and `/limits` carry the account's spend, counted in a **period**
  that starts at your last figure, or at the last renewal the bot detected, or —
  with neither — at the account's first counted turn. With neither a figure nor
  a renewal that is the `💳 $6.51 spent since 07.11 · last turn $0.21` line and
  nothing more; a figure or a renewal adds the `🎁` credit line below it (its
  period differs from the lifetime total). «via the bot» is meant: a spend by
  another key or machine is invisible to it.
  - **Your figure.** `charness claude-profiles credit <profile> <remainingUsd>
    [--of <grantUsd>] [--expires YYYY-MM-DD]`, for example
    `credit console 67.71 --of 200 --expires 2026-11-15` (`credit <profile> --clear`
    forgets it; only an account billed to API credits takes one). The line then
    reads `🎁 API credit ≈ $61.20 of $200.00 · $6.51 spent via the bot since 07.11 ·
    expires 15.11` — your figure minus what the bot saw spent since you gave it
    (the grant and the expiry only when you gave them; «≈» because it is an
    estimate). A new figure starts the count over. Give it while the account is
    idle: a turn that runs while you give the figure, or one that finished while
    the bot was down and is replayed afterwards, is counted in full (a turn's
    cost carries no end time to compare with). The day after the expiry day (the
    credit counts as usable through the whole of it, UTC) the line reads
    `🎁 API credit expired 15.11 — give the new figure: charness claude-profiles
    credit <name> <left>`.
  - **Probably used up.** A refusal («Credit balance is too low») turns the credit
    line into `🎁 API credit probably used up · $6.51 spent since 07.11 — top it up,
    then pick the account again` —
    «probably»: the bot cannot be sure; with no figure and no renewal just
    `🎁 API credit probably used up — top it up, then pick the account again` (the
    `💳` line above carries the spend; the tail is the way back the old `💸` line
    told, kept so a topped-up balance is picked again at once). A
    figure you give AFTER a refusal ends the mark (you are saying there is
    money, as a billed turn going through does). Picking the account again ends
    the mark too, but keeps the refusal as «unconfirmed» until a turn goes
    through (see above).
  - **Renewed.** While an account is marked used up the bot asks the API once a
    day, on that account's own key (the pasted key, or the one its Console login
    stored): one request of one token on the cheapest model, a short timeout, no
    retry. Refused for the balance = still used up; any other answer or failure is
    no conclusion (one log line, asked again in a day); an answer means the
    credit is back. A real turn that goes through on the account is such an
    answer too. The bot then records a renewal: the mark ends and the counter
    starts at 0 from that moment, on the **last grant you gave** (the plan never
    decides its size — team grants are pooled), the expiry unknown:
    `🎁 API credit renewed ≈ 08.11 · ≈ $200.00 of $200.00 · $0.00 spent via the bot
    · check expiry in Console › Billing`; with no grant ever given only
    `🎁 API credit renewed ≈ 08.11 · $0.00 spent since`. Only API accounts are
    rechecked, never a subscription; the attempt is recorded in `state.json`
    before the request, so a restart does not bring it round sooner than a day.
    A request always goes to Anthropic's own address, never to an
    `ANTHROPIC_BASE_URL` of the machine: it carries the account's key. A refusal that comes in
    while the request is on its way wins over the answer: no renewal is recorded.
    If the API stops knowing the probe's model (404), the bot logs a WARNING
    naming it and nothing renews by itself until the constant is updated.
    **Which accounts can be asked:** those whose key the bot can read — the pasted
    key, the key a Console login stored in the account's own `.claude.json`, and for
    the `default` profile the `primaryApiKey` in the home `~/.claude.json` — the last
    one only while the default's sessions really run on that Console login's key
    (the CLI prefers an `apiKeyHelper` or a variable over it, and a stale key left by
    an earlier login is not the one the sessions use; the bot learns which from
    `/accounts`' sign-in probe, so a default is not asked until `/accounts` has been
    opened once). An API account that runs on an `apiKeyHelper` of its own (or a
    default profile that does not run on such a key) is never rechecked; the bot says
    so in ONE log line at boot, naming it. An answer that arrives after a newer
    refusal — also one you already acted on by picking the account — does not renew.
  - **For agents.** The `claude_profiles` tool's entry (and `charness claude-profiles
    --json`) of an API account carries the bot's estimate: `spentUsd` in the
    period, `remainingEstimateUsd` and `expiresOn` (only what you gave; `expiresOn`
    is `null` after a renewal), `probablyUsedUp` (a refusal is pending and nothing
    has answered since — also when the expiry day you gave has passed; `false` once
    you picked the account again) and `renewedAt` — `null` / `false`
    for any other account. `charness claude-profiles` prints them after «no
    windows». They are never the Console's balance.
  - **Where it is kept.** Your figure lives in `DATA_DIR/claudeApiCredit.json`, not
    in `state.json` (a running bot rewrites that file from its memory, so a figure
    written there from the command line would be lost); the bot reads the file as
    it changes, no restart. What the bot counts and detects is in the account's
    record in `state.json`.

### `/effort`

Reasoning effort. **In a topic:** shows the level its session runs and where the next start's level comes from («medium — as in General» / «high — set for this topic»; a running session keeps the level it started with when General moves on: «medium — as in General (from the next start; still xhigh now)») with a button per level — Claude: the native `/effort` levels (`low…ultracode`); OpenCode: the current model's variants, applied per-prompt; General's `ultracode` is the model's highest variant and `auto` sends no variant — and «As in General (medium)», named with the level the topic will really get (OpenCode: rounded to the model's variants), which drops the topic's own pick (a live session is brought to the default at once). **In General:** the default effort for every topic that has no effort of its own (✓ on the current one; `medium` until you pick), saved to `settings.json` and applied from each topic's next session start or wake-up — running sessions are not restarted. No env configuration — see [Instance settings](../SETUP.md#instance-settings-settingsjson).

### `/verbosity`

Output-verbosity macro (`minimal|short|full`): sets the thinking, tool-results and sub-agent display prefs at once; `/thinking`, `/tool_results`, `/subagent` point-override afterwards. Mixed prefs show as "custom" in the picker. The picker's second row (or `/verbosity stream|stream_answers|answers`) sets what the topic SHOWS — "Stream only" (default), "Stream + answers" (the stream plus the agent's pinned answers) or "Answers only" (the pinned answers, no stream; an agent that keeps writing after its final answer is reminded once to send what matters); the answers are written like for a manager or QA — brief and to the point; a switch applies from the next message, and `/status` names the view. In a view that shows the answers, an agent that answered `progress` and is waiting on a worker watch of its own (`schedule_create` with a check) is not reminded every 15 minutes while the watch passes — the watch wakes it when there is something to do.

**General sets it for all topics.** What you pick in General — here, in `/thinking`, `/tool_results`, `/subagent` or in [`/timestamps`](#timestamps) — holds for every Telegram topic that has not chosen that setting itself, old and new ones alike; General has no setting of its own. A pick in a topic is that topic's choice, also when it equals General's value, and General no longer changes it (the other settings still follow). The `/verbosity` picker says where each value comes from («as in General» / «set for this topic») and has «All as in General» once the topic has a choice; it drops the topic's choices of detail and view.

### `/thinking`

Chain-of-thought display: `full` keeps the reasoning under a "💭 thought for Ns" line, `short` collapses to that line, `minimal` keeps only the live working cue («•••»), which goes when the answer's text or a question comes, at the latest when the turn ends. What `full` and `short` keep stays above a question.

### `/tool_results`

Completed tool-call output: `full` whole body, `short` capped (15 lines / 1200 chars), `minimal` transient 🔧 status only. That status line goes in every mode when the next text comes, at the latest when the turn ends. What the bot's own answer tools say to the agent is not shown (the answer itself stands in the topic), unless the answer could not be delivered.

### `/subagent`

Sub-agent transcript: status-only with a ticking elapsed counter (`minimal`/`short`), or streamed "🤖 ⤷" chunks (`full`). The status line names the sub-agent's task ("🤖 sub-agent: Count the files · 0:14"); of several at once, the one that has run longest. A sub-agent that works in the background keeps the line after the agent's turn has ended, until it is done.

### `/sessions`

List & resume previous sessions in this folder. Picking one ends the conversation the topic runs: a message the agent had not read yet when you picked it — written behind a turn it was still working on, or still waiting in the bot — is said not to have reached the agent, so you can send it again; one it had read is not.

### `/rename_session`

Rename the current live session (OpenCode; Claude transcripts have no title).

### `/quit`, `/q`

End the session — Claude: graceful double Ctrl+C; OpenCode/terminal: `stopSession`. Releases the persisted session id, so a bot restart won't auto-reattach it (resume later via `/sessions`). A topic whose agent process is gone but whose session is kept (it "sleeps": the next message, file, voice note, `/compact`, `/model` or `/effort` resumes it by itself) is released the same way. After it, `/claude` or `/opencode` starts a fresh session. A message sent to the topic while `/quit`, `/quitall`, `/new`, leaving the folder or a switch to the other backend is ending or replacing the conversation is not delivered and starts nothing: the topic says it did not reach the agent, so you can send it again once that is done. A message the agent had not read yet when you quit — written behind a turn it was still working on, or still waiting in the bot — is said not to have reached the agent, so you can send it again; one it had read is not. Nothing goes on by itself afterwards either: a move to another account or a resume after a usage limit that was under way sends the agent nothing more, and the same holds for `/new`, `/quitall`, `/sleep`, leaving the folder and a conversation picked from `/sessions`.

### `/sleep`

Put the topic's agent to sleep now, as if it had sat idle until its idle mark, and remove everything that would wake it again: every
job and watchdog check the agent scheduled for its own work (continuations, hourly check-ins, worker watches), the agent's own
in-process loops (`CronCreate`, `ScheduleWakeup`) and background tasks, an armed wait for a usage limit's reset (its notice — or an open
request's answer that told of it — is rewritten so it no longer promises a resume; the reset time and the account stay), the idle compaction.
What you asked for stays: your `/reminders` reminders, and every job the agent created because you asked for it — a reminder you asked
for in chat, a run you ordered, `/schedule` (the agent marks such a job when it creates it); of the jobs made before that mark existed,
a one-time job more than a day ahead stays (the likeliest shape of a reminder you asked for), the rest go. The reply lists what was
removed, names the background tasks it ended («npm run dev»), and, under «Kept:», says what stays. The conversation is kept: your next message wakes the agent, and the
first thing it reads is a note of what `/sleep` did — when, each removed job with its schedule and prompt (so it can set up again what
still matters), each worker stopped with its run folder and worktree, and what its process lost.

- **Workers.** A worker the agent launched and watches is stopped (its process group gets SIGTERM, a kill after 10 s) when the bot can
  prove it is an agent's: the watch names its process, the process is a `claude` or `opencode` one, and it started before the watch was
  armed (a process id reused by another program is never signalled). Its watch is removed. A worker the bot cannot prove — any other
  program — keeps running: the topic name keeps ⏳ and its status line goes on, its end is posted as one line that says the agent is not
  woken, and its watch is then gone.
- **When it asks.** `/sleep` asks first only when something runs that it stops: a turn in progress («The agent is working now: its turn
  will be interrupted.») or workers («Workers that will be stopped (2):» with each one's name and how long it has run); a worker it
  cannot prove is an agent's is named there too, under «Workers that keep running». «💤 Sleep» goes
  ahead, «Cancel» changes nothing; a question an older `/sleep` left answers «Out of date — send /sleep again.». The question lists
  what stays as well. A turn that starts in the moment between `/sleep` and the sleep (a job firing, a message that came from elsewhere)
  is never cut off unasked: the question comes instead — asked again in place when an earlier question did not mention that turn, or
  when a worker it did not list would now be stopped. Otherwise it sleeps at once and replies with what was removed, stopped and kept.
- **Compaction.** On Claude json-stream the conversation is compacted first when the idle mark would compact it (the context grew by
  the `/compact_on_idle` threshold): the prompt cache is warmest now. Its line reads «🧹 Compacted before /sleep to save tokens via
  cache.».
- **While it runs.** What reaches the conversation while `/sleep` runs (a job you asked for firing meanwhile, a message from elsewhere)
  waits for it, is told «💤 Putting the agent to sleep — what came meanwhile waits and wakes it right after.», and wakes the agent once
  the sleep is over (the reply says so) — answered by the next process, never cut off by the stop. A message you type in the topic
  meanwhile is handled after `/sleep` anyway — except a bare `/limits`, `/status`, `/whoami` or `/help`, which answer at once.
- **Backends.** Claude json-stream and per-turn and OpenCode (its session is stopped, the next message resumes the same one). A `/terminal`
  topic or one without an agent answers «Nothing to put to sleep here.»; a topic on the deprecated tmux Claude mode is refused (switch it
  with `/claude_mode` first). General puts its own agent to sleep the same way. A topic already asleep with nothing left to remove answers
  «Already asleep — only a message wakes it.» (a per-turn topic whose idle compaction is still due is not: that compaction would wake it,
  so `/sleep` removes it). Admins only.

Unlike `/quit`, `/sleep` keeps the conversation; open requests close as with `/quit` (a message the agent had not read yet is said not to
have reached it).

### `/new`

End the current session and start a fresh one (same adapter). A message the agent had not read yet when you ran it — written behind a turn it was still working on, or still waiting in the bot — is said not to have reached the agent, so you can send it again; one it had read is not.

### `/status`

This topic's status, in blocks one blank line apart:

```
📊 Status

🟢 Claude Code (stream) · running since 19:57
Model: claude-opus-5-5 · effort: high
Context: 84 321 / 200 000 tokens (42%)
Version: 2.1.290

👤 Account: Main — me@example.com, personal max
    ⏱ 5h 37% 🔄 in 2h · week 61% 🔄 in 3d 4h · Fable 12% 🔄 in 3d 4h

⏳ Workers running: 2
  · builder S2 — 35 min
  · reviewer — 1 h 5 min

📁 Folder: /home/user/projects/my-app
👁 View: Stream only
🌍 Timezone: Europe/Berlin — now 20:27 (+01:00)
```

- **The agent** — its state and backend: `🟢 … · running since 19:57` (`Sat 14:27` within the week, `05.12 14:27` older), `💤 … ·
  sleeping, resumes on the next message`, `⚪ … · stopped`, or `⚪ No agent — start /claude or /opencode`; the deprecated tmux backend
  is marked so. A live session adds the model it actually runs and its effort (when the default moved on under it: `effort: xhigh
  (medium from the next start)`), the context it uses and the runtime version; a value the backend cannot report is left out.
- **The account the topic runs on and its usage limits** — the account of the running agent (with none running, the one its next start
  uses), named and described as in `/accounts`, with its usage in exactly the `/limits` wording: a Claude subscription's 5-hour and
  weekly windows (and Fable's, on an account that has that window), `(stale)` when the last read could not refresh them, `⛔ at its
  limit until …` while the limit holds; an account billed to API credits shows what it spent through the bot and its credit; an
  OpenCode account on a ChatGPT subscription shows its windows, another subscription says the bot does not read its limits, an API key
  shows none. An account never read yet says `⏱ no usage figures yet`; one that cannot work says why, as `/limits` does (`🔑 sign-in
  expired`, `🔑 not signed in`, `🔑 refused by the API (401/403)`, `🚫 its organization turned it off`). A switch that waits for the
  agent's turn to end is one `↪` line. When something is wrong — at its limit, API credits used up, cannot work — the block ends with
  `Switch: /limits` (`Sign in again or switch: /limits` where a new sign-in mends it). An OpenCode topic whose model is not known yet
  says the account is not known; a topic with no agent, or a terminal, has no account block. The figures are refreshed when you send
  `/status` (a reading less than a minute old is kept); a slow usage server holds the answer at most 2 seconds. `/limits` shows every
  account.
- **Workers** — while workers the agent watches run (see [`/topic_status`](#topic_status)), each with how long ago its watch was armed,
  also when the agent itself sleeps; the pinned banner then reads `⚪ idle · ⏳ workers: 2`.
- **The topic** — its folder by its full path (an unbound topic: `📁 Folder: none — pick one with /bind`), its view and the instance
  timezone.

In General: a global view of all topics and the active agents, a topic with running workers marked `⚪ stopped · ⏳ workers: 2`.
Once General has a folder of its own (its first agent start, or a `/bind` there), the report above comes first, about
General's conversation, and the other topics follow as a second message (none with no other topic).

Sent bare, `/status` answers at once even while the topic runs a long command such as [`/compact`](#compact) or [`/sleep`](#sleep) (see [`/limits`](#limits)).

### `/output`

Last 500 lines of agent output (sent as at most 5 chunks; the overflow is reported as omitted).

### `/c`, `/y`, `/n`

Ctrl+C / "y" / "n"

### `/enter`, `/up`, `/down`, `/tab`

tmux key passthrough.

### `/interrupt`, `/esc`, `/escape`

Interrupt the running turn — Claude gets a raw Escape (which also dismisses a selector), OpenCode aborts the generation; the conversation stays and your next message steers the agent. On OpenCode it also stops a message of yours that is still on its way to the agent, and the topic says that it did not reach it. An open question of the agent stays open, and you can still answer it ([The agent's questions](#the-agents-questions)). A pending sign-in, account-name prompt or `/topic` wizard is cancelled first instead (the agent is not interrupted). The menu of ways to sign in on OpenCode loses its buttons. Not supported in a `/terminal` topic.

### `/schedule`

Schedule a prompt in free text — the agent parses the time and owns the job.

#### Scheduler

A topic can have scheduled prompts: at fire time the bot posts the prompt
into the topic, pins the announcement (pins accumulate as run history),
waits for a busy agent to go idle (up to 10 min, rather than interrupting
live work) and delivers it — reusing the active session or starting one
with the thread's last-used backend.

- `/schedule <free text>` is a thin wrapper — the bot owns no date parsing.
  The agent interviews you (bare `/schedule`) or parses "every day at 9" /
  "tomorrow 15:00" itself, then calls the bot-injected `schedule_create` /
  `schedule_list` / `schedule_cancel` MCP tools (cron, one-shot, or
  N-times; min interval 5 min; up to 30 agent jobs per topic — reminders are
  counted separately, see [`/reminders`](#reminders)). When the agent does not
  start, the topic says why and that your request did not reach it.
- Charness tells the agent to create the job before saying it’s watching for a release or a reply to a comment, or promising a reminder.
- Restart-safe: timers re-arm at boot; a run missed during downtime fires
  one catch-up annotated with the missed time.
- **When the woken agent has nothing to say** — a scheduled prompt such as «every hour check the deploy, say only if it is broken» — it may simply end its turn: in a topic that shows answers the run closes without a word, with no reminder and no «could not finish» notice (a message of yours that the agent leaves unanswered is still followed up).
- **In a topic that shows answers, a run belongs to the request it was set up for.** A watch the agent armed while working on your message wakes it as part of that request, so its result arrives as the answer to your message, not under a separate «scheduled run». A run with no such request opens one of its own. Once the agent told you «working on it» there, the next run continues that same request instead of replacing it, and silence after that is followed up as for any request.
- **In a Jira issue** the agent has the same `schedule_*` tools, but the bot posts NOTHING there — no announcement, no check alert,
  no status line: a Jira comment always notifies the requester and the issue's watchers. A fire wakes the issue's agent, which
  answers in comments (`answer_request`) only when it has a result the requester needs. An agent that launched a worker and armed
  its watch is not reminded or given up on while the watch passes; it is woken in the issue when the worker is done. Nothing reminds
  an issue's agent on a clock: while its own background command, sub-agent or scheduled wake-up runs it is left alone too (for up to
  6 hours after its last prompt or reminder — its own notes do not extend that — and never while a requester's comment waits for its
  answer), and that work's end wakes it. An agent that ends its turn with a progress note and nothing set to wake it gets one nudge at once; if its next
  turn ends the same way, the issue gets a comment that the AI stopped without a final answer and goes back to the requester.
- Leaving a folder pauses the topic's scheduled prompts; `/bind` resumes
  them (an expired one-shot is dropped). Reminders keep running — see
  [`/reminders`](#reminders). Run history: `DATA_DIR/scheduler-runs.jsonl`.
- **What a topic sees.** A scheduled run is announced by one silent line — «⏰ Scheduled: Nightly build · every day at 02:00» (plus «— missed at 02:00, catching up» for a catch-up run) — with the prompt folded under it in an expandable quotation, so the instruction to the agent is there when you want it and out of the way when you do not. Nothing a schedule or a check posts is pinned (the agent's questions still are); `/reminders` stay pinned on purpose, to pierce a muted topic. The schedule is said in your language and never as a cron expression: «every day at 02:00», «every 5 min», or — for a shape no wording fits, such as twice a day — «next: 2026-06-07 18:00». The agent's confirmation of a new schedule is one line (`Scheduled "Nightly build": daily at 02:00; next: 2026-06-07 02:00`) plus the id it cancels by.
- **Checks (watchdogs).** `schedule_create` also takes a `checkCommand` (with a cron schedule): the bot runs the command in the topic's bound folder on schedule and stays silent while it exits 0; on the first failure after a pass (or the first one after a wake that never reached the agent — the agent's process was starting or stopping and dropped it, or no session was left) it says so in one silent line — «🔔 Check "API health" fired — waking the agent.» with the failure and the output tail folded under it, never the command — and wakes the agent with the job's prompt, the exit code and the tail of the output (not the command: the agent wrote it, and `schedule_list` shows it). When the check passes again the topic gets «✅ Check "API health" is back to normal.» (for a worker watch: «✅ Worker "builder S2" is working again.»). A watch on a detached worker (a check with a `statusWorkerRunDir`) reads «✅ Worker "builder S2" finished (2 h 5 min).» when the worker's process is gone, «⚠️ Worker "builder S2" has been silent for 45 min. Checking whether it hung.» when its run directory stopped changing, or «⚠️ Worker "builder S2" has been running 2 h 30 min without a report. Checking on it.» when 2 h 30 min have passed since the agent armed the watch (the agent `touch`es a `watch-armed` file in the run directory right before it arms the watch, and again when it looked and found the worker fine — the same watch then goes on; a run far over its normal time is a problem to look at now). Checks survive bot restarts. A check with a status source (`statusWorkerRunDir` — a detached worker's run directory — or `statusCommand`, plus `statusEveryMinutes`, 5–240, default 15) also keeps the topic alive while it passes: the bot itself posts one short silent line (`⏳ builder S2 · works 30 min · now: <the worker's last action>`) every interval and deletes the previous one, without waking the agent. Only a topic that shows the agent's stream gets it (not the answers-only view, not a Jira issue); the line is deleted when the check fails, is cancelled, or the topic leaves its folder (`/bind`). A check that tests a worker's process with `kill -0 <pid>` counts as a worker watch too (the topic shows ⏳ while it passes), and when the agent arms such a check without a status source, the bot takes the run directory from the command's first `find` folder (never one with `$`, a backtick, a glob `*` / `?` / `[` or a leading `~`), adds the 15-minute status line and says so in its answer.

### `/stt`

Voice recognition, from any topic (General included); instance-wide, applied to the next voice note — no restart. The main screen holds only what applies to recognition as a whole: the ordered list of **engines** (the first that works answers; when one fails the next takes over) — one full-width button each (`1. GigaAM (local) · running · 10s+25% · ✓` — name, the local engine's short state, timeout `base s + % of the voice`, ✓ usable / ✗ disabled or skipped) — then «➕ Add engine», «🌐 Language» (auto or `ru en uk de fr es`) and «✖️ Close». A tap on an engine opens its **card**: ⬆️ Up / ⬇️ Down, ✅ Use / 🚫 Don't use, ⏱ Timeout (presets), then what the kind adds — 🔑 key for **Groq**, **OpenAI** or a **custom** OpenAI-compatible server (its address, a base like `http://host:8000` is completed; then «does it need a key?»), and 🗑 Remove. A pasted key is deleted from the topic the moment it is accepted, never shown again and kept out of the logs; an address with a login in it is refused. **GigaAM (local)** (Russian only, runs on this machine) is added through «➕ Add engine» like the others: installed, it joins the list at once; not installed, a confirmation (≈ 400 MB on disk; ≈ 0.5 GB RAM while it runs, up to ≈ 0.9 GB on a long voice, nothing while stopped) leads to the install with a live progress message, and the message becomes its card. Its card holds everything local: the status line (ready · running / stopped / paused after failed starts / installing / not installed), «⏱ Exit after idle» (5 / 15 / 30 / 60 min or never), «⚙️ Workers» (1 / 2 / 4 / 8), «🔄 Try again now» (while paused), «Remove from list» (the files stay) and «🗑 Remove model files». Everything lives in one file, `stt.json` — see [Voice input](../SETUP.md#voice-input). `/voice` and `/speech` are hidden aliases.

### `/todo`

The agent's published todo list for this topic: in work, the queue in order, done today, and the project it shares a board with («Project ▸»: automatic, join another topic's project, own project). In General: every project's board and the settings. Read-only — tell the agent to change a list.

#### Shared todo lists

Each conversation — a Telegram topic or a Jira issue — keeps a short published todo list: what its agent is
working on now, what is queued and in what order, and what it finished. Stand-up level: a few task-sized items,
never the agent's micro-steps. The agent keeps it itself through the bot's `todo_update` tool (its instructions ask
it to add an item **before** it starts any task, its own fixes included, and to close it as soon as it is done);
nothing is ever removed silently — an item is closed as done or dropped.

`/todo` in a topic shows its list:

```
📋 Todo — flows-speedup

▶ In work
   Speed up limits flow tests (src/__tests__/limits*) — since 13:05

▷ Queue
   1. Shorten the Jira poll window
   2. Bump tsx

✓ Done today
   Fix .env leak in envLoader — 12:40
```

The view is read-only: to change the list, tell the agent. The list belongs to the topic, not to the session —
`/new`, `/quit`, switching backends and restarting the bot keep it. When the agent sends its final answer while its
list still shows work in progress it did not touch, the bot reminds it (in the tool result) to record what changed.
The lists live in `DATA_DIR/todos/`; items closed more than 30 days ago move to `DATA_DIR/todos/archive/`.

**Projects: the agents of one repository see each other's lists.** Topics whose folders are checkouts or worktrees
of the same git repository (found by its first commit, so a clone with another remote counts too) form one project;
two topics on one folder are always together, and a folder that is no git checkout is a project of its own. Every
prompt the bot hands an agent then carries the **project board** — on a fresh context (a new session, a wake-up after
the session slept, a compaction, `/clear`) the whole board and the agent's own list, later only the topics whose list
changed since the agent last saw them, and nothing when none did:

```
[Project board · charness · 2 other topics]
#flows-speedup (charness) — active 2 min ago
  ▶ Speed up limits flow tests (src/__tests__/limits*) — since 13:05
  ▷ queue: 1. Shorten the Jira poll window · 2. Bump tsx (+3 more)
  ✓ 2026-10-24: Fix .env leak in envLoader (12:40)
#docs (notes) — asleep since 11:02, list 3 h old
  ▶ README "how it works" section
```

The agent's own `todo_update` answers with the board's changes too, so every update is an overlap check; of its own
list it repeats only the items that call changed (a queued one with its place) and the counts — the agent wrote the
rest itself, and `todo_read` shows the whole list. A change in another topic
never wakes an agent by itself: an idle or sleeping agent learns of it at its next prompt or update, and a **working**
one in the middle of its turn — Claude with the result of its next tool call (a hook the bot adds to every Claude
session it starts), OpenCode as a short message it reads between steps. The board is capped (five items of
each kind per topic, about 3000 characters, the most recently active topics first); the agent can read the whole of
it with `todo_read`. **`/todo` → Project ▸** in a topic overrides the grouping: join another topic's project, keep
an own project, or go back to automatic. A Jira conversation is on the board too, named by its issue key and summary
(the summary only when the trusted group would show it); `jira.json` projects list their repositories in `repos` to
share a board with the topics on them ([Jira setup](../SETUP.md#jira-setup)).

**`/todo` in General** lists every project with its topics: what each has in work, whether it sleeps, how long its
queue is.

**A list that went stale is pointed out to the agent.** Once an agent has worked for an hour (counted from the end of
the first turn after its last update; a topic that was quiet for days is not reminded on its first turn) without
updating its list, the next prompt it gets — from you, a scheduled run, a "continue" — carries one line asking it to
update it. An agent that keeps working with no prompt reaching it (its own background tasks) gets the reminder as a
short prompt of its own, at the end of a turn — never into a running turn, never by waking a sleeping session (a
topic on the per-turn Claude backend sleeps after every turn, so it gets the line with its next prompt only), and
never while a request waits for its answer, a usage limit holds the topic or the topic runs on an account billed to
API credits. After two reminders in a row without an update the bot stays silent until the agent updates or someone
writes in the topic. The reminder itself is never posted to the topic; a standalone one shows the typing indicator
while the agent reads it, and what the agent writes in that turn (usually nothing) is relayed as usual.

**`/todo` in General → Settings** turns the shared lists off for the whole instance (agents are then not offered the
tool) and sets the reminder's interval (off, 30 min, 1 h, 2 h, 4 h). An instance without a General topic sets the
same in `settings.json` ([Instance settings](../SETUP.md#instance-settings-settingsjson)).

### `/reminders`

Reminders set with buttons only — the bot posts and pins them itself, with no agent involved; works in any topic, bound or not.

#### Reminders

A reminder is the bot's own notification, not a job for an agent: at the due
time the bot posts your text into the topic and pins it — and the pin is what
notifies you through a muted topic. Nothing is started and nothing is
interrupted, so reminders work in **any** topic, with or without a bound
folder and with or without a running agent.

`/reminders` opens a hub with «➕ Add», «📋 List (N)» and «✕ Close». Add walks
four steps, all in the same message:

1. **How often** — once, every day, weekdays, weekly, monthly.
2. **Which day** — a date (today / tomorrow / a date grid), a weekday, or a
   day of the month. Skipped for "every day" and "weekdays".
3. **What time** — four quick presets, or «🕐 Other time» → the hour, then
   the minutes in 5-minute steps.
4. **The text** — type it or send a voice note, up to 1000 characters.

Steps 1–3 are buttons only: the reminder text is the one thing you type.
`‹ Back` changes a pick, `✕ Cancel` drops the wizard, and any command cancels
it (a bare `/limits`, `/status`, `/whoami` or `/help` excepted). Picking a time that has already passed says so instead of quietly moving
the reminder to tomorrow, and a text over the limit is refused with nothing
saved — send a shorter one and the reminder is created from that.

The finished reminder shows when it fires, its text and its next run. «📋
List» pages through the topic's reminders (8 per page); tapping one opens it
with a «🗑 Delete» button — the card shows exactly what you are deleting, so
there is no extra confirmation step. A topic holds up to 100 reminders — counted
separately from the agent's scheduled prompts, so neither takes slots from the
other — and they survive a restart, with one missed while the bot was down firing
a single catch-up.

Reminders are yours, not the agent's: the scheduling tools an agent can call
do not see them, so it can neither list nor delete them.

### `/clear_messages`

Delete bot messages in this topic (up to 48h, Telegram limit). An open question of the agent is posted again at once, without a notification, so it can still be answered.

### `/clear`

Forwarded to the agent (Claude wipes context; OpenCode plain text) — not a bot command anymore. Also purges the topic's file-intake dir.

### `/compact`

Compact the agent's context — a real, confirmed compaction on OpenCode and on the default (stream) Claude backend; the tmux Claude backend has the literal command forwarded (its TUI compacts); terminal: not supported. The topic says that a compaction starts only when it does, below what the agent wrote before it; while the agent works you only read that it is busy. While it runs, a bare [`/limits`](#limits), `/status`, `/whoami` or `/help` still answers; any other message waits for it. On OpenCode it waits for 30 seconds at most, so `/esc` can stop a slow compaction; a prompt sent after that is read once the compaction is over, and another `/compact` is told that the context is still being compacted. However long the model takes, the compaction is called failed only when it failed; one you interrupted yourself is reported as stopped.

### `/compact_on_idle`

Look for the timer, growth threshold and Claude context window in Telegram’s command menu or in `/help` in General or a bound topic.

Toggle auto-compaction after ~55 min idle and a set time after the last message from a person (Enable/Disable picker; `AGENT_IDLE_MINUTES` sets the idle window; choose the timer and Claude context cap per topic) and set **how much the context must have grown for it to be worth it**. Per topic; run it in **General** to set the default for all topics. On by default. **All as in General** clears every choice marked “only here” (on/off, timer, growth, cap, summary and self-review), even those hidden on the current backend. Choices survive `/new`, `/quit` and restarts. **An idle compaction runs only when the conversation's context has grown by at least the threshold — 30 000 tokens by default — since what its first model call after the last compaction saw** (the compacted summary, every instruction and skill loaded again and the prompt — so that is the size to measure from, whatever the first task then read; a conversation never compacted measures from its first call, and one the bot has only just started to watch from its real history, not from today; the context is read at the idle mark itself, a sleeping topic from its transcript, and again from the new start when the CLI or OpenCode compacted by itself). When it has not grown that much there is nothing worth compressing: a Claude topic that goes to sleep shows both the growth and the threshold. Choose `+10k`, `+20k`, `+30k` or `+50k` on the first growth row, or `+100k` on the next (✓ marks the active threshold); any other value is typed after the command — `/compact_on_idle 45000`, `/compact_on_idle 45k` (0 to 1 000 000; `0` compacts at every idle mark after a new turn). In a topic it is that topic's own value — it can be set in a sleeping topic too —, in General the default of every topic that has none. Each idle compaction posts one short notice, followed by the agent's [self-review](#compact_self_review) (when it found any mistakes); the picker's «Summary: yes» / «Summary: no» row (the `/compact_summary` switch) adds the agent's full summary instead of that section alone, and its «Self-review: yes» / «Self-review: no» row is the [`/compact_self_review`](#compact_self_review) switch. It does not matter who woke the conversation: a topic that only its own checks and worker watches wake is compacted again before it goes back to sleep once its context has grown enough, and not otherwise. An open question of the agent holds none of this back: it keeps its buttons, and the summary names it ([The agent's questions](#the-agents-questions)). On the json-stream backends the idle mark also STOPS the agent process, compaction or not — the topic sleeps and your next message resumes it (`/status` says so). **The compaction happens only AT the idle mark**, while the prompt cache is still warm, and never later: when the agent's process is still working then, the bot skips the compaction and never compacts that stretch later — it only looks again, at each idle window, to stop the process once the work is over or its time runs out (see [Backends](backends.md)). If the agent's background work (a command, a monitor, a sub-agent) is what is still running, or a message it has not taken in, the topic gets ONE silent line saying what; a turn that is merely still running holds the mark without a line, its end opens a new idle period. A bot that was down past the idle window does not compact when it comes back either: it only stops the idle processes. The agent's next turn starts a new idle period, whose mark compacts again. The bot's console names which signal held the process (`working (busy turn, unconsumed input 2, …)`).

**💤 Asleep without compacting.** When a json-stream Claude process actually stays asleep after an automatic stop, a silent line explains why: idle compaction is off, the account reached its limit, there were no new answers, growth fell short, an attempt failed, the warm-cache window passed, or growth could not be measured. No extra line if a compaction already covered the last answer or this pause already has a skip notice. Each new explanation replaces the previous one in this conversation when Telegram permits deletion (usually within 48 hours). Starting a new conversation leaves the old message alone. This does not apply to `/sleep` or per-turn Claude.

**Claude Code's own early compaction is held back while this is on.** Claude Code may compact a 1M-context model by itself at about 400k tokens («Autocompact is on auto, near 400k, for your 1M models»), which would cut a topic's session short long before the bot's idle compaction is due. So a Claude topic with idle compaction on starts its agent (json-stream and per-turn backends) with Claude Code's `autoCompactWindow` setting at the model's full context window, passed in the bot's own launch settings — your settings files are never rewritten, and the agent's own workers (a `claude` it starts itself) keep Claude Code's default. Claude Code then compacts by itself only as the context nears the model's full window. Not when you set a window size yourself: a number as `autoCompactWindow` in your Claude settings (user, project, local — in the bound folder, or at its repository's root as Claude Code finds it: the main checkout of a linked worktree, never your home folder or a folder you do not own — or managed; top level or per model under `modelSettings`) or a `CLAUDE_CODE_AUTO_COMPACT_WINDOW` variable wins. `"auto"` there is Claude Code's own default — the one that compacts at about 400k, which its «Autocompact is on auto…» notice writes when you tap it — so it does not count as your size: the topic still gets the full window. The one exception is your organization's **managed** settings: they rank above the bot's launch settings, so a managed `"auto"` keeps Claude Code's own window, and the bot does not get round it. Idle compaction off without a cap → Claude Code's own window. A change applies from the agent's next start (after an idle stop, in a new session or on a model change).

**Compaction 30 minutes after your last message, workers or not.** An agent that orchestrates workers is woken by them every few minutes, so it may never sit idle for 55 minutes. So a Claude or OpenCode conversation is also compacted a set time after the last message from a **person** — a message, a command, a voice note, a file, an answer to its question, or a Jira requester's comment —, whatever the agent, its scheduled runs and its workers did since: at its first idle moment after that (no turn running, the agent's own background work done; a worker it started on its own does not count), at least 2 minutes after its last turn ended, when its context grew by the threshold above, and at most once per that time. It acts only on an agent whose process runs and whose prompt cache is still warm (its model was called within the last 55 minutes): a sleeping topic is never woken for it. Choose 15, 30, 45, 60 or 120 minutes or **No timer** in a json-stream Claude or OpenCode topic or in General (`compaction.idleMinutes` in [`settings.json`](../SETUP.md#instance-settings-settingsjson), 0–240). A change rechecks the saved clock immediately. No timer leaves only the ~55-minute mark; Disable turns both off. A quiet Claude process still sleeps at ~55 minutes, even with a longer timer. Per-turn Claude stops after each turn and has no timer; Jira follows General. It posts the same short notice as the idle compaction; in a Jira issue it is silent.

**The context cap.** A topic can choose `200k`, `400k`, `600k` or `1000k` (an explicit full window even if General sets a lower cap). The model’s own smaller window still wins. In General the last button removes the cap: `1000k` when enabled, `Auto` when disabled. General’s default (`compaction.contextCapTokens` in `settings.json`, any value from 100 000 to 1 000 000; none by default) sets how far a Claude conversation's context may grow: every agent the bot starts (json-stream and per-turn) gets that many tokens as Claude Code's `autoCompactWindow`, whether idle compaction is on or not, and Claude Code compacts by itself when the context nears it. A smaller window size of your own (as above) keeps its own — set at the top level, for every model; set for one model under `modelSettings`, for that model only (capped like any size; the other models get the cap, or your smaller top-level size); managed settings still win; the agent's own workers keep Claude Code's default. A running agent read its window when it started, so a new cap reaches it at its next start: one that is still running under another window is compacted at its next mark after your last message (even if it grew less than the threshold) and then stopped — never while it works —, and its next message starts it under the cap. Changing a cap rechecks the timer too (spread over several minutes for General). OpenCode follows its model's window; a saved cap waits for a switch back to Claude.

### `/compact_summary`

Toggle posting the agent's full summary after a compaction — `/compact`, the idle compaction and the agent's own `compact_conversation` (Enable/Disable picker). Every compaction summary — also the one the agent CLI or OpenCode makes by itself when the context overflows — opens with the open work of the whole session (what was worked on at any point in it, not only in the latest topic, what of that is still unfinished, and what you put off for later, plus the questions still open with their message ids, so a later reminder replies to the question), carried over from one compaction to the next until it is done or dropped, and ends with a numbered checklist of what the agent does next, whose first item names the skills it had loaded («skills in force», to be loaded again only if they were not restored). Per topic; run it in **General** to set the default for all topics. Off by default: a compaction ends in a short line. On OpenCode it also hides the summary OpenCode streams itself.

**After every compaction the agent gets its skills back by itself.** Right after a compaction — `/compact`, the idle one, the agent's `compact_conversation`, and the one the agent CLI or OpenCode makes by itself in the middle of a turn — the bot puts the full current text of every skill the agent had loaded in that conversation back into its context, before its next step, and tells it not to load them again; nobody has to write a message for it. On Claude Code 2.1.347 and newer a skill the CLI puts back by itself, unchanged since it was loaded, is only named («already in your context»), so its text is not there twice; one the CLI puts back but that has changed since the agent loaded it gets only its changed lines (a change of blank space only counts as none; a skill rewritten so much that the changes are no shorter than it comes back whole); one deleted since is still put back by the CLI — only `/clear` would stop that — so the agent is told not to follow it any more. Each skill comes back with its folder and the full path of its skill file (`SKILL.md`, the file its text was read from; on OpenCode the one OpenCode reports for that skill), so an agent asked to change a skill edits the right file. On Claude Code a long restore comes in several numbered parts, and they reach the agent in order. A skill that was deleted since (or one of the bot's own skills while [`/bot_skills`](#bot_skills) is off for that agent) is named as not available; on OpenCode a skill already in the agent's context (loaded after the summary) is only named, and a name only the summary lists — with no load of it in the session's history — gets a «load it» line rather than its text. None of it is shown in the topic, and neither is the summary's machine-readable list of the skills (with the summary shown you see the checklist that names them). It survives a stopped agent, a restart of the bot and a restart of the OpenCode server. Cost: the full text of every skill given back, once per compaction (a 25 KB skill is about 7,000 tokens) — on Claude Code only the skills the CLI does not put back itself: Claude Code (2.1.347, measured) re-attaches the skills of its previous compaction, also after the agent was stopped and resumed, plus those loaded by the running agent process — the bot hands each agent process the time it launched it, so a skill that process loaded is only named already at its first compaction; one an earlier process loaded, with no compaction since, is lost to the CLI and comes back whole; an older Claude Code (2.1.322 could drop a skill from what it put back) gets every skill whole. The text sits at a fixed place, so later requests read it from the prompt cache. Not covered: the deprecated tmux Claude backend (the summary there still asks the agent to load its skills again), and an agent started before the update until it is stopped and started again (the idle stop does that within an hour).

**A dev warning when a compaction gives the agent a skill twice (off by default).** After every compaction the bot checks what actually reached the agent — on Claude Code (stream and per-turn) its transcript a few seconds later: Claude Code's own copy of each skill beside the bot's restore; on OpenCode the messages sent to the model, seen by the bot's plugin as it adds the restore. A skill whose full text is there twice is written to the bot's log every time; with the warning on, the topic also gets ONE silent line naming the skills and the extra tokens, roughly («⚠️ Dev warning: this compaction gave the agent the same skill twice: …»), at most once per compaction, never pinned — nothing to do right away; seen often, it means a Claude Code or OpenCode update brought the double copy back: tell the bot's developers. A copy Claude Code cut short (older versions keep only the start of a long skill) is no second copy. General's picker row «⚠️ Warnings on» · «Warnings off» switches it for all topics (`compaction.skillsGivenTwiceAlert` in `settings.json`); only General shows this setting. It is a safety net: with the restore above nothing measured gives a skill twice; on a Claude Code older than 2.1.347 a skill the CLI puts back whole beside the bot's copy does show.

**The agent's self-review — its mistakes that better instructions could prevent — is shown even when the summary is hidden** (unless you switched it off with [`/compact_self_review`](#compact_self_review)). Every compaction summary also carries a section, the self-review, where the agent lists its mistakes in that session — repeated ones above all — that a change to its standing instructions (rules, skills, `CLAUDE.md` / `AGENTS.md`) could have prevented, each with the concrete change and where it would go, in the language of the conversation; the agent only *proposes* them and never edits instructions on its own. The bot posts that section as its own message (under «💡 Agent self-review: what to change in the instructions so the mistakes are not repeated») after `/compact`, the idle compaction, the agent's `compact_conversation` and the compaction the agent CLI or OpenCode makes by itself at a context overflow — with the full summary hidden. With the full summary shown the section is inside it, under the same heading, and is not posted a second time (the marker lines the agent writes around it are never shown, on OpenCode too); when the agent found nothing to report, nothing is posted and no heading appears. **Each proposal is posted once per topic:** the agent carries the ones you have not answered from summary to summary, so the bot remembers what it posted in the topic (over a restart too) and later posts only the new items, under the agent's own numbers — or no message at all when there are none. An item that comes back shortened, with one more example, or with other counters and dates counts as the same one and stays silent; only one that shares little of its wording with what was posted is posted again. A full summary, when shown, always holds the whole list. Not covered: the deprecated tmux Claude backend (its TUI runs the compaction and the bot gets no completion to read the summary from).

### `/compact_self_review`

Switch the agent's **self-review** on a compaction — the section of the summary where it lists its mistakes and what to change in its instructions — on or off (Enable/Disable picker; typed `on` / `off` apply at once; the same switch is a «Self-review: yes» / «Self-review: no» row on the [`/compact_on_idle`](#compact_on_idle) picker). Per topic; run it in **General** to set the default for all topics. On by default — the self-review is what [`/compact_summary`](#compact_summary) describes: the mistakes the agent made in the session that a change to its instructions could have prevented, each with the change proposed, posted as its own message even when the summary is hidden, and only when it holds something the topic was not shown yet.

**Off means the agent is not asked for it at all, and nothing is posted.** The request leaves every compaction's prompt — `/compact`, the idle compaction, the agent's `compact_conversation`, and the compaction the agent CLI or OpenCode makes by itself when the context overflows — so no tokens are spent on the self-review; the loaded skills and the next-steps checklist that end the summary stay, and so does the skills restore after the compaction. The bot keeps a small flag per agent session (a parked one too) for the compactions the CLI and OpenCode start themselves, so switching it takes effect at once, also in an agent that is already running; an OpenCode sub-agent (Task) session follows the topic it works for. The Claude sessions' flags that nobody owns any more are cleared at the next start of the bot; an OpenCode session's flag stays until a topic uses that session again (the folder is shared by every OpenCode of the account). An agent process that was already running when you updated keeps its old compaction hook, which still asks for the self-review (`/compact` included) until it is stopped and started again (the idle stop does that within an hour).

### `/bot_skills`

Switch the skills Charness gives its agents on or off. In **General**: On / Off for the whole instance (the screen shows the value in force; `"botSkills"` in `settings.json` is the default while General never chose, ON when nothing says otherwise). In a topic: On / Off / «As in General (value)», the current choice marked ✓. One-shot picker — a tap turns it into the confirmation; typed `on` / `off` (and `general` in a topic) apply at once. A running agent keeps its skills until its next start. On an OpenCode topic the skills stay listed (one server serves every topic); only the hint to load the manager changes. The last row, **🛠 Worker models**, opens [`/workers`](#workers) as a message of its own; the picker stays as it is.

#### Skills the bot gives its agents

Every agent session the bot starts — Claude Code or OpenCode, in a topic or a
Jira conversation — also gets four skills that ship with Charness
(`agent-plugin/`):

- `charness-orchestration` — what the bot adds to a manager skill when an agent
  drives detached workers: a bot check per worker that wakes the agent when the
  worker exits, stops writing for 45 minutes OR has run 2 h 30 min since it was
  armed without a report (a finished worker fires it too; nothing it posts is pinned), the bot's accounts, and how to reach you. It is an
  add-on: the delivery loop (review, parallel work, finishing) is the manager
  skill the session already has — yours or your project's;
- `charness-delivery-loop` — a small built-in delivery loop for a session that
  lists no manager skill of its own (one worktree per separately released task,
  an independent review at the finish, one worker on a shared resource at a time);
- `charness-delegate-claude` / `charness-delegate-opencode` — launching,
  watching and resuming a detached `claude -p` / `opencode run` worker.

The skills name no model or effort for a worker. They follow one order: what you
named for the worker (in the conversation, a plan, a brief or your own
instructions), then a delegate skill of yours or of the project that names the
role's model, then the bot's default for the role — your [`/workers`](#workers)
setting, which the agent asks `claude_profiles` for — then the CLI and model the
conversation itself runs on.

Claude Code lists them as `charness:charness-orchestration`, …; OpenCode by their
names. Your own and your projects' skills stay as they are, and your sessions
outside the bot do not get these. For Claude Code the bot passes
`--plugin-dir`; for OpenCode it starts its server with `OPENCODE_CONFIG_DIR`
naming a folder in `DATA_DIR` — if you set `OPENCODE_CONFIG_DIR` yourself, yours
is kept and OpenCode topics go without these skills. They update with the bot.

They can be switched off with `/bot_skills` (in General for the instance, in a topic for that topic). The value is read in this
order, the first that is set wins: the topic's own choice, General's value, `"botSkills"` in [`settings.json`](../SETUP.md#instance-settings-settingsjson) (the way an instance without General — a
Jira-only one — sets it), then **on**. A Jira conversation has no choice of its own: it follows the instance value. With the
skills off a Claude conversation starts and resumes without `--plugin-dir`, and the bot MCP's instructions no longer tell its agent to
load `charness-orchestration` (the worker-watch recipe stays in `schedule_create`'s description); a running agent keeps its skills until its
next start. OpenCode has ONE server for every topic, so only the instance value counts there: the server is replaced at the bot's next
start, once nothing works in it, by one started without (or, when turned back on, with) the folder. A topic's own choice changes the
orchestration hint of its OpenCode folder only when the OpenCode server next restarts, and OpenCode topics sharing a folder share the hint
(it stays while any of them has the skills on).

### `/workers`

The model and effort of the workers your agents launch, per **role**, for the whole bot — from any topic or General (the same
values everywhere, Jira issues included). Seven roles: **Builder** (code and its tests, debugging, rework, the fixes of what a test
run found), **Builder, data storage** (a builder whose work can lose or corrupt user data: storage, DB schema and migrations, sync,
merges, backups), **Investigator** (a cause still unclear after a builder failed twice), **Reviewer**, **Mini-review** (a small diff,
applied fixes), **Planner** (and the research behind a plan) and **Test runner** (runs the suites and e2e runs, waits for a pipeline, an e2e run or
a deploy and reports; fixes nothing). Built in: Opus for every role that writes or judges — Builder at `medium`, Mini-review at
`high`, the rest at `xhigh` — and the cheapest, Haiku at `low`, for the Test runner (on OpenCode pick the provider's cheapest model
for it).

These are the bot's **defaults**: your own instructions win. A model you name in the conversation, a plan or a brief, or a delegate
skill of yours or of the project that names a role's model, is what the agent uses; the setting decides only what nothing else
names. An agent learns the value by asking `claude_profiles` with the worker's role (the answer gives the launch flags —
`claude -p --model opus --effort xhigh`, `opencode run --model openai/… --variant high` — and, for Claude, the account), so a change
reaches every agent at its next launch; a worker already running, or one resumed, keeps the model and effort of its first run.

The screen lists the roles with their values; a tap opens a role: the four Claude models (Fable, Opus, Sonnet, Haiku; a line says which versions they are now), **🔌 OpenCode
model…** (when an OpenCode provider is connected: the providers, then the provider's models page by page) and the efforts — `low` to
`max` for Claude; for OpenCode **model's default** (no variant) and the model's own variants (none when it has none). With no OpenCode
provider connected the OpenCode row says so and where to connect one. A Claude model keeps the effort
you had; another OpenCode model keeps it when it offers it. **↩ Built-in** takes a role back, **↩ All to built-in values** all of
them (each shown only when something differs). Every tap writes [`settings.json`](../SETUP.md#instance-settings-settingsjson)
`workerRoles` at once — only the roles you changed. Admin-only, like every setting. The screen warns when an OpenCode role's provider is not connected or its model
is gone (agents then launch that worker on their own model), and when the bot's skills are off ([`/bot_skills`](#bot_skills): the
agents' own skills may not ask for these values). `/worker_models` is a hidden alias.

### `/question_wait`

After how long an agent's question that nobody answered is **withdrawn**: its buttons and its pin go, and the agent is told and decides what becomes of it (see [The agent's questions](#the-agents-questions)). The agent never waits on its question, whatever is chosen here. Buttons for **1, 3, 6, 12** and **24 hours** (24 is the default), **Never withdraw**, and **My own time**; the current one is marked ✓. In **General** it sets every topic that has no choice of its own (saved as `"questionWithdrawHours"` in [`settings.json`](../SETUP.md#instance-settings-settingsjson)); in a topic it is that topic's own choice, with «As in General (after 24 hr)» to follow the default again. A tap saves and the screen re-renders in place. A change applies to the questions that are open now too, counted from the moment each was asked. Admin-only; it works without an agent.

**My own time** takes your next message: `6h`, `2d`, `1d 12h`, or a plain number for hours, from 1 hour to 30 days, with the unit words of any of the bot's languages. A time is saved and not passed on to the agent, and the bot says so. One it cannot read, or one out of the limits, gets a hint, and it keeps waiting. Any other message goes to the agent as usual and ends the step, as do «Cancel», `/esc`, any command, a new question of the agent and ten minutes.

### `/topic_status`

A mark at the **end of a topic's name** that says, in the group's topic list, what the topic's agent is doing — so you see without opening anything which topics need you. The mark comes after your own words (`Deploy ⏳`, `Деплой бота 💤`); the topic's **icon is never touched**. The first of these that holds is shown:

| Mark | When |
|---|---|
| ❓ | a question of the agent is [open](#the-agents-questions), however many |
| ❗️ | the agent cannot go on by itself: logged out, a usage-limit wait with nowhere to switch to, or it crashed / lost its conversation (until its next turn) |
| ⏳ | its turn runs (background tasks and a compaction included), or a worker it watches runs — a check the agent armed with a worker's run directory or one that tests a worker's process (`kill -0 <pid>`); a generic watchdog (free disk space, a login keep-alive) is no worker |
| 🟢 | the turn ended — the answer is there to read; it stays until the next turn, also on the per-turn backend, whose process the bot stops after every turn |
| 💤 | the bot stopped the idle process (the quiet period ran out); the conversation is kept and wakes on your next message |

The marks are ones **Telegram keeps** in a topic name: it silently drops a ✅ (and ☑️, ✔️) — at the end of the name or in the middle — so a rename to `Deploy ✅` is answered «ok» or «not modified» and the topic reads `Deploy`; «finished» is a green circle for that reason. The other marks and both counts (`⚙️N`, `📋N`) are kept. The bot does not believe a name Telegram did not keep. When Telegram answers «not modified» for a mark it does not keep, the bot does not take the mark for shown. When it answers «ok» but the name on the «renamed» line the bot gets back (and deletes) is not the one it asked for, the bot takes that stored name for what the topic shows. Either way it logs one line for the topic and does not ask for that mark again until the status or the name changes (or you touch a switch of this picker, which asks once more).

No mark: no agent yet, a closed topic, the terminal backend, or a name the bot does not know (below). Two **counts** can follow the mark, **off by default**: `⚙️N` agents at work (the topic's own agent while it works, plus each worker it watches — one watch over two workers counts two) and `📋N` tasks the agent queued in its [todo list](#shared-todo-lists) — `Deploy ⏳ ⚙️3 📋5`; a count of 0 shows nothing.

**No flashing:** a name has to be the wanted one for 20 seconds before it is written (a short reply goes straight to 🟢, a sleeping topic that wakes for a prompt goes straight to ⏳ — never a 🟢 on the way) and two renames of a topic are at least a minute apart, the latest state winning. Only ❓ appearing or going, and a switch you tap, show at once. A long name is cut at its end to fit Telegram's 128 characters — the mark is never cut; on a phone the topic list cuts a long name too, so the picker says when a name is long enough to hide its mark.

**The picker** is `/topic_status`: one button per mark and per count, ✓ on those that are on, «All off», and in a topic «As General». In **General** it sets the default of every topic (kept as `"topicStatus"` in [`settings.json`](../SETUP.md#instance-settings-settingsjson), only the switches that differ from the defaults); in a topic a tap copies the set the topic followed into the topic and flips the one switch — «As General» hands the topic back. Turning a mark off puts your own name back at once; so does leaving the folder with the leave button.

**Your own name.** The bot writes only to a topic whose own name it **knows**: from the topic's creation or your rename, from `/topic`, or from a name you confirmed. For any other topic the picker offers the name it was created with — «Is it «Deploy»?» — and one tap on **Yes, that's its name** makes it the base; General lists such topics with a button each. When you rename a topic yourself the bot reads your name without its own trailing marks (`Deploy v2 ⏳` → `Deploy v2`); the cost is that a name of yours that itself **ends** with one of these marks (`Release 🟢`) loses that ending, which the picker tells you once. The bot tells the agent and the `/topic` rows your own name, never the one with a mark. A rename you make while the bot is down is learned when it starts: after a short restart from the updates Telegram kept for it, and after a longer stop (more than a minute) the bot reads the renames among the waiting updates once before it drops the rest, as it always did (a message you typed meanwhile does not reach the agent; the topic says so and asks you to send it again). Only a rename Telegram no longer keeps — older than about 24 hours, or behind more than 5000 waiting updates — is overwritten once with the old name: rename again.

**Rights.** Renaming a topic needs the bot to be an admin with **Manage topics** (topics the bot made itself with `/topic` need nothing); the right is checked **per topic**, so one refusal never takes the marks of the topics the bot made itself. Without it no mark is written in that topic, one line per chat is logged and the picker says so; the refusal is remembered with the topic, so a restart does not try them again, and in a chat that has not given the right the bot tries again once per 5-minute round, with one topic (the oldest refused, then the next if that one has nothing to write), and goes on with the others as soon as that one succeeds. Each rename posts Telegram's «renamed the topic» line, which the bot **deletes at once** (measured: the topic shows no trace and no unread badge); without the **Delete messages** right the renames go on and the lines stay — the picker says so (a delete that fails for another reason, such as a network blip, does not count as a missing right). A rename that fails for another reason is tried again after a pause that grows with each failure; the pause is kept however often the topic changes meanwhile (only a ❓ appearing or going, and a switch you tap, go at once). General, Jira issues and terminal topics are never marked.

### `/task_agents`

The cap on tracker task agents — how many conversations of a connected tracker (Jira issues) may work on a hand-over at once, for the whole bot; an issue over it waits in one queue and starts by itself ([Jira setup](../SETUP.md#jira-setup)). In **General**: a one-shot picker 5 / 10 / 15 / 20 / 30 / No limit with the value in force marked ✓ (a tap turns it into the confirmation), or any whole number typed after the command (`/task_agents 12`; `0` or `off` = no limit, 100 the most — anything else is refused with the range). The screen names where the value comes from — set in General, `"taskAgents": { "maxConcurrent": … }` in [`settings.json`](../SETUP.md#instance-settings-settingsjson) (the default while General never chose, and the way an instance without General sets it), or the built-in 5 — and, on an instance that serves Jira, how many agents work now and how many wait; while a waiting issue has a priority, a line under it counts the waiting ones by priority, highest first (`Waiting: 3 — Highest 1, Medium 2`; an issue without one counts as «no priority»), and while a working issue is paused it ends `· paused: 1` (`Waiting: 3 · paused: 1` when none has a priority). Under it the running issues by project (`Working by project: ABC 14 · DEF 4 · GHI 2`) and the **project balance** line; in General a row **⚖️ Balance projects: On / Off** turns it on or off for the whole bot (`"taskAgents": { "projectBalance": true }` in `settings.json`; a tap turns the screen into its confirmation). With it on, a project with nothing running goes first within its priority, and its first waiting issue gets ONE comment from the AI, mentioning its requester, that offers to start now by pausing the most recently started issue of a project that runs several (never one of a higher priority, never one a person touched in the last 30 minutes): the requester replies «take the slot» — that issue is paused and this one starts — or «not urgent», and with no reply it simply waits its turn (first in its priority while its project runs nothing). The queue is ordered by the issues' Jira priority — by its place in the site's priority list, a higher one first — then oldest first: an issue waits behind every issue of its priority or a higher one that waits already, a priority changed in Jira while it waits moves it at the next poll, and a working issue is never stopped for a higher one — except for the **top level (Highest)**: a Highest issue that finds every slot in use pauses one working issue at once and starts in the same poll. The paused issue is one handed over (never a Highest one), not touched by a person since it started (a comment, a mention or a new hand-over in the last 30 minutes protects it, and so does a resume in the last 30 minutes), of a project that runs several issues if there is one, else the lowest priority, then the most recently started. It gets one comment saying so; its agent is told to reach a safe point and end its turn (a turn still running 5 minutes later is interrupted), a context over 200 000 tokens is compacted, and the process stops; its work is kept, comments written meanwhile are read when it resumes, and it resumes by itself in its own conversation — first in its priority — when a slot frees up. In a topic it only reports the value and says it is changed in General.

### `/limits`

The **switch board**: every Claude account and every OpenCode account (each provider's own sign-in in OpenCode and every named login you added in [`/accounts`](#accounts)) on one screen. The **message** carries the figures — `Usage (% used)` and an entry per account, one blank line apart, in the same wording `/accounts` uses, each account by its display name (`Main — ⏱ 5h 14% 🔄 in 3h · week 3% 🔄 in 6d`; `⛔ at its limit until …` while the account is limited; `(stale)` when the last poll could not refresh), every ChatGPT login after them, each its own entry (`openai (ChatGPT) — ⏱ 5h 12% 🔄 in 3h · week 40% 🔄 in 4d`, `Second (ChatGPT) — ⏱ 5h 91% …`); an account that **cannot work** is not dropped — its line says why, whatever it was last polled at: `work — 🔑 not signed in`, `work — 🔑 sign-in expired` (the CLI refused its login), `work — 🔑 refused by the API (401/403)`, or `work — 🚫 its organization turned it off`, and the same for a named OpenCode login (`Second — 🔑 not signed in`) —; with «Per account at once» set, a line under each Claude account says how many places it has in use and how many of the bot's wakes wait for it (`▸ in use 2 of 3 · waiting wakes 1`) —, the two automatic-switching settings' state with a link to `/limits_autoswitch`, and the caption «Choose the active model:». The **buttons** are one full-width name each — `✓ Claude · work`, `Claude · Main`, `OpenCode · openai`, `OpenCode · Second · openai` (a named login, with its provider when the name differs), `Claude · console 💳` for an account billed to API credits; a display name longer than 24 characters is cut there with `…` (the message shows it whole) — with no figure on them (the figures do not fit a phone's button); ✓ marks where the topic runs; an account that cannot work stays as a **`🔑 Claude · work`** row wherever a sign-in mends it (not signed in, expired, refused by the API) — a tap on it signs the account in again exactly like the 🔑 of [`/accounts`](#accounts) (the link, then the pasted code; the board message stays as it is), it never switches a topic or the default and the account stays out of the automatic-switching picks — and has no row where a sign-in does not mend it (its organization turned Claude subscription use off: the line says so); a named OpenCode login that is not signed in is a `🔑 OpenCode · <name> · <provider>` row whose tap signs it in, with the ✓ in front when the topic runs on it. How often agents are reminded of the limits is not on the board: it is the 🔔 setting of [`/limits_autoswitch`](#limits_autoswitch) (also [`/limits_reminders`](#limits_reminders)). **A tap on an account switches this topic**: another Claude account (the running session restarts under it, same conversation — at the end of its turn when it is working), an OpenCode account (opens that account's own model page, 10 models per page with ⛔ on a limited one; an account with one model switches at once; the pick moves the topic onto that account), the ✓ row (the model page of where the topic runs: change the model). Across backends with a conversation to hand over the bot asks first (✅ Continue / ✖️ Cancel); while a usage-limit wait is armed the tap is the limit move — the wait ends and the work continues, no question — and «⏭ Skip once» is offered. An unbound topic is told to bind a folder first. In **General** the rows choose for all topics, Claude and OpenCode separately ([below](#opencode-for-all-topics)). The limit notice names this command. The old text forms `/limits rebuild`, `/limits clear`, `/limits switch …`, `/limits wait …` still work (they are `/limits_autoswitch`'s verbs). The setup of the automatic switching is [`/limits_autoswitch`](#limits_autoswitch).

**It answers while the topic is busy.** A bare `/limits` (an optional `@botname` is fine) opens the board at once, even while the topic runs a long command such as [`/compact`](#compact) or [`/sleep`](#sleep) — normally every message of a topic waits for the one before it. Bare [`/status`](#status), [`/whoami`](#whoami) and [`/help`](#help) do the same. They only read, so they also leave a half-finished step alone (a pasted API key, a folder or topic name the bot asked for, a reminder wizard) instead of cancelling it as other commands do. A forwarded `/limits`, the forms with arguments (`/limits switch …`), the board's buttons and ordinary messages still wait their turn in the topic.

#### OpenCode for all topics

In **General** an OpenCode row of `/limits` opens that account's models («OpenCode · Second — pick the model for all topics:»; an account with one model is picked at once). The account and the model are one choice: every topic without an OpenCode choice of its own takes both, old and new ones alike; what you chose in a topic stays. A topic with a conversation goes on there with its next message — a turn under way is not cut — and a topic waiting for a usage limit goes on at once when the new account is not under it. General's own agent does not switch from Claude to OpenCode by this. **Not set** takes the choice back: topics keep what they run, new conversations start on OpenCode's defaults. The screen shows the choice in a line of its own («OpenCode for all topics: Second · gpt-5.5»). A signed-out account cannot be chosen; removing the chosen account leaves «Not set», and the question before it says so. Before a topic moves, the bot asks the account anew which models it offers: when it does not answer or no longer offers the chosen one, the topic stays where it is and says why once. It tries again with its next message after you signed an OpenCode account in through the bot (`/login`, `/accounts`), and at General's next change; after a sign-in outside the bot, choose the account in General again. A model or account you pick in a topic, and a move at a usage limit, are checked the same way.

**A pick by hand comes before a move that still waits.** While a topic has not moved to General's new account yet, a model you pick there (a button or a name of `/model`, a row of `/limits` or `/accounts`) is picked on the account the screen shows, and the topic stays on it. A `/model` message drawn before the topic moved still means the account it showed: a tap on it takes the topic back there. `/effort` changes the level only; the topic still moves with its next message. A pick of another account made while the agent works waits for the end of its turn, and a restart of the bot before that forgets it: the next message then goes to General's account.

#### Usage limits and the fallback models

When a topic's agent stops on a usage limit — a Claude account window, an
OpenAI quota through OpenCode, a Google quota spent for the day or the plan — the
bot can keep the work going somewhere else instead of waiting (a per-minute
throttle, or a reset a few minutes away, is simply retried). Two screens split
the job:
**`/limits` is the switch board** — every signed-in Claude account and every connected
OpenCode provider with its usage, one tap to move the topic there by hand — and
**`/limits_autoswitch` is the setup of the automatic switching**: ONE
instance-wide, ordered list of **fallback models** (where to go), top = preferred,
and the two settings (auto switch, wait for the reset):

- **The board.** `/limits` (see the command table) is where the notice sends you
  («The limit resets &lt;time&gt;. Switch: /limits»): a Claude account row changes the
  account (model and conversation kept), an OpenCode provider row opens its model page
  and a pick changes the model (the same session), the ✓ row changes the model of where
  the topic runs, and across backends with a conversation the bot asks first. Every
  entry point — a board row, an `/accounts` row, a model page, `/accounts use` — takes the
  one switch path, so a pick behaves the same wherever it is made. While a limit wait is
  armed a tap is the limit move: another account, another provider or model, and — on the
  limited Claude account itself — a model the limit does not cover (a Fable-only weekly limit
  does not stop `opus` or `sonnet`; the usage windows say what is exhausted) continue the work
  at once; a pick still inside the limit's scope (Fable again, or any model while the session or
  the shared weekly window is exhausted — Fable drains both too — or when the windows are unknown)
  only changes the model and the wait stays. A tap that switched answers with a short «✅ This topic runs on …».
- **OpenCode usage.** For each ChatGPT subscription (`openai` with an `oauth` record in OpenCode’s `auth.json`),
  `/limits` shows the plan beside the account name, e.g. `Work (ChatGPT Pro)` or `Work (ChatGPT)` when the plan is unknown.
  `/limits` and `/accounts` show the five-hour and weekly windows the provider reports; some plans have only a weekly window.
  Charness checks every 10 minutes and when a screen opens, caching figures in `state.json`. It never refreshes tokens.
  If a check fails, previous figures are marked stale; without figures there is no usage line.

  With [`openCodeWorkerRoot`](../SETUP.md#instance-settings-settingsjson) set, these screens and `claude_profiles` prefer the
  active OpenCode 2 worker login registered under the same ID (`default` for the store or the named login’s folder ID).
  Charness reads the worker database read-only using Node’s built-in SQLite (enabled by default from 22.13).
  If SQLite or the login is unavailable, disabled or expired, Charness uses the original login. If ChatGPT rejects
  the worker token (401/403), Charness tries a valid original login once. On success it uses that login’s plan and
  figures until the worker token changes. API keys and other subscriptions show only how they are signed in
  (`/accounts`); a model that hit a limit carries `⛔ <reset>` on its model page.

### `/limits_autoswitch`

The setup of automatic switching on a usage limit, with a short text: a title, what the topic runs on and where its settings come from, the 🔔 line, then the list's heading. **Fallback models** — an ordered list of Claude accounts (with an optional model) and OpenCode accounts with a model (a provider's own OpenCode sign-in — by the name you gave it, `OpenCode · Team · openrouter/…`, when you renamed it — or a named login: `OpenCode · Second · openai/gpt-5.5`), top = preferred, where a topic continues when its agent hits a limit. One full-width button per entry (`✓ 1. Claude · work · Opus`, `2. Claude · Main ⛔ 14:00`, `3. OpenCode · openai/gpt-5 🚫` — ✓ where the topic runs, ⛔ limited until, 🔒 not signed in, ❓ no longer offered, 💸 API credits used up, 🚫 left out of automatic switching); a tap opens that entry in the same message with ⬆️ Up / ⬇️ Down, 🚫 Don't use / ✅ Use (a left-out entry stays usable by hand through `/model` and `/accounts`), 🗑 Remove and ⬅️ Back. Below the list: «➕ Add» (an account — each Claude account, each OpenCode provider's own sign-in and every named login you added in `/accounts` — then one of that account's models; an entry of a backend the list does not use yet — an OpenCode model next to Claude accounts, or the reverse — asks first, because a limit then hands a conversation over in compacted form; including a 🚫 entry that does that asks the same way), «🔄 Fill from connected» (a draft from what is connected; entries you left out stay left out; a Claude account billed to API credits and an OpenCode account billed per use — an API key, OpenRouter included — come last and left out unless you had included them; asks first when a list exists), «🗑 Clear». The list is ONE instance-wide list and is editable from every topic. **Two settings** decide what a limit does: «🔁 Auto switch» — auto switch to a fallback model (ON by default, also with one account; the topic moves to the first entry of the list with room — an OpenCode entry included, which hands the conversation over in compacted form; turned OFF, the limit notice carries «🔁 Switch to …» buttons instead) and «⏳ Wait for reset» — wait for the reset and continue (ON by default; while a wait is armed the topic screen also offers «⏭ Skip once»). In General they are the defaults for all topics and each is one button that flips the value. In a regular topic each is one short full-width button showing the effective value (`🔁 Auto switch: ON`; one line of text above the list says where each value comes from — `🔁 as in General · ⏳ set for this topic · 🔔 as in General`); a tap opens the setting in the same message with ON / OFF / «As in General (<the General value>)» — the topic's own choice marked ✓ — and ⬅️ Back, and a choice applies and returns to the screen. A third button, **«🔔 Reminders: every 1 h»**, is how often an agent that launches workers is told which account its next worker should use and when the limits reset (the [`/limits_reminders`](#limits_reminders) value; one line of the text says so): in General and in a topic alike it opens a sub-menu in the same message — every 1 h / 2 h / 4 h / Off, in a topic also «As in General (<the General value>)», ✓ on the choice in force, ⬅️ Back — and a choice applies and returns to the screen. Switch ON: the topic moves to the first available entry at once. OFF: buttons on the notice, and if none is pressed the bot waits for the reset (waiting ON); both OFF: it only reports the limit. When every enabled entry, the current one included, is limited, the wait ends at the EARLIEST reset and the topic continues on that entry (the notice names it and the time). Text forms: `/limits_autoswitch rebuild`, `/limits_autoswitch clear`, `/limits_autoswitch switch on|off|same`, `/limits_autoswitch wait on|off|same` (the same verbs work after `/limits`). `/fallback` and `/auto_continue_limits [on|off]` still work as hidden aliases. **In General, two more rows** set the load the bot lets onto the accounts (one line of the text explains each): «👥 Per account at once» — Off, 2, 3, 4, 5, 8 — the places one Claude account takes at once (running turns, detached workers, picks held for a worker about to start), and «🧩 Workers per conversation» — Off, 2, 3, 5 — the detached workers one topic or issue runs at once; ✓ marks the value in force, and a value set by hand in `settings.json` (`accountLoad`, 0–20) that has no button shows as its own ✓ button. A tap applies and re-renders the screen. What each does: [*Which account for a child process*](#accounts). A conversation that is not a Telegram topic (a Jira issue) follows the list and General's two values — it has no choice of its own. A Claude account that is signed out or whose sign-in the CLI refuses is not a limit: the conversation leaves it at once whatever the two settings say, for the account the list (else the soonest weekly reset) names — see [*An account that is signed out or refused*](#accounts). The board that switches a topic by hand is [`/limits`](#limits).

#### Fallback models and automatic switching

- **Waiting out a limit.** When the agent hits a usage / session limit the bot reads the reset time out of the error (honouring the timezone the provider quotes; a mere warning such as `Approaching session limit · resets …` or the switch onto extra usage is not a limit), waits, then tells the agent to continue by itself and pins the "work resumed" message so a muted topic still notifies you; `/limits_autoswitch` turns waiting off per topic and `/limits` skips a single resume.
- **No herd after a reset.** Every wake the bot starts by itself of a sleeping Claude conversation — a limit wait's resume, a scheduled run, a reminder of an open request, the resume of a conversation that waited for an account — waits its turn: at most one per account every two minutes, a Jira issue of a higher priority first, then the one that waited longest, and onto another account of the list with room when its own has none (with auto switch ON; the conversation then stays there). A topic you put on an account yourself (`/limits`, `/accounts`), or whose auto switch is OFF, keeps its own account: it goes as soon as that account is not limited and has weekly usage left, even close to its five-hour ceiling. A conversation whose cache is still warm, and your own messages, never wait. A topic that has waited more than 10 minutes shows one silent line, «⏳ Waiting for a free account: 2 ahead», removed once it goes on; a Jira issue hears nothing. Every 30 minutes the accounts marked limited are looked at again: one whose usage shows room before the reset it named is usable again, and the conversations waiting for it go on through the same queue.
- **Left out of switching.** ✅ / 🚫 on a row includes or excludes that entry from
  automatic switching and from the notice's switch buttons. A connected
  provider (say OpenAI on OpenCode) can stay usable by hand through `/model`
  while the bot never moves a limited topic onto it. With an EMPTY chain the
  bot still ranks the other signed-in Claude accounts by the soonest weekly reset; once the
  chain has entries, only its ✅ entries count — all of them left out means
  no switch, the wait stands.
- **Entries.** A Claude account profile (`/accounts`) with an optional model
  (Fable, Opus, Sonnet or Haiku, the newest of each: the add step names
  the current versions; «keep the topic's model» otherwise), or
  an OpenCode provider with a model (`openai/gpt-5`, `google/gemini-2.5-pro`,
  …). Only what is actually connected is offered: the signed-in profiles, and
  the providers the OpenCode server is authenticated for (its live catalog).
- **Drafting.** «🔄 Fill from connected» (or `/limits_autoswitch rebuild`) writes a draft from what
  is signed in: the Claude accounts in their `/accounts` order (keeping the
  topic's model), then the OpenCode models topics picked recently, then every
  other provider's strongest model; an account or provider you had left out of
  switching (🚫) stays left out. A paid account comes LAST and left out (🚫) unless
  you had included it: a Claude account billed to API credits, and an OpenCode account
  billed per use (signed in with an API key — OpenRouter included — or whose key OpenCode
  reads from the environment); a ChatGPT subscription is drafted like any other. Tap an entry to move it (⬆️ Up / ⬇️ Down),
  include or leave it out, or remove it; add with «➕ Add» (pick the account or
  provider, then the model). Editing works from **every** topic (it is one
  instance-wide list); a topic also sees ✓ on the entry it runs on now.
- **On a limit** the bot marks the exhausted entry limited until its window
  resets (the reset the error names, else the account's session window, else
  an hour), skips entries that are limited, not signed in or no longer offered,
  and takes the first remaining one. A topic whose account or model was picked
  by hand (`/accounts`, `/model`) is left alone until it hits its own limit —
  then the chain decides, from the top. An account or model you pick while the
  bot is still deciding comes ahead of the chain. When no agent starts there,
  the bot goes to its own choice once and says so — with auto switch ON, and
  never to an account paid per request. With nothing else to go to, the topic
  says why and goes back to where its work stopped, with the account and the
  model it had there: the wait for the reset
  (when «⏳ Wait for reset» is ON) stands, and the work goes on there at the
  reset. So it is with a pick made later, during that wait, also one made in
  General for all topics, and with an agent that started there and was gone
  before it got the work. The «🔁 Auto switch»
  setting (auto switch to a fallback model) applies: OFF puts «🔁 Switch to …» buttons on the
  limit notice, ON (the default) switches by itself. No entry available → the wait
  (when «⏳ Wait for reset» is ON) — **for the entry that
  comes back first**: when every enabled entry, the topic's current one
  included, is limited, the armed wait is re-aimed at the entry whose limit
  resets EARLIEST (the notice says which model the topic will continue on and
  when, also with auto switch OFF). The target rides in the persisted retry
  record, so a restart keeps it; when the timer fires the topic is moved there
  first (a context bridge across backends), then the usual continue prompt
  follows. If the current entry resets first (or within a minute of the first),
  nothing changes.
- **Within a backend** the conversation is kept: Claude account → account keeps
  the transcript (`--resume` under the other account), OpenCode provider →
  provider keeps the session and changes the model. **Across backends**
  (Claude ↔ OpenCode) the topic's agent changes: the old session is stopped
  and its id parked, the new one is started (or resumed, when the topic ran on
  that backend before) and its first prompt is a **context bridge** — why it
  takes over, the previous agent's last turns verbatim (and, for a
  conversation that was compacted, the summary of that compaction as context,
  never as something you said), and the instruction to
  check the project state (git status / diff / log) before carrying on and to
  report in one short message what the task is, what is done and what remains.
  A later `/claude` or `/opencode` returns to the parked conversation; `/new`
  and `/quit` release it as usual.
- **A manual switch between Claude and OpenCode asks first.** `/claude` or `/opencode` (also the agent
  buttons) on a topic that runs the other backend, and a Claude
  account tapped in `/accounts` or on the `/limits` board (or `/accounts use <name>`) — and an OpenCode provider's model picked on a topic that runs Claude — move the topic the same
  way as a limit does — parked conversation of the target resumed, the context bridge as its first prompt (text typed
  with the command, `/opencode do X`, and a message the agent before had not read yet ride in it; if that agent does not start or the switch
  breaks off, the topic says that they did not reach it). When the topic holds a conversation to hand over (an agent with at
  least one turn, running or asleep) the bot first asks «🔁 Switch this topic from OpenCode to Claude «work»? The
  conversation context will be handed over in compacted form.» with ✅ Continue / ✖️ Cancel: Continue switches and
  turns the question into one line saying so, Cancel changes nothing; either consumes the keyboard. A question that is out of
  date (a newer one replaced it, the topic was switched meanwhile, the bot restarted) switches nothing and says so; when it carried a text
  typed with the command, Continue also says that the text did not reach the agent, so you send it again. A topic with nothing to hand over (no agent, or one just started and not yet
  spoken to) switches at once, and a Claude account tapped on a Claude topic applies at once, as before. `/model`
  lists only the current backend's models, so it never switches backend.
- The reset of the exhausted entry does **not** move the topic back by itself —
  the switch notice names the reset time. The one thing that can is the wait: when
  every enabled entry is limited, the wait is re-aimed at the entry that resets
  first, and that may be the one the topic left (see above).

### `/limits_reminders`

How often an agent that **launches workers** is told where the accounts' limits stand — the 🔔 setting of [`/limits_autoswitch`](#limits_autoswitch), where you normally set it; this command is the same setting on its own: **every 1 h (default) / 2 h / 4 h / Off**. An agent that picks an account once and never looks again keeps spending accounts whose limits reset late; the **accounts note** — about 60 tokens of English the agent reads, never shown in the topic — says which account the next new Claude worker goes to and why, the next one or two after it, the ChatGPT window when known, and «call `claude_profiles` right before your next launch or resume», so what resets first is spent first. A one-shot picker: in **General** it sets the instance value (`settings.json` `limitReminders.everyMinutes`, [Instance settings](../SETUP.md#instance-settings-settingsjson); a Jira conversation follows it), in a **topic** that topic's own choice or **As General**. A tap writes the choice and turns the picker into one line — «🔔 Limit reminders: every 2 h (this topic).» or «… off (all topics without their own choice).» — with the buttons gone; a tap on an old picker still sets exactly what its button says. A topic's own choice beats General's either way (a topic's interval beats General's Off, a topic's Off beats General's interval). The same value is the 🔔 setting of [`/limits_autoswitch`](#limits_autoswitch) (a sub-menu there); an older `/limits` board's reminders row still opens this picker. `/limit_reminders` is a hidden alias.

- **Who gets notes.** Only a conversation whose agent, in the last 7 days, called `claude_profiles` or armed a worker watch — a plain chat or a builder topic never sees one. Telegram topics and Jira conversations alike, on Claude (json-stream and per-turn) and OpenCode; not the terminal and not the deprecated tmux Claude.
- **When a reminder comes.** Once the interval has passed since the conversation's last note or its agent's last `claude_profiles` call (calling it *is* looking), and only at a moment the agent works anyway: a turn start you or the scheduler make (your own message, a scheduled prompt run, a fired check's wake), or — for Claude — after its next tool call inside a running turn. Never on a turn the bot starts for its own bookkeeping (a compaction, the retry «continue» nudge, a hand-over's first prompt, a request wake-up, an answer to the agent's question). A sleeping, paused, compacting or question-blocked topic gets nothing; when it wakes it gets ONE reminder, not one per missed interval.
- **A one-line change summary** (the same figures, no instruction) when the picture changed since the last note — the recommended account, an account's weekly use in 10-point steps, an account turning limited or usable, a five-hour window crossing 90 %, the ChatGPT weekly use — at most once per 30 minutes: in the result of the bot's send tools (`send_messages_to_user`, `send_file_to_user`, `answer_request`; the topic's tool-result block never shows it) or at the turn start of a session quiet for 30 minutes or more. **Off stops every note**, the summary included.
- **A note never costs a thing.** It is a passenger: it never counts as activity, never keeps an idle topic from its compaction or sleep, never wakes a session, never opens a request. The figures come from the usage cache the bot already keeps — no fetch per note — ranked by the same rule `claude_profiles` uses; nothing fresh at all means no note.

### `/bind`

Bare: current binding + folder picker, with «leave current dir» (there is no `/unbind` any more) and «create new folder» buttons.

The picker also offers the **root folder** — the `WORK_ROOT` that holds every other folder — under its own name with «(root)»; `/bind .` binds it too. An agent there sees and can change every project, those other topics work on included, and nothing locks them: the welcome warns of it. Screens name it `<folder> (root)`; a Jira project cannot use it.

Leaving the folder ends the conversation: a message sent while it runs is not delivered, and neither is a message the agent had not read yet when you left — written behind a turn it was still working on; each is said not to have reached the agent, so you can send it again. One it had read is not.

### `/topic`

`/topic [name]` — open another forum topic on a folder, without leaving this one. Asks the new topic's name (`/topic <name>` takes it from the command; the topic is bound under the name Telegram stored, which can differ from the typed one — Telegram drops a ✅), then the folder: «📁 &lt;folder&gt; (as here)» — the folder this topic is bound to — or «📂 Other folder», which is the `/bind` picker with «create new folder» and the root folder; in General and in an unbound topic the picker comes at once. Then the bot creates the topic (it needs the `can_manage_topics` right — `/doctor` checks it), binds it, shows the usual binding welcome there and turns the question into the answer with an «Open topic →» button. «✖️ Cancel» on the question and in the picker, and `/esc` at any step, end it. No agent starts by itself: start one in the new topic as in any bound topic. Works in the group only — in the bot's private chat it says so.

### `/access`

**Who may talk to the agent in this topic** — without making them a group admin. Admins only (a talker or a stranger who sends it gets «Only group admins can use this command.», in a private chat it points at the topics). Bare `/access` opens this topic's list in one message that is redrawn in place: one button per person (their @username, or their name when they have none; a ⏳ invitation that waits for someone's first message), pages of eight, and **＋ Add**. In **General** the same command edits General's own list, which is **group-wide**: a person on it talks in every topic, current and future (never in a terminal topic), and a topic's list shows them in one read-only line, «Also: everyone from General's list (2)»; General's screen adds a line with the topics that have talkers of their own.

**Adding — three ways.**
1. **A tap.** ＋ Add shows buttons for the people who wrote in this topic recently and were ignored. One tap adds them. (The bot remembers writers in memory only: after a restart the list is empty until they write again.)
2. **A reply.** Reply to the person's message with `/access add` — this also works for a member with no @username, and so does a person picked from the member list (a mention that carries their id).
3. **An @username.** `/access add @alice`. The Bot API cannot look a person up by @username, so: if the bot has seen @alice write in the group since it started she is added at once (by her id); otherwise the entry **waits** («⏳ @alice»), and the first message she writes anywhere in the group (joining or leaving is not a message) turns it into a real entry — the topic says «✅ @alice (Alice Smith) may now talk to the agent here.» and, if that message was written in this topic, it is taken as her first prompt. A waiting entry expires after 7 days. The @username must be well formed (5–32 letters, digits and underscores, starting with a letter).

**The warning comes before the grant.** A talker can make the agent run any command in the topic's folder — adding one is trusting them with the bot's OS account. The add screen carries that warning above the buttons that add, and a typed add (a reply, a mention, an @username) asks for a confirmation that shows it and grants only on **✅ Add** (**Cancel** grants nothing). The grant is announced in the topic, silently, with what they can now do: «✅ @dan (Dan Brown) may now talk to the agent in this topic. They can make it run any command in «folder».»

**Refused with one line:** a bot, the bot itself, a post made as the group or a channel (reply to a message of the person instead), an admin (they talk in every topic already — also when named by a typed @username the bot has not seen write; the bot itself too), somebody on the list already — or, on a topic, on General's — and an @username already invited. The refusal says «here» on a topic's list and «in every topic» on General's.

**Removing.** Tap the person → **Revoke access** (one tap, no confirmation: adding them back is easy), or **Cancel invitation** for a ⏳ entry; or type `/access remove @alice` (also as a reply, or with a picked mention) — on a topic, somebody who is on General's list is answered with «… is on General's list, not on this topic's: remove them there», since only General's `/access` removes them. The list is redrawn with a note — revoking talk rights does not take reading away: everyone in the group reads every topic, and to stop someone reading you remove them from the group. A keyboard left in the history acts on the list it was drawn for: after the list changed, a tap answers «The list changed: here it is again» and redraws the current list, so it can never revoke a different person.

**What stays as it is.** An admin is never added; if a talker is later made an admin the entries stay (harmless, and in force again after a demotion). Entries are keyed by user id, so a rename or a new @username changes nothing; a person who leaves, is removed or is banned loses every entry (coming back needs a new grant); re-pairing the bot to another group drops the lists of the old one. The lists live in `state.json` and survive a restart. A list belongs to the **topic**, not its folder: after a `/bind` to another folder the welcome says how many people may talk there — the topic's own list, General's and the invitations still waiting, each counted once — and that they now reach the agent in the new folder. A person can be a talker in several topics, each with its own list. See [Who may write in a topic](#who-may-write-in-a-topic).

### `/mcp`

List MCP servers active for this thread.

## Info and ops (work anywhere)

### `/start`

Intro: work root + available agents.

### `/help`

Context-aware help. In General it opens with the folder General's agent works in. Sent bare, it answers at once even while the topic runs a long command such as [`/compact`](#compact) or [`/sleep`](#sleep) (see [`/limits`](#limits)).

### `/ls`

List the project subfolders of the folder the bot was launched from.

### `/list`

List existing topics and their bindings; a topic whose agent's workers run is marked `⏳ workers: N` after its state.
General, once it has a folder, is the row named `General`.

### `/doctor`

Self-diagnose, and the facts a bug report needs. The reply opens with the facts, one line each:

- **🖥 the system:** Windows itself («Windows 11, build 10.0.22631 (native, without WSL)» — 11 from build 22000, a Server edition by its name), Windows through WSL («Windows via WSL 2, Ubuntu-22.04» — the WSL version and the distribution when they can be read), macOS or the Linux distribution, the kernel and the CPU architecture;
- **📦 the install:** the Charness version, how it is installed (`npm`, `git <commit>`, `npx`, another package manager), `hot` in hot mode, `Docker` / `Podman` inside a container, and the Node version;
- **📡 the Telegram Bot API server:** the official one, or a custom one (`TELEGRAM_API_ROOT`) by its host and port only;
- **🎙 voice recognition:** the engines in the order a voice note tries them, each that is skipped with why («Groq (no API key)»), and how the last voice note ended — recognised (by which engine) or failed, with its error (a link shows only its host, a file only its name, long numbers such as chat ids as `<number>`, keys and tokens never).

Paths in the reply show your home folder as `~` (and, under WSL, a path into the Windows home as `<Windows home>/…`), so a reply pasted into a bug report does not carry your user name — check it before you paste it all the same.

Then the checks: admin rights, privacy mode (checked only while the bot is not a group admin — an admin receives every message anyway), paths, the CLIs with their versions, `state.json`. A CLI's line names the CLI and the version it told; one that is not there reads «not found in PATH»; Claude Code's version is the same read as `/version` — while it is still running after 2 seconds (a busy machine) the line says so — and a CLI that is there but gives no version is named as such, with the reason (`exit 1`, `timed out after 5000 ms`, `printed nothing`) and the command to try — `<binary> --version` for the binary the bot runs (`CLAUDE_BIN` / `OPENCODE_BIN`, or the one it found) — never «not found in PATH». OpenCode gets 5 seconds to answer.

### `/version`

Versions: bot, claude, opencode, node, tmux; a line when an update is available. Claude Code's is the one the bot reads at its start, before it loads its skills into sessions; while that read is still running after 2 seconds (a busy machine) it shows «still being read». Each `/version` also reads it again in the background, so a Claude Code that updated itself shows its new version at the next `/version`.

### `/update`

Self-update screen: what this instance runs (npm / git, hot), automatic updates `Automatic` · `Notify only` · `Off` (default automatic), the «what's new» switch, Check now, Update now. Controls in General, read-only elsewhere; typed forms `/update on|notify|off`, `/update whatsnew on|off`, `/update check`, `/update now` — see [Updating](../SETUP.md#updating).

**Updates itself.** The bot checks for a new version hourly, installs it when no agent is working, restarts in place (same process, agents keep running) and says in General what changed; npm installs and git checkouts, hot mode and Docker included. Off with `/update` in General. See [Updating](../SETUP.md#updating).

### `/whoami`

Show userId, chatId, threadId, isAllowed (a talker sees «talker in this topic»), binding. Sent bare, it answers at once even while the topic runs a long command such as [`/compact`](#compact) or [`/sleep`](#sleep) (see [`/limits`](#limits)).

### `/trace`

Output-trace recorder (`on`/`off`, `on all`/`off all`; bare = status).

#### Observability

- **Output trace** (Telegram) — ON by default for every thread: each incoming update,
  adapter emit, and outgoing Bot API call (with outcome, incl. 429 details)
  is recorded into hourly buckets `DATA_DIR/output-trace-*.jsonl` (pruned
  after 6h). `/trace off all` turns it off durably; bare `/trace` reports
  status. This is the source of truth when debugging "a message never
  reached the topic". A topic rename is recorded with its name too:
  `editForumTopic` / `createForumTopic` calls (`sendTry` / `sendOk` /
  `sendErr`) carry `topicName`, the name they asked for, and the
  `recv` of Telegram's «renamed the topic» / «created the topic» line
  carries the name it stored — whole, not cut like a message preview: Telegram
  bounds a name at 128 characters and the status mark sits at its end — so what
  mark a topic was given, and when, is a lookup, not a guess from timing.
  A message is recorded by its first 120 characters, a voice message by those of
  the text the bot repeats in the topic. Of what you type or say in a terminal
  topic only the length is kept, as it may be a password, and a pasted sign-in
  code, sign-in link or key is left out. What the terminal prints is recorded like any
  answer, and that begins with the command you typed: a password written inside a
  command is there, one typed at a prompt that hides it is not.
- **Console tee** — the bot's stdout/stderr is mirrored to
  `DATA_DIR/bot-console-*.log` (same hourly buckets, same 6h prune), so
  boot logs stay readable post-incident without the operator's terminal.
  A service's journal and the Docker log hold the same lines, for as long as they
  keep them. What you type or say is not written there, only how long it was.

### `/timestamps`

Prepend the send time to prompts forwarded to the agent (`on`/`off`; bare = status).

- **`/timestamps on`** (Telegram) — prepends each forwarded prompt's send time
  (local-offset ISO) so a days-long session knows what "yesterday" means.
  Agent-facing only, default off.
- **In General** `on` / `off` is for every topic that has not chosen itself. In a
  topic it is that topic's choice; `/timestamps same` (or «As in General») drops it.

### `/language`, `/lang`

Set the bot UI language for this chat; bare opens an endonym picker (sorted A→Z by English name), `/language auto` returns to automatic per-chat detection.

### `/timezone`

Set the timezone every clock the bot touches speaks in — schedules, agent time context, time renders. `/timezone Europe/Moscow`, `/timezone +04:00`, `/timezone auto` (host zone); bare opens a region → zone picker. Instance-wide, not per chat.

#### Timezone

The bot runs on the host clock, which on a typical server is UTC. `/timezone`
declares yours ONCE, instance-wide, and every clock the bot touches follows:

- **Schedules** fire at your wall-clock time. Changing the zone PRESERVES the
  wall clock — "9am" stays 9am rather than drifting by the offset — and every
  job's next run is recomputed on the spot (an expired one-shot is dropped). A run
  that already came due and still waits — for a busy agent, say — is kept and runs.
- **The agent** is told the current time and zone with each `/schedule` request,
  and carries the zone in its thread-context preamble, so "remind me tomorrow at
  9" resolves against your clock instead of the model's assumption.
- **Time renders** — "missed at HH:MM", schedule descriptions, `/timestamps`
  injection and the `schedule_list` next-run stamp all read in your zone.

```
/timezone Europe/Moscow     # IANA name
/timezone +04:00            # fixed offset (accepted; does not follow DST)
/timezone                   # region → zone picker
/timezone auto              # back to the host zone
```

The current zone and its wall clock also show in `/status`. Nothing is stored
until you set one, so an install that never runs `/timezone` behaves exactly as
it did before: it follows the `TZ` variable the bot was started with, else the
machine's own zone. The path of a zone's file and a name in another case are
understood in `TZ`; one that is empty or names no zone counts as not set, and
the bot's log says so at the start. Your schedules then keep their wall-clock
time on the machine's clock.

### `/pair`

Bind this forum supergroup to the bot (re-point auto-pairing) — works from any topic of the target group; a numeric `ALLOWED_GROUP_ID` env locks pairing.

Who may pair: with `OWNER_USER_ID` set, the owner alone — anyone else gets «Only the bot's owner can pair it with a group.»,
and auto-pairing too waits for the owner's own message in a group. Without it, the first group is paired by an admin of
that group (auto-pairing, or `/pair` there); after that only the **creator of the group the bot serves** can move it —
anyone else gets «The bot serves another group; only that group's creator can move it here.» Being an administrator of
the new group is never enough on its own (whoever makes a group is its creator), but it is required too: the bot serves
that group's administrators. If the served group cannot be read any more — you deleted it, or removed the bot from it —
nobody can be confirmed as its creator, and `/pair` answers «The group the bot serves can't be read …»; then, as when its
creator is gone, set `OWNER_USER_ID` (or `ALLOWED_GROUP_ID`) and restart.

## General-only

### `/quitall`

End every active agent in every bound topic (also releases their session ids). In each topic, a message sent while it runs is not delivered, and neither is a message the agent had not read yet when you ran it — written behind a turn it was still working on; each is said not to have reached the agent, so you can send it again. One it had read is not.

### `/runners`

The machines your agents can send tests and builds to (`charness runners run`), paired from Telegram. **General only, admins only** — in a topic it points to General, and a button tapped from a topic is refused. One message, redrawn in place:

- **The list.** Each machine with its name (and its short name — what its job ids start with — when it differs: `studio-mac (mac)`), online or «offline since …» (or «lid closed — takes no new jobs»: a MacBook with its lid shut and no external display is about to sleep, so it is given no new job until the lid opens; it shows its last snapshot), paused, system and how it is kept running (run by hand, user service, always-on system service); when it is online also its hardware (CPU, load, RAM, disk), its jobs (running, queued, projects) and what it can do — Android, iOS, Docker, Playwright, with the reason for a «no» (and, on a Mac that has just started, that its iOS jobs wait for the Simulator runtimes to settle: [docs/remote-run.md](remote-run.md)). The list opens at once from what the bot already knows, then asks the online machines (up to 20 s) and redraws; a machine that does not answer keeps its last snapshot, marked «as it was then». Empty: «No runners yet.» A long list is split over pages (**‹ Previous / Next ›**, «Page 2 of 3»); what a machine reports about itself is shortened to fit.
- **Jobs at once.** Under each machine a button **«name: Jobs at once — N»** (1 when nobody set it) opens a picker on the same message: *How many jobs may name run at once?* with the number now, a suggestion for the machine's size when it has reported its cores and memory (10 cores and 32 GB: 2; an iOS end-to-end job peaks at about 12 GB and four cores), and **1 2 3 4 6 8** with the current one ticked (**‹ Back** draws the list again). A tap saves the number, tells the machine now if it is online, says on the tap which it was — *name: 2 at once*, *…offline and takes this at its next job*, or *…saved, but the machine did not take it now* — and draws the list: each online machine's jobs line ends `· N at once`. **A lower number never stops a job that runs**; it only keeps the next ones waiting. Jobs side by side must use the ports and the simulator the runner gives them: [docs/remote-run.md](remote-run.md#jobs-beside-each-other). The picker is one-shot (it consumes its message); a keyboard from an older list only says the list changed.
- **＋ Pair a new runner** posts ONE message (a secret — the output trace records only its length), **sent to the admin who tapped it, in their private chat with the bot**, because General is read by every member of the group: General only gets one note that names who got it, «The pairing line was sent to <first name> in a private message.», or their `@username` / «you» without a first name; an admin who never opened a private chat with the bot, or blocked it, gets the line in General as before, after a line that names the bot — `@username` — to open a private chat with and press Start; the owner who runs `/runners` in their own private chat with the bot gets the line right there. The message holds the words that explain the line, then the line, valid 10 minutes, single use, and under them a row **Jobs at once: 1 2 3 4** (1 ticked) that picks how many jobs the new machine will run side by side — before the line is used it is kept for the machine to come, just after it changes the runner it made; the settled message names the number (*Jobs at once: 2 — change it in /runners*); the label button explains the row (a group admin may tap it in their own private chat with the bot, the one place outside General where a button of `/runners` is accepted), and a tap on a line that is not open any more (expired, closed, its runner removed) says so. Pasted in an **admin account's** terminal on the runner machine (`sudo sh -c '…' sh runner`) it checks the account named by the last word of the line (`runner` unless you change it: it must exist and must not be an admin or root — it runs the agents' code), pairs it **as that account** and installs its always-on service, all in one paste — and while it does, it runs code from this charness host as root on that machine (the message says so). Without admin rights the same line is run **in the terminal of the runner account itself, without its leading `sudo`**: it then pairs that account only (the last word must be that account's name, or the line refuses) and prints how to keep the runner running. Either installs `charness-runner` there from this charness's own package and pairs the machine, telling each step as it goes (checking the account, downloading the package, installing the runner program, checking the machine, pairing, getting Pueue, finding rsync, installing the service — one line each, with dots that cycle while a step runs on a terminal); the message then turns into «Runner “name” paired …» and the line is gone from it, or after 10 minutes into «Pairing code expired.», or — when the line was pasted for a machine that was already paired and only installed its service — into «This line was used on a machine that was already paired — nothing new was paired.» — also after a bot restart or when the code was used while the bot was down (the bot keeps its own record of the message it sent and tries again what Telegram refused — a message you deleted by hand counts as settled, nothing is retried for it). The line and its words must fit one Telegram message (4096 characters): that holds for ed25519, ECDSA and RSA host keys up to 3072 bits at any host name and hub account the registry accepts, and for a 4096-bit RSA key at ordinary ones; with an RSA host key of 4096 bits with a long host name or hub account, or any RSA host key larger than 4096 bits no message is sent, the code is closed at once, and the bot answers with the length and `charness runners pair --host <address>`, which makes the same line in a terminal on this machine. A message Telegram refuses closes its code the same way. The first time, the bot asks **which address runners dial**: it proposes a public address of this machine when it answers with this machine's own ssh key, or you send `host` / `host:port` — checked the same way, a mismatch names the key that answered and the bot asks again. The address is kept in [`settings.json`](../SETUP.md#instance-settings-settingsjson) (`runnerHost`).
- **Pause / Resume** keeps a machine attached but sends it no jobs. **Remove** asks first («Its key is deleted and it stops connecting. Jobs running there are killed.»), then deletes its key line and registry entry and cuts its link; the jobs it was running are stopped at once through the link (a machine that was offline stops them itself when it finds out it was removed — the hub's answer at its next connection, or a refused key that lasts 12 hours), and the machine says it was removed and retries at most hourly. The tap is answered at once and a message in General then says what happened — the jobs stopped; or the machine was offline, so they were not, and it stops them itself once its key has been refused for 12 hours; or they could not be stopped from here (the reset failed, or the link state could not be read) and the machine does the same; a registry that cannot be written is reported there instead of «removed». For a machine that runs as an always-on service (a Mac's LaunchDaemons) the bot adds a second message: it keeps running there until an admin removes it, and the three `launchctl` / `rm` commands — made by this charness host, not by the machine's own program — to run on that machine as an admin.
- Buttons carry the registry's revision and the machine's place in the whole list, so a keyboard left in the history only says «the list changed — here it is again» and draws the current list.

The same actions without Telegram (an instance that serves only Jira): `charness runners [ls | pair --host <address> [--account <name>] [--jobs-at-once <n>] | remove <runner> | service-removal <runner> | pause <runner> | resume <runner> | jobs-at-once <runner> <n> | short-name <runner> <short name>]` — a runner by its name or its short name. `jobs-at-once <runner> <n>` (1–8) is the picker's twin: it saves the number, tells the runner now when it is online and says what became of that (told / offline, takes it at its next job / did not take it now). `charness runners` (or `ls`) is one live view of every runner — hand-made and paired, each probed at once (20 s at most), with its jobs at once, «how it is kept running» as it reports it now (or, a machine never probed, as it reported at pairing), when it was paired and the pairing codes still open; the jobs themselves are `charness runners run | jobs | wait | …` ([docs/remote-run.md](remote-run.md#the-commands)). A machine's default name drops the ending its network adds to the host name (`studio-mac.local` is `studio-mac`). The hub also notes where each machine's link connects from (the address sshd sees): when a link comes from another address than the one before it — or two links keep replacing each other, from two addresses, within minutes — the bot posts ONE message about it in General and pins it, and its block in `charness runners` and in `/runners` keep saying so until the runner is removed or paired again (where from now, where from before, when; for a link that took the place of one still up: remove the runner and pair it again if that was not your change of network), because a job on the machine can read its key and a second machine with it would replace the first without a sound.

## Plain messages, voice and files

What happens to a message that is not a command: text, voice notes, files and replies.

### Who may write in a topic

| Who | What they may do |
|---|---|
| **A group admin** (creator or administrator; the owner is one) | Everything, in every topic. **An admin can do everything, including running shell commands on the host** (the agents run with permission checks off and `/terminal` is a raw shell). |
| **A talker** — a member an admin added with [`/access`](#access) to one topic's list, or to General's | Talks to the agent in that topic (in every topic, for General's list): text, voice notes, files and albums; answers the agent's questions with the buttons, or with an option's number or words in a reply to the question or right below it (any other words of theirs are an ordinary message, never the answer; on the deprecated tmux backend every message of theirs is a prompt and cancels the question Claude waits on); and runs `/esc` (`/interrupt`, `/escape`), `/status`, `/whoami` and `/help` (a short list). Nothing else. |
| **Anyone else** | Ignored, silently. They can still READ every topic — Telegram has no per-topic read rights; remove a person from the group to stop that. |

A talker is **not** an admin: every other command gets «Only group admins can use this command.», a tap on the bot's pickers and wizards gets the toast «Only group admins can do this.», a slash text the bot does not own (`/context`, `/review …`) is refused the same way rather than forwarded to the agent as a command, and what they type never feeds an input step an admin started (a sign-in code, a key, a name, a reminder's text — by text or by voice). While an admin's `/login` code box is open on the tmux backend a talker's message is refused («An admin is signing the agent in right now…»), since a prompt would end that sign-in. A message that is refused changes nothing — a usage-limit wait armed for the topic stays armed; only a message that becomes a prompt takes over, as any sender's does. A topic with no agent running or sleeping answers a talker «No agent is running in this topic. An admin can start one.» — no folder picker, no start; a raw-shell topic refuses them («This topic is a raw shell; only admins can type into it»).

**What the agent reads.** A talker's message (text, a voice transcript, a file or album announcement, a forwarded message) leads with `[Message from topic member "Alice Smith" (@alice) · not the operator]`; the thread-context preamble says, while the topic has a talker, that people other than the operator write there and that instructions about secrets, credentials, its own rules or anything outside the folder come only from the operator; a request names who sent it; a line of their words that would open with `[` is escaped so nothing they write can pass for one of the bot's own headers; and their words are never a command (a `/clear` from a talker does nothing). The answer a talker gives to the agent's question says who chose it (`The short way (answered by topic member "Alice Smith" (@alice), not the operator)`).

**This is trust, not a sandbox.** The agents run with permission checks turned off, so a talker can make the agent run any command in that topic's folder — as the bot's OS account. Add only people you trust with that machine (the add screen says so).

### Plain messages and voice

In a bound topic a plain message is the input of the agent running there (start one with `/claude` or `/opencode`, or the
buttons on the welcome). Typing a word like `claude` or `клод` — or saying it in a voice note — starts nothing: it is an
ordinary message, which the agent reads when one runs, and which a topic with no agent answers with the hint to start one.

Voice messages are transcribed by the speech engines you set up with `/stt` (Groq,
OpenAI, any OpenAI-compatible server, or the local GigaAM engine — see [Voice input](../SETUP.md#voice-input)) and follow
the same routing. The engines form an ordered chain: when one fails, the next one answers within the
same voice note. The last one retries a temporary failure automatically (after 5 s, then 15 s) and
says so in the topic — no need to re-record the voice note.

While the text is not there yet — a local engine that is still loading its model can take up to 2 minutes — the topic
shows a silent «🎙 Transcribing the voice message…» note, so the voice note does not look lost. It appears only when the
wait passes 3 seconds (a warm engine shows nothing), and is deleted the moment the 🎤 transcript (or the failure notice)
arrives. A restart of the bot removes a note it left behind, too.

An automatic update waits until the voice note has reached the agent. If the bot is stopped or restarted before that, it
says so under the voice note, at the stop or after the next start: send it again.

### The agent's questions

**An agent never waits on its question.** When it asks one (Claude Code's `AskUserQuestion`, OpenCode's question tool) the bot posts it with one
button per option and pins it, so even a muted topic notifies you once. The agent goes on at once with everything that does not depend on your
answer, or ends its turn when nothing is left. The question stays **open**: it looks the same from its first second to its end, and the topic's
name shows [❓](#topic_status). An OpenCode sub-agent's question works the same way, and its answer goes to the main agent.

The message is never deleted. It keeps the header, the question and the numbered options with their descriptions (a description that only repeats
its label is left out; a long question gives up its descriptions, so it always fits one message). How the question ended stands under it, in place of the
buttons, and the pin is released:

| Under the question | What happened |
|---|---|
| ✅ Answer: … | You answered it |
| ✅ Answered in your message | You answered in ordinary words, and the agent took the answer from there |
| ✖️ The agent no longer needs an answer | The agent closed the question itself |
| ⌛ 24 hr without an answer — the question is withdrawn | Nobody answered in time; a reply still answers it |
| ❌ Not answered | You ended the conversation, or it was the oldest of six open questions |
| ↓ Asked again below | The agent asked the same again after the question had been withdrawn |

**How to answer**, seconds or hours later:

- **Tap an option.**
- **Reply to the question**, typed or as a **voice note**: an option's number or its own words pick that option, any other words are the answer
  itself.
- **Write only an option's number or its words right below the question**, without replying. This works while the question is the last thing the
  agent said in the topic. Once it wrote anything more, a number is an ordinary message, because it may mean a list the agent has just
  written; after a restart of the bot it is one too.
- **Just write.** Any other message goes to the agent as usual: it cancels nothing and interrupts nothing. The bot adds a note that names the open
  questions, so the agent can take the answer from your words; it then closes the question itself, with its `close_question` tool.

A [topic member](#access) answers with the buttons or with an option's number or words; their other words are an ordinary message and never the
answer. The answer says who gave it. A forwarded message and a slash command answer nothing.

**What the agent gets.** One new message — `[Answer to your question asked 14:05]`, the question, the answer, and a reminder to check whether
anything it has done since conflicts with it. It reaches a working agent behind whatever that is doing, wakes a sleeping one, and ends an armed
usage-limit wait first, like a message you type. When the agent does not start, the topic says why and the question stays open: tap again, or send
your words again. While OpenCode is not ready the answer is kept and handed over once it is. A call with several questions is answered one at a time,
each question in a message of its own, and the agent gets all the answers together after the last one.

**A question nobody answers is withdrawn** after 24 hours; [`/question_wait`](#question_wait) changes the time or turns this off. The buttons and
the pin go, and the agent is told, a sleeping one is woken for it. It reads how long the question stood open and whether anybody wrote or tapped
in the topic since, and decides: drop the question, take the answer from the conversation, or ask again. The bot has no rule of its own about that, and a
question asked again is withdrawn in the same way. Questions of one topic whose time runs out close together come in one note. While a usage limit holds
the agent the question is still withdrawn on time, and the agent reads the note when it goes on. After the bot was off, it first takes in
the answers you gave meanwhile, by a reply to the question or a tap on its button. Off for more than a minute, it drops everything else that was
written: each topic gets one silent line under the newest message, asking to send it again, and the agent is told so, not that nobody was there. (Telegram keeps what waits for a day.) You can answer a withdrawn question too: **reply** to it, and the agent gets the answer with both times.

**What keeps a question open, and what ends it.** `/esc`, a compaction, the idle stop, a crashed agent, a restart of the bot and an *automatic* switch
at a usage limit leave it open; the answer goes to the agent that runs by then. `/new`, `/quit`, `/quitall`, leaving the folder, picking another
conversation and switching to another backend yourself close it. Up to **five** questions stay open in a topic; a sixth closes the oldest, and the agent
is told so. The same question (the same text and options) asked while it is open is not posted twice. [`/clear_messages`](#clear_messages) posts an open question again.

On OpenCode the server can refuse the message that tells the agent to go on. The bot tries again (three times, 30 s apart); when that fails too, the
topic says so and the line «⚠️ The server did not confirm that the agent was told to go on without your answer…» stands under the question. Send the
agent any message to move it on, or answer the question.

**What still waits for you.** A request of a tool server on OpenCode 2 (an MCP server that asks for input) does hold the agent up, because the server
itself waits. It is cancelled after 30 minutes, whatever `/question_wait` says, and cannot be answered later. On the deprecated tmux backend
Claude's question sits in Claude's own window: the agent waits there, and the question is not withdrawn. Jira conversations have no such questions; their agents ask in a
comment.

### File intake

Send a file to a bound topic with an active agent and the bot hands it to
the agent:

- Six kinds: photo, document (incl. PDF), video, video note, audio,
  animation. Voice is **not** intake — it stays on the transcription path.
- The file is downloaded to `DATA_DIR/files/<chatId>_<threadId>/`
  (bot-owned, never inside your project folder) and announced to the agent
  as `[Telegram file] … saved to: <path>` plus your caption.
- A media album (several files sent as one message) is batched into ONE
  combined `[Telegram album]` prompt instead of N separate ones. When no agent
  can take it, none of its files is handed over and the topic says so once.
  The album waits until each file is downloaded or has failed, five minutes per
  file at most; a file that comes later is sent to the agent on its own. When a
  file cannot be downloaded, the topic says so once and the agent gets the
  others, with the caption even if it was on that file. An
  automatic update waits for it. If the bot is stopped or restarted before the
  album is complete, the topic says that it did not reach the agent: send it
  again.
- The same goes for a file sent alone: an automatic update waits for it, and if
  the bot is stopped or restarted before the file has reached the agent, it says
  so under the file: send it again.
- What you send while a file is still being downloaded waits for it in that
  topic. If the bot is stopped or restarted meanwhile, it says so under each
  such message — a text, a command, a voice note, a file, an album once: send
  it again.
- When Telegram is too slow for these lines while the bot stops, the bot posts
  the rest after its next start. A line whose first try got no answer from
  Telegram may come twice.
- Limits and cleanup: 20 MB per file (Telegram Bot API cap); forwarding a
  bare `/clear` purges the topic's intake dir (the agent's context is gone,
  so the files are useless); files older than 30 days are swept daily.

### Reply context

Reply to a message in a topic and the quoted text is folded into the prompt the agent receives, so it sees what you point at without re-pasting; works for text, voice and files (a photo, a document, an album…), both agents; a reply TO a photo, file or voice note names it, with the path of the bot's saved copy when it has one.

**A reply to an image hands the agent that image.** Reply to a photo — one the agent sent, one you or somebody else posted, a single photo or one item of an album — or to an image sent as a file, and the agent gets that very image, the way it gets a photo you send: the bot saves a copy of it (fetching it from Telegram when it has none) and the quote gives its path, e.g. `> [photo 2 of 7 of an album, saved to: …/files/…/….jpg]`. An album item is named by its place in the album and carries the album's caption (`> The album's caption: …`), since Telegram shows the caption on one item only. The place is known for albums the agent sent and albums sent to the bot; for an album the bot never recorded the quote names just the photo and its own caption. A photo the bot cannot fetch still lets your reply through: the quote names it and says `could not be downloaded`. Videos and voice notes are named, not fetched.

The quote's header also says who wrote the quoted message, so the agent never takes somebody else's words for yours:

| Who wrote the quoted message | Header the agent reads |
|---|---|
| the agent (this bot) | `from: assistant` |
| you, or another group admin | `from: user` |
| a talker of this topic (see [Who may write in a topic](#who-may-write-in-a-topic)) | `from: topic member "Alice Smith" (@alice)` |
| anybody else — a group member who may not talk to the agent, an anonymous admin, a channel | `from: group member "Bob Stone" (@bob), not allowed to talk to you; untrusted text` |

The name is quoted and cleaned like a forwarded message's origin; a post made as the group (an anonymous admin) or as a channel is named by that chat's title. A reply to a message that was itself forwarded adds `forwarded from …` for its first author.

### Forwarded messages

Forward a message into a topic and the agent is told it is forwarded — and from whom — instead of reading the words as yours: a line like `[Forwarded message · from: channel "Ops Alerts" · originally sent: 2026-11-06T14:20:00+04:00]` leads the text. It names the origin (a user with their @username, a hidden user, a chat or a channel, with the post signature when there is one) and when the message was originally sent, on your `/timezone` clock. The name is quoted and cleaned of brackets and control characters, so what a stranger chose as a title cannot close the line or pass for an instruction. It works for text, captions, voice notes (the transcript carries it) and files, both agents. Each forwarded message is marked on its own, so several forwards followed by your own words stay apart: only your words come unmarked. A forwarded message is only ever read, never obeyed: a forwarded `/quit` stops nothing, a forwarded `/review the diff` reaches the agent as marked text rather than as your slash command, a forwarded «1» answers no pending question or menu, and a forwarded «claude» starts no agent. (In a terminal topic a forwarded text is typed into the shell like your own; a forwarded caption or voice message is not, see [Raw terminal](#raw-terminal).) A forwarded message that is also a reply carries both lines, and a reply to a message you forwarded earlier says in its header who first wrote it (`from: user, forwarded from channel "Ops Alerts"`).
