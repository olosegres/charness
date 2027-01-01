# Changelog

## Unreleased

**Agents now send you the reports, plans and research their workers write as files, in the topic or attached to the Jira issue.** Before, they only named a path on the server, which you could not open.

**Removing a Claude account while a topic is switching to it no longer leaves the topic waiting for a usage limit to reset.** The topic goes on in the same conversation, on the account it uses now.

**`/model` lets you pick an exact Claude version, such as Opus 5.5, with a button.** The short names now say which version they stand for («Opus · now 5.6») and move to the new one when it comes out; an exact version under «Other version…» stays as it is. «Type a name» takes any other name, also one of your gateway's. In General the same buttons set the model for all topics. Sending the number of a short name works as before.

**When Claude Code does not take the model you picked, the topic goes back to the one before and the agent goes on with your message.** The topic says so, and messages you sent meanwhile are not lost. It also says so when Claude Code quietly runs another version in place of an old one you asked for. A model that has already worked, on this or another account, stays your pick: the topic runs the one before it for a day, `/model` says so, and then your pick is tried again. A model set in General for all topics stays set as well: only the topics on the account that does not have it run the one before, and General says once which account that is.

**After you pick a model by its number, the `/model` message shows the ✓ on that model.** It stayed on the model from before, though the topic was already told of the new one.

**The ways to sign in to an OpenAI account are explained under the names their buttons have.** The text spoke of «Browser» and «Device code», the buttons of «ChatGPT in the browser» and «ChatGPT with a device code».

**`/limits`, `/limits_autoswitch` and `/workers` show which versions Opus, Fable, Sonnet and Haiku stand for now.** When an account behind a gateway, on Bedrock or on Vertex is used, no version is shown.

**An agent no longer stands still on its question: it goes on at once with everything that does not depend on your answer.** Until now it stopped there for up to 30 minutes, or for as long as `/question_wait` said, and a message of yours that was no answer closed the question and cut off what the agent was doing. Now the question comes with its buttons, its pin and its one notification as before, and stays open while the agent works. Tap an option, or reply to the question with text or voice, seconds or hours later: the agent gets your answer as a new message, also when it sleeps. A question that is open while the bot updates can still be answered.

**You can answer an agent's question in your own words, without replying to it.** Right below the question an option's number or name is enough, typed or said. Anything else you write goes to the agent as a normal message, together with a reminder of which questions are still open, so it can take the answer from there. It then closes the question itself, and the topic shows «✅ Answered in your message». Once the agent wrote something after its question, a number you type is a normal message too, because it may mean what the agent wrote last.

**A question nobody answers is withdrawn after 24 hours, and the agent decides what becomes of it.** Its buttons and its pin go, so old questions no longer pile up at the top of the topic. The agent, woken if it sleeps, is told how long the question stood open and whether anybody was in the topic meanwhile. Then it asks again, drops the question, or takes the answer from what you wrote. You can still answer a withdrawn question by replying to it.

