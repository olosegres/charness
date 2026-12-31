---
title: Keep working when a Claude limit runs out
description: The limit hits in the middle of a task, and the agent stops until the reset.
group: Limits and accounts
since: 4.5.0
features:
  - 4.5.0#accounts-keeps-any-number-of-accounts-side-by
  - 3.7.0#switching-to-the-next-entry-of-the-fallback
  - 3.3.0#the-fallback-setup-is-its-own-screen-limits-autoswitch
  - 3.3.0#limits-is-a-switch-board-every-account-and
published: 2026-12-31
updated: 2026-12-31
next:
  - [How automatic switching picks an account](https://github.com/olosegres/charness/blob/main/docs/commands.md#fallback-models-and-automatic-switching)
---
You give Claude a big task and go to bed. At two in the morning the subscription hits its limit, halfway through the fix. You wake up
to a half-edited project, and the limit has long since reset.

If you have a second Claude subscription, a work one for example, Charness can move the conversation there and tell Claude to continue.
With one subscription, it waits for the reset and continues then.

![A task to fix invoice tax; the bot says that the account Main hit its limit and the topic continues on Work; then Claude reports the fix and the passing tests](switched-and-finished.png)

## Add the second account

1. In any topic, send `/accounts` and tap **➕ Add**, then **Claude Code · subscription**.

2. Send a name for it, such as `Work`. The bot posts a sign-in link.

3. Open the link in a private browser window. Your usual window is probably signed in to the first account, and you would add that one
   again. Sign in as the second account and paste the code back into the topic.

4. Send `/limits_autoswitch` and tap **🔄 Fill from connected**. Both accounts appear in the list, and a topic that hits a limit goes
   to the first one with room. Check that **Auto switch** and **Wait for reset** say ON, as they do unless somebody turned them off.

   ![The automatic switching screen: Claude Main first, Claude Work second, auto switch and wait for reset both on](both-accounts-in-the-list.png)

5. Work as usual. At a limit the topic gets one line that names both accounts and the time of the reset.

## Go back to the first account

After the reset the topic stays where it is. Send `/limits` and tap the account you want. The conversation comes along.

![The limits screen: Main is at its limit until 12:00, and the topic runs on Work](limits-board.png)

## Watch for

- When every account in the list is at its limit, the topic waits for the one that resets first and goes on there.
- Work that moves to the second account spends that account's limit too. The order of the list only says where a topic goes after a
  limit. To choose the account that is spent first, tap it in `/accounts`: in General for every topic without an account of its own,
  in a topic for that topic alone.
- You can add an OpenCode model to the same list. Claude's conversation then goes over in a shortened form, so the new agent knows
  less of what was said.
