---
title: Ask about all your projects at once
description: One question touches two projects, and each has a topic of its own.
group: Many projects at once
since: 4.17.0
features:
  - 4.17.0#general-is-now-a-chat-with-an-agent
published: 2026-12-31
updated: 2026-12-31
next:
  - [Who can use the agent](https://github.com/olosegres/charness/blob/main/docs/commands.md#access)
---
You changed the sign-in screen on the website. Does the mobile app handle the callback the same way? Each project has its own
topic and its own agent, and neither agent has the other's code in front of it. So you ask twice, then paste both answers into a third
chat to compare them.

Ask once in General. Its agent works in the folder that holds all your projects, so it can open both and compare them itself.

![A question about the website and the mobile app in General, and one answer that names the file and function in each and a difference between them](both-projects-answered.png)

## Compare two projects in General

1. Open **General** in your Telegram group and start an agent:

   ```
   /claude
   ```

   `/opencode` works too. You don't bind a folder here. The bot answers with the folder it chose, marked «(root)»: the one you
   started Charness from, with your projects inside.

   ![General after /claude: Claude Code is ready in the root folder](general-start.png)

2. Ask, and name the projects the way their folders are named. For the sign-in question:

   ```
   Where do the website and mobile app handle the sign-in callback? Give me the file and function for each. Don't edit anything.
   ```

3. Follow up in the same chat. In the run above the agent noticed that the mobile app skips a check the website makes, so a good next
   message is «Show me both places side by side».

4. Make the change in the project's own topic. The agent there works in that one folder, and the conversation about the fix stays
   with the project.

## Watch for

- The agent in General can change files in every project, including one where another agent is working right now. Say «Don't edit
  anything» when you only want an answer.
- People on General's `/access` list can talk to this agent, and so reach every project. Look at the list before you add anyone.
- The bot's own notices also arrive in General. The agent doesn't see them unless you reply to one.