**`/question_wait` now sets when an unanswered question is withdrawn: after 1, 3, 6, 12 or 24 hours, after a time of your own, or never.** Choose it in General for all topics or in one topic for itself; a time of your own is typed, from 1 hour to 30 days («6h», «2d», «1d 12h»). The earlier choices («Don't wait», 10 min, 30 min, 1 h, «Wait for my answer») are gone, because an agent never waits any more. A saved one is dropped, and the 24 hours apply.

**A question that is over no longer stays pinned with its buttons because Telegram did not answer at that moment.** The bot took the buttons and the pin off once. When Telegram refused that or could not be reached, the message looked open for good, and a tap on it did nothing. Now the bot tries again every minute until it is done, also after a restart and after `/new`.

**An answer you give while the bot is off now counts, also after hours.** After more than a minute the bot starts without the messages that came meanwhile, and your answer to the agent's question was lost with them. Now a reply to the question, or a tap on its button, reaches the agent once the bot is back. So does a message you write while the bot is starting: it was lost too. Telegram keeps what waits for a bot for a day; when the bot was off longer, the agent is told so and never that nobody wrote.

**A message you write while the bot is off is no longer lost without a word.** After more than a minute the bot starts without the messages that came meanwhile, and nothing told you that they never reached the agent. Now each such topic gets one silent line under your newest message: the bot was off and did not take what was written, send it again. An answer to the agent's question still counts and needs no second sending.

**On OpenCode 2 a tool server's request is always open for 30 minutes.** It used to follow `/question_wait`, which now sets something else. The tool server itself waits for this answer, so the request cannot be answered later.

**What you type goes to the question the bot asked last.** When the bot waited for two things at once, for example a sign-in code and a new name for an account, your text could go to the older question: an account got the code as its name. Now a topic waits for one typed answer at a time. A new question cancels the older one, and the topic says so. A command such as `/model` now also ends a question for an account name, so your next message goes to the agent and no longer becomes the name.

**A double tap on the time of a new reminder no longer loses its text.** The bot went on asking for the text but did not wait for it any more, so what you typed went to the agent.

**An account or model you picked during a usage limit that does not start no longer leaves the topic standing.** When you picked another place to go on while the topic had hit a limit, and no agent started there, the wait for the reset was over with it: nothing went on, neither at once nor at the reset. Now the topic goes back to where its work stopped, with the account and the model it had there and the agent's questions still open, and the bot tries its own choice once and says so. It never goes to an account paid per request by itself in that case. With nothing else free the topic hears that, the wait for the reset stands, and the work goes on at the reset on the account that hit the limit. The same holds for an agent that started there and was gone before it got the work, and for an account you pick in General for all topics. In a Jira issue, where the bot moves the work by itself, a move that failed halfway left it standing the same way, and the requester heard nothing: now they are told once that the answer comes after the reset, and it does.

**A topic that waits for a Claude account that can work no longer stops for good when the next account does not start.** After a refused sign-in and a picked account that did not start, the bot started that same account again a few minutes later, or moved the topic to an account paid per request. When the agent did not come up there either, the wait was over and nothing went on. Now an account that did not start is left out for an hour, the bot goes to no paid account by itself after such a pick, and the topic waits until an agent is really up.

**A topic you quit or gave `/new` no longer goes on by itself after a usage limit or an account switch.** When you ended the conversation while the bot was moving it to another account or bringing it back after the limit, the agent could still start and be told to go on with the work you had just put away. Nor does a topic say any more that it continues on the account you picked there when `/quitall` came while the agent was starting.

**A usage limit in a topic on Claude is told within seconds, also while OpenCode 2 does not answer.** With OpenCode in the list of `/limits_autoswitch`, the bot waited up to a minute for its models before it said anything, and the topic looked dead.

**A new list for switching at a limit never switches topics to a paid key by itself, also when the OpenCode server is slow.** «🔄 Fill from connected» puts accounts you pay for per use last and off. An account whose key comes from the environment was taken for a free one while the server did not answer in time, so a limit could have moved your topics to it. Now such an account stays off until you turn it on.

**When a topic moves from OpenCode to Claude, Claude now also gets the summary of what was compacted before.** After a usage limit, or your own switch, Claude read only the last turns of the OpenCode conversation. In a long one that had been compacted, everything older was missing, so you had to explain the task again. Now the summary OpenCode made comes along, as it already did on the way from Claude to OpenCode.

**A topic that moved from OpenCode to Claude no longer names OpenCode's model as Claude's.** After a usage limit, or your own switch, the ready line could read «Claude Code ready … Model: openai/gpt-5.4», and `/status` the same, until Claude named its own. Now the model stays out until Claude names it.

**The topic now says when a switch cut off the message you sent right before it.** Sent just ahead of `/terminal`, `/claude` or `/opencode`, a message could stay unanswered without a word: the switch stopped the agent, or closed the terminal, before anything came back. Now one line tells you, and you can send it again.

**A message that missed its terminal or its agent no longer comes with the advice to send it again.** When you switched between an agent and the terminal while a voice message was still being recognized, the topic said «send it again», and a password meant for the terminal went to the agent, or a sentence for the agent ran as a command. Now it says that the topic changed and where your next message goes. The line no longer comes twice, and after you close a terminal with `/quit` a voice message reaches the agent you open next.

**When a sleeping agent does not start again, the topic no longer tells you to start one.** You wrote to a topic whose agent slept, and the agent could not be started. The bot said why and that your message was lost, and right below it that the folder is bound and you may start an agent, as if none had been tried. Now only the first message comes, for a text, a voice message, a file and a message of a topic member.

**When you go on with an earlier conversation, its last messages are only what you and the agent said.** Until now the bot's own notes to the agent («The operator put this topic to sleep…»), its reminders, the head it puts on a request and the scheduled runs a usage limit had held back stood there as your words, and on OpenCode a compaction summary as an answer of the agent. An agent that takes the topic over from another one now gets the conversation without them too, and the summary under its own name.

**With «Stream + answers» an answer no longer comes twice, and the line of the bot's own answer tool is gone.** The agent often wrote its answer into the stream and then sent the same words as the pinned answer, and at the levels «short» and «full» a line like `🔧 mcp__charness__answer_request → Delivered…` stood between them. Now the agent is told to write the answer only once, and that line shows only when the answer could not be delivered.

**`/compact` says that it starts only when it does.** Until now a topic whose agent was at work, or had nothing to compact, first read «Compacting…» and then that it was not possible, and the end of the agent's answer could come below that line.

**`/sleep` now names the background tasks it ended.** It said only how many there were («background tasks: 1»), so you could not tell whether your dev server or a finished check had been stopped. Now the reply reads «background tasks: «npm run dev»».

**After you sign an OpenCode account in again, the topics that stopped on it go on by themselves.** When the sign-in ran out in the middle of work, you were told to sign in, did, and then nothing happened until you wrote something, without knowing what was done and what was not. Now the pinned notice has a «🔑 Sign in again» button, and once you are signed in, every topic that waited for the account goes on: the agent is told to continue where it was stopped, or gets the messages you sent meanwhile. A command the agent left running in the background does not hold it back. A topic you moved elsewhere, quit, started anew or put to sleep in between is left alone, and while a topic waits, the bot's reminders do not write to it. When only a `/compact` was refused, the notice says to run it again after the sign-in. This is for OpenCode 2.

**When OpenCode is not signed in, the topic now says what to do about it: `/accounts`.** Until now it told you to restart the OpenCode server, which does not sign anyone in.

**`/limits` now shows when the OpenCode account a topic runs on is not signed in.** Before, no account on the board had the ✓ then, and the message did not name the reason. Now the ✓ stays on that account, and the message says «Second — 🔑 not signed in».

**A ChatGPT account that is used up no longer looks free.** When the bot could not read an account's usage, for example because its sign-in had run out, `/limits`, `/accounts` and the list agents choose an account from showed 0 % once the old reset had passed, and agents launched work on an account that refused it. Now such a window shows «?», and an account that was refused for its usage limit is marked as used up until its reset. It also counts as used up when ChatGPT itself says so although its windows look empty or are missing from the answer. The mark is for the sign-in that was refused: when you sign another account in, it goes. An agent that asks for a worker of a role set to OpenCode in `/workers` is now told so as well, and to launch it on Claude.

**`/login` in a topic no longer offers the subscription's link when the main Claude account pays per request.** It opens the Claude Console sign-in, as 🔑 in `/accounts` does. The message for that account also no longer offers to paste an API key, which the bot then refused to store.

**An OpenCode account picked while the agent works is no longer forgotten when the bot restarts.** The bot promised to switch once the agent was done, but a restart or an update in between left the topic on the old account without a word. Now the pick is kept and the topic switches as promised.

**After a failed switch to another OpenCode account a topic without a model of its own stays without one.** The switch was undone, but the model the topic happened to run on was kept as if you had picked it, so the topic no longer followed General or the account's default.

**A topic moved to another OpenCode account no longer starts on a model made for one field of work.** When the new account did not have the topic's model, the bot took the first one listed, which could be a healthcare or a security edition. Now it takes `gpt-6.2-sol` on an OpenAI account that offers it, and the first general model otherwise. The list the bot drafts for automatic switching at a usage limit follows the same rule; a list you already have stays as it is.

**Removing an OpenCode account shows that it is under way and ends with a message in the topic.** Before, the button stayed without an answer until every topic had been moved, and the result was a pop-up that is easy to miss. Now the screen says so at once, and the topic gets the result, with one line for each account its topics went to.

**An OpenCode account is no longer deleted while a topic still runs on it.** Before, one topic that could not be moved stopped the removal half-way without a word, or its account was deleted and its next message ended in a sign-in error. Now the other topics are moved, the account stays for that one, and the message says how many topics moved and why it stopped.

**After a restart the bot answers at once, also while OpenCode 2 cannot start.** Until its server answered, nobody got an answer, not even in the topics on Claude. Now those topics work from the first second. A topic on OpenCode 2 that has something waiting gets one line, its message is kept, and it goes to the agent by itself as soon as the server is there. `/esc` says why there is nothing to stop yet.

**`/accounts`, `/limits` and `/status` no longer stand still when the OpenCode server runs but does not answer.** They waited for it for half a minute or more. Now they wait a few seconds and then show what the bot knows by itself.

**What you change while the bot is very busy is no longer lost when it is killed.** The bot saved its state only after half a second without changes, and with many topics at work there was no such pause: a killed bot could forget a model you picked, a folder you bound or a reminder. Now it saves at the latest two seconds after a change.

**On a full disk the bot no longer fills it further.** Every try to save its state left a part-written copy behind until the next start, one after another. Now a failed try removes its copy.

**A round of small wording faults is gone.** When Claude does not start again on a model or effort you picked, the topic says so in plain words, with what Claude itself said, and no longer with an internal error; a short pop-up answer ends on a whole word. The pinned line, `/c` and a few more answers are in the language of the chat. A sign-in link that comes too late is told as that and names `/accounts`, one lost task is called a task, and in `/status` the long note about the machine's own sign-in stands below the account's figures. In Russian and Ukrainian the bot now says «ты» / «ти» everywhere: about a hundred messages in each still used the formal form, so one screen could mix both. In Ukrainian a topic is always «топік» and an account always «акаунт»; two words stood for each.

**In Russian and Ukrainian the bot calls a topic «топик» / «топік» everywhere, and an account without a sign-in is worded the same in every list.** Until now messages said «тема», «тред» or «топик», and one screen had both «вход не выполнен» and «не выполнен вход». `/help` and `/doctor` no longer leave «binding» in English, nor does `/whoami` in any language, and the counts in `/doctor` read right.

**The button of an OpenCode account with a long name fits a phone.** «🔑 OpenCode · Marketing department · openrou…» was cut at its end. When there is no room for both, the button now shows the account's name alone, and the list above it names the provider as before.

**On a busy machine the skills restored after a compaction stay in order.** Claude Code agents get a long restore in numbered parts. When the hook of one part started more than 3 seconds late, the next part no longer waited and came first. It now waits up to 10 seconds, 20 in all; only a part that never comes makes the compaction wait that long.

**«As in General» in `/effort`, tapped while Claude is starting again, is no longer confirmed and then not used.** After a switch to another account Claude starts again, which takes a few seconds. A tap in that time was confirmed with General's level, but Claude came up with the topic's old level and kept it until its next start. Now the bot waits for that start, and Claude runs the level the topic shows.

**`/sessions` in Russian, and signing in to an OpenCode account and naming an account in Ukrainian, speak to you as the rest of the bot does.** Some of these messages said «вы» / «ви» in the middle of a conversation in «ты» / «ти». Now all of them use the informal form.

**On OpenCode 2 a lost or damaged program file is now downloaded again by the bot.** Before, every topic only said that the server does not start, and you had to put the file back by hand. If the download fails, the topic now says why. On a full disk the bot tries again by itself only once an hour; «Try again» does it at once.

**On OpenCode 2 a model or an effort you pick while the conversation is still starting is no longer lost.** The bot confirmed the pick, and the conversation ran the old choice. The same could happen as a sleeping conversation was taken up again, where an effort could even move it from its own model to the default one, and as a message was still on its way to the agent. An effort picked just as the bot moved the topic to another OpenCode account was lost as well, with OpenCode 1 too. An effort picked as one conversation gave way to a new one could be confirmed though the new one's model does not have it. Now the next message runs what the topic shows, whenever you pick.

**«As in General» in `/effort`, tapped just as the bot wakes a sleeping Claude, takes effect at once.** Claude came up with the topic's old level, though the topic already named General's.

**A scheduled run that waited for a usage limit is no longer lost when the message that carries it does not reach the agent.** Runs that come due during a limit wait for its end and go to the agent together with your next message, or with the bot's own «continue». When that message failed on the way, because the agent's process or its server was gone, you were told so, but the runs were lost without a word. Now they go with the next message that arrives.

**Licence 2.1: a copy shown or shared under another name must say next to it that it is based on Charness, with a link (LICENSE 2.8).** Nothing else changes.

## 4.17.1 — 2026-12-30

**When the agent has answered you in plain text, the bot no longer tells it to send that answer once more.** You write while the agent works, and it often answers in the last text of its turn. The bot then asked it to send the answer all the same, because such a text may as well speak only of the work before your message, and mostly the same text came a second time. Now the bot tells the agent that you already have its text and asks only for what is not answered there. A promise to answer later does not count as an answer, unless you asked to leave it for later: the agent is asked for the answer itself. Whether something is still open is the agent's judgement, so it can still repeat itself now and then. A message nobody answered is asked for as before.

**Code and bold text of an answer no longer lose their look when Telegram cannot be reached for a moment.** When a message did not get through, the bot tried it a second time at once as plain text, also when only the network was down or Telegram asked it to wait. If that second try arrived, you saw loose backticks and asterisks instead of a code block; a question of the agent could lose its bold text the same way. Now the message goes out again as it was, and plain text is only the answer to a message Telegram refuses.

**In a terminal topic the bot's own notes for an agent no longer run as commands, nor does a forwarded caption or voice message.** The first voice message after `/terminal`, every file and album, and every `/schedule` were typed into the shell together with lines the bot adds for an agent, such as the group's and the topic's name, the folder and the file's path. The shell ran them. Mostly that gave «command not found», but a name with `$(…)` in it was a command that ran, so whoever may name the topic or the group could run commands on the bot's machine. And a password you said was not taken as the password: it ran as a command and stood in the topic and in the bot's record. Now the shell gets the text you send, what you say in a voice message of your own, and your own caption of a file or an album; where the files are saved is said in the topic. The caption or the voice message you forward may be somebody else's words: it is not run, and the topic says so. A text you forward still runs, like one you typed. A message is only given to what the topic was when it came: if you switch between an agent and the terminal while a voice message is still being recognized, it does not run as a command, and the topic asks you to send it again. `/schedule` answers there that the topic has no agent, and a schedule set earlier, while there was one, is not typed into the shell.

**A text that begins with a dash or ends with a semicolon now arrives as you wrote it, in a terminal topic and in Claude's tmux mode.** A line such as `- fix the login`, or a password that begins with a dash, was not typed at all: only the Enter came, an empty line for the shell or an empty password. A semicolon at the very end was cut off, so `find . -name '*.tmp' -exec rm {} \;` ended in an error, and the password `hunter2;` was taken for a wrong one. The other modes of Claude and OpenCode were not affected.

**What you type or say no longer stands in the bot's log, a password in a terminal topic included.** Every line typed into a terminal topic, every message to OpenCode and every recognised voice message was written out there: in a file on the bot's machine that is kept for six hours, and, if the bot runs as a service or in Docker, in the system journal or the Docker log for as long as that keeps it. If you typed a password into a terminal topic, change it or clear that log. The log now says only how long the text was. The `/trace` record, which is on unless you turn it off with `/trace off all`, keeps only the length of what you type or say in a terminal topic too, and leaves out a pasted sign-in code or link. It still keeps the first 120 characters of other messages, spoken ones included, and of what a terminal prints, which begins with the command you typed.

**In a terminal topic a command you type twice shows its output twice.** The second time nothing came when the output was the same as before, and of a command that printed some lines an earlier one had printed too, those were missing. Now what a command prints is shown whether or not an earlier one printed the same, also under a prompt that rewrites itself when you press Enter. A program that keeps drawing its screen anew still shows only what changed, and so does a command that clears the screen first.

**The end of an answer is no longer lost when Telegram cannot be reached just as the agent goes to sleep.** In the Claude mode that ends the agent after every answer this could hit any answer; otherwise it took `/sleep`, an idle hour or a move to another OpenCode account at that very moment. After two tries in a row the text was dropped without a word, and the agent went on as if you had read it. Now it waits and comes as soon as Telegram takes it, ahead of the next answer.

**After a stop that ran out of time you are almost never asked twice to send a message again.** The bot asks under a message it could not hand over. When Telegram left one such line without an answer until the very end, the bot was gone before it noted which of the others had arrived, and the next start sent them once more. Now that is noted while the bot still waits; only a line that arrives in the last 0.2 seconds of such a stop can still come twice.

**A message of an answer no longer comes a second time when Telegram asks the bot to slow down.** An answer grows inside its message as the agent writes. When Telegram refused that change for a moment, or could not be reached, the bot sent the whole message again, longer, below the first one. Now the new words wait and go into the message where they belong. When the conversation ends at that very moment, they come as a message of their own.

**A command the bot does not have is answered.** The old `/unbind`, `/where`, `/stop` and `/cancel` got no answer at all, as if the bot did not hear you. Now it says that it has no such command and where all of them are listed, and for `/unbind` that you leave the folder with `/bind` → «Leave current dir». In a topic without an agent any unknown command is named so too, above the hint how to start one. A command of the agent's own still goes to the agent. Capital letters no longer matter: `/Status` is `/status`.

**A long answer that reads exactly like the one before it is shown again.** When you asked the same thing twice within a minute and the agent answered with the same words, letter for letter, the second answer never came and nothing said so. It took 200 characters or more; a short «yes» or «done» always came. A safeguard against one text being sent over and over took it for a repeat. Now what the agent answers to a new message is always shown.

**On OpenCode 2 an effort you pick just as the first answer begins is no longer lost.** This could happen on an OpenCode server that runs without the bot's plugin. If the pick landed in the few thousandths of a second in which the server stored the conversation's model, the bot confirmed it, but `/effort` went on showing the old level and the next messages ran on that one. An effort you dropped at that moment stayed in the same way. Now the next message runs what you chose.

## 4.17.0 — 2026-12-27

**A long OpenCode error no longer makes the bot stand still.** Before the bot shows or logs an error it cuts out the passwords of web addresses. On a long text without spaces, such as an encoded file that a provider sent back, that took seconds (2.5 s for 40 KB, and four times as long for twice the text), and no topic got an answer meanwhile. It now takes a few milliseconds, and the passwords are still cut out.

**The notice about lost background work names only what was really lost.** When you picked another model, effort or account while a sub-agent of Claude was still working in the background, the topic also named «the turn it was in the middle of» as lost, though Claude had finished its answer, and Claude was told the same. A sub-agent's steps counted as a running turn. For the same reason the topic could go on showing that Claude is typing after its answer, and `/compact` could be refused as busy. The other way round, a `/compact` sent just as a background task had finished swallowed Claude's answer about that task; now it says that the agent is busy, and you send it again after that answer. A compaction the agent itself asked for waits for that answer and then runs.

**Started with an empty or misspelled `TZ`, the bot answers `/status`, `/timezone` and `/limits` again, and your schedules now run on the machine's clock instead of UTC.** A line `TZ=` in an env file, or a misspelled zone there, left the bot without a time zone it could name: these commands, the accounts and `/schedule` ended in an error, and the clock ran on UTC. Now an empty or unknown `TZ` counts as not set: the bot uses the machine's own zone and says in its log that it passed the value over. A zone written in another way, such as `europe/berlin` or the path of its file, is understood. On a machine that is not on UTC a daily «9:00» comes at 9:00 of the machine from its next run on; when that hour of the day is past already as the bot starts with this version, the run comes right after the start, once; a job that runs several times a day goes on with its next run. `/timezone` sets another zone.

**`/claude` or `/opencode` alone on a conversation that was kept now says that it is back.** When the agent slept, or the topic had moved to the other agent meanwhile, the command brought the old conversation back but the topic said nothing, and only the pinned status changed, so it looked as if the command did not work. Now the bot answers as after an ordinary start: the agent, the folder, the model and effort, and that your conversation goes on. The start buttons do the same.

**When Claude does not start again for another model or effort, the topic now says so and why.** A running Claude has to start again for such a change. When that start failed, you got no answer at all, whether you typed the change, answered with a number, or tapped a button or «As in General», and the agent stood still. Now the bot names the change that did not go through and the reason, the topic keeps the model and effort it had, and your next message starts the agent again.

**A Claude account you added with `/accounts` now always runs on its own sign-in.** When the machine had a Claude credential of its own, such as `ANTHROPIC_AUTH_TOKEN` for a gateway, `CLAUDE_CODE_OAUTH_TOKEN` or the switch for Bedrock, Vertex or Foundry, Claude Code used that one for every account: you picked another account and the work still went through the first, and a new account looked signed in before it was. Now an added account starts without them, whether they stand in the environment or in one of Claude Code's settings files, and its sign-in goes to Anthropic only, never to a gateway's or a proxy's address. The main account keeps them, so a gateway you set up on purpose still works, also one that takes a key of its own in `ANTHROPIC_API_KEY`, which the bot used to drop; a key of Anthropic's own (`sk-ant-…`) is still left out, so it never pays in place of your subscription. `/accounts`, `/status` and the answer to your pick say when a setting is used instead of the account's sign-in, and in which file it stands. When an address of a gateway or a proxy is set, `/accounts` and `/status` also say that added accounts go straight to Anthropic. The short answer to a tap on an account no longer breaks off in the middle of a sentence. Agents that start workers are given what keeps them on the account the bot names, also when an agent on an added account starts one on the main account: that one used to run on the agent's own account. The main account is not offered to such an agent when only the machine's environment signs it in, for its workers do not get that. The check whether an API account has credit again now always asks Anthropic itself.

**In a private chat with the bot the messages of an answer no longer change places, and none is lost when Telegram refuses it for a moment.** When the bot had several messages of an answer to send there, right after a start or behind a very long text, what the agent wrote meanwhile came in between them; when the bot was stopped again just then, a part could be lost and another one come twice. A message that failed twice, because the network was down or Telegram asked to slow down, was gone without a word. Now everything the agent writes goes out one after the other, as in a group, and a message that failed is sent again in its place.

**A restart in the middle of a long answer no longer shows one of its messages twice.** Telegram sometimes takes several seconds to confirm a message. The bot began to send one shortly before it ended, was gone before the answer, and sent it again after the start. Now a bot that is stopped, updated or reloaded sends at most two more long messages of an answer to a topic, none after 2 seconds, and waits for the ones on their way; the next bot shows the rest, in order, each message once. Only a message Telegram takes longer than about 6 seconds to confirm can still come twice, or one on its way when the bot crashes or is killed: twice is better than lost.

**The end of an answer is no longer lost when you leave the conversation just before the bot restarts.** Parts of a long answer can still be on their way when you send `/new` or `/quit`, pick another conversation, leave the folder or move the topic to another agent, or when the bot moves the topic after a limit. When the bot was stopped or updated in that moment, the parts it had not sent yet were gone without a word. Now the next start shows them first, whatever the topic runs by then. The same holds for an OpenCode answer when its conversation cannot be opened at the start, or when more than 20 of its texts still wait.

**The reminder of what you missed while the bot was down is readable now, and a long one arrives.** After a start the bot shows the last messages of a conversation that went on without it. They came with the agent's backticks and asterisks as plain signs, and when they were longer than one Telegram message, nothing came at all. Now they look like the agent's answers, code and bold included, and a long reminder comes in several messages: about three at most, a longer one loses its beginning and says so.

**What you send behind a slow file is no longer lost without a word when the bot stops.** The messages of a topic wait for each other: while a file was still being downloaded, the text, voice note, file or album you sent after it waited too, and when the bot was stopped or restarted then, the agent never got them and nothing told you so. Now the bot says under each such message that it stopped before it handled it and asks you to send it again. When Telegram is too slow for that while the bot stops, the rest of these lines come after the next start.

**A file or a voice note you sent just before the bot stopped is no longer lost without a word.** When the bot was stopped or restarted while it was still downloading the file or turning your voice into text, the agent never got it and nothing told you so. Now the bot says under that very message that it did not reach the agent and asks you to send it again, at the stop or after the next start. An album gets its line under its first photo. An automatic update waits until the message is through. The bot also says so of a message it was about to hand to an OpenCode agent held up by its own sub-agent, and of the text you typed with `/claude` or `/opencode` when that agent was still starting or the topic was just being moved to another account or backend.

**An update of the bot no longer comes in between while it moves a topic to another account, model or agent.** When an account hits its limit the bot moves the topic and lets the agent go on there, which takes some seconds. An automatic update, or a tap on «Update to … now», in that moment could restart the bot before the agent was told to go on: the work stopped, and nothing said so. Now the update waits until the move is over, for 15 minutes at most.

**The bot answers right after a start, even when Telegram does not take its command menu yet.** After a few restarts in a row Telegram may refuse the list of commands for many minutes, and the bot heard nothing until it was accepted: your messages waited. Now the bot listens at once and hands the list over when Telegram takes it, also in the other languages, which were not tried a second time before.

**A code block no longer falls apart when it is shown in several messages.** When the bot restarted, Telegram asked it to slow down or you wrote something while the agent was in the middle of a block, the rest of the code came as plain text with loose backticks, and the words after it could turn into code instead. In a private chat the same happened to a block longer than one message. Now the block goes on as a block in the next message, on Claude and on OpenCode, and one that is still being written looks like a block from its first line.

**The end of Claude's answer is no longer lost when the bot is killed.** When the bot crashed or was killed while Telegram was asking it to slow down, the parts of the answer that still waited were gone for good; a part you had already seen could also come a second time. Now they are kept from the moment the bot reads them and shown first after the restart, in order; only a message Telegram had not confirmed yet when the bot was killed can come twice.

**A very long Claude conversation again gets its reminder of what was said last after a bot restart.** Once a conversation's file had grown past half a gigabyte the bot could not read it at all: no reminder at any restart, no last messages when you resumed it, no summary for the agent that took over from it, and it was missing from `/sessions`. Now the bot reads only as much of the file as it needs, from its end, so all of these work at any size, and waking up a long conversation is quicker.

**The key of an account you signed out of or removed no longer stays on the disk in a forgotten copy.** When the bot was killed while it saved an API key, a server's password or its own settings, the half-finished copy stayed in the account's folder for good, and signing out did not touch it. Now the bot removes such copies when it starts, also those older versions left: from the folders of the Claude and OpenCode accounts, from its config folder, from the folder of the paired machines and, for its own one file there, from `~/.claude`.

**The Claude Code mode you pick with `/claude_mode` in General is now the mode of every topic.** Before, each topic had to be switched one by one. Now every topic without a mode of its own takes General's from its next start or wake-up, with the same conversation; a running agent is not restarted. A mode you picked in a topic stays, and «As in General» gives the topic back. `/claude_mode` in General used to change General only.

**The OpenCode account and model you pick with `/limits` in General are now those of every topic.** Before, General only said that an OpenCode model is picked inside a topic. Now an OpenCode row there opens the account's models, and every topic without an OpenCode choice of its own takes the account and the model together: one with a conversation goes on there with your next message, a turn under way is not cut, and a topic waiting for a usage limit goes on at once. A topic where you picked a model or account yourself keeps it, and «As in General» gives it back. «Not set» takes the choice back. General's own agent stays on Claude if it runs Claude.

**What you choose in General with `/verbosity`, `/thinking`, `/tool_results`, `/subagent` and `/timestamps` now holds for every topic.** Before, you had to set it in each topic again, and a new topic started with the defaults. Now every topic that has not chosen such a setting itself takes General's, old and new ones alike; what you chose in a topic stays. «All as in General» and `/timestamps same` give a topic back to General. These commands in General used to change General only.

**The Claude model you pick with `/model` in General is now the model of every topic.** Before, each topic had to be told one by one, and `/model` with no agent running was refused. Now every topic without a model of its own takes General's from its next start or wake-up, and General's idle agent takes it at once. A model you picked in a topic stays, also after `/new`, and «As in General» gives the topic back. You can type any model name after `/model`; when the bot does not know it, the answer says so, in case it is a typo. `/model` in General used to change General only.

**A Claude account you choose in General now reaches the topics the bot had moved to another one.** After a limit or a lost sign-in such a topic stayed where the bot had put it, as if you had chosen that account there. Now it comes back to the account for all topics, and a topic that waits for a limit to reset goes on with it at once. A topic whose account you chose yourself keeps it, and «As in General» in `/accounts` (it was «↩ Use the account for all topics») now works during a wait too.

**General is now a chat with an agent too.** `/claude` or `/opencode` in General starts an agent in the folder that holds all your projects, and from then on you talk to it as in any topic: messages, voice, files, questions with buttons, `/new`, `/sessions`, `/claude_mode`, `/sleep`. Nothing starts by itself after the update, and the other topics work as before. `/status` there shows General's own report first and the other topics after it, and the agent is told that every project is inside its folder and that other agents work there. The people on General's `/access` list may talk to this agent as well. The main thread of your private chat with the bot works the same way.

**A topic can now work in the folder that holds all your projects.** The folder list of `/bind` and `/topic` has a button for it, named after the folder with «(root)», and `/bind .` does the same. An agent there can read and change every project, also the ones other topics work on, so the message that confirms the folder says so.

**A button under a very old message no longer acts on General.** When Telegram no longer hands a message over, it does not say which topic the tapped button is in, and the bot took it for General: it could bind General to another folder, start an agent there or answer the question its agent had open. Now the bot answers that the message is too old and does nothing else, except under the update notices and the private message about a signed-out account, whose buttons still work.

**An OpenCode topic no longer loses its conversation when its model or account is refused.** When OpenCode answered your messages with an error, for example because the account was signed out, the bot took it for a stuck session and in the end started a new, empty conversation. Now you see the error, and the conversation stays.

**An OpenCode error is now shown once, in its own words.** When a model was gone or refused, the topic got the same error twice, the second time with an internal name and a stack trace under it. Now it gets the reason alone; the bot's log keeps the rest.

**A topic is no longer moved to an OpenCode account that has stopped working.** The bot went by the list of models it had read up to five minutes before, so a topic could land on an account that had lost its sign-in meanwhile and answer every message with errors. Now it asks the account first, for a pick by hand, for the move at a usage limit and for the choice made in General. When the account does not answer or does not offer the model, the topic stays where it is and says why. Sign the account in again through the bot, and the topics that could not take General's choice go there with their next message.

**`/effort` in a topic now names the level you will get first, and then the one still running.** «xhigh (medium from the next start) — as in General» read as if xhigh were General's. Now it says «medium — as in General (from the next start; still xhigh now)».

**When you pick another account, OpenCode or a model while the bot is still moving the topic, the work now goes on once, on what you picked.** The bot moves a topic by itself when its account hits a limit, runs out of API credit or loses its sign-in; choosing where to and moving there takes some seconds. A pick with `/limits`, `/accounts`, `/claude`, `/opencode` or `/model` in that time, or a new account for all topics in General, could leave the work standing without a word, send the agent on twice, or go on with the account or model the bot had chosen, which can cost money when that account is paid per request. A text typed with `/claude` or `/opencode` at that moment was dropped; now the agent gets it. The notices, and the message whose «🔁 Switch to …» button you tapped, now name what the topic really runs on, and the account that really hit the limit. Background tasks that were stopped on the way are still told to you and to the agent.

**The Russian texts of `/login`, `/limits`, `/accounts` and the first setup now say «ты», and the German ones «Themen», like the rest of the bot.**

**A message sent right after the server of an extra OpenCode account crashed is no longer lost.** For up to two seconds the bot did not notice the crash: the message went to the dead server, and the error named the address of another one. Now the message waits until the server is back, and an error names the right address.

**After a bot restart, `/model` again says when the agent still runs another model than the one chosen.** The bot forgot which model a running Claude had reported, so until the next answer the screen looked as if the new model were already in use.

**`/login` now works in a topic on OpenCode.** It was sent to the model as an ordinary message; the sign-in was only reachable through `/accounts`. Now it opens the sign-in menu of the account the topic runs on. Finishing a sign-in by link or code, or giving a named login a new key, restarts that OpenCode server and cuts the turns running on it.

**On Claude, `/login` no longer leaves an API-key step waiting for your next message.** If you had asked to add a provider's API key and then sent `/login` instead of the key, your first ordinary message after signing in was taken for the key and did not reach the agent; a single word would have been saved as the key. Now `/login` cancels the key step and says so, as every other command does.

**Starting a second sign-in in a topic now cancels the first one, and the topic says so.** Two could wait at once, and what you pasted could go to the wrong one: an API key into Claude's sign-in, or, after a Claude sign-in started by a button, your next message to the agent into the API-key step, where a single word would have been saved as the key. Now what you paste always goes to the sign-in you started last.

**`/esc` now takes the buttons off the sign-in menu of an OpenCode account.** The menu of `/login` and `/accounts` kept them after you had cancelled, so it looked as if the sign-in were still open.

**The pinned status line no longer says «no agent · idle» while the agent works.** After the first `/claude` or `/opencode` in a topic, or a conversation picked in `/sessions` there, it stayed so until the agent was stopped or the bot restarted. Now it names the agent and says «running» as soon as the agent is up.

**`/sessions` is easier to read on a phone.** A button carries the number and the title of its conversation, cut with «…» when it is long, instead of running off the screen. A list of one asks you to send 1, not «1–1».

**Fewer English words on screens in other languages.** The effort level, the API key, the button that lists earlier conversations, the arrows of the folder list, the times in `/sessions` and the buttons of `/timezone` are now in the topic's language. The bot says «the root folder» instead of `WORK_ROOT`; only `/doctor`, which lists the settings, still names it.

**On OpenCode an answer no longer loses its beginning or middle when the bot restarts while the agent writes.** The words that had not been sent yet were gone, a code block could fall apart into two broken messages, and an answer that ended while the bot was away came as a shortened recap at best. Now the answer goes on where the topic had it, in the same message, and what the agent wrote meanwhile is posted, each word once. Only words Telegram was too slow to take before the bot stopped come in a message of their own. This holds for an update, a stop and a crash; only a message Telegram had not confirmed yet when the bot went down can come twice, which is rare unless it crashed. The rest of a text the agent was in the middle of comes in one piece when that text ends.

**On Claude, words Telegram did not take while the bot was stopping are no longer lost.** When Telegram asked the bot to slow down just as it went away for an update or a stop, the rest of the agent's answer was gone, and a later part could stand there without the one before it. What could not be sent is now kept and shown first after the restart, once and in order.

**When Claude does not start after you changed the account, the model or the effort, your next message can no longer bring the bot down.** The topic said that the start had failed, but the message you sent after it could stop the whole bot, now and then, and never reached the agent. Now it starts the agent again. The bot also ended the old Claude a second time then, by its process number. If the system had given that number to another program of the same account meanwhile, that program would have been ended. Now the old Claude is ended once.

**A bot that was killed while it saved a file no longer leaves a copy of your words behind for good.** Such copies stayed in the bot's data folder and could hold what you or an agent had written, for example a todo list, or everything the bot knows of its topics. The bot now removes them when it starts, also those older versions left.

**With `charness hot`, a reload no longer cuts the bot off in the middle of its shutdown.** The bot was ended about 20 ms after it was asked to stop, so words it was just sending could be lost or come twice, on Claude and on OpenCode, and a setting changed in the last moment before could be forgotten. It now finishes sending and saving first, as on an ordinary stop. A second Ctrl-C no longer ends the bot at once either: it stops as soon as it has saved everything, within 10 seconds at most.

**On OpenCode a topic no longer shows another topic's sub-agent, question or permission after the bot restarts.** While the bot was taking its topics up again one by one, what came for a topic that was not back yet could show up in another topic of the same folder, and the question then never reached its own. Now it waits for its own topic, and a question or a permission a sub-agent was waiting for is taken up again too. The same goes for an OpenCode you run yourself in the folder: its words stay out of the topic.

**A topic no longer looks as if the agent were still at work after it has finished.** When an agent sent you its answer and ended without writing anything more, the «•••» thinking line or the line of its last tool («🔧 Bash», «✅ …») stayed at the bottom until you wrote again. Both now go at the latest when the turn ends, on Claude and on OpenCode, and at once when you stop Claude with `/esc` or change its model, effort or account in the middle of its work. A «•••» line Telegram was slow to confirm no longer slips past the answer either, and one still waiting to be sent when the answer comes is not sent at all. The same goes for the «sub-agent» line: one closed before it was sent could show up afterwards, or stay for good. On Claude a «•••» line could also appear under a question that was waiting for your answer; it no longer does. And if you chose to keep the agent's thinking (`/thinking short` or `full`), a question no longer removes the thought above it.

**With `/thinking full`, a thought the agent has finished no longer looks as if it were still going on.** Its message kept the «•••» heading for good. The heading now changes to «💭 thought for 12s» when the thought ends, and the full text stays under it.

**On Claude per turn, a thought you chose to keep no longer disappears when the agent's process stops after its answer.** With `/thinking short` or `full`, the message could be deleted when Telegram was slow to take its last change. The same went for `/quit`, `/new` and an error at that moment, on every agent.

**On Claude the seconds in «💭 thought for 12s» no longer include the tools the agent ran after the thought.** A short thought before a ten-minute build read as ten minutes of thinking. With `/thinking short` or `full`, each thought before a tool is now a message of its own, as on OpenCode.

**On Claude the sub-agent line now says what the sub-agent is doing.** It read «🤖 sub-agent: sub-agent»; now it shows the task's name from the start, for example «🤖 sub-agent: Count the files · 0:14», as on OpenCode. When several run at once, it names the one that has run longest, moves on to the next when that one is done, and goes when the last one ends. A sub-agent that works in the background keeps its line after the agent has written to you; before, the line went with the agent's turn and you could not see that anything was still running.

**On Claude the sub-agent line no longer stays and counts on after you changed the model, the effort or the account while a sub-agent was at work.** The change starts the agent's process anew and the sub-agent ends with the old one, but its line went on for up to half an hour, and the next sub-agent took over its time. Now the line goes at once, and so it does when you stop the agent with `/esc`.

**The line of a sub-agent that works for over half an hour no longer starts again from 0:00.** The bot takes a line away after 30 minutes, in case its sub-agent is long gone. If the sub-agent is still at work, its next step brings the line back, and now it counts on from the real start.

**A message to a sleeping agent is no longer lost without a word when the agent does not wake.** The topic said only why the start failed, and when waking broke off with an internal error, for example while the topic's record was being saved, it said nothing at all, or that a file's download had failed. Now the topic gives the reason and says in the same message that your text, voice note or file did not reach the agent, so you know to send it again. The same goes for the text of a `/schedule`, and for a message you sent while the agent was being put to sleep, which the topic had said is queued. A tap on an option of the agent's question loses nothing: the question keeps its buttons, and the topic says only why the start failed.

**An album reaches the agent as one message again, also when its photos take long to download or the agent sleeps.** When a photo took more than two seconds to download, the agent got the album in pieces, started on the first photo and saw the caption with only one of them. When a sleeping agent did not wake for the first photo but did for the next one, that photo was missing, and often the caption too. Now the album waits until every file has been downloaded or has failed. One file can hold it up for five minutes at most; a file that arrives later is sent on its own. When a file of the album cannot be downloaded, for example because it is too big, the agent gets the other files with the caption even if the caption was on that file. When the agent does not wake, the album is refused as a whole, and the topic says once that it did not reach the agent. An automatic update waits until the album is in, and if the bot is stopped or restarted before that, the topic asks you to send the album again.

**A file, photo or voice note whose download is cut off in the middle no longer blocks its topic until the bot restarts.** When the connection closed halfway, the bot waited for the rest forever, and every later message in that topic waited behind it. Now the download is tried again, and if it still fails, the topic says so and goes on.

**A command run on a runner with `charness runners exec` no longer ends now and then with a stray «No such file or directory» line.** The line came from the runner's own helper and followed the command's exit marker.

**An agent's reminder of its earlier question now replies to it, so one tap opens the question.** The send tools now report the ids of the messages they posted and take `reply_to`, so an agent can also point back at an earlier message of its own. Each report also says how to remind you of that message later, so a reminder that comes from a scheduled run now normally replies to the question without being told to. Only messages the agent posted in that topic can be replied to. A reply that cannot be linked (a deleted message) never loses the text: it goes out plain and the agent is told. A `/compact` summary also keeps the ids of the questions still waiting for your answer.

**Updating straight from a version older than 3.14 no longer cleans up the bot's old tool server name, `telegramBot`, in agents that are running at that moment.** An OpenCode folder whose agent was working can list the bot's tools twice until the bot next starts while that folder is idle. A Claude agent that was already running can be without the bot's tools until the bot stops it on idle (about an hour) and your next message starts it again. Updates from 3.14 or newer are not affected.

**When an agent sends several messages or files at once, one that gets stuck no longer takes the rest with it.** Charness used to stop at the first item Telegram did not confirm, never sent the ones after it, and gave the agent one «delivery unknown» for the whole batch. Now every item is sent, one that certainly did not arrive is sent once more, and the agent is told which item is missing or unconfirmed and why. An unconfirmed item may already be in the topic, so it is never sent twice. The agent also gets this answer when Telegram is slow: a batch too long for one call stops in time and names the items it did not send, and where the rest of a long text starts. The cause is in the log too.

**Photos and files sent over a slow connection are no longer cut off after 30 seconds as «delivery unknown», and a stalled upload no longer blocks the topic for up to 15 minutes.** An upload now gets time by its size, and one that stops moving for a minute is given up as failed, so the next messages go out and the file can be sent again.

**Text typed after `/claude` or `/opencode` now always reaches the agent, whether it sleeps, runs or starts fresh.** `/claude fix the failing test` woke a sleeping agent but dropped the text without a word; so did a fresh Claude start, and a `/claude` or `/opencode` that returned to an earlier conversation. An agent that was running only answered «already running». The text now goes to the agent like any message you send; without a text a running agent still answers «already running». When the command is sent as a reply, the message it replies to goes along, also when the bot asks before switching agents.

**A text typed after `/claude` or `/opencode` is no longer lost without a word when that agent does not start, or when the question «Switch this topic…?» has gone out of date.** The topic said only that the start failed; now it also says that your message did not reach the agent, so you know to send it again. The same goes for a text that was to be handed over with the conversation, and for a start that breaks off with an internal error, which used to leave the topic without any answer. If the bot restarted, or a newer question replaced the first one, before you tapped «Continue», the topic said only that the question was out of date; it now says the same about your text. It also does when the question itself could not be sent.

**After `/clear_messages` the agent's open question is posted again, so your next message can no longer answer a question you cannot see.** The clean-up deleted the question's message too, but the bot still waited for its answer: a «1» you meant for something else picked its first option. The question now comes back at once with its buttons, also one that was asked again after an idle compaction.

**`/schedule` sent while a topic waits for its usage limit to reset now ends that wait, like any message you send.** Before, the agent took the schedule request, and at the reset the bot still told it to continue the interrupted work on top of it.

**The status line of the agent's own send no longer stays above or below its answer.** The «🔧» line is removed before the answer is posted, and a change of that line that still waits to be sent no longer holds the answer up. On OpenCode a «✅ charness_answer_request» or «✅ charness_send_messages_to_user» line used to appear under the answer and stay there until something else happened in the topic; a send that worked now shows no such line. A failed send still shows its «❌» line, which goes once a later send is delivered, also when that one sends a file or goes to another topic, and at the latest when the turn ends.

**A text the agent writes right before it sends a file now stands above that file.** On OpenCode such a text could land under the file, or be added to a later message below several files. Files, messages and answers that an agent sends in several calls at once also reach the topic in the order of the calls.

**What Claude writes after a tool call or in a new turn now starts a new message.** When a tool finished quickly, the next text was added to the end of the text before the call («Reading the first line.FIRST LINE»); after a file Claude had sent this could happen too. The same happened when Claude went on by itself after its turn was over, because a background task had ended, and to a «Claude error» line. Topics on the deprecated tmux mode keep the old behaviour; OpenCode was not affected.

**A Claude worker started under another home folder no longer takes a place on your main account.** With «Per account at once» set, any `claude -p` of the same system user that named no account folder counted as the main account's, also one signed in elsewhere, so new work went to another account or waited for no reason.

**`/compact` on OpenCode no longer says «Failed to compact» while the model is still writing the summary.** The bot gave up after 30 seconds, and the summary arrived a minute later all the same. It now waits as long as OpenCode works on it and calls it failed only when it failed, was interrupted, or the server died or stopped answering. A slow compaction holds back your next messages for 30 seconds at most; after that `/esc` can stop it, and a prompt you send is read once it is over. A compaction you stopped yourself now says «Compaction stopped» instead of «Failed to compact … Aborted». After a compaction that was stopped or failed, also while the bot restarted, your next message is answered: OpenCode used to start the compaction again on it and never reply. Another `/compact` meanwhile is told that the context is still being compacted. When you end the conversation meanwhile (`/new`, `/quit`, another agent), its compaction says nothing more; on Claude a «Failed to compact» line could turn up in the new conversation.

**A bot restart during a `/compact` on OpenCode no longer posts the hidden summary as an answer.** After a restart, an update included, the topic got the summary the bot was meant to keep to itself, together with the model's reasoning and the bot's own marks, the agent's next answer was added to its end, and nothing said that the compaction was over. Now it ends as usual: «✅ Context compacted.», the summary and the self-review shown or hidden as the topic's settings say, and the next answer in a message of its own. This also holds when the compaction finishes while the bot is away.

**On OpenCode `/esc`, `/c`, `/quit`, `/new`, `/sleep` and a pick in `/sessions` now also stop a message that is still on its way to the agent.** A message can wait in the bot for a moment: while the OpenCode server restarts, while a stopped compaction is cleared away, while a provider's retry is cancelled. Stopped in that moment, it was sent all the same, and the agent started work it had just been told not to do. The topic now says that such a message did not reach the agent, whatever it is set to show. When you move the topic to the other agent instead, the message goes along with the hand-over, in whole however long it is (OpenCode 2 too: a long one used to be cut in the middle). A message you write after the stop goes out as usual.

**`/esc` while Claude is waking up no longer shows «Claude error: API error».** A message to a sleeping topic with `/esc` right behind it ended in that line, though nothing had failed: Claude only reported that it was interrupted. A real API error is still shown, also right after a stop.

**A switch to the other agent no longer ends in «Switched this topic to …» when that agent did not start.** The topic said why the start failed, and right after it that the switch had worked. Now the line says that the switch failed because the agent did not start: under the question whether to switch, after picking an account or a model, and on the button of a usage limit notice. The same holds for a move to another account of the same agent while the topic waits for a usage limit: it said «switched» as well, or, when the agent was still running, did not answer the tap at all. A switch that breaks off with an internal error is answered with the reason too, also one to another account of the same agent or one that waited for the agent to finish its turn, and if your last message was going along to the other agent, the topic says that it did not reach it. When a move to another OpenCode account breaks off like that, your next messages no longer stay «queued» for good, and they run on the account and the model the topic had.

**What `/sleep` removed is no longer forgotten when the next message is stopped by another `/sleep`.** The agent learns of the removed jobs from a note on the message that wakes it. When that message was put back before the agent read it, the note was lost with it. It now goes with the next one.

**On the per-turn Claude backend, a message sent right after an interrupt is no longer lost.** The bot could take the CLI's own «Request interrupted» line for that message, count it as read and stop the process before Claude had seen it. This could hit a paused Jira task that was told to continue at the moment its turn was cut off: the comments written during the pause went with the message.

**A runner on ARM Linux now shows the name of its CPU.** `/runners`, `charness runners` and the screen that pairs a machine said only «CPU, 10 cores» or «unknown», because the kernel names no model there. The name now comes from `lscpu`; a chip with two kinds of cores shows both.

**The folder in «OpenCode ready in …» no longer stands between visible backticks.** About thirty of the bot's own messages showed such marks around a name: the start messages, the refusals of `/bind`, `/thinking`, `/effort`, `/language` and `/timezone`, the sign-in hints. They now read as plain text in every language. The hint that the bot may not delete messages shows the name of the missing right as code.

**In a private chat with the bot, the agent's next turn no longer joins the end of the message before it.** It could happen when an earlier text was still being sent while the turn ended and the next one began within seconds.

**A formula, a wildcard or a pointer in an agent's text keeps its asterisks.** «19*21 = 399 is larger than 17*23 = 391» used to arrive as «1921 = 399 is larger than 1723 = 391» with the middle in bold, so the numbers were wrong. The same happened to `2 * 3 and 4 * 5`, `2**10`, `COUNT(*)`, `*.ts and *.js`, `src/*, test/*` and `char *a, *b`, in answers, headings, tables and in the questions an agent asks. Real `*emphasis*` and `**strong emphasis**` are bold as before; only `** Title **`, with a space after its first marks, and a single `*` inside a word (`un*believ*able`) now show their asterisks. A few rare texts that look exactly like emphasis still turn bold, for example `**kwargs and 2**3` or `*foo, bar*` on one line; put such text in backticks. The columns of a narrow table now line up when a cell holds an asterisk or a backtick (such a table can now be wide enough to come as a «▸» list instead), and a question no longer shows a backslash in a name like `my_file` in its title or before a «]».

**An installed Charness now comes with the security fixes of the packages it is built on.** `cross-spawn` and `proxy-addr`, each with a critical advisory, are updated, and so are the MCP SDK, the web server packages under it, `form-data` and `zod`. A tool call of an agent with an absurd number of values is now refused before it is checked, so it cannot stall the bot.

## 4.16.0 — 2026-12-24

**Charness can now balance task agents across Jira projects, so one project no longer takes every slot.** Turn it on with «⚖️ Balance projects» in `/task_agents` in General (or `taskAgents.projectBalance` in `settings.json`). A project with nothing running then goes first within its priority. Its first waiting issue gets one comment from the AI that offers its requester a slot now, by pausing the most recently started issue of a project that runs several. «take the slot» does it; «not urgent» or no reply keeps the queue order. `/task_agents` also shows the running issues by project.

**The agent's self-review after a compaction no longer repeats the same list: a topic gets each proposal once.** The agent carries its unanswered proposals from one compaction summary to the next, so with the idle compaction on, the bot posted the whole list again every half hour. Now it posts only the items the topic has not been shown yet, and no self-review message when there are none; it remembers them over a restart.

**A Highest-priority Jira issue no longer waits when every task-agent slot is busy: Charness pauses one working issue and starts it in the same poll.** The paused issue is one handed over, not touched by a person in the last 30 minutes, of a project that runs several issues if there is one, else the lowest priority, then the most recently started. It gets one comment saying so. Its agent finishes at a safe point (a turn still running after 5 minutes is interrupted), a context over 200 000 tokens is compacted, and the process stops. Comments written meanwhile are kept, and the issue resumes by itself in its own conversation, first in its priority, when a slot frees up. `/task_agents` shows how many issues are paused.

**A dropped connection to Telegram while the bot starts no longer stops it.** A network failure, a 429 or a Telegram server error at start is now tried again after a growing pause (up to 30 s) until Telegram answers, so an update no longer leaves the bot offline for a minute. A refused bot token still stops the start at once, with a message that names `TELEGRAM_BOT_TOKEN`.

**Two new `settings.json` settings let you check a second Charness instance live in a group another one serves.** `devOnlyTopic` makes an instance handle only one topic and post nothing anywhere else; `ignoredTopics` makes an instance stay out of the topics it names — no replies, bind picker, pins or status lines, and no agent started or woken there — while it serves every other topic. Scheduled jobs, checks, reminders and resumes after a usage limit that fall due in such a topic wait, and run once when it is served again; unanswered requests there wait too. Both are off by default, set by hand and applied without a restart. A broken edit keeps the last valid isolation in force, across restarts too; an instance whose first isolation setting is broken does not start until the file is fixed.

**Changing `/timezone` no longer drops a one-time job that is waiting for its agent.** A run that had come due but still waited, for a busy agent or behind another job of its topic, was removed with the change, and its prompt never reached the agent.

## 4.15.0 — 2026-12-22

**Charness can now spread the load across your Claude accounts and cap how many workers one conversation runs.** Set «Per account at once» and «Workers per conversation» in `/limits_autoswitch` in General (both Off by default; `settings.json` `accountLoad`), and `/limits` shows how many places each account has in use. New conversations, the bot's own wakes and new workers then go to the account with the fewest places in use, and a full account is skipped. Your own messages are never held. With every account busy, or a conversation at its worker cap, the agent launches nothing and retries a few minutes later. `charness claude-profiles` follows the same rules. `--resume-session` names the worker being resumed, and `--best --model <provider>/<model>` exits 4 for an OpenCode worker. Agents start their workers with the conversation's mark. A hand-over now asks once more for the new worker. Waking conversations, with or without a per-account cap, no longer move to an API-billed account whose credit ran out by the expiry day you set.

## 4.14.0 — 2026-12-19

**German and Uzbek self-review confirmations now use the same wording as `/help`.** The corrected phrasing also appears in the settings and the self-review header.

**`/compact_on_idle` now keeps the `+100k` check mark visible on narrow screens.** The heading clarifies that the switch controls idle compaction, and shorter Georgian buttons keep both choices readable.

**`/help` now points to `/clear_messages` to delete a topic’s Telegram messages.** The separate `/clear` command goes to the agent.

**`/help` in a bound topic now shows commands such as `/compact_on_idle` with their literal underscores in every language.**

**The Telegram menu and `/help` now point to `/compact_on_idle` for the timer and Claude context window.** The picker and sleep messages also explain the growth threshold more clearly.

**A topic now explains a skipped compaction at sleep if Telegram refused the earlier notice.** Changing General’s timer also preserves staggered context updates in topics with their own timer.

**Claude topics now explain why they went to sleep without compacting.** One silent message shows the reason, including the actual and required growth when the context grew too little. Charness removes the previous explanation when Telegram allows it.

**Each topic can now choose its own compaction timer and Claude context cap in `/compact_on_idle`.** Choose up to 120 minutes or the full 1000k window, or reset all six choices to General’s defaults. A quiet Claude session still sleeps after about 55 minutes.

**Claude topics no longer skip automatic compaction before sleep when the agent replies only through the send tool.** Charness counts those replies even after an interrupted turn. Replies that finish while Charness restarts also count, using their original time.

**Charness now tells agents to set up a check or reminder before promising you one.** A note in a task alone won’t wake the agent when a release ships or someone replies to a comment.

## 4.13.0 — 2026-12-18

**When a Claude account's limit resets, the conversations that waited on it no longer all wake up at once and burn the new window in minutes.** Before, every conversation held by a usage limit resumed in the same minute after the reset, each re-reading its whole context on a cold cache — with a few large ones, a good part of the new five-hour window was gone before any useful work. Now every wake the bot starts by itself of a sleeping Claude conversation — a limit wait's resume, a scheduled run, a reminder of an open request or a Jira issue, the resume of a conversation that waited for an account to be signed in again — waits its turn: at most one such wake per account every two minutes, a Jira issue of a higher priority first, then the one that waited longest, and onto another account that can take it — in the order of your `/limits` list — when its own cannot take it right then (it then stays there, as after a limit move). A conversation you put on an account yourself (`/limits`, `/accounts`), or whose automatic switch is off, keeps its own account and is never moved: it goes as soon as that account is not limited and has weekly usage left, even close to its five-hour ceiling. Your own messages never wait. A conversation whose prompt cache is still warm goes at once on its own account. Nothing is posted about it, except one silent line in a topic that has waited more than 10 minutes («⏳ Waiting for a free account: 2 ahead»), removed once it goes on; a Jira issue hears nothing. Every 30 minutes the bot also looks at the accounts marked limited again: one whose usage shows room before the reset it named is usable again, and the conversations waiting for it go on — through the same queue.

**A Claude account the CLI refused once by mistake is usable again as soon as it answers a turn, instead of holding the bot's own wakes until someone signs in.** The CLI sometimes refuses one turn as «signed out» (or with a bare 401 / 403) although the login works, and the bot then counted the account as not signed in until a new sign-in — on an instance with one account that left every wake the bot starts by itself (a usage-limit resume, a scheduled run, a reminder, the resume of a conversation that waited for an account) waiting for ever, while your own messages kept working. Now a turn that ends with real model output, in a process the bot started after the refusal and on the same login, ends such a refusal by itself, and the wakes that waited go on through their queue; the bot log says «a process started after the refusal … answered — the login works, the refusal ends» and, as for a sign-in, you are told the account is usable again. A refusal of the organization's switch (Claude subscription use turned off for Claude Code) is never ended this way, and a process that was already running when the refusal came proves nothing — one started after it does, such as the next turn of a per-turn conversation or a conversation resumed after the idle stop. A turn with an API error never proves recovery, including during compaction; after a bot restart, a partially observed turn cannot prove recovery either, and a following fully observed turn can. An earlier turn that was interrupted or never reported its end no longer keeps that following clean turn from releasing the account.

**A busy Jira issue no longer stops reaching the AI after 20 comments a day: the guard now allows 20 updates an hour and 100 a day.** The guard is there for a rare failure — an account that comments as the agent's own tools and loops —, but people working on one issue reached its 20-a-day cap and their comments waited for hours. Now an issue's comments wait only past 20 updates in an hour or 100 in 24 hours, until that window has room again, and the issue's note says which limit was hit — once a day for each limit, so a long 24-hour wait is announced even after an hourly one. Nothing is lost: the waiting comments reach the AI together. Both numbers can be changed in `settings.json` (`jiraIssueUpdates`: `perHour`, `per24h`); a raised number releases an issue that is already waiting at the next poll.

## 4.12.0 — 2026-12-17

**`/limits` still opens when the OpenCode accounts folder is unreadable.** A malformed ChatGPT login now produces a generic error without including credential text in logs or saved usage.

**`/limits` now shows the ChatGPT plan next to each account, and `claude_profiles` reports a plan change even when usage stays the same.** If ChatGPT rejects a worker login, Charness tries the original login once to keep the figures current.

**ChatGPT Pro accounts now show “Pro” instead of the internal plan code “prolite” in account and usage reports.**

**Charness can now show the current ChatGPT plan and limits after you sign in through an OpenCode 2 worker.** Set `openCodeWorkerRoot` in `settings.json` to use matching worker logins for `/limits`, `/accounts` and `claude_profiles` when the original login has expired or still shows the old plan.

## 4.11.2 — 2026-12-16

**A Mac runner whose iOS Simulator check failed once now tries again by itself, so it takes iOS jobs again as soon as the Simulator works.** Before, one failed check kept the Mac off iOS jobs until Xcode's version changed: after an Xcode update, a check that ran before an admin entered the password for Xcode's first-launch install found no `simctl`, and `charness runners` went on saying «ios: no (the iOS Simulator check failed …)» and refused `--needs ios` long after the Simulator worked — a restart of the link did not help on an always-on Mac. Now a failed check is retried 10 minutes later, then after 20, 40, … minutes, at most every 3 hours while it keeps failing; when the check failed because `simctl` could not run at all, the runner asks `simctl` every 2 minutes and checks at once when it answers. A restart of the link checks again on every Mac, and `charness-runner ios-check` on the Mac checks now and prints the answer.

## 4.11.1 — 2026-12-16

**A Mac runner now stops an iOS job as soon as Xcode pulls the Simulator out from under it, instead of letting its tests wait out their timeouts.** Xcode 27 has a known bug (Apple's 191574717) that shuts a simulator down when the runtime it runs from is remounted — on a Mac we measured, in the first minutes after it started. The app under test then ran on alone at full CPU (once 9–10 cores for an hour), and the job waited 40 minutes for an app that no longer answered. Now the runner watches each iOS job's simulator and stops a job within about half a minute once the runtime it booted from is unmounted, or the app it saw running under its simulator runs on after that simulator is gone — exit 125, «simulator lost» in `charness runners jobs`, the reason in its log — so you can run it again at once; the job still shuts its device down. After a Mac starts, iOS jobs wait (20 minutes at most) until the runtime their simulator runs on has stayed mounted for 10 minutes, and `charness runners` and `/runners` say so at the start of the iOS line. Whatever app a dead simulator leaves running is ended after the job and before the device's next boot, matched by that device's own folder, never by name — and a job only ever touches its own copy's device. And on iOS 27 the simulator's wallpaper extensions — about 50 processes that started on every boot on a Mac running iOS 27.1 — are turned off right after the boot, which is meant to keep them off for the rest of that boot and the device's next boots; if that fails, the job just goes on.

## 4.11.0 — 2026-12-16

**Jira issues that wait for a free AI agent now start in the order of their priority: a higher-priority issue goes ahead of lower ones in the queue.** Before, an issue handed to the AI while it already worked on as many issues as `/task_agents` allows waited strictly first come, first served, so an urgent issue sat behind every routine one handed over before it. Now the queue is ordered by each issue's Jira priority — by its place in your site's priority list (Highest … Lowest), so renamed or added levels count as your admin ordered them — and, within one priority, oldest first; an issue without a priority counts as the middle level (Medium). Change an issue's priority in Jira while it waits and it moves at the next poll, without a new comment. An issue already being worked on is never stopped for a higher one. The comment that tells an issue it is queued now names its priority and says that higher-priority issues go first, so its place may change (`⏳ … so this High-priority issue is queued (2 issues are ahead of it). Issues of a higher priority go first, so its place may change. …`), and `/task_agents` adds a line counting the waiting issues per priority (`Waiting: 3 — Highest 1, Medium 2`). If the site's priority list cannot be read, the queue stays first come, first served and the log says so once.

**Every compaction of a Claude Code agent now leaves about 3,000 fewer tokens in its context.** After a compaction Claude Code writes the command of the bot's compaction hook into the conversation («PreCompact [...] completed successfully»), and that command carried the bot's whole compaction instruction, twice — about 9,700 characters in every topic, after every compaction. The hook's text now lives in a file in the bot's data folder and the command is one short line; what the hook does is unchanged. An agent that was already running keeps the old command until it is next started (the idle stop does that within an hour).

**A failed check now wakes its agent with only the result, not the whole command again.** When a check made with `schedule_create` fails, the agent is woken with the check's name, the exit code, the output tail and the job's own prompt; the command itself — often several hundred characters for a worker watch — is no longer repeated on every wake, so an agent that watches many workers keeps more of its context. The agent wrote the command and still sees it in `schedule_list`; a worker watch's «worker exited» line now names the worker's run directory, so the wake alone says where the result is.

**An agent no longer gets a skill twice even at its first compaction, a skill changed since it was loaded comes back as its changed lines only, and a deleted one is marked not to follow.** Until now the first compaction of a Claude Code agent that had loaded skills since it was started still gave those skills twice: Claude Code puts back what the running process loaded, and the bot could not tell which process had loaded them (about 7,000 extra tokens for a 25 KB skill, in every request until the next compaction). Now the bot hands every agent process the time it launched it, so a skill that process loaded is only named («already in your context») from its first compaction on; one loaded by an earlier process, which Claude Code has lost, still comes back whole. A skill that changed since the agent loaded it used to get a request to load it again, which put a second copy in the context; now only its changed lines come back (a change of blank lines or spaces counts as none, and a skill rewritten so much that its changes are no shorter than it comes back whole). Claude Code also puts back a skill that was deleted since — nothing short of `/clear` stops that — so the bot now tells the agent not to follow it any more. An agent started before the update gets this after it is next started (the idle stop does that within an hour).

**You can now get a dev warning when a compaction gives an agent the same skill twice.** The bot puts an agent's skills back after every compaction and leaves out the ones Claude Code puts back itself — but a later Claude Code, or OpenCode starting to put skills back on its own, could bring the double copy back unnoticed (about 7,000 extra tokens for a 25 KB skill, in every request until the next compaction). Now the bot checks after every compaction what actually reached the agent: on Claude Code its transcript (Claude Code's own copy of each skill and the bot's), on OpenCode the messages sent to the model. A skill whose full text is there twice is written to the bot's log, and — if you turn it on — one silent line in the topic, starting «⚠️ Dev warning:», names the skills and the extra tokens, roughly. It is never pinned and needs nothing from you right now; if you see it often, tell the bot's developers. Off by default; switch it on or off with the «⚠️ Warnings on» / «Warnings off» row of `/compact_on_idle` in General (`compaction.skillsGivenTwiceAlert` in `settings.json`). It is a safety net: as of this release nothing measured gives a skill twice any more (see the entry above).

## 4.10.0 — 2026-12-15

**Test runs now get their own worker role on the cheapest model, Haiku.** Before, an agent that asked the bot which model a test-running worker should use got the Builder's (Opus or whatever you set), because test runs counted as a builder's work; a manager that did not load your own delegate skill then ran every suite and pipeline wait on an expensive model. `/workers` now has a seventh role, **Test runner** — runs the test suites and e2e runs, waits for a pipeline, an e2e run or a deploy and reports, fixes nothing — built in as Haiku at `low` effort (you can set any Claude or OpenCode model, as for the other roles); the Builder's description no longer names test runs. The bot's orchestration skill also tells a managing agent to load the general delegate skill of the model it runs on first (`delegate-claude` on Claude, `delegate-opencode` on any other), plus the other one when it knows such workers can run (usable accounts, or your or the project's instructions), with the bot's own delegate skills only as add-ons to them.

**After a compaction, Claude Code agents no longer get their skills twice.** Claude Code now puts the skills of its previous compaction back by itself — also for an agent that was stopped and resumed — and the bot used to add the same skills' full text a second time (about 28,000 tokens per compaction for an agent with several large skills loaded). Now the bot only names a skill Claude Code put back unchanged («already in your context»); a skill Claude Code put back but that changed since the agent loaded it is named with a request to load it again, so the agent follows the current version; every other skill still comes back whole, as before — and on a Claude Code older than 2.1.347 (the first version measured to put them all back), all of them. OpenCode is unchanged: it does not put skills back by itself, so the bot's restore there is the only copy.

**An agent its workers keep busy is now compacted 30 minutes after your last message, and an optional context cap keeps conversations from growing past the size you pick.** Before, the idle compaction waited for 55 minutes of complete silence, and an agent that orchestrates workers is woken by them every few minutes, so it never came: contexts grew to hundreds of thousands of tokens, and every wake re-read them. Now a running agent is also compacted 30 minutes after the last message from a person (a message, a command, a voice note, a file, an answer, a Jira requester's comment) — at its first idle moment after that, 2 minutes after its last turn ended, when its context grew by the `/compact_on_idle` threshold, at most once per 30 minutes — whatever its workers and scheduled runs did since; a worker it started on its own does not hold it back, and a sleeping topic is never woken for it. General's `/compact_on_idle` picker has a row for the time — `15 min` · `30 min` · `45 min` · `Off` — and one for a new context cap — `Full` · `200k` · `300k` · `400k` · `600k`, `Full` (no cap) by default: with a cap every Claude agent the bot starts compacts by itself near it, whether idle compaction is on or not (a smaller window of your own stays yours; the agent's own workers keep Claude Code's default). An agent already running under another window gets the cap at its next start: it is compacted at its next mark after your last message and then stopped, never while it works. Both are `compaction` in `settings.json`, so an instance without General sets them there.

**Agents that launch workers now get short answers from the bot's account and todo tools, so their context fills much more slowly.** Before, `claude_profiles` — which an agent asks before every worker launch — answered with the whole report as JSON (about 6,400 characters: every account's email, empty fields, every OpenCode login's environment), and `todo_update` repeated the agent's whole todo list after every change. Now `claude_profiles` answers like your `/limits`: the account to start under first, then one line per account (usable or why not, its windows or API credit) and one per signed-in OpenCode account with only the environment a worker on it needs — about a fifth of the size; asked again within the hour with nothing changed that would move a pick, it answers that first line and one line saying the accounts are as before (after a compaction or a new session the next answer is full again; `full: true` asks for the lines anyway). The full report is still there for debugging (`verbose: true`, or `charness claude-profiles --json`). `todo_update` now answers only the items that call changed and the list's counts; `todo_read` still shows the whole list. An agent that was already running when you updated gets the new tool description after it is next started (the idle stop does that within an hour); the shorter answers start at once.

**A reply to a photo now hands the agent that very photo — and for an album, which photo of it.** Before, replying to a photo the agent had sent (one item of an album of mock-ups, say) gave the agent only the word «[photo]»: no image, no caption, no place in the album, so it had to guess which picture you meant. Now the bot fetches the photo you replied to and gives the agent its saved copy, the way it hands over a photo you send, with its place in the album and the album's caption: `[photo 2 of 7 of an album, saved to: …]` and `The album's caption: …` (Telegram shows the caption on one photo of an album only). It works for a single photo and an album item, sent by the agent or by a person, for an image sent as a file too, with Claude Code and OpenCode. A photo the bot cannot fetch no longer matters for your message: it still reaches the agent, with the photo named and marked «could not be downloaded».

**`/limits` now opens during a manual compaction instead of waiting for it to finish.** Bare `/status`, `/whoami` and `/help` also answer without waiting for `/compact`, `/sleep` or another long command in the same Telegram topic. Being read-only, these four also no longer cancel a half-finished step such as a pasted key or a folder name. Prompts, commands with arguments and button taps still wait their turn.

**`/status` now shows the usage limits of the account the topic runs on, and its output is grouped into blocks.** Under the agent's line comes the account the topic runs on — the Claude account or, now also, the OpenCode login — named as in `/accounts`, with its limits in exactly the words of `/limits`: the 5-hour and weekly windows with when they reset (Fable's too on an account that has that window), `(stale)` when they could not be refreshed, `⛔ at its limit until …`, what an account billed to API credits spent and its credit, or why an account cannot work; a problem ends the block with `Switch: /limits`. The figures are refreshed when you send `/status` (it waits at most 2 seconds for them). The rest is grouped too, blocks one blank line apart: the agent (`🟢 Claude Code (stream) · running since 19:57`, then model · effort, the context with its percentage and the version), the account, the running workers, and the topic (its folder by full path — once, instead of twice —, its view and the timezone). The start time reads `19:57` instead of a raw date, and a value the backend cannot report is left out instead of «(unavailable)». General's `/status` is unchanged.

## 4.9.0 — 2026-12-13

**An agent's answer sent through the bot's send tool no longer reaches you a second time as its closing reply.**
Before, agents told to answer through `send_messages_to_user` (so the answer could not be lost) still ended the turn with a normal reply that said the same thing again — word for word, summarised, or in English — because the tool's own description said it did not replace that reply; you got nearly every answer twice, and the second copy cost a whole extra model request. Now every text the bot gives an agent (the bot's instructions, the tool's description, the orchestration skill and the mid-turn reminder) says that what the tool delivered IS the reply: it is never repeated, anything more goes through the tool again, and the agent may mark its last message `end_turn`. On Claude Code the bot then ends the turn right after that message is delivered — one message, no closing reply, no extra request; a send that failed or delivered only part of its messages never ends the turn. A turn that goes on after its last send anyway (no mark, or on OpenCode, where the mark is only advice) ends with the short line «Answered via MCP.», which the bot does not post: you never see it, on any backend, in a topic or a private chat, also when it arrives in parts; a closing text that says anything more is posted as it is. An agent that was already running when you updated gets it after it is next started (the idle stop does that within an hour).

## 4.8.0 — 2026-12-13

**Every compaction summary now opens with the open work of the whole session: what was worked on, what of it is still unfinished, and what you put off for later.** Before, work from earlier in a long session and the things you deferred ("later") could fall out of a summary that dwelt on the latest topic, and the agent then forgot them. Now the summary starts with that section before anything else — for the whole session, not only its latest topic, carrying over what an earlier summary still listed as open until it is done or you drop it. It applies to `/compact`, the idle compaction, the agent's `compact_conversation`, and the compaction Claude Code or OpenCode makes by itself when the context overflows; you see it when the full summary is shown (`/compact_summary`). An agent that was already running when you updated gets it in the compactions the bot starts at once, and in the ones its CLI makes by itself after it is next started (the idle stop does that within an hour).

## 4.7.0 — 2026-12-09

**`/doctor` now opens with what a bug report needs: the system, the install, the Telegram server and voice recognition.** Four lines come first: the system — Windows itself (Windows 10 or 11 with its build, «native, without WSL») or Windows through WSL (with its version, 1 or 2, and the distribution), macOS or the Linux distribution, with the version and the CPU; the Charness version, how it is installed (npm, a git checkout, Docker…) and the Node version; whether the bot talks to Telegram's official Bot API server or to a custom one (shown by its address only); and the voice engines in the order a voice note tries them, each that cannot be used with why, plus how the last voice note ended — recognised, or failed with its error (never a key, a token, an id or a full file path). Paths show your home folder as `~`. The Claude Code and OpenCode lines now show their versions, and an OpenCode that is installed but slow to answer is no longer reported as «opencode CLI installed — not found in PATH»: it gets 5 seconds instead of 1.5, a missing one reads «opencode CLI — not found in PATH», and one that gives no version says so, with why. `/version` reads OpenCode the same way.

**A voice note no longer stops a bot that runs on Windows.** The bot saved each voice note to `/tmp` before recognising it — on Windows that is `C:\tmp`, which Windows does not create — and a file it could not save stopped the whole bot. Voice notes now go to a private folder in the system's temp folder (`%TEMP%` on Windows) that no other user of the machine can open, and a voice note that cannot be saved is answered with the reason (a file with «Failed to download the file»): the bot keeps running.

**A speech engine key that cannot be sent no longer stops the whole voice note.** A key in `stt.json` with a character a request header cannot carry (a zero-width space pasted with it) ended the voice in «Error processing voice message», and the next engine in the list was never tried. Now that engine fails with «the request could not be sent: Invalid character in header content ["Authorization"]» (never the key itself): the next engine in the list is tried, and with none left the voice answer gives that reason.

**Voice notes and files work with your own Telegram Bot API server started with `--local`.** Such a server hands every file over as a path on its own disk; the bot tried to download that path from the web, and every voice note failed with «Failed to transcribe voice message. (Protocol "file:" not supported. Expected "http:")» (every file with «Failed to download the file»). The bot now reads the file from the server's working folder. When it cannot — the server runs in another container or on another machine, or the bot's user may not read its folder — the answer says that in plain words and what to change (share the folder at the same path, or run the server without `--local`), instead of «Please try again». A folder or file name with a `%` in it is read as named, and a server folder that stops answering (a dead network mount) fails that voice note or file instead of holding the topic. The setup guide explains it under `TELEGRAM_API_ROOT`.

**Claude sessions started on a busy machine keep the bot's skills and start without delay.** The bot asks Claude Code for its version to know whether it can load its skills into a session, and a session waited for that answer — 10 seconds, then the session started without the skills; on a loaded machine the answer came later than that. A session no longer waits: it loads the skills unless the version already read is older than 2.0.25 (over a year old; such a version, not yet read, fails its first start and its next start goes without the skills). The bot asks once when it starts, and its log says why an answer did not come.

**`/version` and `/doctor` no longer call Claude Code unavailable or missing on a busy machine.** They gave Claude Code 1.5 seconds to tell its version; now they show the version the bot read for its own sessions, say «still being read» when that read takes longer than 2 seconds, and `/version` reads it again in the background, so a Claude Code that updated itself shows its new version the next time. A Claude Code that is installed but gives no version is no longer reported by `/doctor` as «not found in PATH»: the line says it gave no version, why, and the command to check it with — the Claude Code the bot runs, which need not be the `claude` on your PATH.

**A usage limit whose reset time has already passed is announced again on a busy machine.** When the bot took a while to decide whether to move the work to another account, the agent resumed first and the topic never heard about the limit; the resume now waits for that decision (at most two minutes).

**Every account's own screen in `/accounts` has the same 🗑 Remove.** OpenCode's own sign-in of a provider showed «🔌 Disconnect» there instead; it now has 🗑 Remove like every other account, and its question, «Yes» and answer speak as every account's removal does («🗑 Remove … ?», «🗑 Yes, remove …», «✅ … removed»), saying that the sign-in leaves OpenCode's own store; a removal that fails, or leaves the provider active through an environment variable, names the account the same way.

**An API key that OpenCode refuses names the account it was for.** The answer now reads «❌ «Team» (OpenRouter) was not signed in: …», as the message that asked for the key named it, instead of «⚠️ Failed to connect openrouter: …»; `/disconnect` with the provider typed in capitals names the account too.

**`/accounts` ends with «Choose active account:» right above the account buttons.** The line stands on its own after an empty line, so it is clear that the buttons below it pick the account.

**A Claude account you just signed in shows as signed in at once on a busy machine too.** The bot now waits up to 20 seconds (it was 5) for Claude Code's answer about the sign-in; before, a slow answer was dropped, the confirmation read «signed in: ? (?)» and the account looked signed out until the next check about five minutes later.

**`/esc` at the sign-in menu of an OpenCode account that runs on an environment key no longer says «the new account … was not kept».** After such an account was renamed in `/accounts`, cancelling its sign-in again claimed the account was dropped, while it stayed with its name. Now that line comes only for a provider's first account a ➕ Add is creating.

**A worker watch's «finished» line now ends at how long the worker ran.** It reads «✅ Worker "builder S2" finished (2 h 5 min).» — the trailing «Reading the result.» is gone in every language.

**A job that runs every hour is named «every hour at :00» in the topic, not by its next run.** A scheduled job or check on the
`0 * * * *` shape (any fixed minute) used to read «next: 2026-12-08 23:00» in its fire line and in `/sleep`'s list, which looked like a
one-time job; it now reads as the repeating job it is, in every language.

**`/sleep` puts a topic's agent to sleep now and removes everything that would wake it — your next message wakes it again.**
It stops the agent as its idle mark would (compacting first when the context grew enough), keeps the conversation, and removes every
job and watchdog check the agent scheduled for its own work, the agent's own in-process loops and background tasks and a wait for a
usage limit's reset; your `/reminders` reminders and the jobs the agent created because you asked for them stay (of older jobs, a
one-time job more than a day ahead stays), and the reply lists them under «Kept:». Workers the agent launched are stopped when the bot can prove they are Claude Code or OpenCode processes;
any other keeps running, and its end is posted without waking the agent. It asks first only when a turn or workers run. When the agent
wakes, it is told what was removed and stopped, so it can set up again only what still matters.

**While the agent sleeps and its workers run, the pinned banner, `/status` and `/list` say so.**
The banner reads `⚪ idle · ⏳ workers: 2`, `/status` in the topic lists each worker with how long it has run, and `/status` and `/list` in General mark the topic `⚪ stopped · ⏳ workers: 2` — before, all of them read as if the agent had finished. `/todo` in General marks such a topic too, and the agents of the same project see that its workers run.

**A worker watch armed without its status arguments now gets the bot's status line too.**
When an agent watches a worker the way older instructions said — the watch's command without the run folder for the status line — the bot now takes that folder from the command itself, so the silent «⏳ builder · works 30 min · now: …» line comes every 15 minutes, and the end of the watch says «Worker … finished» instead of «Check … fired».

**A topic whose agent watches its workers with an older watch now shows ⏳ in its name while they run.**
Before, only a watch armed with the worker's run directory counted: a watch that only tested the worker's process (an agent that followed an older copy of the instructions) left the name at 🟢 or 💤 while two workers ran. A generic watchdog (free disk space, a login keep-alive) still does not count.

## 4.6.1 — 2026-12-08

**A Jira issue the AI account assigns to itself — or creates already assigned to itself — now starts the AI's work like any other hand-over.**
Before, the Jira connector only recorded such a change and opened no request, so an agent that, in its run on one issue, assigned another issue to itself to work on it never saw that issue start, and a comment on it went into the run of a linked issue instead. Now it opens a request on the issue itself, through the same run budget, task-agent slot queue and trusted-group rules as a person's hand-over; the requester is the nearest person before the change in the issue's changelog, else its reporter, and for an issue the AI account created itself the person the run that created it works for (found through the issue's parent and links, by when the issue was made — so also when that run has answered since; with none, the answer is a comment and the issue stays with the AI), and comments on it reach its own request. Two protections remain: a change the AI account makes to the issue while a request of it runs (assigning it to itself again, moving it) opens no second request — decided by when the change was made, so a poll that comes after the run closed finds the same answer — and a loop of self hand-overs is bounded by the run budget (`runBudgetPer24h`).

## 4.6.0 — 2026-12-07

**A Jira requester is no longer told «🚧 Usage limit reached — the answer will come after …» while the AI's work moves to another Claude account, nor for a wait that is already gone.**
Before, a mention that opened a request while the bot was moving the conversation to the account with room (the move re-spawns the agent, which takes seconds) was told that the answer would come after the reset — and so was the request already open — although the move cancelled that wait a moment later and the work went on. A move that failed after it had cancelled the wait, or a wait cancelled while the bot was still deciding, ended in the same notice for a wait that no longer existed. Now nothing is said about a wait until the bot has decided that no account can take the work over, and then only while that wait still stands; the notice goes to every open request, as before.

**Runner commands moved under `charness runners`: `run <runner|any> <command…>` runs a command, and job ids are short (`mac-223`).** Running now needs the verb `run` and a runner word — a runner's name, its new short name (`mac`, `linux`, …) or `any`, the first runner that fits — so no word can be mistaken for a command to run: a word that is no command (`list`, `ps`, `cancel`) is refused with «did you mean …» instead of being sent as a job. The jobs are `charness runners jobs [<runner>] [--all]`, `status|logs|wait|kill|fetch <job id>`, `exec <runner> <command…>` and `clean [<copy name>]`; `charness runners` alone is one live view of every runner (hand-made and paired, with when it was paired and the pairing codes still open). Job ids are numbered by the runner itself, so two submits never collide; older ids keep working. `charness runners short-name <runner> <short name>` changes what a runner's job ids start with, and `/runners` shows the short name beside the machine's name. `charness remote-run` still works for now and prints the same call in the new form, but refuses a lone word such as `jobs`, `run …` or a runner's name instead of sending it (`--` before the command still sends it).

## 4.5.0 — 2026-12-07

**Retrying the local speech-recognition install right after it failed now starts a new install.**
Before, a retry that came in the moment the failed install was still finishing could be shown the same failure again without anything being run.

**A provider's API key typed into the topic by mistake is no longer kept in the bot's trace log, and `/accounts` no longer posts a long single word back in its «no such account» answer.**
Before, a key pasted into `/accounts add …` or where a name was asked was deleted from the topic but stayed in the trace log in plain text, and a key no shape check recognises (lower-case letters and digits) was repeated in the refusal. Now every key-shaped word is replaced in the trace, and an unknown account typed as one word of 24 or more characters is answered without repeating it.

**Agents can now launch detached OpenCode workers on any OpenCode account added through `/accounts` — every provider, two OpenRouter keys included.** `claude_profiles` and `charness claude-profiles` list OpenCode's own login of each provider and every named login, their sign-in state, a ChatGPT login's email, plan and usage (kept across a bot restart), and the environment a worker on it runs with; a worker on a named login never runs on its provider's key from the agent's environment. Resume a detached worker with its original account environment; only the bot's topic servers share a transcript database.

**A runner's service logs (`link.log`, `gui-agent.log`) now start every line with the time.** What the link did can be lined up with the machine's own logs, such as a Mac's `pmset -g log`, when you look into a problem afterwards.

**On an always-on Mac runner every job step keeps the Mac awake again, also when it runs in the login session.** Steps that go through the login session's agent (all of them while the account is logged in, iOS builds included) held no sleep assertion of their own and relied on the link's alone; each such step now holds its own `caffeinate -i -w` until it ends, so a gap in the link's holder can no longer let the Mac sleep under a job.

**A Mac runner no longer falls asleep under running jobs when its link renews its keep-awake holder on a busy machine.** Each minute the link starts a new `caffeinate` and now ends the old one only once macOS lists the new one's assertion (`pmset -g assertions`; Linux: `systemd-inhibit --list`). On a loaded Mac the new holder could take a second to register, the old one was already gone, and the idle Mac slept with two iOS jobs on it. A holder the list does not show within a few seconds is kept anyway and the old one runs out by itself, so there are briefly two holders, never none.

**A Claude topic with idle compaction on no longer has its session cut short by Claude Code's own early compaction at about 400k tokens.**
Claude Code may now compact a 1M-context model by itself near 400k tokens, long before the bot's idle compaction (`/compact_on_idle`) is due. The bot now starts such a topic's agent (json-stream and per-turn backends) with Claude Code's auto-compact window at the model's full context window, through its own launch settings: your settings files are not rewritten, and the workers the agent starts itself keep Claude Code's default. A window size you set yourself — a number as `autoCompactWindow` in any of your Claude settings files, or the `CLAUDE_CODE_AUTO_COMPACT_WINDOW` variable — still wins (`"auto"` is Claude Code's own ~400k default, so it does not count — except in your organization's managed settings, which outrank the bot's), and a topic with idle compaction off keeps Claude Code's own window. It applies from each agent's next start.

**The login-code confirmation names OpenCode when you sign in through OpenCode, instead of saying the code was sent to Claude.**

**`/limits_autoswitch` has a third setting, 🔔 Reminders, and its «➕ Add» lists accounts — a named OpenCode login included.** The 🔔 button shows how often an agent that launches workers is reminded which account to use next and when the limits reset; its sub-menu (every 1 h / 2 h / 4 h / Off, and «As in General» in a topic) applies a choice and returns, and the source line says where it comes from. «➕ Add» offers each Claude account, each OpenCode provider's own sign-in and every named login, then that account's own models; the entry names the login (`OpenCode · Second · openai/gpt-5.5`), and a provider's own sign-in you renamed by its name (`OpenCode · Team · openrouter/…`). «🔄 Fill from connected» puts an OpenCode account billed per use (an API key, OpenRouter included) last and switched off (🚫), as it does a Claude account billed to API credits, so a limit never moves a topic onto a paid key unless you turn that entry on; a ChatGPT subscription is drafted as before.

**`/limits` lists every OpenCode account as its own row — each provider's own sign-in and every named login — and every ChatGPT login's usage as its own entry, with a blank line between entries.** A named login's row opens that login's models and moves the topic onto it; one that is not signed in is a 🔑 row that signs it in. The 🔔 reminders row left the board: the reminders are set in `/limits_autoswitch`. A board posted by an older version answers «out of date» and draws itself again.

**`/accounts` keeps any number of accounts side by side — Claude and OpenCode, any provider, two ChatGPT logins or two OpenRouter keys included — on one screen, one full-width button each, with ⚙️ Manage and ➕ Add.** The OpenCode section shows OpenCode's own sign-in of each provider and every named login you added, with its provider, how it is signed in and its usage, one blank line between accounts; a tap moves the topic onto the account (the same conversation for another login of the provider it runs, otherwise that account's model page). A switch made while the agent works happens when its turn ends (`/esc` cancels it), and when that turn ends in a usage limit the topic continues on the account you picked — once, even with auto switch on and another account free. ➕ Add opens one menu for every service: a Claude subscription, Claude API credits, or any OpenCode provider (also from all of OpenCode's providers, or typed by id), then its name and sign-in — 🌐 ChatGPT in the browser (send back the address of the `localhost` page the browser fails to open; an address from another sign-in is deleted and refused), 📟 a device code, or 🔑 an API key; the confirmation names the account with its plan and email, and a failed sign-in says why. `/connect` uses the same menu and messages, and every key prompt and confirmation names the account («Team» (OpenRouter)). ⚙️ Manage opens an account's own screen to sign it in again, rename or remove it — removing a named OpenCode login moves the topics on it to the provider's own sign-in with their conversation. A usage limit on one login marks only that login, so a topic can move on to another login of the same model. A topic stays on its account through `/opencode`, a resume after a restart and a round trip through Claude. Names are unique across all accounts — a new account whose first sign-in you cancel, or that fails or is refused, is removed at once, so its name is free — `/accounts use|login|remove <name>` finds OpenCode accounts too, and buttons of an older `/accounts` message redraw the screen.

## 4.4.1 — 2026-12-04

**The skills Charness gives its agents no longer assume one particular setup: the fallback delivery loop names a project's role skills, plan folders and test environments by what they do, not by the names of one private rules repository.**

**A prompt the bot posts into a conversation itself — a tracker request, an issue update, a scheduled run, the note about work lost with a stopped process — no longer gets stuck when it arrives just as the bot restarts while that conversation's process is stopping.**
Before, such a post could wait forever when the process finished stopping during its wait: the prompt reached the agent (or found no session), but the bot never saw it as done, so it never tracked the agent's answer to it, and a post that found no session was not retried. Now the post completes as soon as the prompt reached the agent, and one that found no session fails and is handled like any other undelivered post. And a scheduled run whose prompt never reached the agent no longer comes back later on its own.

**An agent's answer to a message you send while it is working no longer gets lost: agents answer it through the bot's send tool, and the bot asks the agent once to send an answer it did not send that way.**
Before, an agent sometimes wrote its reply to a mid-turn message into a hidden reasoning block, so the topic showed nothing although the agent believed it had answered. Every agent the bot starts in a Telegram topic is now told — in the bot's instructions, in the send tool's own description and in the orchestration skill — to answer a mid-turn message that carries no request header through `send_messages_to_user`, and to repeat that answer briefly in a question with buttons it asks in the same step. And when a turn that took in your message ends without the agent sending an answer through the bot's tools (a message to the topic, or its answer to a request), the bot at once asks the agent, in one line, to send it that way; it asks once, and not after you interrupted the turn or it failed. The agent's plain text does not count: it cannot be told apart from the agent's running commentary on its work (in the incident behind this change, a line of commentary made two unanswered messages look answered), so an agent that answered in plain text is asked too, and you may see that answer twice. A message that needs no reply (a «thanks», an «also run the tests») is covered the same way: the agent acknowledges it through the send tool, or the bot asks it to. On Claude Code and OpenCode, in the «Stream only» view; in a view with answers your message is a request, which keeps its own reminder.

**On OpenCode, the words an agent was writing when you sent a message no longer vanish from the topic.**
Before, a message you sent while the agent was in the middle of a sentence wiped the part of that sentence the bot had not posted yet (it posts the agent's text in short batches), so the topic showed the sentence without its beginning — or not at all. Now the bot posts what it was holding before it passes your message on, and the agent's sentence goes on in the same message.

**A test or a script an agent runs can no longer lock the bot out of its own OpenCode server, stop that server, or write into the bot's data folder.**
Before, an agent's shell carried the bot's data folder and, on a tmux server an older bot had started, the variables `charness hot` gives its worker; a test that started an OpenCode server from there overwrote the bot's saved server password with its own, and every OpenCode topic failed with "requires a password the bot does not hold" until the server was stopped by hand. Agents no longer get those hot-mode variables (nor the ones that name the speech engine's owner). A process that is not the running instance but has its data folder — a test, a script, a second `charness` — no longer adopts, stops or starts the bot's OpenCode server or writes its server files: its OpenCode server start fails with "… belongs to the running instance pid N", `charness hot` exits with the same words before it writes its record or touches the bot's speech engine (it waits up to a few seconds only for an instance of the same bot that is shutting down), and the bot's code it runs writes nothing into the bot's data folder — no console or diagnostic log line, trace record, `state.json`, model or effort pick, request or scheduler run history, todo list, received file, agent session folder, MCP file or speech engine record — nor into the bot's config folder (`settings.json`, `stt.json`) — from a process that holds no data folder of its own, a test or a script with a `DATA_DIR` of its own included (it reaches that folder through the bot's `.env`), while an instance that holds its own data folder saves into its config folder, also one it shares; such a write fails with "refusing to write <file>: <folder> belongs to the running instance pid N" (a second `charness` keeps its start-up output in memory until it holds the lock, so a refused start leaves the bot's console log as it was). What agents record there on purpose still lands: `charness claude-profiles` repairs account folders and records the API credit figure, and the bot's own hooks in its agents mark restored skills; the speech engine install the bot starts itself (the /stt «Enable local recognition» button, or the install at start) still installs, also across a reload of the bot, because the bot hands it its lock. A plain `charness` keeps its lock while it restarts after an update, and a process refused there once stays refused; in hot mode the data folder has no lock for a few seconds while `charness hot` starts, restarts itself or replaces its worker, and a process started in that window is not refused. The bot never refuses its own writes, also after its host was renamed. The OpenCode compaction plugin in your account's plugin folder records which running bot installed it: a test or a script leaves that bot's plugin in place, while a second bot on the same account still installs its own.

**On Linux, a bot that crashed and was started again after its host was renamed no longer refuses to start until you delete `instance.lock` by hand.**
Before, the lock the crashed bot left behind named the old host name, so the bot read it as another machine's and refused every start. Now a lock this machine wrote since its last boot is checked like a local one: if the process that wrote it is gone, the lock counts as left behind. A lock from another machine (a shared disk), or one a crash left behind on macOS, is still refused as before. And in hot mode, a new worker that starts after a host rename while the old one is still finishing (macOS included) now waits for it instead of exiting with «locked by an instance on another host» and stopping `charness hot`.

## 4.4.0 — 2026-11-29

**You can now name your Claude accounts as you like — `Work`, `me@company`, `Работа` — and rename them at any time with ✏️ in `/accounts`; the account in `~/.claude` is no longer called «default».**
Before, a name had to be lowercase Latin letters, digits, `-` and `_` (a dot, an `@`, a space or Cyrillic was refused, and the message did not say which character was wrong), `~/.claude` was always «default», and nothing could be renamed. Now ➕ takes any name up to 40 characters and the bot makes the account's internal id from it by itself; «✏️ Rename an account» under the list changes only the name shown — topics, the `/limits` list, the account's folder and what agents recorded keep working as before. Every screen and notice names an account this way — `/limits`, the auto-switch list, the switch and limit notices, the account alerts and private sign-out messages, `/status`. `~/.claude` shows as «Main» until you rename it, and General's pick is now called «the account for all topics». Typed commands (`/accounts use|login|remove <name>`) take the name or the id, case ignored; two accounts cannot share a name. `/accounts add <name> id:<id>` lets you choose the id yourself, and a refused id names the character it cannot hold. Agents get the name as `label` from `claude_profiles` and `charness claude-profiles`, next to the fixed `name` they record.

## 4.3.1 — 2026-11-26

**A Jira issue whose Claude account hit its usage limit while every other account was limited too now continues as soon as the FIRST of them is free again: before, it waited for its own account's reset, an hour or more after another account had freed up.**
The issue's comment now says the answer comes when that first account is back, and at that time the issue continues on it by itself, the same conversation — as a Telegram topic already did. If that account still refuses then, the bot plans again: another account with room, else the next reset. The same goes for an issue whose account is billed to API credits and runs out of them («Credit balance is too low»): with no account free it now waits for the subscription that comes back first and continues there, where before it stopped and waited for you. With «Auto switch» OFF the issue still waits for its own account — also when it is turned OFF while such a wait runs — and an OpenCode model is never where an issue continues.

**A bot restart no longer leaves an agent stuck on its call to the bot's tools: before, a call under way at the restart (an answer still being pinned, say) waited about 2 minutes in Claude Code and a minute in OpenCode, and the agent's next answer in that topic came that late.**
Now the bot lets the calls already running finish before it restarts, so the agent gets its result — an answer being posted and pinned is reported as delivered, not as an error the agent might answer by sending it again. A call still running after a few seconds is cut, and the agent is told at once instead of waiting.

**An agent working on a Jira issue is no longer reminded every 15 minutes after a progress note: when nothing is set to wake it, it gets one nudge at once, and is given up on if it stops the same way again.**
Before, an agent that answered «still working» without arming a watch got a reminder 15 minutes later, and another after each next note, for up to 12 hours — each one a turn that re-read the whole conversation (hundreds of thousands of cached tokens) only to say «still running». Now nothing reminds an issue's agent on a clock: with a watch or a job armed under the request, or its own background command, sub-agent or scheduled wake-up still running (for up to 6 hours after its last prompt or reminder, and never while a requester's comment waits for its answer), it is left alone until that wakes it; with nothing set to wake it, its turn gets ONE nudge right away — finish, ask, or arm a watch for what it waits on — and if its next turn ends the same way, another note or silence, the issue gets the give-up comment («The AI stopped working on this without a final answer, even after it was reminded.») and goes back to the requester. The progress comment's «Last updated» line now moves only when the agent itself writes a note. Telegram topics are unchanged.

## 4.3.0 — 2026-11-25

**You now choose the model and effort of the workers your agents launch: `/workers` sets them per role — builder, reviewer, planner and more — for the whole bot, Claude or OpenCode.**
Before, the models were written into the bot's own skills (Opus for every worker) and could not be changed without editing them. Now `/workers` (also a row of `/bot_skills`) lists six roles with their values; a tap picks a Claude model and effort, or an OpenCode provider, model and variant. It is the bot's default: a model you name in the conversation, a plan or your own skills still wins. Agents ask for it before every launch, so a change reaches the next worker; a running one keeps its own. The screen warns when an OpenCode role's provider is not connected. The values are kept in `settings.json` `workerRoles`; `charness claude-profiles --role <role>` prints the same.

**An agent on a Jira issue now gets the right instructions for waiting on a worker, a pipeline or a test run: before, the bot's own skill told it that nothing would wake it and that it must never end its turn while a worker ran.**
That was wrong: an agent on an issue now arms the same bot check as in a topic, ends its turn and is woken in the issue when the worker finishes (see the scheduling entry below). The skill now also asks for a progress note that names the run, its link and when it should end, and never a final answer with a run the agent has not read.

**On a Jira issue, the AI's progress comment no longer keeps saying «running now, I'll report when it finishes» after the answer is there: its final answer (or its question) now marks the progress comment as done.**
Before, a request's progress comment stayed exactly as the last note left it, so an issue whose work was finished long ago still showed «the pipeline is running now» above the answer and looked hung to whoever read it. Now, once the answer or the question is posted, the progress comment gets a line on top — «✅ Done …: these were interim notes, the answer is in a newer comment» (or «⏸ Paused … for a question») — and so does the progress comment of an earlier request the answer covers (a mention the hand-over replaced). The edit notifies nobody.

**An agent that answers every reminder with a progress note is no longer given up on: before, the tenth reminder of a long task posted «The AI was reminded as many times as allowed and still gave no answer» although it had answered each one.**
The reminder cap now counts only the reminders in a row the agent left unanswered; a progress note starts the count again, so a task that waits on a long pipeline or test run is never told off as silent — and keeps its place among the running tracker tasks. A request still open 12 hours after it started gets no reminder 15 minutes after each progress note any more — only one when nothing was seen working on it for 90 minutes — and is never given up for its age.

**A Claude agent that cancels its own `ScheduleWakeup` no longer keeps its idle process running for hours.**
Before, the bot did not recognise the stop («Loop stopped — cancelled 1 pending wakeup(s)»), so it went on counting the cancelled wakeup as pending work: the idle process was kept for the whole hold with its idle compaction skipped («kept only by scheduled jobs»), and its end was then told to the agent as lost work.

**What the agent tells you just before it asks a question (or runs a tool) now reaches the topic: before, Claude Code sometimes sent those sentences as «thinking», and the topic showed them only as a «•••» that disappeared.**
Newer Claude models narrate their work to you in a block Claude Code marks as thinking — the explanation right before a question, «checking X now» before a command. The bot hid it like reasoning, so a question could arrive with no explanation above it. Such narration is now shown as the agent's normal text, whatever the thinking display is set to; real reasoning stays hidden as before. Jira issues are not affected: there only the agent's answers are posted.

**On a Jira issue, the AI's progress notes are now ONE comment per request that it keeps up to date, instead of a new comment each time.**
Before, every interim `progress` answer — the agent's own notes, and the bot's «waiting for the usage limit» notice each time it came round — was a comment of its own, so a long task filled the issue with «still working» comments. Now the first progress note of a request is a comment and each next one edits it to the newest text, with a line saying when it was last updated, in the same thread and without notifying anyone; the question or final answer is a new comment as before and leaves the progress comment as it was, and the next request gets its own. The comment is remembered on disk, so a restart in the middle of a task keeps editing the same one. If Jira refuses the edit (the comment was deleted, or the AI account may not edit its comments) the text goes into a new comment, which is kept up to date from then on — nothing is lost; if Jira does not confirm an edit and the comment cannot be read to check, nothing is posted and the agent is told to send the note again, so a text is never shown twice by a guess. A note with files, one that replies to a comment, and one too long for a comment are comments of their own, and so is the first note after a person writes on the issue — the answer to a person is a new, notified comment below theirs, never a silent edit above it. The bot's usage-limit notice for the same request is edited the same way when the next wait comes round with nothing said in between (once the agent has answered again, or the bot has said something else such as «moved to another account», a new limit is a new comment); its other notices (queued, over the budget, account moved) say a different thing each time and stay comments. An edit by the AI account wakes nothing. The agent is told that each progress note replaces the last, so it writes the full current status. Telegram is unchanged.

**A message sent to a topic while `/quit`, `/quitall` or a switch to the other backend ends its conversation is no longer lost without a word.**
Claude's process takes a few seconds to exit, and a message that came in those seconds was written into the exiting process: it never reached the agent, while its request still waited for an answer and could bring the message back to a new agent by itself much later. During a switch a message could also be written into the agent being left and dropped in silence, or get «Run /claude or /opencode» while the other backend was starting; and a voice note that finished transcribing during `/quit` could start a fresh agent right after the quit. Now such a message is not delivered: the topic says at once that it did not reach the agent because the conversation was ended or switched, so you can send it again once that is done. A message the agent had not read yet when you quit, start a new conversation, pick another one, leave the folder or switch the topic to another agent is said so too, instead of being dropped in silence; one it had already read is not.

**A message sent in the moment Claude's process is restarted after a broken input no longer fails to reach the agent.**
When the bot could not finish writing a message into Claude's process (the default backend), it stops that process and the conversation resumes in a new one. A message that came in those seconds was refused with «⚠️ The agent did not get your last message: writing it into the agent's input failed (…). Send it again.» Now it resumes the conversation and reaches the new process.

**A scheduled run or a check's wake that comes while a topic switches to the other backend now reaches the new agent after the conversation is handed over.**
The switch stops the old agent, starts the new one and gives it the conversation's context first. A post that came in those seconds could start the new agent by itself and reach it before that hand-over, so the new agent read it without knowing the conversation. Now it waits for the switch, and goes to the new agent right after the hand-over.

**A scheduled run that comes while you leave a topic's folder no longer starts an agent in the folder you left.**
A run that came in those seconds could start a fresh agent in the folder after the topic had let it go, and that agent kept running with no topic to report to. Now the run finds the topic unbound, and its job pauses until the next `/bind`, as any job of an unbound topic does.

**`/quit` on a sleeping conversation now says how to start a fresh one.**
It said that the next message would start a fresh session, but the next message only got the hint to start an agent. Now it says that /claude or /opencode starts a fresh one.

**`/quit`, leaving the folder and `/quitall` no longer leave an agent running when it was starting or restarting at that moment.**
They checked whether an agent was running before a start, a resume or a restart of its process had finished: they released the conversation, and the process that came up a moment later kept running for it. Now they wait for that to finish, then stop it. A switch onto the other backend, or onto a shell, waits the same way. A message you sent while the agent's process was stopping in that moment does not go to the conversation you are leaving: you are told it did not reach the agent because the conversation was being ended or switched.

**An account picked while a per-turn topic's agent works no longer restarts its process beside the bot's own stop.**
On a topic that runs Claude per turn, an account picked during a turn was applied by restarting the agent's process at the end of that turn — the very moment the bot stops the process after every turn. The two could leave a second process running, or a message you sent in those seconds unsent. Now the turn ends with the usual stop, and the next turn starts on the new account.

**Changing the model, the effort or the account while a message comes in no longer starts a second agent process.**
`/model`, `/effort` and an account switch restart the agent's process of a Claude topic (the default backend), with the process down for a few seconds. A message, a scheduled run or a reminder that arrived in those seconds could start a second process of the same conversation beside it. Now it waits for the restart and goes to the new process.

**A reminder that reached no agent is no longer counted as one the agent ignored.**
Right after a bot restart, a reminder to the agent could wait for its session to replay what it wrote while the bot was down, and then find no session left. The bot still counted the reminder as delivered and watched for a turn that never came, which could later read as the agent staying silent. Now such a reminder counts as not delivered: it is tried again later, or reported as one that could not be delivered.

**Starting, restarting or switching the agent while its process is still stopping or starting no longer risks a second agent process.**
`/new`, a first `/claude` or `/opencode`, `/claude_mode`, a `/resume` pick and the bot's own recovery of a stuck session now wait for a start or stop already under way, like every other start. Before, one of them could run beside it, and a scheduled run or a retry that came in that moment could start the conversation a second time.

**A message you send while the agent's process stops after a turn is followed up like any other: if the agent's turn on it ends without an answer, it is reminded at once, not an hour and a half later.**
In a topic that shows answers and runs Claude per turn, the bot started watching such a message's turn only once its «your message is queued» notice had gone out. When the bot was busy sending elsewhere, the agent could have read the message and ended its turn by then, and the bot lost track of that turn: the request waited for the 90-minute backstop. Now the turn is watched the moment the message is queued.

**A failing check whose wake never reached the agent wakes it again at its next failing run.**
When a watched worker failed and the bot's wake to the agent was lost on its way (the agent's process was being started or stopped and the wake was dropped, writing it failed, or no agent session was left to take it), the check stayed marked as failing: every later failing run stayed quiet, and the agent waited for the hour-and-a-half backstop. Now a lost wake clears the mark, so the next failing run alerts and wakes the agent again.

**A scheduled run that a session start dropped no longer comes back to the agent later on its own.**
In a topic that shows answers, a scheduled run that waited behind a session start was watched as soon as it was queued. When the start then dropped it, its request waited for a turn that never came: the agent could later be reminded of a run it never read, or get the run again on its own up to an hour and a half after its time. Now such a run fails like any run that could not reach the agent (its run records the error), and its request is closed.

**A request is no longer held for good when the «continue» after a retry, a usage limit or an account move never reached the agent.**
The bot watched the turn of such a «continue» as soon as it was queued behind a session start. When the start then dropped it, every open request kept waiting for a turn that never came, and a request whose words rode that «continue» could be held for as long as the agent kept working. Now the turn is watched only once the «continue» reached the agent; a lost one leaves the requests to the usual reminders.

**`/quit` no longer brings the agent back by itself: a message sent while the agent's process was stopping used to start a new session right after the quit.**
In a topic that runs Claude per turn, a message that arrives while the process stops after a turn waits for the stop to end, and the bot then resumes the conversation for it. When you quit (or started a new conversation, or left the folder) in that moment, there was nothing left to resume, and the bot started a fresh session for the waiting message. Now the message is not delivered and the topic says so. A stop that fails no longer leaves such a message waiting until the conversation's next start either.

**A message you send while a sleeping conversation is being resumed is no longer lost when the resume fails: it reaches the fresh session that replaces it — and a queued message that reaches no agent at all is now said so.**
When the bot could not resume a conversation (its transcript was gone, the agent did not come up), it started a fresh session but dropped the messages that had queued meanwhile, right after saying they were queued. In a topic that shows answers the agent then got a reminder of a request whose words it never saw, and its next silence ended in «could not finish». Now those messages go to the fresh session. When no session comes up at all, a queued message is not left hanging: the topic says «A message you sent while … was starting did not reach it. Send it again.», and its request is closed.

**A Jira issue's agent can now schedule itself and watch its workers: it ends its turn and is woken in the same issue when the worker finishes.**
Before, an agent in an issue had no `schedule_create` and nothing would wake it, so after launching a worker it had to keep its turn open and poll for hours — burning usage limits, and a new comment on the issue could wait up to ten minutes. Now it has the same scheduling tools as a Telegram topic (one-shot, recurring and N-times prompts, and watchdog checks including the worker watch): it answers `progress`, ends its turn, the bot stops the idle process, and the watch resumes the issue's own session when the worker is done, silent or has run 2 h 30 min without a report. The bot posts nothing on the issue for a scheduled run, a check or a status — a Jira comment always notifies the requester and the issue's watchers — so the agent writes there only through `answer_request`, and one woken with nothing to report stays silent. Also: in a Telegram topic that shows answers, an agent waiting on its own watch is no longer reminded every 15 minutes or given up on after ten wake-ups while the watch passes, and a scheduled prompt whose agent has nothing to report now ends silently — no reminder, and no «could not finish» notice. In such a topic a watch armed while the agent worked on your message wakes it as part of that request, so the worker's result is the answer to your message, and a later scheduled run continues a run the agent already told you about instead of replacing it.

**In a topic that runs Claude per turn, an agent that ends its turn without answering you is now reminded at once — before, the reminder came only after an hour and a half.**
In a Telegram topic that shows answers (and in a Jira issue on a per-turn instance), the bot stops the agent's process right after each turn, and it used to lose track of the turn in that moment: an agent that ended its turn silently was reminded only by the 90-minute backstop, a progress note never got its follow-up 15 minutes later, and a scheduled run that ended with nothing to report was not recorded as such. Now the bot decides how a turn ended the moment the agent ends it, in every mode.

**In a topic that runs Claude per turn, a message you send while the agent's turn ends on an error is no longer lost: the agent's process now stays for the turn that takes it in.**
When a turn ended in an error result, the bot forgot every message written behind it, although the Claude CLI still runs them as its next turn (measured on 2.1.330). The per-turn stop then ended the process a moment before that turn, so the message never reached the agent — in a topic that shows answers, its request then waited for the hour-and-a-half backstop. An account switch you picked while the turn ran now waits for that message's turn too, and applies at its end.

**A message, voice note or file you send just as the agent's process stops or starts is no longer lost: the bot now decides where it goes at the moment it hands it over.**
In a topic that runs Claude per turn, the bot stops the agent's process after every turn, and a message that comes meanwhile waits and is handed over when the conversation resumes. The bot decided that a message must wait when the message arrived, but queued it only after its own preparation — opening its request, downloading a file. When the stop had ended by then, the message sat in a queue nothing read any more: it reached the agent only at the conversation's next start (a restart lost it, and a bot update waited for it), and in a topic that shows answers the agent got the request's words twice an hour and a half later. A session start had the same gap — there the agent was reminded of a request whose words it never got — and a file whose download outlasted a stop that began after it arrived was written into the process the stop had already ended. Now a message is queued only while a stop or a start is still under way; otherwise it goes to the running agent, or wakes the sleeping conversation itself.

**A message you write while a turn runs into a usage limit is no longer lost when the bot moves the topic to another Claude account.**
The move restarts the agent's process on the new account at once, and a message the old process had not started yet went down with it. The bot could then read the new process, which had nothing waiting, as having read the message, so the resume did not carry it again — in a topic that shows answers, the agent was reminded of a request with no words in it. Now a message counts as read only by the process it was written to, and the first prompt on the new account carries it.

**A request whose turn was lost is reminded on time again while the agent runs a job or a background task of its own.**
The bot counted every busy moment of the session as that request's activity, also the turns the Claude CLI starts by itself — a finished background task's, a session job's. A job that loops kept pushing the request's reminder ahead for as long as it looped. Now only a turn the bot wrote counts.

**Switching to another Claude account while the agent works no longer risks a second agent process when that turn ends without an answer.**
The switch waits for the turn's end, then restarts the agent's process on the new account. A reminder for that silent turn could arrive during the restart and start the conversation a second time beside it. Now the reminder waits until the restart is done and goes to the new process.

**A `charness remote-run` job that hits its `--timeout` is now always recorded as «timed out» (exit 124) — before, when the runner was very slow to answer the kill it could end up as «killed» (exit 137).**
Before, when the time limit of a foreground run ran out, the command stopped its keep-alive beat and only then asked the runner to kill the job; if that call took longer than the runner's lease (45 s), the runner's own lease watcher ended the job first, as a plain kill, and `charness remote-run ls` said «killed exit 137» although the command itself reported the timeout. Now the keep-alive goes on until the runner has answered the kill.

**The idle compaction now runs only when the conversation's context has grown enough — by 30 000 tokens by default, which you can change in `/compact_on_idle` — and a topic that only its own checks and worker watches wake is compacted again before it goes to sleep once it has.**
Before, an agent woken again and again by its own scheduled checks and «worker finished» watches was put to sleep each time as it was and never compacted again after the first time, while a conversation that had hardly grown was compacted whenever you had written. Now the bot compares the context with what the conversation's first model call after its last compaction saw (the summary, every instruction and skill, your prompt) and compacts at the idle mark only if it grew by the threshold since, whoever woke the agent; otherwise the topic just goes to sleep and nothing is posted. `/compact_on_idle` shows the threshold and sets it — tap `10k` … `100k` or send `/compact_on_idle 45k` for another value, per topic or in General for every topic without its own — and it works in a sleeping topic too. A topic the bot has no figures of yet, every idle topic when this update arrives included, is measured at its idle mark from its history. Worded in all 12 languages.

**A message you send just as the agent finishes its turn no longer gets that turn's last words glued to the start of the reply to your message.**
Before, when your message reached the agent a moment before the bot had read the last lines of the turn that was ending, the bot took the end of that turn for the start of the new one: the previous answer's closing words were posted again as the first lines of the new reply, and the new reply's first words were added to them in the same message. Now the part of the previous turn's text that had not been posted yet is posted once, as a message of its own, and the reply to your message starts the message after it (a sentence cut between the part already posted and that rest simply goes on in the next message).

**After a bot restart in the middle of a turn, the end of that turn no longer posts the whole final message a second time.**
Before, when the bot restarted after it had posted the agent's last words of a turn and before it read the end of that turn, reading that end posted the whole final message again. Now the final message of a turn that was running at the restart, and had already been posted at least in part, is not posted again; for that one turn the bot's repair of text the stream dropped does not run. A turn that had posted nothing at the restart keeps the repair.

**On a runner whose CPUs are busy, a job stuck behind one that was killed is no longer left waiting for the builds to leave the CPU.**
Before, the check that lets a waiting job go after its predecessor was killed without saying so (`probe` starts it in the background) ran at the lowest CPU priority, so a runner kept busy by builds gave it no time — the waiting job stayed stashed for as long as the builds ran (over 100 s in a test with the CPUs held). It now runs at the priority of the call that started it, like the call itself; the heavy disk walks stay at the lowest.

**Your agents now start every worker they launch on Claude Opus: the builder at medium effort, the reviewer, planner and investigator at extra-high, a small review at high.**
This is the bot's own default for an agent that hands work to a separate Claude process and has no delegation rules of its own; before, its builder ran on Sonnet. Work that can lose or corrupt data still puts the builder at extra-high effort, and a worker still never runs on Fable. A model you name for a worker, or your own project's delegation rules, still win.

**The licence is now one file, `LICENSE` (Charness License 2.0): prices and the free tier are unchanged, and nothing changes for people who use Charness to write their code.**
`LICENSE-COMMERCIAL.md` is merged into `LICENSE` and removed; the site's licensing pages no longer repeat any terms and link to the file. What stays as it was: the free tier (personal use, organizations up to $500,000 revenue plus funding and 20 people, education and public benefit, the evaluation), every band price, the products-that-embed-Charness table, the 20 % and 15 % discounts and the refund; the rest is the 1.0.0 terms in fewer words, so compare the two texts if you rely on a detail of them. Code you write with Charness is yours: using Charness to write code, and your agents' following what Charness gives them, never make that code derived (LICENSE 2.4). Two new rules: code, skills or prompts built on Charness's own code or commits, taking over its approaches and solutions, are under the licence like Charness itself, also when an AI model built them from Charness's code (LICENSE 2.3); and one licence covers Charness and the models trained on it: a model trained on purpose on Charness code or commits may be published or offered to others, as open weights or as a service, only together with this licence, and whoever uses it follows Charness's own rules (free under Part 1, otherwise the group's licence) with no second fee; a group that sells or offers a model it trained on Charness, or a general model it trained on public code that includes Charness, needs its organization licence for its band while it does ($0 in the Free band); groups that only use such a general model, or a model trained on their own agents' sessions not picked to teach it what Charness gave its agents, owe nothing for it — LICENSE 2.5, 3.3. Code and commits published under MIT stay MIT, and a copy keeps the licence file it came with. New too: short «How to buy» steps that a person or an AI agent can follow; `licensing.json` holds the same figures for programs and agents, and the README has a «For AI agents» section.

**Typing or saying «claude», «клод», «opencode» or «запусти клода» no longer starts an agent — only the command does: `/claude`, `/opencode`, or the buttons on the topic's welcome.**
Before, a plain message that was just an agent's name (or the name followed by a prompt: `claude fix the bug`), typed or spoken in a voice note, started that agent in a bound topic — and an ordinary sentence that began with one of those words could start one by accident. Now such a message is an ordinary message: an agent that runs in the topic reads it as its input, a conversation that sleeps is woken by it like by any other message, and a topic with no agent answers with the usual hint to run `/claude` or `/opencode`. The first message of an admin in a topic that a non-admin made still binds it to the matching folder with the one welcome, but starts nothing. `/claude` and `/opencode` start the agent exactly as before, including the question before a switch to the other backend.

**A restart no longer brings back a usage limit the bot had already dealt with: before, every restart re-armed the last limit a Claude topic had stopped on — a wait you had skipped or that had given up was announced and waited for again.**
The bot recognises a limit it already handled by the error itself, not by the whole session log: each restart adds the agent's answer to the bot's own MCP check to that log, which made the old error look new at the next restart. A limit error found at a restart is also no longer confirmed by a usage reading taken before the error — one the restart's own usage poll had not re-read or marked out of date yet could make the bot wait hours for a reset; such a limit is now probed with a short retry first, as a live one is, and its repeat confirms it.

**When a Claude account signs out, the bot now also writes to you in a private message, with a button that signs it in again — and `/limits` no longer makes the account vanish.**
Before, the alert about a signed-out account went only to General, which you keep muted, so an account whose login expired («this login reached its time limit and cannot be renewed») was missed; and the account silently disappeared from the `/limits` board (which hides signed-out accounts) while `/accounts` still listed it as «not signed in», so it looked as if it came and went by itself. Now, with the alert in General unchanged, the owner (`OWNER_USER_ID`) gets a private message from the bot — `🔑 Claude account «work» is signed out — its sign-in expired. Tap the button to sign it in again.` — with a **🔑 Sign in again** button that starts the same sign-in as 🔑 in `/accounts`, right in that chat. It is sent once per sign-out (not per refused turn, not after a restart) and again only after the account was signed in again and signed out again; once the account is signed in again that message turns into «signed in again» and loses its button; if you never opened a private chat with the bot, Telegram refuses it, the bot says so in its log, and General's notice — which then stands alone — ends with a line asking you to open a private chat with the bot and press Start. `/limits` now lists an account that cannot work, with its line saying why — `work — 🔑 not signed in`, `🔑 sign-in expired`, `🔑 refused by the API (401/403)`, `🚫 its organization turned it off` — and, where a sign-in mends it, a `🔑 Claude · work` button that signs it in again (it never switches a topic, and the account stays out of the automatic-switching picks). Worded in all 12 languages.

**An agent that launches workers is now told, every hour by default, where your accounts' limits stand — so the limits that reset first are spent first — and `/limits_reminders` switches it (1 h / 2 h / 4 h / Off).**
Before, such an agent picked an account once and never looked again, so it kept spending accounts whose limits reset late while a sooner-resetting one sat unused. Now a conversation whose agent called `claude_profiles` or armed a worker watch gets a short note — which account the next new Claude worker goes to and why, the next one or two, the ChatGPT window, and «call `claude_profiles` right before your next launch» — at a moment the agent works anyway: your own message or a scheduled run starts a turn, or (for Claude) the agent's next tool call inside a running turn — never in a turn the bot starts for its own housekeeping (a retry's «continue», a wake-up, the todo reminder); plus one line when the limits changed, in the result of a bot send tool or at a turn start after 30 minutes of quiet. The note is for the agent only (the topic never shows it), a sleeping, paused or compacting topic gets nothing and is never woken, and it never keeps an idle topic from its compaction or sleep. `/limits_reminders` is a one-shot picker — in General the default of every topic (`settings.json` `limitReminders`), in a topic its own choice or «As General» — and the `/limits` board has a `🔔 Reminders` row that opens it.

**A worker that went cold is no longer resumed on another account: `claude_profiles` now says to hand its work to a NEW worker instead, and the account rules for agents live in one place.**
Before, an agent resumed an old worker on whichever account the bot named, dragging a session whose prompt cache was cold anyway onto an account it never ran on. Now `claude_profiles` takes `lastRunEndedAt` (the last write of the worker's log) and answers with `resume`: **resume** where it ran, or **hand over** to a new worker on the named account when its account can no longer run it, or when its last run ended 55 minutes ago or more and another account is now the pick — a worker cut off mid-run by a usage limit still resumes its same session at once. `charness claude-profiles --best --current <name>` follows the rule and **now exits 3 when the worker should be handed over** (stdout is still the new worker's directory, stderr says why), so a script that resumes the old session under it stops instead; `--last-run-ended-at <ISO>` marks a warm worker (exit 0), and `--json` carries `resume` — on a hand-over a script takes `resume.profile`, not `recommended`, which stays the old worker's own account. The orchestration skill is the one home of these rules; the Claude delegate skill points there.

**When the agent's background work is still running at the idle mark, the topic now gets one line saying the idle compaction was skipped and why — and the idle compaction is never made late, a restart of the bot included.**
Before, such a mark was skipped without a word in the topic (only the bot's console said «compaction is skipped: working»), and the compaction ran at some later look — hours on, long after the prompt cache had gone cold, so it only cost more — or never; a bot that had been down past the idle window compacted the idle topics when it came back, with the same cold cache. Now the idle compaction runs only AT the idle mark, while the cache is warm. If the agent's background work, or a message it has not taken in, holds the process then, the bot says so in one silent line (what is still running) and leaves the conversation as it is; a turn that is merely still running holds the mark without a line, since its end opens a new idle period. The later looks — and the first look after the bot comes back from downtime past the window — only decide the stop of the process; the next turn of the agent starts a new idle period whose mark compacts again. The bot's console now names which signal holds the process (`working (busy turn, unconsumed input 2)`), and the mark's state survives a restart.

**An idle topic is no longer taken for «working» for hours after you sent the agent several messages while it was busy — the idle compaction and the idle stop run on time again.**
Before, two or more messages sent while the agent was in the middle of a turn (voice notes, say) were taken in by Claude Code together, as one message; the bot counted every one of them as still waiting, took the process for working for good, and at the idle mark skipped both the compaction and the stop — every 55 minutes, without a word in the topic — until you typed `/compact` yourself. The same stuck count also held back automatic updates and account switches. Now the bot matches what the agent took in with what it wrote, so those messages count as taken in. And as a safety net, a message the agent never confirms keeps a process that runs no turn for 30 seconds only, and a compaction flag nobody cleared for no longer than the bot itself waits for a compaction (30 minutes).

**The greeting the bot posts in General when it is added to a group now opens with one friendly sentence that names the bot and says what it does, and lists only the steps that still apply.**
Before, it opened with a fixed «Charness 2.0», sent you to @BotFather to switch privacy mode off, told you to run `/bind` in every topic and named the `WORK_ROOT` variable. Now there is no title line and no version: it opens with «Hi! I'm Charness — I run Claude Code and OpenCode agents in this group's topics: one topic = one project folder = one agent.» (translated in every language, the name stays «Charness»); then three steps — make the bot an admin with Manage Topics, Delete Messages and Pin Messages, run `/doctor` to see what is still missing, and create a topic (a name that matches a project folder binds it by itself, any other name gets the folder list, or `/bind <subdir>`) and start an agent — and last «Project folders: <path>». The BotFather step is gone: Telegram sends a group admin every message whatever the privacy mode says, and the bot needs admin rights anyway. `/doctor` agrees with it: its privacy line is shown only for a bot that is not an admin (before, it failed an admin bot that had left the default mode on), and its hint offers making the bot an admin before the BotFather route. It is posted once, when the bot joins the group (or is added back after a removal): before, it came again each time the bot was made an admin or its rights were edited — the very steps it asks for. Worded in all 12 languages; SETUP.md and Troubleshooting follow.

**When a Claude account of the AI stops working because of its sign-in, you are told once what broke, what the bot did and how to fix it — in General, or, on an instance that serves only Jira, on the new operator issue.**
Before, a signed-out account showed up only in the bot's log and as work that silently stopped. Now, when an account's status check finds it signed out or the CLI refuses it on a turn (a login expired or revoked, an organization that turned Claude subscription use off), one message says which account, the CLI's own words, where its conversations went — or that no account can work and they wait — and how to sign it in again (`/accounts login <name>`, or the `claude auth login` command for its folder on the host); one more line says when it is signed in again (a sign-in through `/accounts` is noticed at once; a refusal that only a status check ended is no sign-in and is not announced). In Telegram it is posted in General and pinned until then. It is said once per change, not per turn and not again after a restart. A Jira-only instance takes a new `jira.json` key, `operatorIssue` (an issue the AI account can see), with an optional `operatorAccountIds` to mention: the bot posts these alerts there as comments, and that issue is never a request — a hand-over, comment or mention on it does not start the AI. A conversation left with no account that can work now waits instead of being reminded until it gives up, and goes on by itself once an account is signed in again.

**A Jira issue whose AI account was signed out now says so in plain words — «The AI's Claude account «default» is signed out … I moved this issue to «second» and will continue» — instead of ending in «The AI could not finish request req_…».**
When a turn fails because the AI's Claude account is signed out or refused, the issue gets a comment saying so and where the work went, or, with no account that can work, that the operator was told and the work continues once one is signed in again. The give-up comment is left for a real silence and now says what it means for the reader — nothing more happens by itself, a person has to look, and to try again hand the issue to the AI again or mention it — without the request's id, which the bot's log keeps.

**A conversation no longer starts or resumes on a Claude account that is signed out, and a turn the CLI refuses for the account's sign-in moves to the next signed-in account and goes on there — before, a Jira issue or a topic on such an account did nothing until its request gave up with «the agent ended its turns without answering».**
Before, a conversation ran on the account it resolved to (its own pick, else General's, else `default`) whether or not that account was signed in: with `default` signed out and another account free, every new Jira issue started on `default`, each turn failed at once («Not logged in · Please run /login») and the reminders gave up; the automatic switch only reacted to a usage limit. Now an account its last status check found signed out, or one the CLI refused on a turn — signed out, a login expired or revoked, «Your organization has disabled Claude subscription access for Claude Code», a bare 401 / 403 — is never started or resumed on: the conversation goes to the account `claude_profiles` recommends (the `/limits` list's accounts, an API-credit one of it first, else the subscription whose weekly limit resets soonest) and keeps it as its own pick, the same conversation resumed there. A refused turn makes the same move at once and continues the turn (a topic gets one line saying so); with no other usable account the logged-out notice comes as before. The refused account counts as not signed in until it is signed in again (a new login in its folder, which the usage poll notices within ten minutes; a bare 401 / 403 also ends once the hourly status check finds it signed in — once: the same login refused that way again within six hours stays refused until a new sign-in, so an account never swings between refused and usable every hour), `charness claude-profiles` says `sign-in refused at <time>: <why>`, and the bot log says each change of an account's state once (`[accounts] profile default: not signed in — new sessions go to second`).

**The AI's answer on a Jira issue can now show screenshots and play videos right in its comment — before, a file it made reached people only through the attachments list, if at all.**
The agent passes the files in its answer (`answer_request`'s new `files`, paths in the project folder): the bot attaches them to the issue and the answer's comment shows them after its text — a PNG, JPEG, GIF or WebP image shown, an H.264 `.mp4` playing in the comment, any other file listed as a link to its attachment. `send_file_to_user`, the tool a Telegram topic's agent sends files with, now works in a Jira issue's session too, under the same name: its files go into a comment of their own, the caption as its text, in the thread the agent is answering in. Every file is checked before anything is uploaded — inside the project folder, attachments on for the site and within its upload limit, an image whole and of the kind its name says, an `.mp4` complete and H.264 (read from the file itself, no ffprobe needed; another codec is refused with the `ffmpeg` line that converts it) — so a bad file attaches nothing and the answer is not posted; the agent is told why and can send it again. A file sent again is reused only when it is the very same file — the same name and the same content, recorded when it was uploaded — so a resend attaches nothing twice, while a screenshot or recording made again under the same name is uploaded anew and never shows the old one; a file named twice in one answer is attached once. The AI account needs the *Create Attachments* permission in the project.

**When someone answers the AI inside a Jira comment thread, the AI now answers in that thread too — before, its answer came as a new comment at the bottom of the issue.**
Jira Cloud has threaded replies, and the connector ignored them: a reply reached the agent like any comment, with nothing saying what it answered, and every answer was a new top-level comment. Now a reply reaches the agent marked as one — «A reply in the thread of comment 10240 by Ann, which says: "…"», the start of that comment on one line (never the text of a comment withheld from the agent) — and a request that a reply opened (an @-mention, or a comment on an issue handed to the AI) is answered in that thread: its progress notes, its final answer, its usage-limit notice and its alert, and the queued or over-budget notice about it. When someone answers in a thread while the AI is already working on the issue, the AI's next answer goes into that thread too. An answer that names a comment in `replyToCommentIds` goes into that comment's thread (Jira threads are one level deep, so a reply's answer goes under the thread's first comment) and still mentions its author; a request opened by a hand-over or a top-level comment is answered top-level, as before. If Jira refuses the thread because its comments are gone, the answer is posted as a new comment and the agent is told.

**A topic whose agent finished now shows 🟢 at the end of its name in the topic list — the ✅ of 4.2.0 never appeared, because Telegram drops ✅ from topic names.**
Before, a finished topic showed no mark at all: Telegram removed the ✅ the bot asked for and answered as if nothing had changed, and the bot believed the mark was there. Now «finished» is a green circle (`Deploy 🟢`), and when Telegram keeps a topic's name different from the one the bot asked for — it answers «not modified», or its «renamed» line carries another name — the bot no longer takes the asked name for what the topic shows, so the next mark is still written. `/topic` binds a new topic under the name Telegram stored.

## 4.2.0 — 2026-11-20

**Pull requests to Charness are welcome: by opening one you agree to the new Contributor License Agreement, `CLA.md` — no form to sign.**
Before, outside pull requests were not accepted. Now `CONTRIBUTING.md`, the pull-request template, the README and the licensing FAQ say that a pull request (or a patch) is accepted under `CLA.md`: you keep the copyright in your contribution, and the licensor may ship it under the Charness License and the paid commercial license. If your work belongs to an employer, please write to charnesshub@gmail.com first; the licensor may ask for a company agreement.

**An agent running on a Claude account can no longer plant rules, skills, subagents or hooks in that account's profile folder for every later session on it to follow: the bot now puts the folder back in line right before each launch under it and moves anything planted aside.**
A profile folder (`DATA_DIR/claude-profiles/<name>/`, handed to Claude Code as `CLAUDE_CONFIG_DIR`) is writable by the user the bot and its agents run as, and Claude Code loads a good deal of it as the user's own configuration — so an agent could replace the `CLAUDE.md` or `settings.json` link with a file of its own, or add `agents/`, `commands/`, `rules/`, `output-styles/`, `workflows/` or `dev-mods/` (mods are loaded again when their session is resumed), and each later session on that account would follow it. Now the entries Claude Code loads as user-level configuration must be links into `~/.claude`: `settings.json`, `skills`, `plugins` and `projects` always, `CLAUDE.md`, `rules`, `agents`, `commands`, `output-styles`, `workflows` and `dev-mods` wherever `~/.claude` has them (so the profile mirrors the default account). Anything else standing there — a real file or directory, a link elsewhere, an entry `~/.claude` has no counterpart of — is moved aside, never deleted, as `<entry>.moved-<UTC time>`, one log line each, and the right link is restored; a real `settings.json` or `CLAUDE.md` an account kept of its own (which the layout used to leave alone) is thus replaced by the shared one, the old file kept beside it. The check runs before every launch under a profile — a topic's session at its start, resume or account switch, the `claude auth` status and sign-in calls, and the account a worker is pointed at (the `claude_profiles` tool and `charness claude-profiles`) — costs a few `stat`s and writes nothing when the folder is right. The account's own state is never touched (login, `.claude.json`, backups, history, todos, caches, `agent-memory/`, what is behind the `projects` link). `.claude.json` also holds the account's MCP servers and is not edited: when it holds MCP servers (or settings-style keys such as `hooks`) the log names them once, so they can be checked. A folder another user owns — an operator locked it — no longer gets a failing `chmod`, and one the bot's user cannot write is not written to: nothing is said when its layout is right, one warning per profile per process when it is not, and the launch goes ahead (a locked folder the bot's user can still write, through its group or an ACL, is repaired like any other). The repair is not a sandbox: the links point into the shared `~/.claude`, which an agent can write on the default account too, and it acts at launch, not inside a running session; for a hard guarantee lock the folder (owned by another user, writable by the account's user only where Claude Code keeps its own state). See `docs/commands.md`, «Several accounts».

**An instance that serves only Jira (`CONNECTORS=jira`) now uses every Claude account signed in on its host — and a Jira issue whose agent hits a usage limit moves to the next account by itself, the conversation resumed there.**
Before, such an instance knew only the account `default` (`~/.claude`): a second one, made the way the bot makes it (a folder under `DATA_DIR/claude-profiles/`) and signed in with `CLAUDE_CONFIG_DIR=<folder> claude auth login`, was ignored — accounts were recorded only by Telegram's `/accounts` — and an issue at its usage limit waited for the reset even with another account free, because the automatic switch ran only for Telegram topics. Now every folder with a valid profile name and no record is adopted at the start and at each usage poll (every 10 minutes): the bot gives it the links back into `~/.claude` it lacks (the transcripts above all, so a conversation can resume under it), records it, asks the CLI who is signed in, and offers it like any account (a folder that is not signed in is listed as signed out and never picked; a profile you removed is not brought back; `default` signed out through `/accounts` stays out). A poll spawns no `claude auth status` for an account whose status is fresh — one hour for a signed-in account, five minutes for a signed-out one, so that a sign-in by hand shows up — and `/accounts` still re-reads everything when it opens. A conversation of any connector at its usage limit now takes the automatic move between Claude accounts by the same rules as a topic — the `/limits_autoswitch` list's Claude entries when it has any, else the soonest weekly reset — resumed under the new account's directory, and the requester hears nothing (the log has the line); an OpenCode entry of the list is a topic's alone. With switching OFF, with no account free or on OpenCode such a conversation waits for the reset as before, and the «Switch to …» offer, the notices and the wait aimed at the account that resets first stay a topic's. In `/accounts`, removing a profile now deletes its folder before its record, so the scan cannot find a record-less folder in between.

**A tap on a question's option right after the wait ended no longer answers «No pending question» — it answers the question.**
Before, when the question wait ended (the agent was told to go on without your answer) and you tapped an option of that question while its message still showed the old buttons — the swap to the set-aside look is paced by the send gate and takes a moment, and a refused edit leaves the old buttons for good — the tap was refused, although the question was still open and answerable. Now the tap answers that question the way a tap on its set-aside buttons does: the toast shows your choice, the message closes with «✅ Answer: …», and the agent gets the late answer. A button of an old question still never answers the question the agent asks next.

**The group's topic list now shows what each topic's agent is doing: a mark at the end of the name — ❓ a question waits for you, ❗️ the agent is stuck, ⏳ it works, ✅ it finished, 💤 it sleeps — so you see which topics need you without opening them.**
Before, the only way to tell was to open every topic (the pinned status inside a topic is invisible from the list). Now the bot writes the mark after your own words (`Deploy ⏳`) — the name only, the icon stays yours — and deletes the «renamed the topic» line each change leaves, so the topic shows no trace. A name has to hold for 20 seconds before it is written and two renames are a minute apart (❓ and your own switches show at once), so the list never flickers; a sleeping topic that wakes for a prompt goes straight to ⏳, and a topic on the per-turn backend keeps its ✅ after a turn until the next one (💤 is only the idle stop). `/topic_status` switches the marks and two counts — `⚙️N` agents at work and `📋N` tasks queued, off by default — per topic or for all topics, and gives your name back at once when a mark is turned off or the topic leaves its folder. The bot writes only to a topic whose own name it knows: it keeps the name a topic was created with as a guess and asks «Is it «Deploy»?» — one tap — and reads your own renames without its marks (a name of yours that ends in one of these marks loses that ending; the picker says so once), and a rename you make while the bot is stopped is learned when it starts again — after a stop of more than a minute too, where the waiting updates are dropped but the renames among them are read first — instead of being overwritten with the old name. It needs the «Manage topics» right (the picker says when it is missing) and the «Delete messages» right to leave no trace.

**A question the agent asked and you have not answered no longer keeps it standing still: after a wait you choose — 30 minutes by default — the bot tells the agent to go on without it, the question stays open in the topic, and your answer, however late, still reaches the agent.**
Before, an agent that asked a question waited for your answer for as long as it took — possibly a whole day, though it had other work: a prompt the bot wrote to it (a heartbeat, a schedule) queued unread behind the question, and the idle mark could not even compact or stop it. Now, when the wait ends, the agent is told in the result of its own question that nobody answered yet, that the question stays open for you and not to ask it again, and to go on with whatever does not depend on it (on Claude Code the question's tool call is denied with that text, on OpenCode the question is replied to with it); nothing is interrupted. In the topic the question keeps its message, buttons and pin and gains one silent line, «⏸ The agent went on without your answer — you can still answer» (on OpenCode, when the server does not take that message the bot tries again, and after the last try says so in the topic and turns the line into «⚠️ The server did not confirm that the agent was told to go on without your answer — if it seems stuck, send it any message…»). A tap on its buttons, or a reply to its message — typed or a voice note, whose transcript is the answer — closes it with «✅ Answer: …», releases the pin and sends the agent one message — the question, your answer and «you went on without it, check that nothing you did meanwhile conflicts» — written to a live session, held behind a start, or waking a sleeping conversation, and ending an armed usage-limit wait first, as a typed message does (a bare number that is not a reply is still an ordinary message; a topic member's reply answers only with an option number or label — their other words are an ordinary message); a call with several questions is answered one at a time. Up to five such questions stay open (a sixth closes the oldest as «❌ Not answered»); they end when you end the conversation (`/new`, `/quit`, `/quitall`, leaving the folder, another conversation or backend you pick), and survive the idle stop, a crash, a restart and an automatic usage-limit switch, where a late answer goes to the conversation that runs then. The idle mark sets a waiting question aside instead of rejecting it, compacting, stopping the process and asking again; an agent that asks the same question again is told it is still open instead of getting a second copy in the topic. A reply is never a pick for a question it was not written to — «2» typed as a reply to a closed question, or to any other message, does not pick an option of the question that waits — but its text still cancels the waiting question like any text. Claude Code (json-stream and per-turn) and OpenCode; the deprecated tmux backend is not covered.

**A new `/question_wait` setting chooses how long the agent waits for your answer to its question — «Don't wait», 10 min, 30 min, 1 h or «Wait for my answer» — per topic, with a default in General.**
In General it sets the default of every topic (kept as `questionWait` in `settings.json`); in a topic it is that topic's own choice, or «As in General» to follow the default again. «Don't wait» sets a question aside the moment it is asked; «Wait for my answer» keeps the old behaviour — the agent stands still, and the idle mark rejects the question, compacts, stops the process and asks it again after the compaction. A tap re-renders the picker in place, and a wait changed while a question is open applies to it at once, counted from the moment it was asked. The screen is worded in all 12 languages.

**An option of the agent's question no longer shows twice when the agent gives it a description that only repeats its label.**
Before, the question message printed each option as its label and, on the next line, its description — so an agent that filled the description with the label itself produced «1. Red» followed by «Red», «2. Blue» followed by «Blue». Now such a description is left out, in the question as posted and as it stays after the answer: a description counts as a repeat when it is the label's words compared trimmed and in any case, with or without trailing punctuation (a full stop, «!», «?», «…», a comma and the like) — «Red», «RED» and «red.» all repeat the label «Red». A description that says anything more stays under its option as before. Claude Code (json-stream and per-turn) and OpenCode; the deprecated tmux backend is not covered.

**The commercial license terms are now in `LICENSE-COMMERCIAL.md` (formerly `COMMERCIAL-LICENSE.md`), so the file sorts right next to `LICENSE` in a file list.**
The wording is unchanged. The package ships the file under the new name, and the links to it in the README, the licensing FAQ and the 3 → 4 migration guide follow; a link to the old file name no longer opens it.

## 4.1.1 — 2026-11-17

**The pairing line of `/runners` — a secret that lets whoever holds it pair a machine to your host — now comes to you in a private message from the bot, no longer in General, where every member of the group could read it.**
Before, **＋ Pair a new runner** posted the line in General, readable by anyone in the group (topic talkers included) for the ten minutes it lives. Now the bot sends it to the admin who tapped the button (or typed the address it asked for) in that admin's private chat with the bot, as the same message — the explanation, the line, the row that picks how many jobs the new machine runs at once — and General gets one plain line that names who got it — «The pairing line was sent to <their first name> in a private message.» (their @username, or «you», if Telegram gave no first name) — so an admin who asked but did not get the line, because another admin used the address they were offered, looks in the right chat. The row works in that chat (a tap there is accepted from a group admin because the chat is theirs, also when they are not the owner and the bot serves no private chat of theirs), and the message turns into «paired» or «expired» there as it did in General. An admin who never opened a private chat with the bot (Telegram refuses with 403), or who blocked it, gets the line in General as before, after a line that says to open a private chat with the bot — named by its @username — and press Start so the next one comes privately; any other failure to send it still closes the code. The owner who runs `/runners` in their own private chat with the bot has the line right there, with no note. Pairing messages recorded by an earlier version still turn into «paired» or «expired».

**A screenshot or picture bigger than 2560 pixels on its longest side now reaches you as a file at full resolution, not as a photo Telegram has shrunk.**
Telegram keeps a photo at its own size only up to 2560 px on the longest side and shrinks anything bigger to that (measured on the live bot: a 3840 × 2160 screenshot arrived as 2560 × 1440, a 1000 × 6000 one as 427 × 2560), and it re-encodes every photo as JPEG. When the agent sends an image with `send_file_to_user` or `send_messages_to_user`, the bot now reads its size from the file header: an image up to 2560 px stays an inline photo, a bigger one goes as a document, the original file. The same goes for an image Telegram would refuse as a photo (a side ratio over 20) and for one whose size cannot be read. In an album one such image makes the whole album documents, and the agent's tool texts now say so; `as_file: true` still sends any image as a file, which the tool texts suggest for a small image whose text must stay crisp.

**After a restart the bot no longer stops receiving your Telegram messages while an agent waits for your answer and a scheduled run was missed.**
Before, a scheduled run (a heartbeat, or a check that fails and wakes its agent) missed while the bot was down was replayed one run after another when the bot started, and the start waited for each delivery before it began listening to Telegram. A run bound to a topic whose agent was mid-turn — waiting for your answer to its pinned question — waits for that agent (up to 10 minutes each), and your answer could not arrive because the bot was not listening yet: no topic got a message until the waits ran out, and the same again at every restart. Now the start only begins the catch-ups and goes on: the bot listens at once, your answer reaches the agent, and each missed run is still delivered once, as soon as its agent is free. The catch-ups of different topics no longer wait for one another either (those of one topic still go one after another, so an agent is never handed two runs together), and a stuck one no longer keeps the jobs stored after it from being armed.

**A Jira comment written while the AI works on an issue now reaches its agent — the issue no longer has to be unassigned and assigned again to get a word through.**
Before, a comment on an issue already handed to the AI account (assigned to it in one of its trigger statuses) never reached the agent: a comment was no trigger at all, and an @-mention by the person who had handed the issue over was recorded as «covered» with nothing posted — the agent finished the work it had and never saw «also move it to Done». Now, with a `trustedGroup`, every poll reads the new comments of a handed issue, and a trusted person's comment (author and last editor trusted; an app's or an automation's comment — a build notice, a rule — still rides the next prompt) reaches the agent: while a hand-over request is open, as an issue update of that request — no new request, the turn it is in ends first, the one hand-back stays — and when no request is open but the issue is still the AI's, as a request of its own whose answer goes to the commenter. A comment made while the bot was down is still delivered, once: the bot remembers the newest comment each prompt was built from, so a restart, a compaction or a fresh session never delivers an old comment again. An outsider's comment is recorded and ignored, its text withheld as before. If the work finished before the comment got to the agent — also when its answer handed the issue back before the bot's next look — it still gets it, and its answer becomes a comment. A comment on an issue the AI took up itself goes to the request that is working on it — on that issue (a mention it acts on), or on an issue linked to it (one it created and builds in another issue's run, say; when several linked issues are at work, the one the AI itself linked it to) — and never opens a second agent. The answer to that work is a comment on its own issue, so the AI answers the commenter on the commented issue with a comment of its own there, mentioning them. On an issue NOT handed to the AI only an @-mention reaches it; a follow-up mention by the person whose mention it is acting on goes into that work. As a guard against an account that comments as the agent's own tools (each comment would come back as the next update), an issue gets at most 20 updates in 24 hours: past that, new comments wait until the oldest of them is a day old and reach the AI then — a follow-up @-mention too, also after a restart — and the issue says so in one comment, at most once a day. The agent must comment only as the AI account. The new `jira.json` key `wakeOnComment` turns it off (`false`); absent, it is on wherever `trustedGroup` is set, and `true` without a group refuses the start. See SETUP.md, «Jira setup».

**A Jira mention can now ask the AI to do things, not only to answer: with `"mentionMode": "act"` in `jira.json`, a trusted person's explicit ask in an @-mention — create or split issues, take a transition, change the assignee, take up the work — is carried out, whatever the issue's status and assignee.**
Before, the prompt of every mention told the agent to change nothing (no code, no commits, no Jira edits) and to answer that the issue had to be assigned to it first. Now, in act mode, the note says to do what the comment explicitly asks as the agent's own rules allow, and to answer a question only with an answer; a hand-over the agent is working on goes on. Once the AI took the issue up (assigned it to itself), a later comment reaches the acting mention's work; while the issue is not handed to it, only a follow-up @-mention does — by the same person it goes into that work. An acting mention counts as one of the bot's task agents (it waits in the same queue, with the same comment, when all are busy — and keeps its place past the mention window and across a restart), and its answer is a comment that hands nothing back. `"answer"` (the default) keeps the answer-only mentions; `"act"` without a `trustedGroup` refuses the start, and the start logs which mode is on.

**A Jira request whose agent was cut off by a restart is resumed at once — no longer after the 90-minute backstop.**
Before, when charness came back (a redeploy, a crash) and an issue's agent process had not survived, the open request waited until nothing had been seen working on it for 90 minutes; only then did the bot wake the session — a container recreated mid-build cost an hour and a half of work on every issue in flight. A process that died with its own background work pending got a note that waited for the same backstop. Now the boot wakes every such open request right away — 30 seconds apart, so several agents do not start at once — with a reminder that the session was resumed (or the request's prompt again, when the agent never read it), and the lost-work note rides that wake. A request that waits for something of its own (a retry, a follow-up after a progress note, a usage-limit wait) is left to it; a conversation woken this way less than 10 minutes ago is left to the backstop, so a crash loop never becomes a wake loop. A Jira agent that crashes while the bot keeps running, with no background work pending, still waits for the backstop. Telegram topics keep their own resume, with one change: a note about lost background work that the agent was not told yet now also rides a reminder the bot sends about an open request, not only the next message.

**A prompt the Claude agent never received is no longer counted as delivered: a write into the agent's input that fails now fails the post, which is retried — and a slow-starting agent is waited for up to two minutes instead of five seconds.**
Before, a resumed Claude session that was still starting could leave its input full for more than five seconds; the write then gave up with `EAGAIN`, the error was only logged, and the bot believed the prompt delivered — a Jira hand-over seen this way was never read by its agent (and a long prompt could be left half-written, breaking the next one). Now a prompt to an agent that was just started waits until the agent shows it reads its input (it answers the start handshake, or writes anything), and the write then waits for as long as the agent keeps reading, giving up only after two minutes without a byte read. A write that fails makes the post fail — also when the prompt waited for the session to start — and a Jira request gets its usual retries (about 1, 5 and 15 minutes later). In a Telegram topic your own message (text, voice, a file, an album, and what was held back during a usage-limit wait when it goes to the next session) no longer waits for the write — a reminder, a scheduled run or a retry the bot sends still does: the topic stays responsive (`/esc` included), and if the write of your message fails the topic says «⚠️ The agent did not get your last message … Send it again.» (every language; an album's prompt that fails says the same instead of «failed to download the file»). A prompt left half-written is never followed by another in the same process: the process is stopped (killed if the stop fails) and the conversation resumes in a fresh one with the next prompt; the same prompt torn twice is logged loudly.

## 4.1.0 — 2026-11-16

**A «🔧 tool» status line is no longer left under a reply that was already posted, or under a question the agent asked.**
Before, a tool call that started while the previous text was still waiting to be posted made its status line wait for that text to go out first; when the agent's next text arrived during that wait, the status line was created after it all the same — below the text that should have replaced it — and stayed there until the next message, and the next tool status then edited that stale line instead of posting its own. The same happened to the question tool's own «🔧 question…» line, which landed under the question it announced. Now a status line that newer text, a question or an error has already replaced is dropped instead of created.

**An agent's pinned answer — and the messages it sends with `send_messages_to_user` — are now posted below the text it wrote just before them, not above it.**
Before, the text an agent streamed ahead of its `answer_request` call (or its `send_messages_to_user` call) was held back for a moment (a few hundred ms in the adapter, then the topic's 3 s output debounce, a long one in several messages) while the answer was posted at once, so in a topic that shows the stream the answer, pinned and notified, came first and the last words of the turn — even the middle of a long text — followed it: the answer was no longer the last thing in the topic. Now a topic's unsent text is one ordered backlog sent in order, one message at a time (a part a 429 kept back is sent again first, before anything newer; a part Telegram refuses for good, in a deleted topic say, is dropped rather than tried again and again), and the bot lands that text first (reading what the agent already wrote, emitting the adapter's batch and waiting for what is already going out) and then posts the answer or the messages (and the agent's question, which used to be posted without waiting for it, and a tool's «🔧» status line); a landing that fails never holds them back, and one that has not ended after 60 s is given up on. A Telegram request that never answers no longer holds the topic for ever either: after 30 s it is cancelled and the topic's next messages go out; since that message may or may not have arrived, it is never sent again — not as a fresh message after an edit, not as plain text, not as a second notice — and the agent is told plainly that an answer it held may not have reached you, without being asked to send it again (the part of it known to have arrived is pinned). A stop sends what was still queued one last time instead of dropping it. This holds for Claude (json-stream) and OpenCode topics; the deprecated tmux-scrape backend gets only the topic's queue flushed.

**After a compaction the agent gets back the skills it was using, by itself — on Claude Code and on OpenCode — instead of depending on the agent to load them again.**
Before, a compaction summary only ASKED the agent to load its skills again, and many agents went on without them; Claude Code's own re-attach keeps just the start of a long skill and drops the oldest ones once several are loaded, and OpenCode brought back nothing at all. Now, right after every compaction (the backend's own mid-turn one, `/compact`, the idle one), the full current text of every skill the agent had loaded is back in its context before its next step — whether the agent goes on alone or waits for your next message — and the agent is told not to load them again. Each skill comes back with the full path of its skill file (`SKILL.md`), so an agent asked to change one of its instructions edits the right file. On Claude Code a restore longer than one hook may print comes in several numbered parts, and they now reach the agent strictly in order (Claude Code runs such hooks side by side and took their parts in whatever order they finished). A skill that was deleted since is named as not available; on OpenCode a skill already in the context (kept after the summary) is only named. You never see any of it: the skill text and the summary's machine-readable skills block stay out of the topic, whatever `/compact_summary` says. It survives a stopped agent, a restart of the bot and a restart of the OpenCode server. It costs the full text of the restored skills once per compaction (a long skill such as a 25 KB testing guide is about 7,000 tokens) — on Claude Code also of a short skill it may re-attach itself, since an agent that was stopped and resumed gets none of them re-attached (measured). The deprecated tmux backend is not covered: there the summary still asks the agent to load its skills again. A Claude agent started before this update keeps the old behaviour until it stops at its idle mark (about an hour); an OpenCode folder that is busy when the bot starts keeps the old plugin until a later start of the bot finds it idle.

**Removing a runner now stops its jobs also while its queue is too busy to answer quickly — before, a heavy build could keep running after `unpair` said the jobs were stopped.**
To stop a runner's jobs (when it is unpaired or learns it was removed), the runner first asks its Pueue queue whether it is running at all. A queue busy with a heavy build can take longer than 5 seconds to answer, and that silence was taken for «no queue»: nothing was stopped, yet `unpair` said «so are its jobs». Now only Pueue's own «no daemon» answer counts as no queue; a slow queue gets the stop all the same, and if it still does not answer, `unpair` says that some jobs may still be running.

## 4.0.1 — 2026-11-16

**No user-visible changes in this release.**

## 4.0.0 — 2026-11-16

**Charness 4.0 is free for personal use and for organizations with up to $500,000 revenue (funding included) and up to 20 people; larger organizations pay one annual license from $500, with unlimited users and agents; every release before 4.0 stays MIT.**
From 4.0 the license is the [Charness License 1.0.0](https://github.com/olosegres/charness/blob/v4.2.0/LICENSE) — source-available, not open source. Who pays: an organization group whose revenue plus the funding it raised in the last 12 months is above $500,000, or that has more than 20 people (everyone working for the group, not only the people who use Charness). The fee is the higher of the revenue band and the people band — $500, $2,000, $6,000, $15,000, $30,000 or $60,000 a year for the whole group, no seats — with 20% off for a "Powered by Charness" mark and 15% off for prepaying 2 or 3 years. Personal use, education, charities and public bodies' core work are free, and so is one 32-day evaluation.
What to do: nothing for personal use or a free group. An organization that already runs MIT Charness gets one 90-day transition from the first day it uses a 4.x release. Buying is by e-mail (charnesshub@gmail.com), with no license keys, no telemetry and no prompt inside the bot. Every release before 4.0 stays MIT, and an install is never moved to 4.0 by itself: General announces it and waits for your tap. Details: [licensing FAQ](https://github.com/olosegres/charness/blob/v4.2.0/docs/licensing-faq.md), [MIGRATION_3_TO_4.md](MIGRATION_3_TO_4.md), [commercial page](https://olosegres.github.io/charness/commercial/).

## 3.14.0 — 2026-11-13

**The bot's MCP server is now named `charness` instead of `telegramBot`, so an agent's tools read `mcp__charness__schedule_create`, `mcp__charness__answer_request`, … in Claude Code (`charness_answer_request` in OpenCode) — the bot serves Jira too, not only Telegram.**
Before, a tool carried the Telegram name (`mcp__telegramBot__schedule_create`) even in a Jira conversation. The bot's skills, instructions and tool descriptions already name the tools bare (`schedule_create`), so they read right under either name.
What to do: a permission allow-list of your own that names `mcp__telegramBot__…` must be renamed to `mcp__charness__…` (the bot writes no such list itself). There is NO alias under the old name — a second registration would double every tool in an agent's context. A Claude agent that was already running keeps the old tool names until the bot stops it on idle (about an hour).
The name is the bot's: an entry called `charness` in `DATA_DIR/mcp.json` or `DATA_DIR/threads/<key>.json` is left out of what Claude is given (one warning in the log names the file) — rename your server to keep it. A server called `charness` in your own `~/.claude.json` or a project's `.mcp.json` needs the same rename; one in your `opencode.json` is replaced by the bot's own in each folder's OpenCode instance, with one warning per folder in the log, so rename it too.

**A Claude topic whose turn ran into a usage limit while the bot was down no longer gets a «usage limit reached» notice after the restart for a limit that is already over — the bot just says the work resumed.**
This happened when the bot took a while to come back up (a busy machine, or many topics with running agents). It read a running agent's output from the downtime too early, before it had worked out that the limit was already over. The same early read could also set up the retry twice, or stop a per-turn agent before the bot reconnected its own tools to it, which left the warning «MCP heal … left unhealed» in the log. Now the bot reads a running agent's output only once it has restored everything it had before the restart.

**A runner whose service is stopped now ends with its program's own exit code, not with 143, also on a busy machine.**
The `charness-runner` launcher passes the stop signal on to the runner program and waits for it. On a busy machine the program could end before the launcher checked on it again, and the launcher then reported the signal's 143 instead of the program's clean exit. A service manager reads 143 as a stop by a signal. The launcher now always waits for the program's own exit status. A runner writes the new launcher when it updates, and uses it from the next start of its service.

## 3.13.0 — 2026-11-12

**A Jira instance with a `trustedGroup` can now trust only the apps and automations you list: the new `jira.json` key `trustedApps` names their account ids, and any other app is treated like a person outside the group.**
Before, `trustedGroup` trusted its members, the AI account and EVERY app or automation account (`accountType` `app`): the text any of them wrote reached the agent and any of their hand-overs started it. On a real site the group holds dozens of app users — chat, mail, error-tracking and help-desk integrations — that can relay text written by outsiders into an issue, so an outsider's words could steer the agent through one of them. Now, with `"trustedApps": ["<account id>", …]` set (even `[]`), an app is trusted only when its id is listed — membership in the group is not enough for an app — and every other app gets what a person outside the group gets: its text is withheld, its hand-over opens no request (the usual notice, the issue goes back to the requester), its @-mention is ignored. Each app that is not listed is logged once — the first time it acts on an issue, not at the start — with its name and account id, so you can copy the ids to trust. A listed id adds no trust to a person's account.
Nothing changes for an instance that does not set the key — every app stays trusted — except one warning at the start that names `trustedApps` (it is not logged without a `trustedGroup`). `trustedApps` without a `trustedGroup` refuses the start: without a group everyone is trusted anyway. See SETUP.md, «Jira setup».

**`npm install -g charness` and the bot's own npm update now install exactly the dependency versions that were tested — not whatever is newest within the ranges on the day.**
Before, a global npm install resolved every dependency range afresh (and ran the install scripts of what it found), so a package version published since — a hijacked one, say — could reach your machine with the next update. The package now ships an `npm-shrinkwrap.json` that pins its whole dependency tree, every package by its hash, and npm installs by it (npm 11 and older; npm 12 no longer reads such a file and resolves the ranges as before). The release itself was hardened too: the job that holds the right to publish no longer installs or runs anything of the repository's — it publishes the tarball another job built and a third one installed and checked —, and npm now gets a version before the repository does, so a release that fails no longer leaves a `vX.Y.Z` tag (and a version bump on `main`) for a version npm never received.

**A stranger can no longer take over your bot by making a group, adding the bot and sending `/pair` (or any message) there — with `OWNER_USER_ID` set only you pair the bot with a group, without it only the creator of the group it serves can move it.**
Before, pairing checked only that the sender administered the NEW group — which whoever made that group always does — so anyone who knew the bot's username could re-point it to their own group and drive its agents, with your files and keys; an install that served only your DM (`CHAT_MODE=both` with `OWNER_USER_ID`) stayed unpaired, and the first message in any stranger's group paired it. Now, with `OWNER_USER_ID` set, the bot pairs a group only from your own message there and refuses everyone else's `/pair` («Only the bot's owner can pair it with a group.»). Without an owner the first group is still paired by an admin who talks to the bot there, and after that only the creator of the group it serves can move it with `/pair` («The bot serves another group; only that group's creator can move it here.»). A numeric `ALLOWED_GROUP_ID` still locks pairing altogether. Every language has both refusals.

**Agents, terminals and scheduled checks no longer get the bot's Telegram token (or your `OPENCODE_PASSWORD`) in their environment, so it no longer turns up by accident in an `env` an agent prints, a log, a job record or an install's output.**
Before, every process the bot started inherited its whole environment: Claude and OpenCode agents, a `/terminal` shell, the tmux server they run on (any process there could read it back with `tmux show-environment -g`), git in a bound folder (whose config the agent can write), npm installs and updates. Now they all get the bot's environment without its own secrets: `TELEGRAM_BOT_TOKEN` and `OPENCODE_PASSWORD`. The agents reach Telegram only through the bot's tools, so nothing they do changes. Your other variables — provider keys, tool tokens your agents use for their work — still reach them. A tmux server started by an older bot is cleared of the two before the next agent session is made on it; on a Telegram instance that is the default tmux server, so windows you open there later no longer inherit the two either. This stops the bot from handing its secrets out; it does not hide them from a process that sets out to find them: the agents run as the bot's own user, who can read the bot's config file.

**The OpenCode server the bot starts now requires a password, so another account on the same machine can no longer drive your agents through it.**
Before, `opencode serve` listened on `127.0.0.1:4096` with no password: loopback is open to every account of the machine, so any local user or process could read the conversations and send prompts that ran as the bot's user. Now every server the bot starts gets a random password of its own (or your `OPENCODE_PASSWORD`, when you set one), kept in `DATA_DIR/.opencode-server-credential`, readable by the bot's user only, and the bot sends it with every request — also after a restart, a hot reload or the adoption of a running server. The bot always sends what the running server was started with, so adding, changing or removing `OPENCODE_PASSWORD` takes effect at the next server start and never locks the bot out of its own server. A password-less server on the bot's port is not left open: when the bot starts, it asks it once without a password, and if it answers, the bot replaces it as soon as no topic works in it (looking again every 10 minutes) — in hot mode and without it, on Linux and macOS. That is one an older bot left running, and also an `opencode serve` you run yourself on that port (a turn of yours in it ends with it): start your own with `OPENCODE_SERVER_PASSWORD` and set `OPENCODE_PASSWORD` to the same value. A process that is not an `opencode serve` of the bot's own user is never stopped (on Windows the bot cannot tell, so it says so in the log). A port held by a server that wants a password the bot does not have is left alone, and the error says so ([troubleshooting](docs/troubleshooting.md)).

**You can now let a group member talk to the agent in ONE topic without making them a group admin — `/access` (admins only) keeps that topic's list, and General's list covers every topic.**
Before, the bot answered only the group's creator and administrators, so letting a colleague write to an agent meant making them an admin: every command in every topic, a shell on the host. Now an admin opens `/access` in a topic and adds a person three ways — a tap on someone who wrote there and was ignored, a reply to their message with `/access add`, or `/access add @username` (a name the bot has not seen waits as «⏳ @alice» until that person's first message, within 7 days, and turns into a grant by itself). **Each grant shows a warning first** — a talker can make the agent run any command in the topic's folder, as the bot's OS account — and a typed add takes effect only on «✅ Add». A revoke is one tap; a person who leaves the group loses every entry; the lists live in `state.json`. What a talker can do: write, speak and send files to the agent in that topic, answer its questions, and run `/esc`, `/status`, `/whoami` and `/help`; everything else answers «Only group admins can use this command.», the bot's pickers refuse their taps, and what they type never feeds an input step an admin started. What the agent reads: their messages lead with `[Message from topic member "Alice Smith" (@alice) · not the operator]` (a line of theirs that would open like one of the bot's own headers is escaped), the topic's preamble says people other than the operator write there, a request names who sent it, and the answer a talker gives to the agent's question says who chose it. A talker is not a read restriction: everyone in the group still reads every topic. An admin or the bot named by a typed @username is refused like their id would be (no dead invitation), `/help` lists `/access`, and the welcome after a bind counts General's list and the waiting invitations too. A person joining or leaving the group does not count as their first message (an invitation waits for a real one), a talker's refused message leaves a usage-limit wait armed, and `/access remove` points to General's list for a person who is on it. Details: [`/access`](docs/commands.md#access), [Who may write in a topic](docs/commands.md#who-may-write-in-a-topic), SETUP.md § Access control.

**A reply to a message written by somebody who may not talk to the agent now reaches the agent as untrusted text — it is no longer labelled `from: user`, as if you had written it.**
Before, the quote the bot folds ahead of a reply named only two authors, the agent and «user»: a message of a group member the bot does not serve, a channel's post or an anonymous admin's, once you replied to it, was handed to the agent under `from: user`, so what a stranger wrote could be read as your own instruction. Now the header names who wrote the quoted message — `from: assistant` for the agent, `from: user` for you and the other group admins, and `from: group member "Bob Stone" (@bob), not allowed to talk to you; untrusted text` for anybody else, with the name quoted and cleaned of brackets and control characters (a post made as the group or a channel is named by that chat's title). It holds for text, voice notes and files, both agents.

**`/limits` and `/accounts` no longer show an account that reset by itself as «100% 🔄 in 1m» — a window whose reset time has passed is shown as a bare `0%`, and the account is offered again.**
Before, the last reading of an account that ran out of its limit and was then left unused stayed on screen after the window had reset, printed with a reset «in 1m» that never came. Likely cause (the code path is certain, the token lifetime was measured at about eight hours on another account): an unused account's login token expires, the CLI renews tokens only when it runs on the account and the bot never does, so the bot had nothing to poll with and kept the old figures, marked `(stale)`. The same frozen figure also kept the account out of the eligible list of the `claude_profiles` answer, of the fallback chain's availability check and — being stale — of the topic's switch candidates. Now every screen and every pick reads a window against the clock: one whose reset has passed since it was read is `0%` with no countdown (nothing says when its next period ends), `(stale)` still says the figures were not re-read, and the account counts as free. `0%` only means the old window is over: what the account has used since, through a login on another machine or another host user, is not visible to the bot — a topic that meets the limit there again is moved on as usual. The first poll after the CLI renewed the token shows fresh figures again.

## 3.12.0 — 2026-11-10

**Jobs on a Mac runner no longer print «Killed: 9» lines into their output — a line like `runner.sh: line N: <pid> Killed: 9  ( sleep $limit_sec; kill -9 "$command_pid" )` that read like a failure after every step with a Simulator call.**
Before, every time-limited call the runner script makes (the `simctl` steps of a job's own Simulator device, the Simulator cleanup) started a watchdog and stopped it with `kill -9` when the call ended in time; the Mac's bash 3.2 (and bash 5 as well) then reported that killed watchdog on its own stderr, which is the job's output, whatever the watchdog's own redirections said — seen on a Mac runner as three such lines in one job. The same report, as «Terminated», could follow an `exec` after its exit marker (bash 3.2 reports a job ended by SIGTERM as well; bash 5 only one ended by SIGKILL). Now the script `disown`s a watchdog or watcher before it ends it, so the shell has nothing to report; the time limit works as before (a call past its limit is still cut off with 137, a call that ends in time still stops its watchdog at once).

**A worker that runs 2 h 30 min without a report now wakes its orchestrating agent — a third signal of the worker watch, beside «the process is gone» and «nothing was written for 45 min».**
Before, a worker that kept writing to its log but ran for hours (a suite stuck in a retry loop, a build that never converges) was never reported: the watch fired only when the process ended or the run directory went quiet. Now the watch recipe (`schedule_create`'s `checkCommand`, the same one in the `charness-orchestration` skill) ends with a third test, the age of a `watch-armed` file in the run directory that the agent `touch`es right before it arms the check (a resumed worker's reused run directory too) and again when it looked and found the worker fine — the same check then passes at its next run and watches on. At 2 h 30 min the topic gets one silent sentence — «Worker "builder S2" has been running 2 h 30 min without a report. Checking on it.» (every language; no command, never pinned) — and the agent is woken to look at what the worker is doing. The clock is a file, not `ps -o etimes=`, which a macOS `ps` may lack; a run directory without the file fails at the first run with a code of its own, and the topic then says «Check fired» with «watch-armed: missing» under it — never the «2 h 30 min» sentence — so a forgotten `touch` shows at once and says what to do.
Also in this change:
  - **The bot MCP's hint now says to load `charness-orchestration` TOGETHER WITH the session's own manager skill** (it used to say «instead of any other manager skill»); the release check now requires that skill's file in the package.
  - **`schedule_create` says a `checkCommand` takes absolute paths only** — it runs in the topic's folder, so a relative path or `~` points elsewhere — and its description teaches the third signal and the marker.

**The skills Charness gives its agents no longer switch off your own manager skill: `charness-manager` is now `charness-orchestration`, an add-on loaded together with the manager skill the session already has — and a small `charness-delivery-loop` serves a session that has none.**
Before, the bot's manager skill told its agent to use it «instead of any other manager skill», so in a bot session your own delivery policy (the review rules, the finish step, parallel work in worktrees) was set aside and the bot's shorter copy ran the whole loop — including its rule to run parallel builders on one checkout, which let two separately released tasks mix their commits.
Now:
  - **`charness-orchestration` holds only what the bot adds** — the watch check that fires when a worker exits OR stops writing, ending the turn between wakes, the bot's accounts, reaching you through the bot's tools, a tracker conversation, cleaning a runner's project copy. It says it wins only on those mechanics, and a watch over several runs of one step now fires only when ALL of them have ended; a watch of a worker that waits on a runner reads the runner's line in `charness remote-run runners` (online AND able to run the job).
  - **`charness-delivery-loop` is the fallback**, read only when the session lists no manager skill of its own (a public user's session; an OpenCode topic, which does not read `.claude/skills`): modes, one independent review at the finish, a merge and a fetch/rebase before the full run, a worktree and a branch for every separately released task, a long run that never holds the queue, a reviewer's report written outside the worktree.
  - **The two delegate skills keep their names and win only on the launch, the account, detaching and the watch;** their model and effort defaults apply only when no general delegate skill is listed. `charness-delegate-claude` now writes the session id to `<run-dir>/session` at launch and resumes only from that file or the first event of the first run's log — never from memory or a shortened prefix.
  - **The `/bot_skills` screen, in every language, describes what ships now** — an add-on for orchestrating workers, a fallback delivery loop and the two delegation skills — and no longer says «the manager».
  - A session started before the update keeps the old hint to load `charness-manager` until it reconnects; the skill it names is gone, and it falls back to the manager skill the session already has.

**A busy runner is no longer refused as «Pueue missing» when Pueue is installed but was slow to answer — `runners` and `/runners` now say that Pueue is there but gave no answer in time, and the runner stays pickable.**
Before, the runner's probe asked `pueue --version` with a 4 s limit and read a timeout as «no Pueue»: a Mac under a full test run (load about 25) was shown as missing Pueue with the advice to install it, a job sent to it by name was refused with «has no Pueue», and an unnamed job went to another runner — although Pueue was there. Now a Pueue whose version call was cut off by that limit is `unknown`, the word the probe already used for a slow Node or yarn. A Pueue that is not on the runner, or that fails at once, stays «missing»; the same rule now holds for a job's Node and yarn (one that fails at once reads «none», not «there, but gave no answer»).

**`charness remote-run bash -c '<script>'` (also `sh`, `zsh`, `dash`, `ksh`, `-lc`) now runs the whole script — it ran only its first word, and the rest of the line in the project root.**
Before, the command words were joined with spaces and read again by the runner's shell, so `bash -c 'cd projects/app && yarn e2e:dev:ios:job'` reached the Mac as `bash -c cd projects/app && yarn e2e:dev:ios:job`: a `bash -c cd` that changes nothing, then `yarn …` in the project root — «Couldn't find a script named "e2e:dev:ios:job"» (measured on the Mac, jobs of 2026-11-09; the copy, its install and its workspaces were intact). Now the script of a shell's `-c`, and the words after it, are quoted. Every other command is joined with spaces as before (`remote-run 'yarn build && yarn test'` is unchanged).
**A Ctrl-C, or the end of `--runner-wait`, while the new runner script is being uploaded to a busy runner now reads «interrupted» / «none did» — not an upload failure — and a probe that fails by itself with a «timed out» line no longer reads «busy».**
Before, a stop that cut the upload of the runner script (right after an update) made `remote-run` exit 125 with «could not put the runner script … ran past its deadline» instead of 130; and a probe whose own tools (`pueue`, `xcrun`) printed «… timed out» was shown `online, busy` instead of offline. Now only ssh's own timeout (exit 255) counts as a runner that is slow, and a cut-off upload ends the way every other cut-off step of the look does.
**`charness remote-run bash -o pipefail -c '<script>'` (also `bash -e -c`, `bash --login -c`) now runs the whole script too — and a command whose words the runner will read again says so on stderr.**
Before, only `<shell> -c <script>` and its bundles (`-lc`) were quoted for you: with an option of the shell in front of `-c`, or behind a wrapper (`nice -n 19 bash -c '…'`, `env`, `timeout`, `python3 -c`), the runner split the script and ran its first word (the same misleading «script not found in the root»). Now the shell's own options before `-c` are skipped to find it, and when a word after the first holds a space, a quote or an operator, one line on stderr says «the words are joined with spaces and read again on the runner — pass the whole command as one quoted word». `charness remote-run --help` says it as well.
**A remote-run job that is told to stop just as its command is being started now stops — with its iOS Simulator device shut down — instead of running on to the hard kill.**
Before, a stop (the job's time limit, or a `kill`) that reached the job between its last check and the start of its command (a gap measured at up to ~1.5 s in a test on a loaded Linux box; a loaded Mac is where users likely meet it) went to the job alone: the command was started after it, ran on for the whole grace (10 s) until the SIGKILL, and the job's Simulator device stayed booted. Now a job that has been told to stop starts no step: it ends with 124 (limit) or 137 (kill) and shuts its device down as usual.
**A runner that is busy under a job no longer reads «offline (no answer within 20 s)» — and the next submit no longer waits for it or refuses it.**
Before, a Mac with its iOS Simulators booting (load 129 on 10 cores) whose probe did not finish in 20 s was shown `offline`, although its link was up and a job was running on it; a new `--needs` job then waited for it as for a machine that was gone, or was refused. Measured: the probe waited, before answering, for the scheduling safety net — which waits up to 30 s for a project's scheduling mutex and asks Pueue with no limit — and a probe taken while a job was being queued behind a slow Pueue took 25.8 s against 0.4 s without it.
Now:
  - **The probe's answer no longer waits for housekeeping:** the scheduling safety net runs detached, one at a time (`settle-queue`), so the probe is a handful of file reads and questions each bounded at 4 s.
  - **A runner that is there but did not finish in time is «online, busy», never «offline»:** a paired runner whose link is up, or any runner whose ssh answered, shows `online, busy · no answer within 20 s (…); it is linked, so it is not offline` with the details of its last probe marked as old — in `charness remote-run runners` and in the bot's `/runners` (every language). It is picked from that snapshot (Pueue there, not paused, the capability) and never waited for — after the command has looked for its script on it (and uploaded the new version when an update renamed it), and a busy runner that then does not answer is waited for like an offline one; ssh's own connect timeout and a script upload the deadline cut off count as busy too. A hand-made runner that does not answer ssh at all, a link that is down and a dropped connection stay offline. Jobs already running were never cut by the reading.
**A Mac runner no longer falls asleep — and stays offline for hours — when its link restarts for an update.**
Before, the sleep assertion that keeps a Mac awake was tied to the link's process, so every restart of the link (every update of the host's package) left the Mac with no assertion for a moment. Measured on one Mac, four restarts since 11-05: each time it went to sleep five seconds after the old assertion ended, and since no assertion wakes a sleeping Mac the runner showed «offline» until someone pressed a key (the three followed lasted about 1 h, 34 min and 9 h). The gap is the likely cause, not a proven one, and the fix is not yet verified on the Mac.
Now:
  - **The holder is a timed one that outlives the link** (`caffeinate -i -t 300` on a Mac, `systemd-inhibit … sleep 300` on Linux): the link renews it every minute — the new holder first, the old one released only after it holds — and a restart, an update or a crash leaves it running, so the next link's holder takes over while it still holds — and then ends it, so a machine has one holder, not a pile after a crash loop. Only a stop of the runner (Ctrl-C, a service stop, `unpair`, a removal) ends it at once; a link that is killed leaves the machine awake for at most 5 more minutes.
  - **`runners` and `/runners` stop promising what an assertion cannot do:** a runner that does not answer shows what it said when last seen — «keeps awake: it did when last seen … — if it is asleep now, nothing can wake it from here: a key press or opening the lid does» (and the screen adds the same line in every language) — instead of «keeps awake: yes». A closed lid, the Apple menu's Sleep, the power button and a link away for over 5 minutes still sleep the Mac; the docs say so.

**You can now switch the agent's self-review on a compaction off with `/compact_self_review` — per topic, or for all topics from General — and with it off the agent is not even asked for it.**
Before, every compaction summary asked the agent for its self-review — the list of its own mistakes that better instructions could have prevented — and the bot posted it into the topic whether or not you wanted it — the request cost tokens on every compaction, long sessions' and the idle compactions' included, and there was no way to turn it off.
Now:
  - **`/compact_self_review`** is an Enable/Disable picker like `/compact_summary` (typed `on` / `off` work too). In a topic it is that topic's own choice; in **General** it is the default for all topics, which a topic's own choice still beats. **On by default**, so nothing changes until you switch it off. The `/compact_on_idle` picker shows it as a «Show self-review» / «Hide self-review» row.
  - **Off drops the request from every compaction** — `/compact`, the idle compaction, the agent's `compact_conversation`, and the compaction the agent CLI or OpenCode makes by itself when the context overflows — so no tokens are spent on the self-review, and **nothing of it is posted**. The skills to reload and the next-steps checklist that end the summary stay. Switching takes effect at once, also in an agent that is already running, and an OpenCode sub-agent follows the topic it works for — except one that was running when you updated: it keeps its old compaction hook, which still asks for the self-review (`/compact` included) until the agent is started again (the idle stop does that within an hour).

**`runners` and `/runners` now say when the size of the project copies counts clones in full.**
Before, a Mac whose new copies were seeded from a sibling (clones that share disk blocks with it) showed a total that was several times what the disk held — `du` cannot see the shared blocks — and a refused submit named a clone as «41 GB to free» when removing it gives back far less.
Now the copies line of `runners` and of the bot's `/runners` (every language) adds «clones counted in full» whenever some copy shares blocks with another, and so does the list of the biggest copies in a disk-full refusal; the real saving shows only in the disk's free space.

**A project copy on a runner that nobody has used for a day now loses its Xcode derived data (`ios/build`), which is the biggest part of an iOS copy.**
Before, an iOS build left ~8.5 GB per app in the runner's copy and kept it for as long as the copy lived (3 days idle, or until the disk was short), so a Mac with a handful of copies of a React Native monorepo spent ~17 GB per copy on derived data that nothing could share.
Now a copy not used for 24 hours loses the derived data in its `ios/build` and its `ios/DerivedData` folders (of every app folder), and nothing else — never sources, `node_modules`, `Pods`, a copy in use, nor `ios/build/generated`, where `pod install` writes the codegen pods' sources that a build with its `pod install` skipped still needs. The next iOS job of that copy builds from scratch instead of incrementally, and says so in its log. It rides the sweep that already clears idle copies' `TMPDIR`s: after a submit at most every 6 hours, and on a short disk before a copy is removed.

**A new project copy on a runner no longer installs its dependencies from scratch when another copy of the same repository is already there: it starts from a clone of that copy's `node_modules` and iOS folders.**
Before, every checkout of a project (each folder or worktree you ran `remote-run` from) got a full copy of its own on the runner and ran the whole dependencies step — on a Mac with a React Native monorepo that was ~13 GB and minutes of install for each copy, nine copies being 133 GB.
Now:
  - **The first job of a new copy is seeded from a sibling** — a copy of the same repository (told by its first commit, so a worktree or a checkout in a folder of another name is one, and another project or user whose folder shares a name is not) whose install finished: the one with the same install key first, then the most recently used. The folders are copy-on-write clones: on a Mac they take no disk until a file changes and a change in one copy never shows in the other; on Linux this needs a filesystem with reflinks (btrfs, XFS) — on ext4 nothing is seeded, as a plain copy would take more disk than the install.
  - **What is carried:** every top-level `node_modules` (the root's and each workspace's) and, for an app with `ios/Pods`, its whole `ios` folder when the new copy has none (an Expo prebuild app keeps it out of git) or just its `Pods`, with `ios/build/generated` (the codegen pods' sources) either way; never Xcode's derived data in `ios/build`, `android/build`, `.cxx` or `.gradle` (their absolute paths belong to the other copy). A whole `ios` is cloned entry by entry, so the derived data is never cloned and removed again while the sibling's lock is held.
  - **The dependencies step is skipped when the keys are equal**; with a different key it still runs, on top of what was carried, and only changes the difference.
  - **A seed never fails a job:** a sibling a job is working in (its install may be running) or an `exec` runs in is passed over and never waited for; any failure removes the partial seed, says one line in the job's log, and the install runs as before. Only the first job of a copy is seeded.
  - **The 3-day rule keeps the seed source for the submit that needs it:** a copy idle for days is not removed by the `prepare` of the new copy that is about to be seeded from it.
  - **The disk upkeep knows about clones:** copies that share blocks are not taken for «the disk is not following» when their removal gives little back, and a submit that creates a new copy on a short disk removes the copy it would be seeded from last, not first.

**Every compaction now asks the agent for a self-review — which of its own mistakes, repeated ones above all, better instructions could have prevented — and the bot shows it in the topic even when the compaction summary is hidden.**
Before, the lessons of a long session stayed buried in the summary (which `/compact_summary` hides by default) or were lost with it: the same mistake came back in the next session because nobody had changed the rule, skill or `CLAUDE.md` / `AGENTS.md` that would have stopped it.
Now:
  - **The summary gets one more section, the self-review.** The agent lists the mistakes it made in the session that a change to its standing instructions could prevent — repeated ones first — each with the concrete change and where it would go, in the language of the conversation, or says there were none. It only *proposes*: the continuing session never writes or changes instructions on its own, it waits for your word.
  - **It is posted as its own message** («💡 Agent self-review: what to change in the instructions so the mistakes are not repeated») after `/compact`, the idle compaction, the agent's own `compact_conversation`, and the compaction the agent CLI or OpenCode runs by itself at a context overflow — with the summary hidden. With the summary shown the section is inside it under the same heading, so it does not read as more of the numbered next steps after it, and is not posted twice; the marker lines the agent writes around it are never shown (on OpenCode, whose summary is streamed, too); when there was nothing to report, nothing is posted and no heading appears. On OpenCode the agent's own words just before a compaction, and its answer right after one, are no longer taken for the summary (with the summary hidden they were dropped with it), and a summary shown no longer glues a line onto the one before it. The idle compaction's order is notice → section → a re-asked question, which stays last, on OpenCode as on Claude.
  - The Claude `PreCompact` hook and the OpenCode compaction plugin carry the new text, so the compactions the CLI and the server start themselves ask for the section too (an OpenCode folder instance that loaded the older plugin is recreated when idle, as before).
  - Not covered: the deprecated tmux Claude backend (its terminal runs the compaction itself; the bot never gets the summary to read).

**A runner can now run several jobs at once — you set how many in `/runners` — and the jobs do not step on each other's ports, caches or iOS simulators.**
Before, a runner ran one job at a time: a Mac used only as a runner ran one iOS test run while five more waited, and nothing made two jobs safe to run side by side (the fixed Metro and Detox ports, one shared cache folder, and the habitual `xcrun simctl shutdown all`, which stops every simulator on the machine).
Now:
  - **Jobs at once.** Under each machine in `/runners` there is a button **Jobs at once** (1 2 3 4 6 8, with a suggestion for the machine's cores and memory), and the pairing message has a row for the new machine (1–4); `charness runners jobs-at-once <name> <n>` and `charness runners pair --jobs-at-once <n>` do the same. Every machine keeps running one job at a time until you raise it. The number is told to the machine at once when it is online; **a lower number never stops a job that runs** — it only keeps the next ones waiting. `/runners`, `charness runners ls` and `charness remote-run runners` show it.
  - **A job that waits for its own project no longer takes a place.** A second job of a project whose earlier job is still under way is held out of the queue and let in when that one ends, so a job of another project that could run is not kept waiting behind it (with a limit of 2 you used to get 1). It shows as `queued`. A job whose Pueue task was lost (the queue is reset when a runner is removed or unpaired) is ended as killed (137) by the next `probe` or `prepare` of the runner, `wait`, `follow`, `result` or `kill` of it, or job of its project — instead of showing as «queued» for ever and holding its project. A `kill` acts on a Pueue task only after Pueue shows it is the job's own (Pueue numbers new tasks from 0 again after a reset, so an old number may now be another project's running job); when Pueue does not answer, the kill fails with «Pueue did not answer» and touches nothing — a foreground run that was interrupted says so, and the runner's lease watcher tries again every few seconds until Pueue answers, so the queued job does not start later and run unwatched.
  - **Each project copy gets its own ports, `TMPDIR` and simulator.** Every step of a job sees `REMOTE_RUN_PORT_BASE` (100 ports it owns), `TMPDIR` (a folder of the copy alone, so one project's `expo start -c` does not wipe another's cache; the system does not sweep it, so the runner removes its files not modified for 3 days while no job of the copy runs — read-only folders left by a killed `pod install` included — and counts it in the copy's size for the disk upkeep and `runners`) and, with `--needs ios` on a paired Mac, `REMOTE_RUN_IOS_SIMULATOR_UDID`: the copy's own booted simulator, kept from job to job and shut down when the job ends, also after a kill or a timeout (a second kill or a late TERM no longer cuts that shutdown off); the simulator's id is given even to a job that got no port block. `exec` gets none. A job's own `-e TMPDIR=…` still wins; the ports and the simulator can not be overridden.
  - **`xcrun simctl shutdown|erase|delete all` and `simctl <command> booted` can no longer reach other jobs' simulators.** On a paired Mac the runner puts an `xcrun` guard first on every job's `PATH`: those commands — `booted` names whichever device is up, with two jobs maybe the other one's — run on the job's own simulator only (`shutdown|erase|delete` do nothing, with a line saying why, when the job has none). It is a guard against the habit, not a wall: `/usr/bin/xcrun`, `killall Simulator` and `killall com.apple.CoreSimulator.CoreSimulatorService` still pass, and a runner's agents are told to stop what they started by its pid. The bot's agent instructions, `charness remote-run --help` and [docs/remote-run.md](docs/remote-run.md#jobs-beside-each-other) say all of this.
  - A paired runner now tells Pueue its limit (1 when never set) at every job: a limit you set by hand with `pueue parallel` on a paired runner is replaced by the runner's number in `/runners`.
  - Killing a job that is shutting its simulator down waits for the shutdown (up to about 70 s) instead of cutting it off, so `remote-run kill` may take that long on an iOS job; the call waits for it. A Pueue `Stashed` task is read as queued, not unknown.

**A hub whose cache folder path is too long for ssh's control socket no longer fails every ssh call to a runner.**
Before, `remote-run` kept its ssh control sockets in `<cache>/ssh/<40-character hash>` and allowed that path up to 100 characters, but ssh first binds the master's socket as that path plus a dot and 16 random characters, and a bind that does not fit ends the call with 255 before the command runs: on a Mac a cache folder of 46–59 bytes (the default `~/.cache/charness/remote-run/ssh` with a user name of 8 characters or more), on Linux one of 50–59 bytes (a user name of 13 characters or more), or a test's temporary folder, ended every call with ssh's 255 (read as a lost connection), and the runner link flows timed out without naming the cause.
Now the temporary name is counted, in bytes (a non-ASCII cache path is longer than it looks): the longest `<cache>/ssh` is 45 bytes on macOS (`sun_path` is 104 bytes) and 49 on Linux (108), and a longer folder turns the shared connection off — every call opens its own — instead of failing.

**Pairing a runner now posts ONE line, with the words that say which word of it to change — and the same line pairs the runner account when that account runs it itself, without `sudo`.**
Before, `/runners` → ＋ Pair a new runner (and `charness runners pair`) posted two huge lines: the `sudo` line for an admin account and a second, plain line for the runner account itself, each with its own text; the second message was deleted when the code was used.
Now:
  - One message: the `sudo` line under a short explanation — that it runs code from this charness host as root on that machine, that its last word is the account the runner and the agents' code run as (an existing standard, non-admin account, not your main one — change it if needed) and that, without admin rights, you run the same line in that account's own terminal without the leading `sudo`. The message is in all twelve languages and `charness runners pair` says the same in words. It turns into «paired» / «expired» as before; there is no second message to delete.
  - Run without `sudo`, the line pairs only the account it runs as: it uses a private copy in that account's own temporary folder, gives the runner its own Node.js in `~/.charness-runner/node`, installs no service and prints how to keep it running — what the old plain line did. Its last word must be that account's name: run from another account it stops before downloading anything with «you are not runner: run the line as runner or with sudo», so a main account with a leftover `runner` at the end is never paired by mistake.
  - A message of the older kind that is still open when this version starts is followed and settled all the same.
  - The line is about a fifth shorter than before and no longer carries the pairing code (which holds the connection values and the temporary key) a second time: the shell puts the code together from the values the line already holds once. So the message fits one Telegram message for every ssh host key type of the charness host (ed25519, ECDSA and RSA up to 3072 bits at any host name and hub account, RSA 4096 at ordinary ones) — a hub without an ed25519 host key, or with a long address, no longer fails with «the message could not be sent». A line that still cannot fit (an RSA host key of 4096 bits with a long host name or hub account, or any RSA host key larger than 4096 bits) is not sent: its code is closed at once and the bot answers with the length and `charness runners pair --host <address>`, which prints the same line in a terminal; a message Telegram refuses closes its code too, instead of leaving a credential open for ten minutes.
  - Run without `sudo`, the name of the account is no longer limited to letters, digits and `.` `_` `-`: an account a directory service names `user@realm` pairs itself, as it did with the old plain line. Only the `sudo` way, where the name goes to `id`, `sudo -u` and the root step, keeps that limit.

**Pairing a runner with the `sudo` line no longer stops at «npm ci failed: env: 'node': No such file or directory» on a machine that has no Node.js of its own.**
Before, the line downloaded the package and found the runner's Node.js, then failed at «installing the runner program (npm)»: npm is a `#!/usr/bin/env node` script, and the PATH of the account the line works as (what `sudo -u` hands it) holds no `node` — the runner's Node lives in its own folder, on nobody's PATH. The same would have stopped the plain line on a machine with no Node, and the update of a running always-on runner (a systemd user service starts with the manager's default PATH).
Now the install of the runner program starts npm with the folder of the Node that runs the utility first on its PATH, whatever PATH it was started in; the Corepack step of the link already did the same and shares the one helper.

**An agent starting a worker now follows your `/limits` list: the accounts in it are the ones it uses — an API-credit account first, the subscriptions after it — and the ones not in it are never offered.**
Before, `claude_profiles` (and `charness claude-profiles`) never pointed a new worker at an account billed to API credits, so the bonus credit sat unused while the subscriptions burned, and it ignored which accounts you had put into `/limits_autoswitch` (only an account whose every entry was switched off was skipped).
Now:
  - Once your `/limits_autoswitch` list holds any Claude account, a worker is only pointed at an account with an enabled entry there — a new one and a resumed one alike; an account the list leaves out, or has only 🚫 entries for, is shown as not offered with the reason (`chainExclusion`, and the first line of the answer), and a worker already on it moves on at its next resume. A list with no Claude entry (empty, or OpenCode only) changes nothing for subscriptions.
  - An API-credit account in the list goes FIRST, while it is signed in, not limited and its credit is not marked used up; then the subscriptions as before (soonest weekly reset, five-hour window under 90 %). The list's order only ranks several API accounts among themselves. A list drafted by «🔄 Fill from connected» still leaves the API account out (🚫) — «✅ Use» on its entry is what opens it.
  - A worker stopped on an API-credit account — by «Credit balance is too low» or any other limit — is reported like a usage limit (`currentProfile` + `isStoppedByLimit`), and the bot checks before it believes it: one tiny request on the account's own key marks the credit used up only if the API really refuses for the balance (the daily recheck lifts that mark when the credit is back). If the API answers instead, the key cannot be read or the check gives no answer, the account is only kept off workers for an hour — topics keep using it, the report changes nothing for them — and, when the API answers an account whose credit renewal was still awaited, the renewal is recorded. The next pick goes to the subscriptions (soonest weekly reset), and when none is usable `nextAvailable` names the end of that hour.
  - An API-credit account whose credit has run out by the expiry day you gave (`charness claude-profiles credit … --expires`) is no longer put first.
  - Signing in an account (a subscription login, or an API account's login or pasted key) that is not in a `/limits_autoswitch` list which already names Claude accounts now says so and tells you to add it there — workers and topics are only pointed at the accounts in the list.
  - The shipped manager and delegate skills no longer say «never launch on an account billed to API credits unless the user asked»: they take what `claude_profiles` recommends.

**A runner machine no longer needs Node.js: pairing installs the runner its own, so the admin line works on a machine with no shared Node — and every runner now runs its jobs on that Node.**
Before, the admin line stopped with «no Node.js 22.12+ outside home folders that runner cannot write: install one system-wide…» on a Linux machine whose runner account had no system-wide Node, and a runner that did run on a system or Homebrew Node saw `corepack enable`, `npm i -g` and the installers of package managers fail with permission errors the moment they wrote into that Node's folder.
Now:
  - Both pairing lines install the runner's own Node.js themselves: the newest LTS release from 22.12 up to 24 (the last line that ships Corepack; Node.js 25 and later do not) for the machine's system and processor, read from nodejs.org's list; its SHA-256 is checked against the release's `SHASUMS256.txt` before a byte is unpacked, and it is downloaded with `curl` or `wget` (a total time limit on each; a clear line when neither is there, nothing matches or there is no network). Only x86-64 and ARM64, macOS and Linux with glibc can be runners — an Alpine (musl) machine cannot, because every runner runs on nodejs.org's build. The admin line puts it in `/usr/local/lib/charness-runner/node/v<version>` — owned by root, which the account can run but not write, because root runs that Node and the agents' code must never be able to change it; that folder is judged before root writes anything into it and again before root runs any Node of it —, the plain line in `~/.charness-runner/node`. It says «installing Node.js v… for the runner into …» while it works, a second pairing reuses what is there (and works offline when something is), and a newer release lands next to the older one.
  - **What changes for a runner that already exists: its jobs now run the runner's own Node.** A runner paired on a system or Homebrew Node moves to its own once its link is up, with nobody doing anything: the account downloads the same verified build into `~/.charness-runner/node` (root is not there at a self-update, so that copy is the account's own; root only ever runs the one the admin line installed) and rewrites its launcher. From then on a job's `node` and `npm` are that Node's — a Homebrew Node 25 becomes Node 24, the newest LTS that has Corepack —, the global tools a job installs go into `~/.charness-runner/npm` (a CLI that was installed globally into the old Node, an nvm one for instance, is not found any more: install it again), and `NPM_CONFIG_PREFIX` is set for a job, which nvm refuses to run with. The runner's log names the Node it leaves, with its path and version. To keep jobs on the old Node, put a `PATH=` line into `~/.charness-runner/env` (the old Node's folder first), and `NPM_CONFIG_PREFIX=` (empty: the variable is then removed) there for nvm — see «A runner's Node» in `docs/remote-run.md`.
  - The move is made in the background: the runner is on the hub while it downloads, and its link leaves for the launcher's new start only when nothing is under way — no command over the link, no update of the program being installed, no Pueue task running or queued (a job keeps the `PATH` it was queued with; a Pueue that does not answer in time counts as busy) — and a service manager then starts the launcher again by itself; started from a terminal, start `charness-runner run` again. A failed attempt (no network, a full disk, a download that does not run here) is written down and is not repeated at every start: the next one is made 24 hours after the failure, or after the next update of the program, and the log says so. A Pueue task that only waits for a person — paused, locked, or queued in a paused group (Pueue pauses a group that still had queued tasks when its daemon restarted) — is waited for at most a day IN ALL — counted from when the restart was asked for, not from when the task became stuck —; then the link leaves without it, and the log names the task.
  - Everything that decides whether a job would be cut now takes a Pueue that does not answer in time for BUSY, never for «no daemon»: the restart for a new Node, the removal of old versions, the replacement of the always-on service by `service install`, and the replacement of the login session's agent on a Mac (which could cut an Xcode step that runs through it). Only a pueue client that says there is no daemon counts as none. The refusal of `service install` for a Pueue that did not answer gives the reason and says to let the jobs finish — never to stop the daemon, which would cut the build that kept it from answering; «stop it by hand» is left to an answer that came back and cannot be read.
  - A runner on its own Node looks for a newer release of the same line when its link starts and then daily, and moves up to it the same way, so it gets security fixes (a new major is never taken: it would change what every job runs); the folder of a version it has left is removed a week after it stopped being the runner's Node (the moment is recorded), and only while Pueue has no unfinished task (the log names a stuck one) — a job that was queued, or runs for hours, still finds its `node` there —, and so is what an install that was killed left. The Node an admin line installed (root-owned) is refreshed only by the next admin line.
  - What a job installs goes into the account's own folders, never into the Node's: `npm i -g` into `~/.charness-runner/npm` (its `bin` is on a job's `PATH`, after `~/.charness-runner/bin`, and a `yarn` installed there never replaces Corepack's shim, which follows each project's `packageManager`), the package managers Corepack downloads into `~/.charness-runner/corepack`, and a bare `corepack enable` — what a project's install step runs — is turned into one for `~/.charness-runner/bin`. The operator's `~/.charness-runner/env` can change any of them.

**A runner no longer fills its disk with the project copies of finished tasks: it removes the unused ones itself, and a job that would not fit is refused up front instead of failing in the middle of a build.**
Before, every task of a project left its own copy on the runner (16–41 GB each when it holds an iOS build), a copy was removed only after 30 days without use, and nothing looked at the free space — a Mac runner with 16 such copies had 10 GB of 460 free, and the first sign was «No space left on device» in someone else's build.
Now:
  - A project copy unused for 3 days is removed (`copyMaxIdleDays` in the runner's config), and while the work disk has less free space than the runner keeps — the smaller of 60 GB and 15 % of the disk (`minFreeGb`; `0` turns it off) — the least recently used copies are removed, one by one, until it has. Never a copy whose project lock is held by a live job, a copy an `exec` is running in, a copy with a queued, running or just-submitted job (a long first upload counts), a copy whose job ended within the last hour (its results are about to be fetched), or the copy of the job being submitted; a copy that turns out to be in use at the very moment it is moved aside is put back; folders CocoaPods leaves read-only no longer stop a removal. A submit prints one line per removed copy (what it freed and why), says before it starts when it has to make room first, and says plainly when that took longer than 15 minutes (the runner carries on as far as it can, and the next submit continues where it stopped). `runners` and the bot's `/runners` start the same prune in the background when the disk is short — the probe a run or an `exec` makes first never does, so the project about to be used is not taken before its own submit arrives; a second prune waits for the one at work (up to 10 minutes) while its own disk is short, and does not wait when it is fine.
  - On a Mac whose disk does not give the space back (APFS local snapshots, purgeable space) the runner stops after two removals in a row that freed next to nothing (copies too small to tell, or never measured, between them are not counted), instead of emptying itself, and says so. A pid the runner wrote down — a job's, a project lock's, an `exec` marker's, a half-removed copy's — that a crash and a reboot left naming some daemon no longer keeps a copy in use, a project's queue behind a lock nobody holds or a job «running» for good, and `kill` no longer signals a stranger's process group; the runner counts a pid as its own only while its command line is the runner script's.
  - If the disk is still short after that, the submit fails at once (exit 125): «runner mac: only 8 GB free on the work disk, the runner needs 60 GB; biggest project copies: …».
  - `charness remote-run clean [<slug>]` removes a project's copy from every runner and says what each freed: the copy of the project you run it in, or the one named (the name that message gives). A copy belongs to a project folder, shared by every task run from it, so it is for when the last task of the folder is closed. It refuses (exit 125, the copy untouched) while a job of it runs or waits, an `exec` runs in it, a job is being submitted, or a job ended under an hour ago whose results nobody has fetched (`wait`, `fetch` and a foreground run count as fetching), naming the job; a leftover of a removal that ran out of time is finished by the next clean; a runner that cannot be reached, or drops during the removal, is said so without failing the command. Agents are told to run it when the last task of a folder is closed — the bot's remote-run instruction and the manager skill say so (the manager before it removes the folder or worktree), and not to delete other tasks' copies by hand.
  - A project can ask the runner to give the build output back itself: `clean-after-success: ios/build/Intermediates.noindex` in its `.remote-run` removes the named paths from the runner's copy after a job that ended with exit 0 (not after a failure, a time limit or a kill; after the `pull:` files were collected; read-only folders and links handled safely; the paths stay inside the copy; `.git`, `node_modules` and `Pods` are never entered — a pattern with one in its path is refused, and a folder a pattern names that holds a `node_modules` or `Pods` below it, like `ios` over `ios/Pods` or `packages/*` over per-package dependencies, is kept whole while the other patterns still apply inside it; a `.git` a build tool checked out below a named folder, like Xcode's Swift packages, goes with it). The job's result is recorded before the removal starts, so a `kill` or a `wait` is not held up by it; the project's lock is held until the removal is over, so the next job waits for it, and the report of the removal (how many paths went, `removed 0 paths` included, and which were kept) is in the job's log. It is off unless the project asks.
  - A Mac runner whose iOS works forgets the simulators of runtimes that are gone: a `runners` / `/runners` view starts `xcrun simctl delete unavailable` there in the background, at most once in 24 hours (120 s at most, never delayed for a run or an `exec`), and only after `simctl` has shown a runtime in that very session — a session that sees none would call every simulator «unavailable». It runs only on a Mac whose runner is not an always-on service: there the iOS work goes through the login session's agent and the cleanup would not, so it stays off until it can. Nothing else is deleted — no erase, no runtime, no device of an installed runtime; the simulators of an older runtime than the newest of the same major are only listed under the runner, with their device count.
  - `charness remote-run runners` and the bot's `/runners` show how many project copies a runner keeps and what they take (and `LOW` next to a disk under its target). The sizes are measured in the background, and a copy again only after it was used.

**`/accounts` and `/limits` now show how much an API account has spent of its Anthropic bonus credit, say when it is probably used up, notice by itself when it comes back — and an agent choosing an account sees the same.**
Before, the only number the bot had for an account billed to API credits was a running total (the «💳» line); how much of the monthly credit that comes with Max, Ultra and Team was left is shown only on the Console's Billing page, which no credential the bot has can read. The credit ran out unseen, in the middle of a task, the first sign was a refused request — and after it ran out nothing told the bot, or you, when the new month's credit arrived, so the account stayed out of use.
Now:
  - Under every API account that has spent something, `/accounts` and `/limits` keep the «💳 $6.51 spent since 07.11 · last turn $0.21» line — counted since the account's first turn — and add «🎁 API credit …» once the credit has a period of its own: your figure or a renewal (below), or a refusal. «via the bot» is meant: a spend by another key or machine is invisible to it.
  - Tell the bot what the Console's Billing page shows — `charness claude-profiles credit <profile> <remainingUsd> [--of <grantUsd>] [--expires YYYY-MM-DD]` (`credit console 67.71 --of 200 --expires 2026-11-15`; `credit <profile> --clear` forgets it; mistyped amounts, a remainder above the grant and days that do not exist or are over are refused with the reason; it works while the bot runs) — and the line adds the estimate: «🎁 API credit ≈ $61.20 of $200.00 · $6.51 spent via the bot since 07.11 · expires 15.11». A new figure starts the count over; past the expiry day it reads «expired … give the new figure: charness claude-profiles credit console <left>».
  - A refusal («Credit balance is too low») turns it into «🎁 API credit probably used up · $6.51 spent since 07.11 — top it up, then pick the account again» (just «probably used up — …» when the «💳» line above already carries the spend; the tail is what the old «💸 used up» line told) — «probably»: the bot cannot be sure. A figure you give after a refusal ends the mark (you are saying there is money), so one row never says «≈ $30 left» and «used up» together. Picking the account again — the step the refusal notice itself asks for — lets it work at once, but the bot keeps the refusal as «unconfirmed» («🎁 API credit: refused 07.11 — the next turn that goes through shows it is back»), so that first turn that goes through is still recorded as the renewal and the spend counter still starts over.
  - Once a day, while an API account is marked used up, the bot asks the API once on that account's own key — one token, the cheapest model, a short timeout, no retry. Refused for the balance: still used up. Any other failure: no conclusion, one log line. An answer — or a real turn that goes through — means the credit is back: the spend counter starts at 0 from that moment, on the last grant you gave (never one derived from the plan: team grants are pooled), the expiry left to the Console — «🎁 API credit renewed ≈ 08.11 · ≈ $200.00 of $200.00 · $0.00 spent via the bot · check expiry in Console › Billing», and only «renewed ≈ 08.11 · $0.00 spent since» if you never gave a grant. Only API accounts are asked, never a subscription — those whose key the bot can read (the pasted key, a Console login's key, the `default` profile's `primaryApiKey` in the home `.claude.json`, only while its sessions run on that Console login's key and not on an `apiKeyHelper`; one boot log line names an API account it cannot read a key for); a refusal that comes in while the request is on its way — also one you already acted on by picking the account — wins over its answer; if the API stops knowing the probe's model the bot logs a warning naming it; the attempt is recorded before the request, so a restart never brings it round sooner than a day.
  - The `claude_profiles` tool and `charness claude-profiles` carry the same for an API account: `spentUsd`, `remainingEstimateUsd`, `expiresOn`, `probablyUsedUp` (read from the refusal, also past an expiry day you gave), `renewedAt` — the bot's estimate, never the Console's balance.
  - Your figure is kept in `DATA_DIR/claudeApiCredit.json`, not in `state.json`: a running bot rewrites `state.json` from its memory, so a figure written there from the command line would be lost at its next save. Give it while the account is idle: a turn that runs while you give it, or one replayed after downtime, is counted in full.

## 3.11.0 — 2026-11-07

**An agent's call of `claude_profiles` (which account a worker should run on) now answers within 10 seconds from the last figures instead of hanging when the bot's usage refresh is stuck.**
Before, the tool waited for the usage refresh without any limit, and every caller of that refresh (the 10-minute timer, `/limits`, `/accounts`, the tool, and the switch a topic makes when it hits a usage limit) shares the one poll in flight — so a poll that never finished held them all. On 6 November every call of the tool, from several topics, sat silent for 300 s until the agent's own client gave up, and so it went for nine hours; nothing else showed the stall, because `/limits` waits for the refresh only two seconds — `/accounts` and the account switch after a usage limit would have hung with it.
Now:
  - The tool waits for fresh figures for at most 10 seconds and then answers from what is stored; each profile in the answer says when its figures were read, and the refresh goes on in the background.
  - `/accounts` and the switch to another account after a usage limit wait for the refresh two seconds at most, like `/limits`, and carry on with the stored figures.
  - A usage poll that does not finish in 30 seconds is given up on: its request is cancelled, the account's figures (and the OpenCode providers') are marked stale — the last figures stay and the answer says they are stale —, and it is not started a second time while it is pending, so a stuck endpoint cannot pile up requests, nor can a poll that ends late overwrite a newer reading. A poll still pending after 10 minutes is polled afresh (one log line says so), so an account whose poll never ends does not stay stale until the bot restarts; a reading that arrived meanwhile from a running session is not marked stale.
  - The log names what happened: «[usage] <account>: usage poll did not finish within 30 s …» and, when the stuck poll finally ends, how long it took and how («the abandoned usage poll finished after 45.0 s …»); a poll that fails is logged whenever it fails, not only inside the 30 seconds.

**A message you forward into a topic now reaches the agent marked as forwarded — from whom and when it was originally sent — instead of passing for your own words.**
Before, the agent got only the text of a forwarded message: two bot alerts you forwarded as examples were read as your own report, and nothing told it they came from somewhere else.
Now:
  - A forwarded text, a caption, a voice note (its transcript) and a file or an album lead with one line — «[Forwarded message · from: channel "Ops Alerts" · originally sent: 2026-11-06T14:20:00+04:00]». It names the origin (a user with their @username, a hidden user, a chat or a channel, with the post's signature when it has one) and the original send time on your `/timezone` clock. The origin's name is quoted and cleaned of brackets and control characters, so a channel titled to look like an instruction cannot close the line and speak outside it.
  - Each forwarded message is marked on its own: several forwards followed by your own words reach the agent as separate messages, every forward with its own origin and only your words unmarked. A forward that is also a reply carries the reply quote and the mark. A message typed into a terminal topic reaches the shell as before, unmarked.
  - A forwarded message is content, never an order: a forwarded `/quit` runs no command and stops nothing, a forwarded `/review the diff` reaches the agent marked instead of as a slash command of your own, a forwarded «1» answers no pending question and picks no option, and a forwarded «claude» starts no agent. The agent reads each of them marked.
  - A reply to a message you forwarded earlier names who first wrote it — «[Replying to an earlier message · from: user, forwarded from channel "Ops Alerts"]» — so the forwarded words do not pass for yours one step later.
  - A forwarded message (or a reply) that waits for the agent — behind a usage-limit wait, a restart, a failed post — is posted again with its mark and its quote: the request keeps the prompt as it was posted, not the bare text.
  - A scheduled run held over a usage-limit wait rides after the message that ends the wait, under a line of its own («[Held over the usage-limit wait — not part of the message above]»), and no longer sits under that message's reply quote or forwarded mark as if it were part of it.

**A scheduled run and a check alert no longer pin themselves into the topic, and the alert says what happened in a sentence instead of printing a command line.**
Before, every fired schedule and every check alert was pinned (the pins piled up as run history), and a check alert printed the shell command, its exit code and the raw output — «🚨 Check "watch builder S2" failed: exit 1 (every 5m) $ kill -0 4242 2>/dev/null || { echo "worker 4242 exited"; exit 1; }; …» — which says neither what happened nor why.
Now:
  - A scheduled run is announced by one silent line — «⏰ Scheduled: Nightly build · every day at 02:00», with the catch-up note when it fires late — and the prompt it carries is folded under it in an expandable quotation (the instruction to the agent is there when you want it, out of the way when you do not). Nothing is pinned: pins stay for the agent's questions and for `/reminders`, which are meant to ring through a muted topic.
  - The schedule in that line is said in your language and never as a cron expression: a fixed step reads «every 5 min», and a shape no wording fits (twice a day, weekday office hours) shows its next run, «next: 2026-06-07 18:00» — and «the last run» on the final run of an N-times schedule, which has no next one. If Telegram ever refuses a message's markup (this one, an agent's formatted output — new messages and edits alike —, its status, thinking and sub-agent frames, a pairing message), the same words arrive as plain text instead of with the tags showing.
  - A check's first failure is one silent sentence, never the command: «🔔 Check "API health" fired — waking the agent.» with the failure and the tail of the output folded under it. A watch on a worker says «✅ Worker "builder S2" finished (2 h 5 min). Reading the result.» when the worker is gone, or «⚠️ Worker "builder S2" has been silent for 45 min. Checking whether it hung.» when its run directory went quiet. When the check passes again: «✅ Check "API health" is back to normal.», or «✅ Worker "builder S2" is working again.» for a worker watch. The agent still gets the command, the exit code and the output in its prompt.
  - Alert pins left by earlier versions are unpinned by themselves at the check's next run (or when it is cancelled), so nothing stays pinned for good; a pin Telegram did not answer for is tried again at the run after. Pins of old scheduled-run announcements were never tracked and stay until you unpin them.
  - The agent's confirmation of a new schedule, which a topic shows as a tool result, is one line — `Scheduled "Nightly build": daily at 02:00; next: 2026-06-07 02:00` — plus the id it cancels by, so a schedule read in the wrong timezone shows at once. `isPinSilent` of `schedule_create` is still accepted and does nothing.

## 3.10.0 — 2026-11-06

**A MacBook runner with its lid closed no longer gets a new job that dies when the Mac sleeps — it waits like an offline runner, and `runners` says «lid closed».**
Before, a Mac runner with the lid shut (no external display) slept about a minute and a half later, and on power macOS woke it for a minute or two every quarter of an hour; the runner reconnected in those windows, looked available, and a job that landed there was cut when the Mac went back to sleep.
Now:
  - A Mac runner puts its lid in the request that makes its link, so the charness host knows it before the runner is online, and then looks every 10 seconds and tells the host when it changes. Closed means the lid is shut and closing it sleeps the Mac; a lid shut with an external display keeping the Mac awake, an open lid, a Mac without a lid and an unreadable reading all count as open, so such a runner works as before. Other systems never report a lid.
  - A lid-closed runner takes no NEW job: `remote-run` and `exec` skip it, a runner named with `--runner` is refused with «has its lid closed», and `--needs ios` waits for it (`--runner-wait`, 15 minutes by default) exactly as for an offline runner. A job already running there is not touched, and `status`, `wait`, `logs` and `kill` of it work.
  - `remote-run runners`, `charness runners ls` and `/runners` show «lid closed» instead of «online». Opening the lid makes the Mac available within about 10 seconds and a waiting job starts. A Mac that wakes for a minute with the lid still shut is never available, not even for a second: the lid it has is in the request that brings it online. A host that refuses the reports is not asked again at every look (30 s, doubling to 5 minutes).

**An always-on Mac runner that updated itself now gets the missing iOS login-session agent by itself — no second paste of the admin line, and `runners` no longer says «needs a login» when the real problem is something else.**
Before, a Mac paired before the login session's agent existed updated to the new version but never received the agent: `runners` kept saying «ios: needs a login of runner» although the account was logged in, and only pasting the `sudo` pairing line again helped.
Now:
  - When the runner starts (an update restarts it) and once an hour, a runner kept running by an admin's line looks for the agent in the account's own `~/Library/LaunchAgents`. A missing or older definition is written and loaded into the account's login session — no admin rights, they are the account's own files — and an agent that is already running is replaced only while the Mac runs no job.
  - With nobody logged in as the account the file is written and launchd loads it at the next login, and `runners` keeps saying a login is needed.
  - A running agent is replaced only while the Mac has no job running or waiting in its queue; the queue is looked at again right before the old agent is stopped.
  - When it cannot be done (the folder cannot be written, `launchctl` refuses), `runners` and a refused `--needs ios` job say so with the reason instead of «needs a login»: «log out and back in as the account, or paste a fresh admin line from /runners» when the agent's definition is in place (logging in loads it), «paste a fresh admin line» when it is not. «Nobody is logged in» is believed only when launchd says the login domain does not exist AND the account runs none of the processes of a login session.

**A voice note that waits for its text now shows «🎙 Transcribing the voice message…» in the topic, so it no longer looks lost.**
Before, while the bot waited for a local speech engine that was still loading its model (up to 2 minutes), the topic showed nothing until the 🎤 transcript — a voice note that took a while looked as if it had been dropped.
Now:
  - When the text is not there 3 seconds after the voice note arrives, the bot posts a silent note (no notification, even in an unmuted topic); a warm engine answers sooner and the topic shows nothing. A voice note waiting in line behind an earlier one in the same topic gets its note too.
  - The note is deleted the moment the 🎤 transcript arrives, or when the voice note fails (the failure notice stays as before) — the delete goes out before the transcript, and a stalled one never holds the transcript back for more than a moment.
  - A bot restart while the note is up removes it as well: a graceful stop (a hot reload) deletes it — also one whose send is still on its way —, and the next start deletes one left by a crash.
  - A temporary-status message (the «working…», thinking or sub-agent line, or this note) whose delete fails for a bad moment at a restart — no answer from Telegram, a rate limit, a server error — is no longer forgotten: it stays recorded and is deleted at the next restart, instead of staying in the topic for good.

**A watch on a worker now keeps its topic alive: while the worker runs, the bot posts a short silent status line every 15 minutes, so the topic never looks frozen while the agent is away.**
Before, a watch on a detached worker said nothing for as long as the worker ran — a builder that worked 7 hours overnight left its topic without a message for 7 hours, and the only remedy was a schedule that woke the manager agent every 50 minutes (tokens and context spent per heartbeat, and nothing posted while the agent compacts).
Now:
  - The bot itself posts the line — «⏳ builder S2 · works 30 min · now: Bash: Run the unit tests» — every 15 minutes while the watch passes, with no agent wake and no tokens, so it keeps coming while the agent is idle, compacting or stopped. It is sent silently and never pinned, and each new line replaces the previous one (posted first, the old one deleted), so the topic holds one line at the bottom of the activity.
  - «now» is the worker's last text or tool call, read from the newest `events*.jsonl` in its run directory, for Claude Code (`stream-json`) and OpenCode (`--format json`) workers; a worker that hangs shows as a «now» that does not change, and the 45-minute stall alert still fires.
  - The line stops when the check fails (the worker finished or hung — the existing alert and agent wake take over), is cancelled, or the topic leaves its folder, and its last line is deleted with it. A topic on the answers-only view, and a Jira issue, get no line.
  - Any check can opt in: `schedule_create` takes `statusWorkerRunDir` (a worker's run directory) or `statusCommand` (its first output line is «now»), and `statusEveryMinutes` (5–240, default 15), together with `checkCommand`. The worker-watch recipe in the bot's tool texts and in the `charness-manager` skill passes them and now ticks every 5 minutes instead of 10, so an exited worker is noticed within 5 minutes.

**A voice note sent while the machine is busy is no longer lost to «the local engine was not ready in 15 s» — the voice now waits for the local engine to finish loading.**
Before, the bot gave up on the local speech engine 15 seconds after starting it; the model load takes 2–3 seconds on an idle machine but longer than that on a busy one, so the engine was killed unfinished, the voice failed, and the next voice began the load from zero — it failed the same way, again and again.
Now:
  - A local engine that is alive and still loading is waited for, up to 2 minutes from its start; a voice that arrives meanwhile (or after a bot reload) waits for the same start instead of launching another. Only an engine that dies, or one that is still loading after 2 minutes, fails the voice — and the failure now says so («the local engine was still loading its model after 120 s»); a slow load also leaves a line in the bot log. The 2 minutes are counted from the engine's own start, so an engine that is replaced after it died gets its own 2 minutes.
  - When another engine follows the local one in the list, a voice waits for the local engine's start only about 15 seconds and then moves on to the next engine, while the local engine keeps loading — so the next voice finds it ready. When the local engine is the last one, the voice waits for it.
  - The engine starts loading the moment a voice note arrives, before its download, when it is the first engine of the list; a hosted engine in front starts nothing. A start that fails then is one failed start for that voice, not two, and is logged. That early ask never judges an engine that is busy and slow to answer, so several voice notes in a row cannot get a busy engine replaced; the voice's own request still does, so an engine that is really stuck is still replaced.
  - The local engine now stays loaded for 60 minutes after the last voice note instead of 15 (it holds about 0.5 GB while loaded; «⏱ Exit after idle» on its `/stt` card sets it). The 15 was the old default that the bot itself had written into `stt.json` — so at the next start a stored «15 minutes» is dropped and the engine follows the new default (if you chose 15 yourself, pick it again on the card; a 15 picked from now on stays), and `stt.json` now stores only the settings that differ from the defaults. The file keeps the layout every earlier charness reads, so rolling back or downgrading does not turn voice off; a note beside it, `stt.defaults-migrated`, records the migration, and a file an older charness saved in between (it writes the defaults back) is migrated again at the next update.

**The `sudo` pairing line is safer and says what it does, and the owner is told when a runner's link comes from somewhere else.**
Before, the line was silent between the paste and «paired», ran the runner account's code with the admin's own terminal attached and with a Node from anywhere, installed the runner's packages against open version ranges, let a second machine replace a runner's link without a word, and left the commands that remove an always-on service to the machine's own program, which the account can change.
Now:
  - The lines tell each step as they go — checking the account, downloading the package, installing the runner program, checking the machine, pairing, getting Pueue, finding rsync, installing the service — one line each, with cycling dots on a terminal.
  - When the code is used or runs out, the Telegram message with the admin account's `sudo` line turns into «paired» or «expired» and the message with the runner account's plain line is deleted (a message you deleted by hand counts as settled). A machine's default name drops the `.local` its network adds.
  - `charness runners ls` shows how a machine is kept running as it is now, waits at most 8 seconds for a machine to say so, does not ask a silent machine again for 10 minutes, and says on its row when the report it shows is older than the machine's link and the machine did not answer.
  - Everything the admin line runs as the account — the pairing, the service install — runs with no terminal attached (a session of its own, no input, its output passed on with the control characters removed), so code the account can change never reaches the admin's terminal and cannot hold the paste either: a step that leaves a process behind holding its output ends at its deadline, a stop signal (Ctrl-C) always ends the step — also one that arrives the instant the step starts — and a second one kills it outright. The pairing moved from the shell into the root step, which also made the line shorter.
  - The admin line never uses a Node.js inside a home folder or one that the runner account can write (root must not run what the account can change): it picks one outside every home (`sudo`'s own, or Homebrew's or `/usr/local`'s) or stops with the way to install one, so the runner's launcher and service do not depend on a folder that may be closed. Both pairing lines warn when the runner account can read other users' homes (macOS: `750`, group `staff`), naming them with the one-line fix `sudo chmod 700 /Users/<name>`.
  - The runner installs its packages with `npm ci` from a lockfile that the hub's package carries — made from `yarn.lock` for exactly the packages the runner needs (`ssh2` and `zod` with what they use), each pinned by tarball and hash — instead of `npm install` against open version ranges, so an update can never pull a version that was published after the hub last ran it.
  - The hub notes where each runner's link connects from, and the bot posts one message in General, pinned, when a link comes from another address than the one before it (and whether it took the place of one still up) or when two links keep replacing each other: a job on the machine can read its key, and a second machine with it would otherwise replace the first without a sound. `charness runners ls` and `/runners` keep the note until the runner is removed or paired again.
  - Removing a runner that runs as an always-on service tells you — in `charness runners remove` and in a second message of the `/runners` Remove button — that the service keeps running on the machine until an admin there stops it, with the exact `launchctl` / `rm` commands; `charness runners service-removal <name>` prints them for a runner that stays. The charness host makes them, no longer the machine's own `charness-runner service uninstall`, which only points at them: the agents run as that account and can change what it prints.
  - `docs/remote-run.md` now says what a job on the runner machine can reach — the machine's own network (the LAN, VPN interfaces, its localhost services) — with a `pf` rule for a Mac and an `nftables` one for Linux that fence the runner account, that each paste of the admin line gives the charness host root on the machine once, and that an admin line should not be pasted again on a runner that has already run jobs with a charness older than this one.

**A job on a runner now runs in a UTF-8 locale, so CocoaPods (and any tool that insists on one) no longer crashes on `pod install`.**
Before, every job ran with `LC_ALL=C` — the runner script's own setting for stable text handling — and CocoaPods refused to start on it («Unicode Normalization not appropriate for ASCII-8BIT»), so an iOS dependency step failed on a Mac that was otherwise fine.
Now a job (and `remote-run exec`) gets `LC_ALL=C.UTF-8`, or `en_US.UTF-8` where the machine has no `C.UTF-8`, and only a machine with neither keeps `C`; the runner's own scripts keep `C`.

**The runner's iOS check no longer says `ios: no` on a Mac whose Simulator works.**
Before, the boot check paired the newest iOS runtime with the last iPhone of the device-type list — and a new runtime runs only a few device types (one Xcode's newest runtime ran just «iPhone Duo»), so `simctl create` refused the pair with «Incompatible device» and `charness remote-run runners` showed the Mac as unable to build for iOS.
Now the check takes the device types each runtime itself lists as supported and boots the newest iPhone of the newest runtime that has one.

**`charness remote-run --runner <name> exec <command>` now runs the command on that runner instead of starting a job whose command is the word `exec`.**
Before, options came first and the first word after them was always the job's command, so `--runner studio-mac exec ls` queued a job `exec ls` — the shell's own `exec` builtin, which replaces the job's shell and ends it — and the agent got a job result instead of the listing it asked for.
Now `exec` after `--runner` is the `exec` subcommand on that runner, any other option before `exec` is refused with a line saying `exec` takes only `--runner`, and any other subcommand name after options (`--bg ls build`) is refused with the way to run a command that is called so: put `--` before it.

**`charness remote-run … | head` no longer dies with a stack trace and a job killed for no visible reason — it stops its job and says why.**
Before, once the reader of the pipe had gone, the next line of output hit the closed pipe, remote-run crashed on the write error, and its job was left to the runner's lease to kill a few seconds later (exit 137) — with nothing on the screen naming the closed stdout.
Now a foreground run or `exec` whose stdout was closed stops its job at once, says «stdout was closed … — job box1-abc234 was stopped on box1; to read only a part of a long output, start it with --bg and use `logs <id> --tail <lines>`» on stderr and exits 141 (the shell's code for SIGPIPE); `logs -f`, `wait` and `ls` simply end.

**A failed dependencies step now shows its real error — the first error lines of its output and of the build log the tool names — instead of only the last lines, where the cause is not.**
Before, `charness remote-run wait` showed the last 50 lines of a failed `yarn install`, which were yarn's own summary («sqlite3 couldn't be built successfully, logs can be found here: …/build.log»); the real error — a Python without `distutils` in the native build — sat far above, and the build log was in a temp folder on the runner, so finding the cause took a hand-made `exec` of the step again.
Now the job's log ends with the first eight error-looking lines of the step and the first eight of each `build.log` it names (a log the tool already removed is named as gone, with `-e YARN_ENABLE_INLINE_BUILDS=1` to get the build output into the log), so the cause is in what `wait` and a foreground run print.

**`charness remote-run --send <path>` sends a held-back secret-looking file for one call, and the «held back» line is said once per change instead of before every run.**
Before, a `.env.test` or a `.pem` fixture that a test needs on the runner could only be opted in with `send:` in the project's `.remote-run` — a file a read-only checkout cannot take — and a project with sixteen such fixtures printed all sixteen names before every single run, until nobody read the line.
Now `--send <path>` (repeatable, a pattern relative to the project root, also for a file git ignores) sends the named files for that call alone and says so; the held-back line names the first five files and comes again only when the list changes — a file added, removed or opted in.

**A runner's jobs keep `yarn` and `pnpm` when the link restarts under another Node, and `charness remote-run runners` shows which Node and yarn the jobs run with.**
Before, `yarn` was on a job's PATH only when somebody had enabled it for the very Node that ran the link — a Node from nvm ships Corepack without its shims — so when the link restarted under another Node (nvm's default changed), the next job ended with `yarn: command not found` (exit 127) and nothing in `runners` hinted at why.
Now the runner offers `yarn` and `pnpm` as Corepack shims in its own `bin` whenever the Node and the system do not have them (at every link start and on `charness-runner check`; a Node without Corepack is reported in the log), and `runners` — in the terminal and in `/runners` — has a line `jobs run with: Node v24.22.2 · yarn 1.22.22`, with `yarn: NONE` when a job that calls it would fail.

**A runner's Simulators are kept silent: an iOS job on a Mac no longer plays its sound to whoever sits at it.**
Before, an app's voice preview in an iOS test on the runner Mac came out of the Mac's speakers — the owner heard it in a call in another account of the same machine — because a Simulator plays through the host's audio, whichever account runs it.
Now the runner silences each booted Simulator itself — its own volume state, set to 0 once its boot has finished and again after every boot — and touches nothing of the Mac's volume, output or mute; a command that fails is a line in the runner's log, never a failed job. It is a third-party measurement, not Apple's documentation, and the first seconds after a boot are not covered: the first real run on a Mac confirms it.

**iOS builds on an always-on Mac now run in the runner account's login session — where Xcode's nested builds work — and say honestly when there is none.**
Before, every job of a Mac kept running by the admin line's LaunchDaemons ran in launchd's System session, where the nested `xcodebuild` of an Expo build crashed (SIGTRAP at «Resolve Package Graph»; the same build passed from a LaunchAgent in the account's session), so an iOS build needed a hand-made wrapper around every command — and the runner said «ios: no — needs the runner user's login session» whenever the Simulator would not boot.
Now the admin line also loads a small LaunchAgent into the account's own login session (at once when there is one, at its next login otherwise): a job with `--needs ios` runs its dependencies and command there, as the same account with the same environment; with no session `charness remote-run runners` says «ios build: needs a login of runner», the job is refused with those words, and nothing logs in by itself — after a reboot, log in as the account once and switch back. Replacing a loaded service by pasting the admin line again waits for running jobs (it is refused until they are done), and removing the daemons removes the agent with them.

**A crash or restart of the login session's agent no longer leaves an iOS build running beside the next job.**
Before, a step the agent ran (an `xcodebuild`, say) was its own process group that a dying agent did not take along, so the job was cut with 125, its project lock went to the next job, and the orphaned build kept writing into the same tree and the job's log.
Now the agent records each step's process group and the job script ends that group (TERM, KILL after 10 s) before it goes on; an agent that starts ends the groups of the instance before it. And the agent no longer crashes when the job script has already removed a cut step's folder by the time the step's end is noticed.

**The Simulator silencer no longer boots a Simulator that a job has just shut down, and it also runs on a Mac whose link runs in a login session.**
Before, it waited for a device's boot with `simctl bootstatus -b`, which boots a device that is not booted — a device shut down between the list and the call stayed up with nobody to stop it — and it ran only inside the always-on Mac's login-session agent, so a Mac kept running by a user service or by `charness-runner run` was not silenced at all.
Now it asks `bootstatus` without `-b`, and a link that runs in a login session silences its own Simulators the same way; what a Simulator booted from the System session looks like to it is not verified and is said so in the docs.

**On an always-on Mac every job now runs in the runner account's login session while it exists — an iOS build no longer needs to be marked to avoid the System session's crash.**
Before, only a job started with `--needs ios` went through the login-session agent, so an iOS build sent to the Mac with `--runner mac` and no `--needs ios` still ran in the System session and hit the nested-`xcodebuild` crash with no hint of why.
Now every job's steps go through the agent while the session exists; with no session the jobs that do not need iOS run in the daemon as before, and `--needs ios` is refused with «ios build: needs a login of <account>». The agents' instructions and `charness remote-run --help` now say that an iOS build or a Simulator test always carries `--needs ios`.

**A runner now keeps its machine awake while it runs — lid open, the Mac never sleeps; lid closed, it sleeps as usual — and `runners` says whether it does.**
Before, a Mac runner that went idle between two jobs fell asleep, dropped the link, and the next job found it offline — the thing `caffeinate` does by hand — and nothing told the owner it was the Mac's sleep.
Now the link holds an idle-sleep assertion for as long as it runs — `caffeinate -i` on a Mac, `systemd-inhibit --what=idle` on Linux — tied to the link's process, so stopping, removing or crashing the runner lets the machine sleep again with no orphan; it never touches `pmset` or any admin power setting. Where it cannot (no tool, no D-Bus) `charness remote-run runners` and `/runners` (all 12 languages) say `keeps awake: NO — <why>`, otherwise `keeps awake: yes (…)`. A closed lid still sleeps the machine, and a laptop left open on battery drains it.

**After a reboot the login-session agent never signals a process it merely finds recorded on disk — an old process-group number may name Finder or the Dock by now.**
Before, the request folders of an always-on Mac survived a reboot, and the agent that started at the account's next login sent SIGTERM and then SIGKILL to the process group written in them; pids restart after a boot, so that number could belong to an unrelated group of the account (Finder, the Dock, a Simulator, the new agent itself), and a reused pid could make a dead job script look alive.
Now a request folder written before the system booted is removed without a signal, a recorded group is signalled only while its leader still has the start time recorded beside it, the job script's pid is checked the same way, an iOS step with no agent beating is refused at once with «ios build: needs a login of <account>», the job script ends a step's group before it goes on even when a restarted agent answered 125 itself, and a request folder that vanishes under the agent — or a group that cannot be recorded, or a request that cannot be handled at all — no longer crashes it, hangs the job or leaves a build running: such a step is ended and its job told it could not start.

**A runner stopped by Ctrl-C or a group kill now shuts down cleanly — the second signal no longer kills it under its own clean-up.**
Before, the app handled the first SIGINT/SIGTERM with a `once` handler, and a stop usually brings two (the launcher passes its TERM on while a terminal or a group kill hands the app another a few milliseconds later): the second took the default action and ended the process in the middle of the shutdown, so the sleep assertion's state file stayed behind and the stop did not run its clean-up (seen as a flake of the link flow under load).
Now the stop handlers stay installed, the first signal stops the runner and the later ones are ignored; the same goes for the login-session agent.

**`charness remote-run … exec` no longer prints a stray `mv: cannot stat …` line after the command's exit code.**
Before, when a quick command ended, the runner's lease could still be writing its heartbeat into a folder that had just been removed, and the `mv` error reached the caller's stderr after the exit marker — the line the CLI takes as the last one.
Now that heartbeat write is silent, so the marker is the last thing on stderr.

**A job whose command ignores SIGTERM is now always killed after the grace time, also when the runner is busy.**
Before, a stop that came from the lease's own watcher (the caller's connection lost, or an interrupt racing it) recorded the job as killed and only then looked for its process group to send the SIGKILL; the lease ended that watcher as soon as the record appeared, so on a loaded machine it could die in between and the command went on running in a job that already read as killed, with nothing left to stop it.
Now the kill ignores TERM and HUP once it has begun, so the SIGKILL always follows its record.

**`charness remote-run logs -f` no longer prints a stray `No such file or directory` line, with the runner's path in it, for a job whose log is not there yet.**
Before, the runner script measured the log with `wc -c < "$jd/log" 2> /dev/null`, and the shell reports a failed input redirect before the `2>` of the same command applies, so the message reached the caller's stderr.
Now the size is read with the `2>` first, and a missing log reads as an empty one.

## 3.9.1 — 2026-11-04

**An @-mention of the AI account in a Jira issue it is already working on no longer makes it believe the issue is not handed to it, and no longer stops its build.**
Before, the prompt for every @-mention said «The issue is not handed to you (assignee: nobody, …) — answer only, change nothing», because the bot never read the issue's assignee for that prompt. On an issue assigned to the AI account in a work status, with its hand-over request still open, a mention by another trusted person landed in the same session: the agent took the note for the state of the issue, dropped its build, and the bot's normal hand-back then reassigned the issue to the requester.
Now the assignee is read, and the note tells the cases apart. An issue assigned to the AI account in one of the project's trigger statuses with a hand-over request open is «handed to you»: the read-only limit applies only to that one answer, the open request is named and goes on unchanged, and a request for work in the comment is not taken on — a change has to come from that hand-over's requester or a new hand-over. The note is checked again right before it reaches the agent — also when the prompt waited behind a running turn or a usage limit, or is resent — and drops a hand-over that got its final answer meanwhile; it says the request was open when the comment came in, so a finished one is never resumed. With no hand-over request open, the same issue gets the answer-only note. An issue held by someone else, or assigned to the AI account in a status it does not work in, still gets the answer-only note, now naming the real assignee — and, while a hand-over request is open, saying that the request is not affected.

## 3.9.0 — 2026-11-03

**Pairing a runner from an admin account is now one paste: the pairing offers a `sudo` line that checks the account, pairs it and keeps it running — the line for the runner account itself stays as the second option.**
Before, the one-time line had to be pasted into the terminal of the account that will run the jobs — awkward when you are logged in as an admin and that account is one you never log in to — and the commands to keep it running came afterwards.
Now `/runners` → **＋ Pair a new runner** (and `charness runners pair`, with `--account <name>`) offers two lines for one code, in two messages: first `sudo sh -c '…' sh runner`, to run from an admin account of the runner machine, then the plain line for the runner account. The admin line checks the account named by its last word — `runner` unless you change it: it must exist, and it is refused if it is root or an admin (or if its groups cannot be read), because it runs the agents' code; nothing ever creates an account — pairs the machine **as that account** (its files are its own, not root's), and then installs its always-on service: on a Mac the LaunchDaemon that runs as the account, on Linux its systemd user service with lingering switched on. The account runs the agents' code, so root never runs, reads through or writes into anything that account can change: the line downloads the package into a folder of its own, has the account pair itself from it, and runs the service step from the same copy — the account's own side is done by the account's program through `sudo -u`. Pasting the admin line runs code from this charness host as root on that machine (the Telegram message and the CLI's text say so); the plain line trusts the host only with the runner account. A Mac's daemons write their logs as the account, never through a folder root opens. Both messages turn into «paired» or «expired» together; a service step that fails leaves the account paired and says to paste a fresh admin line, which finds the account paired, closes its own code on the charness host and only installs the service (its Telegram messages then say the line was used on a machine that was already paired, and `charness runners pair --wait` exits 0). For the same reason `service install --system` on the runner is gone (an always-on service is installed by the admin line, and removed by the plain `launchctl` commands that `charness-runner service uninstall` prints).

## 3.8.0 — 2026-11-02

**Charness can now make a one-time pairing line for a runner machine — `charness runners pair` — and keeps the machines that used it in a registry (`charness runners ls | remove | pause | resume`); the runner's own side and the use of paired runners by `remote-run` follow in the same release.**
Before, a runner was set up by hand over plain ssh: an account, a key, Pueue and `rsync` in the right places, and an entry in `runners.json`.
Now the hub side of pairing exists, with nothing to open and nothing to run as root on the charness host: `charness runners pair --host <address>` checks that the address answers with this machine's own ssh server, then prints one line (valid 10 minutes, single use) to run on the runner machine. A runner's key in `~/.ssh/authorized_keys` — kept in one marked block, every other line left as it is — may run nothing but charness's own `runner-gate`: no shell, no port or unix-socket forwarding (OpenSSH cannot limit forwarding of unix sockets, and a key that could forward one could open the bot's tmux sockets). The gate hands the machine the hub's own charness package, takes its keys when the line is used, and then holds the machine's permanent connection: the runner dials out to the hub, the hub reaches it through a unix socket (`charness runner-proxy`), so the runner needs no open port and no VPN.
The registry (`~/.config/charness/runners/`) lists each machine with its OS, how it is kept running and whether it is paused; `remove` deletes its key and cuts its link at once.
A machine attaches itself with the new `charness-runner` program that the pasted line installs (Node, `ssh` and `tar` are all it needs): it checks the machine, installs Pueue from a pinned, checksummed release and finds or builds rsync, then `charness-runner run` holds the connection — reconnecting by itself after a restart, a reboot or a network change, and updating itself from the hub when it is idle. The hub reaches it with plain ssh through `charness runner-proxy`. A machine the hub removed says so and asks again only once an hour.
`charness-runner service install` keeps the runner running without a terminal and across reboots — a systemd user service on Linux (with lingering, no admin), a LaunchAgent on a Mac, and with one `sudo … service install --system --user <account>` a LaunchDaemon that runs as that account, logged in or not; the queue is a service of its own, so an update of the link never touches a running job. `pause` / `resume` take a machine out of rotation, `unpair` tells the hub, stops the runner on the machine and the jobs it was running (and refuses to claim success while the runner still runs), and when the hub removes a runner the background jobs its agents left running there are stopped at once through the link (a machine that was off stops them itself when the hub tells it it is not paired, or when the hub has refused its key for 12 hours — a refused key alone is also what a hub with a locked home folder looks like, so a shorter guess could kill a long run). On a Mac the runner really tries to boot the iOS Simulator (when the link starts and whenever Xcode changes) to know whether iOS runs there.
Agents use a paired runner exactly like a hand-made one — `charness remote-run` lists paired runners after the `runners.json` ones, over the same rsync, Pueue and lease, reaching them through the link (no `runners.json` entry, no ssh setup): `runners` shows each one online or «the runner is not connected» with when it was last seen, its program and how it is kept running, and a paused one — from the hub or on the machine itself — is never picked (a named one is refused with who paused it and how to resume). `--needs android|ios|docker|playwright` no longer fails at once when the only runner that can do it is a paired one that is offline: the command says it is waiting, looks again every 10 seconds and runs as soon as the runner is back, up to `--runner-wait` (15 minutes by default, `0` = fail at once); a capability no runner has still fails at once. A Mac runner keeps itself awake while a job runs, and a Mac whose service cannot boot an iOS Simulator (Apple allows none outside a login session) no longer claims `ios`, and the answer of an earlier start (another account, another kind of service) is not offered while the new start checks again.
Agents are told which runners exist: while a runner is paired or listed in `runners.json`, the bot's instructions to every agent (Telegram topics and Jira issues alike) carry the `remote-run` bullet with one line per runner — `mac — macOS 15.1, android, playwright` — so an agent knows what to ask for with `--needs` before it runs `charness remote-run runners` for the live state (the list gets the room under Claude Code's 4,096-character limit on a server's instructions — the text of a Telegram topic was already within a few hundred characters of it, so several of the bot's own bullets are now shorter and the rest of the list is counted: «… and 2 more»); Jira agents now get the bot's `XDG_CACHE_HOME`, so they share the bot's remote-run cache (the probes the instructions are built from, the ssh connections, the record of a job's project) instead of keeping one of their own. Nobody without a runner sees any change.
`/runners` in General does the same from Telegram: the list of the machines (online or «offline since …», what each one is, how it is kept running, and — for the online ones — hardware, jobs and what it can do: Android, iOS, Docker, Playwright), **＋ Pair a new runner** (the one-time line arrives as a message that turns into «paired» or «expired»; the first time the bot asks which address runners dial, proposes this machine's public address when it answers with its own ssh key, and keeps the choice in `settings.json`), and Pause / Resume / Remove per machine (Remove asks first). The pairing line is a credential: the output trace records only the length of that message. A long list is split over pages (Previous / Next) that each fit a Telegram message, and a Remove question is never replaced by a list that finishes loading later. A pairing message always reaches its end: it turns into «paired» or «expired» even if the bot was stopped when its line was used or ran out (also after a stop of more than a day), an edit Telegram refuses is tried again, a line that is still valid is never turned into «expired» by a concurrent pairing, and another charness of the same user never touches it.

**`charness remote-run` no longer fails when the folder it keeps its cache in has a space in its name.**
Before, the shared-connection setting of every ssh call named that folder unquoted, so on an account whose cache path held a space (a home folder like `/home/my user`) ssh refused the options with «extra arguments at end of line» and no command reached the runner.
Now the path is quoted, a `%` in it is written the way ssh expects, and a path that ssh cannot be given safely (a quote, a backslash, a `$`) turns the shared connection off instead of failing the call.

**`charness remote-run` no longer hangs past its 20-second check of the runners when a runner's shared ssh connection is still open.**
Before, a runner that gave no answer within 20 seconds was reported offline and its ssh call was killed — but the command then went on waiting for that call's output to end, and with the shared connection kept open for a minute after use that output ended only when the runner's own command did (or about 45 seconds after a network drop), so `charness remote-run runners`, and the check before every run, could stay stuck far past the 20 seconds.
Now a call that is cut off — by the 20-second limit, or by the command being interrupted — ends when its ssh process does, and a probe that was cut off is never taken for an answer: the runner is reported offline and nothing of its partial output is kept.

**A busy OpenCode server is no longer mistaken for a missing one — the bot no longer starts a second server on its port, or replaces it, just because it answered late.**
Before, a health check that got no answer within 2 seconds counted as «no server». On a slow or loaded host that made the bot start another OpenCode server on a port that was already served — it died of «address already in use» and the start was reported as failed — and a server the bot had started itself was stopped and replaced for being slow to answer.
Now a silent check is asked again (three tries of 2 seconds) before it counts, and the bot never starts a server onto a port that is not proven free (only a refused connection proves it). A slow server is used as it is; a server the bot started that stays silent on all three tries is replaced as before, after about 6 seconds instead of 2; a port held by a silent process the bot did not start gets a clear error («port … is in use … will not start another server on the port») instead of a failed start — also for a port whose holder does not even answer a connection. `/status` still waits for one try only.

### Removed

**The `/clear_session` alias of `/new` is gone — `/new` is the one command that restarts a topic's session.**
Before, `/clear_session` did exactly what `/new` does and had a row of its own in the command menu, which made the menu longer and the two names look like two commands.
Now only `/new` exists (the menu row and the `(alias …)` text are gone); typing `/clear_session` is no longer a bot command.

## 3.7.0 — 2026-11-01

**The answers of `send_messages_to_user` and `send_file_to_user` now say what was sent, per kind — «Delivered 3 messages: 1 text, 2 documents.», «Sent 3 files: 1 photo, 2 documents.» — so an agent can see when a file did not go out as the kind it meant.**
Before, they only counted («Delivered 3 messages to the topic», «Sent 3 file(s) to the topic»), so a batch of images that arrived as plain text or as documents read as a full success.
Now the answer names what landed — texts, photos, videos, animations, documents — taken from what Telegram was actually asked to render: a photo sent with `as_file`, one over the photo size limit, or one in an album that fell back to documents is counted as a document.

**An agent that misnames a field when it calls one of the bot's tools now gets an error that says which field and what to write — attachments no longer vanish unseen.**
Before, a key the tool does not know was dropped silently: an agent that sent three images to `send_messages_to_user` as `{text, filePath}` (the field is `path`) had them posted as three text-only messages, and the tool still answered «Delivered 3 messages».
Now every bot tool refuses a key it does not list, at the top of a call or inside an item, and answers with the key, the nearest allowed one («unknown key `filePath` — did you mean `path`?») and the allowed keys; nothing is sent. `send_file_to_user` called with `path` instead of `paths` is told the same.

**Agents can now send heavy commands — test suites, builds, emulator runs — to another machine with `charness remote-run`, and get the output, the exit code and the result files back as if the command had run here.**
Before, everything an agent ran landed on the one machine the bot lives on, so a long test suite or an emulator run could take most of its CPU and memory for an hour while other agents waited on it.
Now you list machines you reach by ssh in `~/.config/charness/runners.json` (set up by hand: an account of its own, `rsync`, Pueue — see `docs/remote-run.md`), and an agent runs `charness remote-run yarn test` (or `--bg` plus `wait` for a long run): the project is synced there (tracked and untracked files, never what `.gitignore` names, never secret-looking files unless `.remote-run` says so), the command runs in a copy, its output streams back, and an interrupt, a timeout or a lost connection stops the whole remote job.
`charness remote-run runners` shows each machine's CPU, memory, disk, load and what it can do (Android, iOS, Docker, Playwright); `ls`, `status`, `logs`, `wait`, `kill`, `fetch` and `exec` manage the jobs. Two runs of one project queue on the runner, each against the files as they were when it was started.
Agents (Telegram topics and Jira issues alike) are told about it only while at least one runner is listed; without one nothing changes.

**A message no longer gets lost when Telegram has closed the connection the bot was about to reuse — it is sent again, once, on a fresh connection.**
Before, the bot kept its connections to Telegram open and reused them; when Telegram had closed an idle one a moment earlier (most often while the bot was starved of CPU), the next send failed with «socket hang up» and was dropped — a notice or a reply simply never appeared in the topic.
Now a send that fails this way — at once, before Telegram has started to answer — is retried once on a new connection, the answer to a button tap and the edit of a picker included. It is not retried after a timeout, once Telegram has begun to answer, when the connection broke only after a while, or on a connection that was new anyway, and a file the agent sends is not retried this way (it keeps its own delivery rules). If Telegram did take the message and the connection broke before a single byte of its answer, the retry cannot tell that from a closed connection and could post the message twice; that is rare.
The bot also closes a connection that sat unused for 30 seconds itself, long before Telegram would, so an ordinary pause between two messages does not meet a closed one. When it retries, the bot log says «pooled connection was closed by the server».

**Stopping every agent from General is typed `/quitall` — the «only available in the General topic» refusal now says so, in all 12 languages.**
Before, that refusal (and the docs) told you to use `/quit-all`, but Telegram ends a command at the hyphen, so `/quit-all` reached the bot as plain `/quit` and stopped only the one topic's agent, not all of them.
The refusal and the docs now name `/quitall`, the spelling the command menu lists; the command itself is unchanged.

**A question the agent asks now stays in the topic however it ends: answered, it shows your answer in place of the buttons; left alone, a note says it was not answered.**
Before, answering replaced the whole question with a short «✅ header: answer», walking away from it (another message, `/esc`) replaced it with «❌ Question cancelled», and re-posting or re-asking a question deleted the first message — so what the agent had asked was gone from the topic.
Now the message is never deleted: it keeps the question and its options, with «✅ Answer: …», «❌ Not answered» or «↓ Asked again below» under them, also when the question is re-asked after the idle compaction, when you leave the folder, or its agent is gone.
A question that waits through a long stream of the agent's output is put at the bottom again each time: the first message stays as the record and the newest copy is the live one, the copies in between are removed — also across a bot restart.
A bot restart in the middle of an idle compaction asks the question again when its conversation can still be resumed, instead of leaving it «Not answered» though you never had the chance to answer.
The pin works as before: one notification when the question comes, removed when it ends. The details are in `docs/commands.md`, «The agent's questions».

**Typing or saying «claude» (or `клод`) to start the agent now opens the same backend `/claude` does — json-stream by default, or the one the topic picked — not the deprecated tmux one.**
Before, a start phrase — in a text message or a voice note — handed the bare name `claude` on, which is the tmux backend's own name, so the phrase quietly
started the frozen tmux backend while `/claude` and the ▶️ Claude button opened the topic's backend. All three now open the same backend;
`opencode` and `terminal` are unchanged, and a topic that picked the tmux backend with `/claude_mode` still gets it.

**Binding a topic to a folder now leaves ONE message in the topic — the full welcome with the folder's facts and the start buttons — whichever way it happens.**
Before, a bind also posted extra messages that stayed in the topic as plainer copies of the same news: picking a folder with `/bind` (typed, tapped
in the picker or «create new folder») added a short «📁 Bound to `x`. Run /claude or /opencode.» just before the welcome, a topic the bot bound by
itself because its name matches a folder got a separate 👋 «auto-bound» greeting, a folder other topics already use got a separate ⚠️ warning, and
«create new folder» given the name of an existing folder added a «Folder already exists» note.
Now only the welcome is posted: a row in it says the bot bound the topic because its name matches the folder, another says the folder was there
already, and another names the topics that already use the folder — also when the bot bound the topic by itself. A topic is named there by the name
the bot saw it made with (or an admin renamed it to), else by a link that opens it; the name a non-admin gave a topic is not kept on its binding, since
the agent's thread context would repeat it. Only topics of the SAME chat are named: topics of other chats the bot serves (another group, a private chat) are
only counted, «+2 more» (a topic of this chat that has no name and no link to show is counted too), so one chat never learns what another calls its topics. A folder that does not exist still just gets its reason. When a topic is bound again, or leaves its folder, the buttons of its previous welcome (▶️ Claude, ▶️ OpenCode, 📋 Resume) are removed: they act on the topic's CURRENT folder, whatever the old message says, so an old welcome can no longer start an agent from a folder the topic has left. `/topic`'s «create new folder» still tells the topic
you typed the name in that the folder existed.
The `/bind` picker is now one-shot: once a folder is bound through it (a tap or «create new folder»), or «Leave current dir» is used, the picker message
is deleted — its «not bound, pick from the list» text would no longer be true — so an old tap cannot rebind the topic, and a second tap landing while the
first is still binding (on a folder, «create new folder» or «Leave current dir») is told «This picker was already used.» instead of binding or unbinding
twice; a refused pick, paging and the create-folder prompt leave it in place, and a tap whose answer reaches Telegram too late still does what it asked. Pickers the bot closes after a bind are refused at once, even those it could not delete (the bot keeps that in memory: after a restart a picker that still has its buttons works again), and a typed folder name that arrives while a tap holds the picker is told so instead of being dropped.
A «create new folder» wait ends with the bind or the leave that follows it, so the next plain message is never taken for a folder name, and its «send the folder
name» prompt is deleted with the bind (a refused name keeps it). Every plain message in an unbound topic posts a new folder picker, so a bind or a leave — by a tap,
a typed `/bind <folder>` or the bot's own auto-bind — deletes ALL the pickers still open in that topic, not only the tapped one: no stale one is left to rebind it.
When the bot binds a non-admin's topic on an admin's first message there, a plain message is answered by the welcome alone, without the extra «bound, run /claude» hint, and a
start phrase like `claude` still starts the agent; the topic is then stored under the matched folder's own name, never under the member's spelling. The
removed texts are gone from all 12 languages, the new rows and the toast are in all 12.
A topic you create whose name matches no folder now remembers that name for 24 hours: the folder picker you bind it through keeps it (the «also used by» row of a
later topic on that folder names it), and if a folder with that name appears meanwhile, your next message in the topic binds it by itself.

**`/task_agents` in General sets how many task agents may work at once — a number from the picker or any number you type.**
It opens a one-shot picker (5 / 10 / 15 / 20 / 30 / No limit, the value in force marked ✓) whose tap turns it into its confirmation;
`/task_agents 12` sets any whole number from 1 to 100, and `0` or `off` means no limit (a number over 100, a decimal or a word is refused with the
range). The screen names where the value comes from — set in General, `settings.json`, or the built-in default — and, on an instance that serves
Jira, how many agents work now and how many wait. General's own value beats `settings.json`'s once it is set, and a higher number starts the issues waiting for a slot at once; in a topic the command only reports
the value and says it is changed in General. The texts are in all 12 languages. General's `/help` also names it, and escapes the underscores of
its command names, so a pair of them can no longer be read as italics.

**The agents that work on Jira issues now run under ONE cap for the whole bot — 5 at once by default — and an issue over it waits in a queue and starts by itself.**
Before, every issue handed to the AI account started its agent at once, with nothing limiting how many ran together. Now the number of
tracker task agents working at the same time is capped for all projects together: `"taskAgents": { "maxConcurrent": 5 }` in
`settings.json` (`0` = no limit, 100 the most; read without a restart; nothing set means 5, so an instance gets the cap with this update).
An agent takes a slot when its issue is handed over and gives it back when it hands the issue back (a question or the final answer), when its
request is cancelled, or when the wake-up engine gave up on it and handed the issue back; an issue with several hand-overs open still holds one
slot, and an @-mention (answer only) never takes one or waits. An issue over the cap gets ONE short comment — «⏳ The AI is working on 5 tasks at
once, its limit, so this issue is queued (2 issues are ahead of it). It starts by itself when a slot frees up» — and stays assigned to the AI. The
waiting issues are one first-in-first-out list for the whole bot, kept in `state.json` so a restart keeps the order; the first one starts the
moment a slot frees — an agent hands its issue back, a request is cancelled, the wake-up engine gives up on one, or the cap is raised with
`/task_agents` — because the Jira poll then runs at once instead of at its next interval (a raise made by editing `settings.json` is noticed when
the bot next reads the file, at the latest at the next poll). An issue moved away from the AI while it waits leaves the list; an issue whose
start fails (its text cannot be read, say) keeps its place but no longer holds up the ones behind it, and after three failed starts in a row it
moves to the end of the list. A lower cap never stops an agent that is already working. A mistyped `taskAgents` is logged once as
`[Settings] settings.json taskAgents.maxConcurrent: …` and the built-in 5 applies.

**The "↩️ Resumed — last 3 messages" preview no longer shows what Claude Code records for itself: a `/compact` you ran there shows as just `/compact`.**
Before, resuming a conversation whose last entries were a command run in Claude Code itself printed the raw `<local-command-caveat>`,
`<command-name>… <command-args>…` (with the whole, often very long, argument text) and `<local-command-stdout>` entries as if they were your
messages, and a skill loaded in the last turn flooded the topic with its whole text. Now a command shows as its name only (a `!` shell command as
`!ls`), and the entries Claude Code flags as its own are left out — the summary a compaction leaves, a loaded skill's text, the caveat before a
command, image notes, messages from another session — as is an entry that is only a command's output, a reminder or a task notification. The
entries left out do not count: the preview still shows the last three real messages. A message of yours is shown whole, also when it pastes or
mentions one of these tags; only a `<system-reminder>` block that a hook appended to it is cut. The same goes for the recap after a bot restart
and for the titles in the `/sessions` list. When a limit moves a topic to another agent, the summary of the conversation's earlier compaction
(Claude topics) is handed over as context, labelled as such, and never as something you said.

**The skills Charness gives its agents can now be switched off — `/bot_skills` in General for the whole instance, in a topic for that topic only.**
A deployment whose workspace instructions name skills of their own (a Jira-only instance, say) no longer has to live with the bot's
`charness-manager` and delegate skills beside them, nor with the hint in the bot MCP's instructions to load the manager. `/bot_skills` opens a
one-shot picker: in General On / Off for the instance, in a topic On / Off / «As in General» with the current choice marked; a tap turns the picker
into its confirmation (the texts are in all 12 languages). An instance without General sets the default with `"botSkills": "on" | "off"` in
`settings.json` (read without a restart; General's own choice beats it once made; nothing set means ON, exactly as before). With the switch off a
Claude conversation starts and resumes without the bot's skills folder, and the hint is gone from its instructions (the worker-watch recipe in
`schedule_create` stays: it is a tool fact, not a skill). A running agent keeps its skills until its next start (the idle stop and resume, a new
session or a model change). OpenCode has one server for every topic, so only the instance value counts there: the server is replaced at the
bot's next start, once nothing works in it, by one started without (or, when turned back on, with) the skills folder — a `settings.json` that says
`off` is followed already by the server the hot supervisor starts first — and a topic's own choice changes only its hint — its screen says the listed skills stay, that the hint changes when the OpenCode server next restarts and that the
OpenCode topics of one folder share it. General's screen names where the value comes from (set in General, `settings.json`, or the built-in
default). A mistyped `botSkills` is logged once as `[Settings] settings.json botSkills: …`
and ON applies.

**The tmux backend for Claude Code is now marked deprecated: it is frozen and no longer developed, and `/claude_mode` says so.**
Before, nothing told you that, so you could pick a backend that gets no new features. The `/claude_mode` picker now shows it as
«🖥 tmux (deprecated)» with a line pointing to the recommended json-stream backend, the same hint follows a switch to it, `/status`
flags a topic that runs on it, and the command's menu text says «tmux (deprecated)». Nothing else changes: it stays selectable, a topic
already on it keeps working exactly as before and nothing is migrated for you. The texts are in all 12 languages.

**The local speech recognition (GigaAM) now recognises a voice message to its last second also when it is an MP3, an M4A or two OGG files joined into one.**
Before, an MP3 without a length header (a cut-out stream, or a variable-bitrate file) was read for only its first seconds — 6.7 s of a 40 s
file — the second half of two OGG files joined into one was dropped, and an M4A (AAC) was refused, so the next engine in your list
answered it or nothing did. Telegram's usual OGG/Opus voice notes are read exactly as before. The three formats are now decoded with
`av` (ffmpeg's libraries) in the engine's private Python environment: after this update the local engine re-installs itself once (about
a minute and a ~35 MB download, ~100 MB more disk; the model is not downloaded again, progress shows in General), and a voice sent
meanwhile goes to the next engine in your list.

**Every compaction summary now ends with a numbered checklist of what the agent does next, and its first item is to load the skills it had loaded.**
After a compaction the continuing session often skipped reloading its skills and worked without them. The checklist is now asked for on every path:
the idle compaction, `/compact`, the compaction the agent arms itself (`compact_conversation`), and the one the agent CLI or OpenCode runs by
itself when the context overflows. Item 1 is «load these skills» with their exact names (no such item when none was loaded), then the next steps the
summary already records, in order — none invented. The list is the last thing in the summary; where the idle compaction asks for the closing
«where we stopped» section, it is that section's last part. An OpenCode server that was already running gets the new text too: the plugin file in
OpenCode's plugin folder now carries a hash of its text in its name (`charness-compaction-<hash>.js`), so at the bot's next start a project folder
whose instance loaded an older text is recreated (when nothing runs in it; a working one is retried at the next start) and the older copies of the
file are removed.

**A usage-limit resume that finds its session gone no longer says «resumed» right before «no session».** When the bot restarted while a
topic waited for a limit's reset and the conversation was ended in the same moment, the topic read the pinned «work resumed» notice and
then «no session». The «resumed» notice now goes out only after a session took the "continue" prompt.

**A hot-mode bot no longer keeps running the old build after a big update because its TypeScript watcher went blind.** After a pull of
dozens of commits followed by a dependency install, the watcher could miss the changed files (the operating system drops file-change
events when too many arrive while the compiler is busy): it then reported errors that did not exist, or a clean build that emitted
nothing, `touch tsconfig.json` did not help and only a full service restart did, while the bot kept serving the old code without a
word. The hot supervisor now compares the watcher with the sources every 30 s and, when a source stays a minute newer than the build,
restarts the watcher alone (when it reports errors, only after a fresh compile finds none) — the bot, its agents and the supervisor
stay up, and the update reaches the worker like any other.

**Switching to the next entry of the fallback list on a usage limit is now ON by default, also with a single signed-in account.** The
«🔁 Auto switch» setting of `/limits_autoswitch` used to start OFF, so a limit stranded the work on the limit notice until someone
tapped «Switch to …» even when another entry had room. Now a topic that hits a limit moves by itself to the first entry of the list
with room — another Claude account, or an OpenCode provider and model, which hands the conversation over to a different agent in
compacted form. With one account and no list there is nothing to move to, so the bot waits for the reset as before, and an account
or an entry added later is used from the first limit on. An instance where you turned it OFF (in General or for one topic) keeps
your choice; if you do not want conversations handed to OpenCode by themselves, turn it OFF or leave OpenCode out of the list.

**Agents now get Charness's own orchestration skills.** Every agent session the bot starts — Claude Code in a topic or a Jira
conversation (the stream and the tmux backend) and OpenCode — gets the bot's skills: `charness-manager` for driving work
through detached workers with the bot's own tools, and `charness-delegate-claude` / `charness-delegate-opencode` for
launching, watching and resuming those workers (Claude Code lists them as `charness:charness-manager`, …). The manager
watches every worker with a bot check that fires when the worker exits OR stops writing for 45 minutes — a check that only
asks whether the process is alive never fires on a hung worker. Its alert pins silently, since a worker that simply finished
fires it too, and cancelling a watchdog check (`schedule_cancel`) unpins the alerts it pinned. A user or project skill of the same kind stays as it is, a Claude
Code older than 2.0.25 (which has no `--plugin-dir`) starts without them, the operator's own sessions outside the bot do not
get these skills, and an `OPENCODE_CONFIG_DIR` the operator set is kept (its
OpenCode topics then go without them). An OpenCode server the bot runs that an earlier version started is replaced at the bot's
next start once nothing works in it; a server the bot does not own is left as it is.

**A `/claude` sent right after `/quit` no longer loses its new session at start.** The ended session killed its tmux session a
second time, by name and without waiting, after the stop had killed it already; on a busy host that second kill could run once
the new session had created its own tmux session of the same name, and the start then failed with "the CLI exited before its
initialize handshake". An explicit stop kills the tmux session once. And `/quit` now says «stopped» only when the session is
stopped: a `/claude` sent on that reply used to be told "already running", and then nothing ran.

**A prompt that waited for the agent's running turn is no longer lost when the process is stopped right after that turn.** A Jira
hand-over or a scheduled run that arrived while the agent was still working was written to the process the per-turn stop had
just ended and dropped; the agent got it only minutes later, as a whole re-post. The prompt now makes sure the conversation is
awake again before it is sent, so the agent reads it once, as it was built.

**A usage-limit switch no longer prompts the agent twice.** Moving a limited topic to another model or account re-spawns the
session for a few seconds; a reminder for the interrupted request could land in that gap on top of the "continue" prompt the
move sends, and the agent answered twice (one answer's streamed text was lost). The request is no longer reminded while the
move is under way.

**A new turn's text no longer lands inside the previous turn's message.** When the Telegram API was slow, the previous turn's
last text could finish sending after the next prompt had gone to the agent, and the next turn's first text was then appended
to that message by an edit instead of starting its own. The "new message" mark now belongs to the first text queued after it,
and text still waiting when your next prompt goes out is no longer pulled into the new reply's message.

**The text a turn streamed before it failed now arrives before the error notice, and a restart no longer repeats an error already handled.**
A turn that ended on an error (a usage limit, an API error, an interrupt) kept its last text in the answer batch while the notice
went out at once: the text showed up below the limit notice, the switch offer and the usage board, and a bot restart in that
moment replayed the turn together with its error — a second notice or error line for a limit that was already announced, or a lost
auto-retry. The turn's text is now sent first, and the bot saves where it stopped reading at the end of the turn, as it does for
a turn that succeeded.

**A message sent right after a bot restart no longer mixes with a turn that was running when the bot went down.** The restarted
bot reads what the agent wrote while it was down a moment after it starts; a prompt that reached the agent before that (the
bot's own resume after a usage limit, a scheduled run, your message) reset the reply the replayed text still belonged to, so the
old turn's text could end up inside the new reply's message, and an error of the old turn took the new turn's place — shown as
a plain "Claude error" line and not retried. A prompt now waits for that replay (at most 30 s) before it is sent; if the agent is gone
when the wait ends, the topic says so and the request the message opened is closed, instead of the bot later asking the agent about
an answer it never started.

**A usage limit that stopped the agent while the bot was down is now handled once after the restart.** The restarted bot found the
limit error twice — once when it checked the agent's log at start (it resumes the topic at once when the window is over), and
once more when it read what the agent wrote during the downtime. The second copy was handled as a fresh limit: the topic got a
"Usage limit reached" notice for a window that was already over (for a reset written as a clock time, a wait of up to a day),
a second "work resumed" message, and the agent a second "Continue" prompt and a second turn. The first one now owns the
episode and the replayed copy is left out.

**A bot restart in the middle of a per-turn topic's turn no longer wipes that turn's working files.** The cleanup at start took the
running agent of a per-turn topic for a leftover and deleted its output log and pipes while the agent was still working, so the bot
could neither read the rest of the turn nor write to the agent: the answer never reached the topic. The daily cleanup did the same to
a turn that happened to be running then. The cleanup now knows both Claude lifecycles.

**After a restart, a usage limit that ended a turn while the bot was down no longer keeps the account marked limited for a day.** When the
restarted bot read that limit error from what the agent wrote during the downtime, it worked out a reset named by its clock
("resets 10:20am") from the moment it read the error, not from the moment the error happened: a window that had closed half an
hour before was taken as closing tomorrow, and the account stayed limited — shown so on `/limits`, passed over by the account
switch — for up to a day. The reset is now worked out from the time the agent's transcript recorded the error.

**A working agent now hears of another topic's todo change in the middle of its turn.** Claude gets the project
board's changes with the result of its next tool call (a `PostToolUse` hook in the settings file the bot starts every
Claude session with), OpenCode as a queued message it reads between steps; an idle or sleeping agent is never woken
for it.

**The agents of one repository now see each other's todo lists.** Topics on checkouts or worktrees of the same git
repository form a project, and every prompt an agent gets carries the project board — the whole of it on a fresh
context, later only what changed in the other topics — as does its own `todo_update`; another topic's change never
wakes an agent. `/todo` → Project ▸ joins another topic's project or keeps an own one, `/todo` in General lists every
project, and Jira conversations share a board with the topics on the repositories their `jira.json` project lists in
the new `repos` key.

**An agent that works for an hour without updating its todo list is reminded to.** The next prompt it gets carries
one line; an agent that keeps working on its own gets a short prompt of its own at the end of a turn — never into a
running turn, a sleeping session, an unanswered request, a usage limit or an account billed to API credits — and the
bot falls silent after two ignored reminders. `/todo` in General → Settings turns the lists off or sets the interval
(off, 30 min, 1 h, 2 h, 4 h); an instance without General sets `todo` in `settings.json`.

**Agents publish what they work on, and `/todo` shows it.** Every topic's agent now keeps a short published todo list
— in work, the queue in order, done — through a new bot tool, adding an item before it starts a task and closing it
when it is done; `/todo` in a topic shows the list. It belongs to the topic, so `/new`, `/quit`, a backend switch and
a restart keep it, and a final answer while the list still shows unfinished work reminds the agent to update it. Jira
conversations publish the same way.

**Voice notes with pauses no longer lose phrases.** The local recognition (GigaAM) now cuts every voice at its pauses and
recognises the parts separately, so a phrase said after a pause is no longer dropped or merged into the previous one
(for example, "…купи хлеб? … и ещё молоко" could come out as just "…купи хлеб"). Nothing is cut away: the parts cover the whole
voice. After this update the local engine re-installs itself once (about a minute, the model is not downloaded again, the
progress shows in General); a voice sent meanwhile goes to the next engine in your list, or, with no other engine, the bot
asks you to send it again when the engine is ready.

**Voice notes from different topics are transcribed in the order they were sent.** The local recognition used to let
a short voice jump ahead of a longer one sent before it from another topic; now each voice waits its turn, and the bot
waits for it as long as its turn takes instead of giving up after the time its own length needs. A voice the bot has
stopped waiting for is no longer recognised in vain.

**Agents now launch workers on the Claude account whose weekly limit resets soonest, keep a resumed worker on its own account, and move a worker stopped by a limit to another account at once.**
Before, a worker (or a topic whose account hit its limit, with no `/limits_autoswitch` list) went to the account with the most room left, so an account about to
expire its week unused sat idle while the one with a fresh week took the work. Now a new worker starts on the usable account that resets its weekly window
first (an account whose five-hour window is at 90 % or more waits; Fable's own window takes out only Fable), a resumed worker stays on the account it
ran on, and one that broke off on a usage limit is resumed on another account straight away instead of waiting. When no account is usable the answer says
which one frees up first and when, so the manager schedules a single resume for that moment; when no account can say when it frees up, the manager asks you
and tries again in about half an hour. An account switched off in `/limits_autoswitch` is never picked
for a new worker, and one billed to API credits never is either. `charness claude-profiles` takes `--current <name>` and `--stopped-by-limit` for the same,
and a topic stopped by a limit with no list of its own now moves to the account that resets soonest rather than the roomiest.

## 3.6.1 — 2026-10-26

**An agent @-mentioned on a Jira issue that is already assigned to it no longer asks to be assigned.** When the issue
is assigned to the AI account but sits in a status the project does not hand work over in, the agent now says the
status is what is missing and names the statuses it works in for that project; on an issue assigned to someone else
it names those statuses too.

## 3.6.0 — 2026-10-24

**If the agent's background work is lost anyway, the agent is told and the topic gets one line.** When a Claude process
ends with its own work pending — it crashed, it was gone after a restart, `/model`, `/effort` or an account change
restarted it (cutting off its turn too), or a task nobody heard from for 6 h was let go — the topic gets one plain line
naming the lost work, and the agent is resumed at once with a short note to check that work and start again what is still
needed (after a forgotten task, or a second loss within 10 minutes, the note waits for your next message instead). A
usage-limit switch to another account or backend, or a `/claude_mode` switch, says so in its own reply and the agent's next prompt carries the note; a topic
that comes back to a backend it left tells that agent too. `/loop` wakeups (`ScheduleWakeup`) now count as pending work
like `CronCreate` jobs, and the agent's instructions steer anything that must happen later to the bot's own scheduler.

**The agent's background work is no longer cut off by an automatic stop.** On the default Claude backend the process
used to be stopped in the seconds between a background task's end and the agent's turn that reads its result — the
result was lost and the topic went quiet until you wrote. Now a background command, Monitor or sub-agent the agent
started, the result it is about to read and a `CronCreate` job it scheduled all keep the process (for up to 6 h after the
agent's last turn, so a forgotten task does not keep it forever). After a bot update that changed its tools, a running
agent is no longer stopped early either: it is compacted and stopped at its normal idle mark, and resumes with the new
tools.

**On native Windows the bot now says which features do not work there and points to WSL2.** Claude and `/terminal` need
tmux, a self-update cannot restart the bot in place, hot mode refuses to start and the local speech engine cannot be
installed; at a cold start the bot prints one console line, posts one short notice in General (in the chat's language) and
shows the same line in `/doctor`, with a link to the new SETUP.md section «Windows (WSL2)»: install WSL, the config and
projects inside Linux, Windows programs from WSL, and a recipe for a PC with no monitor that starts the bot at Windows boot
without anyone logged in. A `/doctor` warning that has no hint no longer ends in a dangling dash.

**An answer tapped on a question the bot re-asked after an idle compaction is no longer lost when the tap lands while
the agent is being stopped.** The idle stop that follows the re-asked question could finish while the tap was being
answered; the chosen option was then kept for a session start that never came, and the agent never got it. The answer
now wakes the conversation as any message does.

## 3.5.0 — 2026-10-23

**You can see what an account billed to API credits has spent.** On the default Claude backend each turn's cost is
counted for such an account — only the part that turn added to the conversation, never a subscription turn's — and shown
under the account in `/accounts` and `/limits` (`💳 $12.34 spent since 23.10 · last turn $0.21`), on `/status`, when a
limit switches a topic onto it («billed per request … spent through the bot so far») and in its «credits used up»
notice. It is what the bot saw, not the Console's balance. A request on the account that goes through again also ends
its «credits used up» mark.

**An account billed to API credits never spends money unasked, and «Credit balance is too low» no longer waits for a
reset that never comes.** The `claude_profiles` recommendation and `charness claude-profiles --best` never name such an
account, the switch to another Claude account never offers it, and «🔄 Fill from connected» puts it last in the
fallback list and left out of automatic switching — tap it on the `/limits` board (`Claude · console 💳`), or include it.
When its credits run out, the topic gets one `💸` notice instead of hourly retries, the account is marked as out of
credits (`💸` in `/limits_autoswitch`, `/accounts`, `/limits`, `/status`) until you pick it or sign it in again, and the
fallback list takes over as for a limit: an available entry, a «Switch to …» button, or a wait for an entry that comes
back at a known time. An API rate limit (429) is still a short retry.

**A Claude account can bill the API credits of a Claude Console organization.** `/accounts` → «➕ Claude API account
(Console credits)» (or `/accounts add <name> api`) signs it in with `claude auth login --console`, which creates an API
key in that organization and keeps it in the account's own directory; or paste an existing API key while the sign-in
waits (on its own or as an `ANTHROPIC_API_KEY=…` line) — the message is deleted, the key is checked with the API and kept
for that account only, never in `state.json` or in an environment variable. A key pasted where the name is asked, or typed
on the `/accounts` command line, is deleted too. `/accounts` shows such an account as `💳 API · pay per use`, `/status` marks it
`💳 API`, and picking it says every request is billed. Your subscription accounts are unchanged: they still never
see an `ANTHROPIC_API_KEY`. Any `sk-ant-…` text is redacted from the output trace.

## 3.4.0 — 2026-10-23

**Charness now updates itself.** Every hour the bot checks for a new version; when nobody is using it — no agent working,
no input waiting, nobody has written for 10 minutes — it installs it and restarts in place, the same process, so every agent
keeps running, and General gets «Updated a → b» with what the new version brought. An npm install takes a version 4 hours
after it appeared; a git checkout takes a pull (in hot mode the supervisor re-executes itself when one of its own files
changed — in Docker the entrypoint sees no exit); a major version, a version that needs a newer Node or a checkout range
that adds a migration guide is offered with a button instead of installed, and a version that does not start is rolled
back. `/update` in General switches it between Automatic (the default), Notify only and Off, switches the «what's new»
list and shows what the last check saw; `/version` says when an update is available.

**`/topic` opens another topic on a folder.** `/topic` asks for the new topic's name (`/topic <name>` takes it from the
command), then for the folder: the one this topic is bound to («as here») or another one from the same picker as `/bind`,
«create new folder» included — in General and in an unbound topic the picker comes first. The bot creates the topic, binds
it, greets it as `/bind` does and answers with an «Open topic →» button; no agent starts by itself. The bot needs the
`can_manage_topics` right (without it the usual hint is shown), «✖️ Cancel» (on the folder question and in the picker) and
`/esc` (at any step) end it, and in the bot's private chat, which has no topics, the command says so.

**`/interrupt` stops a running OpenCode turn.** `/esc` answered «Not supported for OpenCode», so an OpenCode topic had
no way to stop the agent and redirect it. `/interrupt` (the new name of `/esc` — both work, and `/interrupt` is in the
command menu) aborts the generation, cancels a question the agent was waiting on, and leaves the conversation as it
is: the next message steers the agent. On the Claude
stream-json backends `/esc` now also declines a question the agent is waiting on (it used to leave it open under the
aborted turn). Stopping a turn before the agent had written anything (also with `/c`) is no longer taken for a stuck
session, whose "recovery" ran the request again.

## 3.3.2 — 2026-10-23

**On Windows the bot can start an `opencode` that npm installed.** 3.3.0 found npm's `opencode.cmd` on PATH but still
started the bare `opencode`, which Windows cannot run that way, so the OpenCode server did not come up. The bot now runs
the script npm's shim wraps (another batch file through `cmd.exe`), and installing a missing CLI works on Windows too.

**A Claude CLI that dies as it starts is reported as a failed start.** The topic used to be told the session was
«ready», then that it «ended» — once per attempt — after waiting out a 15-second handshake each time. It now gets one
line with the CLI's own error, at once.

**When the agent cannot be started again for a message, the topic gets one line saying why.** A message or a button tap
that had to wake a sleeping conversation added «No agent running» under the start's own reason. And a re-asked
question's buttons stopped working when its answer reached no session — they keep working now.

**Gemini's «Requests ending with a model turn are not supported» recovers even right after another retry.** It was
counted as a repeat of any retry in the two minutes before — Google's short «reset after 2s» retry, for one — and the
bot gave up without continuing the work. Each kind of retry still stops at its own limit when they alternate.

**A `/compact` that fails the way the turn before it did is shown.** The failure was taken for the previous turn's,
already posted, and dropped: neither shown nor retried.

**A daily quota's «retry your request in 30s» keeps the usual usage-limit wait.** Only a retry hint placed right after
«retry» was recognised; with a few words in between, the bot waited 30 seconds and marked the model limited for that long.

**The give-up line reads right for one attempt.** «Couldn't resume after 1 attempts» is now «Couldn't resume (attempts:
1)», in every language.

## 3.3.1 — 2026-10-23

**The npm listing names the `charness` command again.** The 3.3.0 listing on npm showed no commands (installs
and `npx` still worked, the package itself carried them).

## 3.3.0 — 2026-10-23

**A usage limit waits until the exact reset when the provider sends one, instead of a guessed hour.** Claude reports the
reset of the window that refused the request, but the bot read it only from the message text. A wording that names no
time, such as «This request would exceed your account's rate limit», fell back to a retry every hour once the limit was
confirmed. On the default Claude backend the wait now ends at the reset Claude reported. A ChatGPT subscription limit on
OpenCode now waits until the reset in the provider's response (`resets_at`, or `resets_in_seconds`), not the hourly retry.
An older Claude Code's `Claude AI usage limit reached|<epoch>` is read the same way.

**The agent can send files to the topic on Windows and macOS.** `send_file_to_user`, and `send_messages_to_user` with a
file, refused with «secure file sending is unsupported on win32», and an agent could stop its work over it. Files are now
opened by their checked path on those systems, held to the file that was checked inside the bound folder, so a path
swapped meanwhile still cannot reach outside it. If a send does fail, the agent is told to give the file's path in its
reply and carry on.

**On Windows the bot finds the agent CLI installed on PATH.** It looked the tool up with `which`, which Windows lacks,
so an installed `opencode` read as missing.

**Gemini's «Requests ending with a model turn are not supported» on OpenCode recovers by itself.** OpenCode v1 sometimes
sends Gemini a conversation that ends on the model's own turn, and the turn stopped with the provider's raw text. The
topic now gets one short line and the bot continues the work at once; if the same refusal comes right back, it says it
could not resume, as for other errors.

**An OpenCode failure is posted once, without an auth plugin's debug block.** OpenCode reports most failures twice, and
both were posted, each as the provider's whole message cut at 500 characters — with opencode-antigravity-auth that
included a «[Debug Info]» block naming your Google project. One line is posted now, and the block stays in the bot log.
A sub-agent's failed step is posted once too: only its session error shows.

**Google's «You have exhausted your capacity on this model. Your quota will reset after …» is read by its duration.** The
Gemini subscription and Antigravity quotas say this both for a cap that clears in seconds («after 2s») and for a spent plan
(«after 146h52m11s»). The seconds-long one was announced as «🚧 Usage limit reached» with an hour's wait, and an hours-long
one inside Google's RESOURCE_EXHAUSTED was retried a few times and given up. A reset within a few minutes is now a short
retry; a longer one is waited for until the time it names. A daily quota keeps the usual hour-long wait: the short
«Please retry in 40s» Google sends beside it is a retry hint, not the time the quota resets.

**A voice message no longer fails when two starts of the local speech engine meet.** When the bot restarted while the
local engine was loading, the second start finds the first one running and steps aside — on a busy machine that was taken
for a failed start, and the voice was not transcribed by the local engine.

**A reset time written without a time zone is no longer guessed.** An ISO stamp with no zone («resets at 2026-10-22
23:29») was read in the bot's own zone — hours off when the provider meant another. It now counts only with a zone after it;
otherwise the reset is treated as unknown and the topic retries hourly (or as the provider's Retry-After says).

**A reset written in several parts («reset in 2 hours 30 minutes») is read whole.** Only the first part was read, so
the topic resumed half an hour early (OpenCode Go writes its limits that way, «in 1 day 3 hours» too), hit the limit
again and used up a retry.

**Anthropic's «This request would exceed your account's rate limit» is checked before the topic waits for the reset.** The
same refusal also comes while the account shows plenty of room, and the bot took it for an exhausted window: «🚧 Usage limit
reached — will auto-resume after reset» and hours of waiting. It now retries once after two minutes, and waits for the reset
only when the refusal comes again right after that retry — or when the account's usage shows a window at 100 %.

**A sub-agent's limit, or another session's in the same folder, no longer stops the topic.** On OpenCode a sub-agent runs
in a child session — often on another model or provider — and the folder's events can also carry a session the topic does
not own (your own `opencode` in the same folder, an old session still retrying). Their quota errors were taken for the
topic's: «🚧 Usage limit reached», the topic's messages held and its model marked limited while its own agent kept working.
Only the topic's own session can arm a limit wait now.

**An OpenCode error's response headers no longer turn it into a usage limit, or set its reset.** The bot read the whole
error OpenCode relays, response headers included, and headers name limits and resets of their own: a plain 400 could be
announced as «🚧 Usage limit reached», and a real limit could be given the reset of a per-minute counter (or a stamp a day
away). Now only what the provider said — its message, its response body, the status code — is read, and a reset that the
message does not name comes from the provider's Retry-After.

**A per-minute provider throttle is no longer announced as an exhausted usage limit.** Google answers a used-up
PER-MINUTE Gemini quota with the same «You exceeded your current quota … Please retry in 40s» / «Resource has been
exhausted» as a per-day one, and a concurrency or tokens-per-minute cap reads «exceeded your rate limit» / «limit
exceeded». The bot took all of them for a usage limit: «🚧 Usage limit reached» and a wait of an hour or more for a
limit that cleared in seconds. They are now retried within minutes; a quota that names a day, a week or a month — and
the explicit usage windows — still waits for its reset.

**Two requests opened in the same instant keep their order.** When two people wrote to a topic within the same
millisecond, the bot could take the older request for the newer one — and answer or remind the wrong person first.

**«⏭ Skip once» and a given-up limit wait stay settled across a bot restart.** When a Claude topic's limit wait ended
without its resume — skipped, given up, or taken over — the next restart (hot mode restarts on every update) found the
same limit error at the end of the agent's log and armed the wait again: the «usage limit reached» notice came back and the
topic was resumed after all. Such a wait is now remembered as handled; a new limit error later is still picked up.

**A weekly usage limit waits for its reset date instead of retrying every hour.** A limit more than a day away is written
with its date — «You've hit your weekly limit · resets Oct 25, 3pm» — which the bot could not read: it resumed the topic into
the limit every hour, and after six tries gave up with «Couldn't resume». It now waits for that date and time (in the zone
the message names) and resumes once.

**A usage-limit reset written with its time zone is read in that zone.** Claude Code names the zone it wrote the reset in
— «You've hit your session limit · resets 2:10pm (Europe/Moscow)» — and the bot read the clock in its own zone instead: when
the two differ, the topic resumed too early (and hit the limit again) or waited hours too long. Daylight saving is the named
zone's own.

**A usage warning is no longer announced as an exhausted limit.** Claude Code warns before a limit is reached —
«Approaching session limit · resets 11:29pm», «You've used 90% of your weekly limit · resets …», and «… continuing with usage
credits» / «Now using extra usage» once paid extra usage takes over. On a topic running Claude in tmux mode the bot read the
warning as the limit itself: it posted «🚧 Usage limit reached — will auto-resume after reset (~<time>)» while the account still
had room, and the work waited for the reset. Only the real block («You've hit your session limit · resets …») stops a topic now.

**After a restart, a limit that had already reset is no longer announced as exhausted until the next day.** When the bot
came back to a topic still parked on a limit error (`resets 10:50pm`), it read the reset time against the restart instead
of the error, so a window that had reset at 22:50 became «resumes after reset (~tomorrow 22:50)». The topic now resumes at
once with the «limit window has reset» line, and no limit notice.

**An OpenCode server that goes down no longer floods the topics with errors and drops their sessions.** When `opencode
serve` stopped, the bot made one attempt to start it again; if that attempt failed — the binary not found («spawn opencode
ENOENT»), a slow start — every OpenCode topic got the raw error and lost its session, and a message sent meanwhile failed
with «fetch failed». A session start or resume that found the server down failed the same way. Now every way of bringing the
server up installs a missing binary first and retries for about a minute. A restart is silent: the sessions are restored,
only a topic whose reply was in progress is told it was lost, and a message sent during the restart is delivered once the
server is back. Only if every attempt fails does a topic get one short line, in its language, saying the next message will
try again — and that next message no longer claims the conversation was lost and starts a new one. A binary that only lives
in `~/.npm-global/bin` is no longer reinstalled on every start.

**A conversation whose transcript Claude Code's cleanup removed no longer kills the topic's agent.** Claude Code deletes
the transcripts of old conversations; a running agent that is stopped after that writes only a metadata stub back, which the
CLI refuses to resume («No conversation found»). The bot took the stub for a conversation: a change of account, model or
effort ended with an error in the topic and a dead agent, and the next message failed the same way. A transcript is now
resumed only when it holds messages. A topic whose conversation is gone gets one line saying so and a fresh session — on its
next message, and also when an account, model or effort change re-spawned its running agent onto the lost conversation (it
starts again under the same id; the agent has forgotten the earlier context, which the line says). The same goes for a sleeping
conversation whose transcript the cleanup removed entirely (no agent was running to leave a stub): the bot remembers that
it took turns. A session that never took a turn has no transcript and nothing to lose: it wakes silently. A re-spawn waits
up to 5 s for the old process to exit and kills it if it will not, so two agents never run on one conversation.

**The `/limits` board showed the old ✓ after a slow default change.** Changing the default Claude account from General
re-spawns every running topic that follows it, which can take about half a minute; Telegram had stopped waiting for the
tap by then, the pop-up was refused, and the board was never redrawn until the next `/limits`. The board (and `/accounts`,
the model pages, `/limits_autoswitch` — the limit notice's «Switch to …» button included — and the `/model` and `/effort` pickers)
now always finish what the tap does, and a confirmation whose pop-up could not be shown is posted as a message.

**`/limits` is a switch board: every account and provider with its usage, one tap to move the topic.** The message opens
with `Usage (% used)` and a line per signed-in Claude account in the `/accounts` wording — `default — ⏱ 5h 14% 🔄 in 3h · week 3%
🔄 in 6d`, `⛔ at its limit until Sun 01:00` while limited — and the ChatGPT subscription's windows after them (`openai (ChatGPT) — ⏱ 5h …`),
then the automatic-switching state and the caption «Choose the active model:». Below it every signed-in Claude account and each connected
OpenCode provider is one button with its name only — `✓ Claude · work`, `Claude · default`, `OpenCode · openai` (the figures do not fit a
phone's button) — and a tap switches this topic: another
account (model and conversation kept), an OpenCode provider (its model page opens; the same OpenCode session just changes the
model), the ✓ row (change the model of where the topic runs). Across backends with a conversation to hand over it asks first;
while a usage-limit wait is armed the tap is the limit move (on the limited Claude account a model the limit does not cover — `opus` under a Fable-only weekly limit — continues the work too). The usage-limit notice now ends «The limit resets <time>.
Switch: /limits». In General a Claude row sets the default account.

**Fable is judged on all three of its windows.** The session window and the shared weekly «all models» window bound every
model, Fable included; Fable additionally drains its own weekly window. The `claude_profiles` recommendation (MCP tool and
`charness claude-profiles`), the fallback chain's availability and the account ranking on a limit used to look at Fable's own
window and the session window only, so an account with its shared weekly window exhausted could still be recommended for Fable.

**The fallback setup is its own screen, `/limits_autoswitch`.** The ordered fallback list, «🔁 Auto switch» and «⏳ Wait for
reset» moved there from the old `/limits` (minus the usage block); its rows now read `✓ 1. Claude · work · opus` /
`3. OpenCode · openai · gpt-5`. `/limits rebuild|clear|switch|wait …`, `/fallback` and `/auto_continue_limits` keep working.

**`/accounts` tells the truth about OpenCode.** Its title and ✓ say where the topic really runs (`OpenCode openai/gpt-5`),
an OpenCode provider row switches the topic to that provider through the model page (`/accounts use <provider>/<model>` is
the typed form), and a provider signed in with a ChatGPT subscription shows its ~5 h / ~7 d usage windows like a Claude account.

**A default reasoning effort for the whole instance: `/effort` in General.** New sessions no longer start on `xhigh`
in every topic that never picked a level: the default is `medium`, and the General topic's `/effort` sets it for all
topics at once (saved in `settings.json`, see [SETUP.md § Instance settings](SETUP.md#instance-settings-settingsjson)).
A topic's own `/effort` pick still wins, and «As in General» in a topic gives it up again.

**Voice recognition: one settings file, `/stt`, and a recogniser that runs on your machine.** The speech engines
(Groq, OpenAI, any OpenAI-compatible server, and the local GigaAM v3) are an ordered list in `stt.json`, edited from
`/stt` or by hand. Details: [SETUP.md § Voice input](SETUP.md#voice-input).

**A shorter notice when a usage limit moves a topic to another account or model.** One line now says which account
(or OpenCode model) hit its limit, where the topic continues — its model only when the switch changes it — when the
limit resets, and `/limits` to switch, instead of repeating every label and listing four commands.

**Switching a topic between Claude and OpenCode by hand now asks first, and a Claude account tapped in `/accounts` on an
OpenCode topic really switches.** `/claude`, `/opencode` (and the agent buttons / «start …» phrases) on a topic that
runs the other backend, and a Claude account picked in `/accounts` (`/accounts use <name>`) on an OpenCode topic —
which only recorded the pick before — ask «Switch this topic from OpenCode to Claude «work»? The conversation context
will be handed over in compacted form.» with ✅ Continue / ✖️ Cancel when there is a conversation to hand over; Continue
moves the topic the way a usage limit does (the other backend's parked conversation is resumed, the context bridge is the
first prompt), Cancel changes nothing, and a topic with nothing to hand over switches at once. `/limits_autoswitch` asks
the same way before a rung of a backend the list does not use yet is added or included again.

**An answer tapped on a re-asked question no longer gets lost.** The idle compaction posts the re-asked question just
before it stops the agent's process; a tap while that process was being stopped went to it and vanished. Such a tap is
now held and reaches the agent once the conversation is resumed, like a message typed at that moment. A tap or a message
that came a moment before the stop began, and was still on its way to the agent when it started, is held or wakes the
conversation the same way.

### Upgrading
- **`/limits` is a different screen now.** The fallback list and the two settings are in `/limits_autoswitch`; `/limits`
  is the switch board. Old buttons on an old `/limits` message keep working and re-render that message as
  `/limits_autoswitch`; the text forms (`/limits rebuild`, `/limits switch on`, …) keep working too. A bot menu entry for
  `/limits_autoswitch` is added at the next start.
- **A new outgoing request.** When OpenCode holds a ChatGPT subscription login for the `openai` provider, the bot reads
  its usage windows with the stored token from `https://chatgpt.com/backend-api/wham/usage` (every 10 minutes and when
  `/limits` or `/accounts` opens). The token is never refreshed or logged; an API-key provider triggers no request.
- **The default effort is `medium` now (it was `xhigh`).** Topics with no `/effort` pick of their own start their next
  session on `medium`; running sessions keep their level. To get the old behaviour back, pick `xhigh` in General's
  `/effort` (or write `{ "defaultEffort": "xhigh" }` into `settings.json` beside your env file).
- **`GROQ_API_KEY` / `OPENAI_API_KEY` move out of the env file.** At the first start without a `stt.json` the bot
  copies them into it (Groq first) and logs a `[deprecated]` line; from then on the env keys are ignored. Use `/stt`
  or edit `stt.json`, and delete the keys from the env file when convenient.
- **`stt.json` lives beside your real env file** (a symlinked `.env` is resolved: it goes next to the target). That
  directory must be writable and survive restarts.
- **Docker: mount the config DIRECTORY, not only the env file.** `examples/docker-compose.yml` now takes
  `INSTANCE_CONFIG_DIR` (the directory that holds the env file) in place of `INSTANCE_ENV_FILE`: move the env file into
  a directory of its own, e.g. `/srv/charness/config/instance.env`, mount that directory writable and point `ENV_FILE`
  at the file inside it (`docker run` form: SETUP.md § Run with Docker). With the old single-file mount `stt.json` lands
  on the container's own disk: it is lost whenever the container is re-created, and the old keys are copied in again each
  time. The bot warns at boot when it runs in a container and `stt.json` is not on a mount (`[STT] … is on this
  container's own disk`), and when the directory cannot be written at all. The local engine itself is not available in
  the Docker image yet (no `python3-venv`).

### Added
- **`/effort` in General** sets the instance default; **`/effort` in a topic** shows where its level comes from and
  offers «As in General». `/status`, the ready notice and the pinned banner show the level a topic's session really runs —
  after a General change a running session keeps its level, shown as «xhigh (medium from the next start)». OpenCode
  rounds General's value to the model's variants (`ultracode` = its highest, `auto` = no variant).
  The default lives in `settings.json` (beside `stt.json`), hand-editable without a restart.
- **`/stt`**: the main screen is the engine list, «➕ Add engine» and the language; each engine has a card (order, use /
  don't use, timeout, and a key for the hosted ones); Groq, OpenAI and a custom server are added through «➕ Add engine».
  A pasted key or an address with a login is deleted from the topic at once and kept out of the logs and the output trace.
- **Local recognition (GigaAM v3, Russian):** a recogniser process that starts with the first voice that needs it,
  survives hot reloads, stops after idle time and with its owner, and falls back to the next engine on any failure.
  It is added through «➕ Add engine» like any other (a confirmation and a live install progress when the model is not
  installed), and everything local-specific — status, idle exit, workers, try again after failed starts, remove from list,
  remove the model files — is on its own card, not on the main screen; the cloud engines' cards show only the common
  controls and their key or address. Memory: about 0.5 GB while it runs, up to about 0.9 GB on a long voice.

### Fixed
- A voice note whose Telegram `duration` is 0 (a sender that gave no length) is treated as of unknown length, not as a
  0-second voice: it gets the same time budget as a voice without a length, so a long one no longer falls back to the
  next engine at the bare base timeout.
- Going from Claude to OpenCode and back (`/opencode` then `/claude`, a usage-limit switch to an OpenCode model and back) resumes
  the Claude conversation the topic left; it used to come back to a fresh one, because leaving OpenCode overwrote the
  parked Claude conversation id with the OpenCode session's. The same holds the other way round.
- A Claude json-stream session re-attached after a bot restart keeps its model (a `/model` pick, or Jira's configured
  one) when it is re-spawned for an effort or account change; it used to restart on Claude's default model.
- An OpenCode model that has no effort levels shows none: `/status`, the pinned banner and the ready notice no longer
  name General's default for a session that runs without any level (`/effort` already said «not available»).

## 3.2.0 — 2026-10-16

**Renamed: what was left under the TelegramCode name is now Charness.** The old names still work and each one
in use prints a `[deprecated]` line at start — rename them when you see it. Steps for an npm install, a source
checkout with self-update and Docker: [MIGRATION_RENAME_TO_CHARNESS.md](MIGRATION_RENAME_TO_CHARNESS.md).

### Breaking / renamed
- **`charness` is the command in every message, help text and document.** `telegramcode` and `telegramCode`
  stay as aliases.
- **Global config: `~/.config/charness/.env`** (was `~/.config/telegramcode/.env`; the older
  `~/.config/telegram-code` too). Moved by the automatic migration below; by hand:
  `mv ~/.config/telegramcode ~/.config/charness`.
- **Default data dir: `~/.charness`** (was `~/.telegramCode`). An existing `~/.telegramCode` is kept while
  `~/.charness` does not exist; an explicit `DATA_DIR` is untouched. Moved by the automatic migration below; by
  hand, with the bot stopped and no agent running — or set `DATA_DIR` to the old path to keep it.
- **Hot-mode variables: `CHARNESS_HOT_RELOAD`, `CHARNESS_OPENCODE_PROCESS_FILE`** (were `TELEGRAMCODE_HOT_RELOAD`,
  `TELEGRAMCODE_OPENCODE_PROCESS_FILE`). The supervisor sets both; restart `charness hot` once after the update.
- **MCP client-id header: `x-charness-mcp-client-id`** (was `x-telegramcode-mcp-client-id`); the server accepts
  both.
- **OpenCode compaction plugin: `charness-compaction.js`** (was `telegramcode-compaction.js`); the old file is
  removed when the new one is installed.
- **Docker: image, service and container `charness`, `charness-main`**; mounts `/opt/charness`,
  `/home/charness`; restart command `charness-restart-bot`; compose variables `CHARNESS_DATA_DIR`,
  `CHARNESS_WORK_ROOT`. A running container of the old image is not affected; the new entrypoint accepts the old
  mount points and `telegramcode-restart-bot` still works.

### Added
- **Automatic migration at a cold start.** The bot moves `~/.config/telegramcode` (or the older
  `~/.config/telegram-code`) to `~/.config/charness` and the default `~/.telegramCode` to `~/.charness`, leaves a
  relative symlink at each old path (running agents and scripts keep working), renames `TELEGRAMCODE_*` keys to
  `CHARNESS_*` in the config file it moved (the original kept as `.env.bak`) and logs one `[migrate]` line per
  action. It runs under the instance lock before the state is loaded, only on the plain start and the hot
  supervisor's start (never on a worker reload), never for an explicit `DATA_DIR` or an `ENV_FILE` instance,
  and is idempotent. Details: [MIGRATION_RENAME_TO_CHARNESS.md](MIGRATION_RENAME_TO_CHARNESS.md#automatic-migration).
- `scripts/self-update.sh` names a newly added `MIGRATION_*.md` in its log.
- **Jira: an @-mention of the AI account in a comment wakes it to answer**, without the issue being handed over:
  it reads and checks, changes nothing, and its answer is a comment. On with a `trustedGroup` (only a trusted
  author and last editor count); `wakeOnMention: false` turns it off. See SETUP.md § Jira.
- **Jira: an answer notifies the person it is for** — it @-mentions the requester of a mention and the authors
  of the comments it replies to.
- **Answers are written briefly, in plain words, for a manager or QA** — on Jira issues and in Telegram topics
  alike.

### Changed
- Jira: a hand-over is noticed within 30 s by default (`pollIntervalSeconds` default 30, was 90).

### Fixed
- Jira: a mention no longer displaces a hand-over without a requester, and a superseded question no longer asks
  to assign the issue back.
- A Claude session adopted under the old data-dir path is no longer re-spawned as another account.

## 3.0.0 — 2026-10-07

**Published as `charness`.** The npm package is renamed from `telegramcode` to
`charness`, after the project. To move over:
`npm uninstall -g telegramcode && npm install -g charness`. The `telegramcode`
command, the `~/.config/telegramcode` config, the `~/.telegramCode` data dir and
the `TELEGRAMCODE_*` variables stay as they were, so an existing setup carries
over unchanged; `charness` is a new alias of the command.

### Added
- **Requests and answers.** A message, a voice note or a scheduled run opens a
  request; the agent answers it with the `answer_request` tool (progress,
  question or final), and every answer is pinned in the topic (only the latest
  stays pinned). An agent that ends its turn without answering is woken, and
  the operator is alerted when waking gives up. A usage-limit stop answers the
  open request.
- **`/verbosity` views**: Stream only, Stream + answers, Answers only. In
  Answers only, an agent that keeps writing after its final answer is reminded
  to send whatever matters.
- **Sleeping Claude conversations.** An idle json-stream conversation is
  compacted and its process stopped; the next message resumes it. A third
  Claude backend, per-turn, stops the process after every turn.
- **Compaction**: `/compact` on every agent backend, compaction on idle, the
  agent's own `compact_conversation` tool, and the summary posted to the topic
  on request (`/compact_summary`, off by default). Every compaction summary
  names the skills to load again.
- **Usage limits**: wait for the reset and resume by itself
  (`/auto_continue_limits`).
- **`/reminders`**: reminders the bot posts and pins itself, without an agent.
- **Watchdog checks**: `schedule_create` with a `checkCommand` runs a check on
  schedule and wakes the agent on the first failure.
- **`/timezone`**: one instance-wide time zone for schedules and timestamps.
- **`/model`**: a two-level picker with pages and per-provider disabling;
  the model and effort are shown when an agent starts or switches.
- **OpenCode `/connect`** works with ordinary providers.
- **Replies**: the replied-to message goes into the agent's prompt, and a
  replied-to photo, file or voice note is named with the bot's saved copy.
- **Voice**: transcription is retried after a timeout or a transient error.
- **`send_messages_to_user`**: each message may carry a file.
- **Jira Cloud connector** (`CONNECTORS=jira`): an issue assigned to the AI
  account becomes a request in its own session, and the answers come back as
  comments.
- **Docker**: the whole bot runs in one container (`docker/`).

### Fixed
- Many fixes in output streaming, session restore after a restart, OpenCode
  event routing and the Claude screen scrape; see the git history.

## Earlier changes, shipped in the 2.0.x packages

### Changed
- **`WORK_DIR` is no longer fatal.** Launch `telegramcode` from the parent
  folder containing your projects — that `$PWD` becomes the work root.
  `WORK_ROOT` is now an advanced override (services / containers where the
  process cwd can't be controlled); a stray legacy `WORK_DIR` is ignored, not a
  startup error.
- **`ALLOWED_GROUP_ID` is now optional.** Leave it empty to auto-pair with the
  first forum supergroup an admin contacts the bot from; set it only to pin a
  specific group before first contact.
- **OpenCode no longer interrupts a running turn for a new prompt.** A prompt
  sent while OpenCode is busy is queued by `prompt_async` and picked up promptly
  instead of aborting the live turn (which only lost work). Claude keeps its
  Escape-and-wait — its TUI ignores typed input mid-turn.
- **Bot UI language is resolved per Telegram chat.** A `/language` override wins,
  otherwise the bot uses Telegram `language_code`, then the last seen chat
  locale, then English; the old global env language knob is removed.

## 2.1.0 — 2026-05-13

**Audit fixes release.** Full repo audit (50 findings across security,
concurrency, resource handling, error contracts, infra) closed in 20
focused commits. See `agent/tasks/actual/2026-05-13-audit-fixes.md` for
the full plan; highlights below.

### Security
- **Two RCEs closed** in `claudeCliAdapter`: `sendInput` and
  `startSession`/`resumeSession` built tmux command lines via
  `execSync` with `JSON.stringify`-interpolated user input, letting any
  allowed user run arbitrary host commands via `$(…)` / backticks in a
  thread message. Reroute all tmux calls onto the argv-based helper;
  single-quote every element of the final `tmux new-session` shell
  command (S1).
- **Forum-topic auth bypass** closed: `forum_topic_created` /
  `_closed` / `_reopened` are now gated on `ALLOWED_USERS`, not just
  the chat allowlist. A non-allowed admin previously could rename a
  topic to fuzzy-match a sensitive WORK_ROOT subdir and have the next
  allowed-user message launch an agent there (S2).
- **OpenCode SSE cross-thread events**: `permission.asked` and
  `question.asked` events without `sessionID` used to fan out to every
  active thread, auto-approving permissions and stacking duplicate
  questions. Now any event without a `sessionID` is dropped (S5).
- **SSRF guard** on `OPENCODE_URL` (loopback by default, opt in with
  `OPENCODE_ALLOW_REMOTE=1`); 30 s timeout on every fetch; abortable
  SSE reader; 10-minute wall-clock cap on SSE reconnect (S7).
- **Docker hardening**: drop `user: root`, `cap_drop: [ALL]`,
  `security_opt: no-new-privileges`, bounded `mem_limit`/`pids_limit`,
  healthcheck. `.docker-entrypoint.sh` uses `runuser -- "$@"` instead
  of `su -c "$*"` so argv stays argv. claude-code install moved to
  build time with a pinned version (S16).

### Bugs
- `resume_<idx>` callback: full session id is recovered from a
  per-thread map instead of being truncated into callback_data, which
  used to make OpenCode resume target a non-existent id (S4).
- Pinned-banner pipeline serialised per key so concurrent adapter
  events can't stack duplicate pinned messages (S6).
- OpenCode lifecycle: per-key serialisation of start/stop, cleanup of
  `statusDebounceTimer` and `reconnectTimer` on stop, explicit
  teardown of every session after `restartServer` (S8).
- Claude adapter: auto-Enter / auto-Accept timers tracked + cleared on
  stop; `pollOutput` uses self-rescheduling `setTimeout` with
  re-entrancy guard; `adoptExistingTmuxSession` rejects zombie panes
  with no live child; capture-pane scrollback raised to 2000 lines (S9).
- `/clear` snapshots message ids under `state.withLock` so agent
  messages pushed mid-deletion can't slip out of tracking (S11).
- `/output` flips `markNeedsNewMessage` and surfaces "+N more chunks
  omitted" instead of silently dropping (S11).
- `/new` routes through `applyBinding` so collision warnings reach the
  new thread (S11).
- `switchThreadAdapter` clears the previous adapter's stored session id
  so post-restart reattach doesn't pick the wrong adapter (S12).
- In-memory per-thread maps GC'd against `state.json` every 60 s so
  orphan entries from UI-deleted topics don't linger (S13).
- Numeric model-selection reply unconditionally returns; previously
  fell through to NL-start + agent-forward when `setModel` was absent
  (S12).
- `downloadFile` capped at 5 redirects with 20 s `setTimeout`;
  `transcribeAudio` got the same timeout and a proper error handler
  installed before `form.pipe(req)`. Voice file URL now built via
  `ctx.telegram.getFileLink` so the bot token isn't materialised in a
  JS string (S14).

### Contracts
- `AgentAdapter` events documented: `startSession` throws on failure,
  `error` is for async failures after a successful start, `closed` is
  unsolicited death, `stopped` is explicit teardown. Claude's two
  start paths now throw + clean up. `setModel` unified to
  `Promise<string | null>`. OpenCode SSE giveup emits `closed` so the
  bot wipes persisted ids (S10).

### Hygiene
- `tsconfig.json`: `noUnusedLocals`, `noUnusedParameters`,
  `noFallthroughCasesInSwitch`, `noImplicitOverride`,
  `exclude: src/__tests__/**`.
- `package.json`: drop `ts-node`, move `typescript` to devDeps,
  `private: true`, `engines.node >=22`.
- `BOT_LANG` lowercased + trimmed with a warn on unknown values.
- 19 hardcoded English `ctx.answerCbQuery` strings migrated to a new
  `cb.*` namespace in i18n.
- `.env.example` no longer leaks the author's home path; the two-
  instance example uses `REPLACE_ME` so a copy-pasted file fails
  validation visibly.
- DATA_DIR resolved via `resolveDataDir()` everywhere; previously the
  two adapters dropped state files in `$HOME` instead of `DATA_DIR`,
  breaking two-instance isolation (S3).

### Tests
- 13 new tests: i18n placeholders + fallback (S19/#50), agent NL
  trigger parser extracted into `src/agentTrigger.ts` with full ru/en
  coverage (S19/#25), state.json forward-compat round-trip with an
  unknown future field. 98 tests passing (R9/R10 still skipped).

### Deferred
- `noUncheckedIndexedAccess` in `tsconfig.json` (106 errors fallout —
  needs a careful per-site task).
- Complete MarkdownV2 escaper (regression risk).
- bot.ts test coverage (3300 LOC — separate task).

## 2.0.0 — 2026-05-12

**Breaking release.** The bot now routes through a Telegram forum
supergroup with one topic per task; the 1.x "one bot = one private chat
= one folder" mode is removed. See [Migration](README.md#migration-from-1x).

### Added
- **Forum-supergroup routing.** `ThreadKey = (chatId, threadId)` is the
  routing key everywhere; threads are bound to subfolders of `WORK_ROOT`
  and run their own `claude` or `opencode` session in parallel.
- **Persistent state** (`src/state.ts`) — `${DATA_DIR}/state.json` with
  atomic writes (write tmp → fsync fd → rename → fsync parent dir),
  per-key async-lock for concurrent `/bind`, corrupted-file archival to
  `state.json.corrupted-<ts>` with a fresh restart, debounced saves with
  immediate flush on critical paths.
- **Restart-safe sessions** — claude tmux sessions named
  `claude-${chatId}-${threadId}` are re-adopted on boot via
  `tmux ls`; opencode SSE streams are reopened from persisted
  `opencodeSessionId`. Orphan tmux sessions are killed.
- **Per-thread Claude session id** — `crypto.randomUUID()` →
  `claude --session-id <uuid>` on a fresh start, `--resume <uuid>` on
  resume. Fixes the 1.x picker hang.
- **MCP hierarchy** — user (`~/.claude/settings.json`) /
  group (`${DATA_DIR}/mcp.json`) /
  project (`${workDir}/.mcp.json`) /
  thread (`${DATA_DIR}/threads/<key>.json`). `${VAR}` placeholders are
  expanded by the bot before claude sees the config; tmp files are
  written `0600` and cleaned up on `stopSession`.
- **Commands.** `/bind`, `/unbind`, `/where` (per topic);
  `/ls`, `/list`, `/new`, `/status` (global), `/doctor`, `/mcp`,
  `/whoami`, `/version`, context-aware `/help`, `/stop-all`.
- **Path traversal protection** — NFC normalisation, control-char
  rejection, `realpathSync` + strict containment, symlink-out rejection,
  `/bind .` rejection.
- **Auto-welcome** when the bot is added to a forum supergroup, and
  rich post-bind welcome with CLAUDE.md / .mcp.json / git stats.
- **Token-bucket rate limiter** — 1 token/sec per chat, burst 5,
  layered with reactive 429-retry. Prevents the multi-thread N-msg/sec
  storm that would otherwise breach Telegram's per-chat budget.
- **i18n** — `BOT_LANG=ru|en` (default ru) via `src/i18n.ts`.
- **Two-instance docker-compose** (`examples/docker-compose.yml`) — pet
  + work, isolated `DATA_DIR`, group, token, `OPENCODE_URL` port.
- **Test suite** — `yarn test` (node:test + tsx). 54 tests cover R1
  (ThreadKey round-trip), R2 (gating matrix), R3 (path-traversal
  corpus), R4 (legacy file migration), R5 (concurrent state writes),
  R6 (corrupted state archival), R7 (rate-limit token bucket + 429
  retry), R8 (send-error classification).

### Changed
- **`WORK_DIR` → `WORK_ROOT`.** `WORK_DIR` is now fatal — bot fails to
  start with a migration hint. `WORK_ROOT` points at the *parent* folder
  containing your projects.
- **`ALLOWED_GROUP_ID` is required.** Without it the bot has no idea
  which forum supergroup to listen to.
- **`DATA_DIR`** — single-instance default `~/.telegramCode`, mandatory
  for two-instance setups.
- **`--dangerously-skip-permissions`** hardcoded for symmetry with
  opencode's auto-approve.
- **`/clear`** scoped to the current thread (uses persisted message ids),
  chunked at 100 per call, surfaces the Telegram 48 h limit.
- **README** rewritten end-to-end around forum supergroup setup,
  troubleshooting, MCP hierarchy, two-instance compose, migration.

### Removed
- One-bot-per-private-chat mode and `WORK_DIR` env var.
- Legacy `~/.telegram-bot-messages.json` (renamed to `.bak` on first
  start; no message-id migration into the new schema).

### Deferred (Phase 9+)
- `/mcp-add`, `/mcp-remove`, `/mcp-restart` UI commands.
- OpenCode per-thread MCP override.
- Routines / opencode-scheduler integration (`/schedule`,
  `/schedule-cloud`) — Phase 8.
- Claude Code hooks integration + `--input-format stream-json`
  rewrite — Phase 9.

### Stage 7 polish (shipped 2026-05-12)
- Per-thread pinned status banner (`📁 subdir · agent · model ·
  state`) — edits in place on every adapter lifecycle event,
  unpinned on `/unbind`.
- Fuzzy auto-bind on `forum_topic_created` — separator drift
  (`my-api` ↔ `my_api` ↔ `my api`) is folded alongside case + NFC.
- `/bind` keyboard pagination at 20 folders/page with
  `[⬅️ Prev] [N/M] [Next ➡️]` nav row; `WORK_ROOT` listing cap
  raised 50 → 200.
- R9 (tmux re-attach) and R10 (claude `--resume` on bogus UUID)
  filed as documented skip-tests pending an integration harness.

### Migration
1. Stop the 1.x bot.
2. Create a forum supergroup, add the bot, follow
   [README Quick Start](README.md#2-create-the-forum-supergroup).
3. Rename `WORK_DIR` → `WORK_ROOT` and point at the parent folder.
4. Add `ALLOWED_GROUP_ID` (find it via `/whoami` in the group).
5. Set `DATA_DIR` if you run multiple instances on one host.
6. `docker compose up -d`.

The legacy `~/.telegram-bot-messages.json` is moved to `.bak` on first
start; message-id history does not migrate.
