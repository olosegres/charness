---
title: Run Claude Code on your own server and drive it from your phone
description: You close the laptop, and the agent stops with it.
group: Start here
published: 2026-12-31
updated: 2026-12-31
next:
  - [Set up voice messages](https://github.com/olosegres/charness/blob/main/SETUP.md#voice-input)
  - [All commands](https://github.com/olosegres/charness/blob/main/docs/commands.md)
---
Claude is ten minutes into a task and you have to leave. You close the laptop, the laptop sleeps, and the work stops where it was. In
the evening you open the lid and find the same half-finished answer.

Put Claude Code on a server that stays on, and talk to it from Telegram. Charness runs there next to your projects and gives each one
its own topic in a group.

![A request in Telegram to add opening hours to a contact page, and Claude's answer that the page has them](task-done.png)

You need a server with Ubuntu that you can log in to over SSH, and a Claude subscription. The bot runs Claude under that subscription,
as a terminal would.

## Prepare the server

1. Log in as root and make a user for the agent. Don't run it as root: Claude Code refuses to work without permission prompts there,
   and Charness starts it that way.

   ```bash
   adduser dev
   usermod -aG sudo dev
   ```

   If your server accepts only SSH keys, let the new user in with the same key:

   ```bash
   rsync -a --chown=dev:dev ~/.ssh ~dev/
   ```

   Then log out and log in again over SSH as `dev`.

2. Install the tools. Charness runs Claude inside `tmux`, and one of its parts is compiled during the installation:

   ```bash
   sudo apt update && sudo apt install -y tmux git curl build-essential python3
   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.8/install.sh | bash
   ```

   Log in once more so that `nvm` is found, then:

   ```bash
   nvm install 22
   npm install -g charness @anthropic-ai/claude-code
   ```

3. Sign Claude in. Open the link it prints on any device and paste the code back:

   ```bash
   claude auth login
   ```

4. Clone your projects into one folder:

   ```bash
   mkdir -p ~/projects && cd ~/projects
   git clone <your repository>
   ```

## Make the bot

1. In Telegram, open [@BotFather](https://t.me/BotFather), type `/` and choose **newbot**. Answer its questions about the name and copy
   the token it gives you.

2. Send `/start` to [@userinfobot](https://t.me/userinfobot). It answers with your numeric Telegram id.

3. On the server, put the token and your id where Charness reads them:

   ```bash
   mkdir -p ~/.config/charness
   nano ~/.config/charness/.env
   ```

   The file needs two lines:

   ```ini
   TELEGRAM_BOT_TOKEN=<your token>
   OWNER_USER_ID=<your id>
   ```

   Don't skip the second one. With it, only you can connect the bot to a group. Without it, the bot belongs to the first group it is used
   in, and if that group is a stranger's, they can run commands on your server.

4. Make Charness a service, so that it survives a closed SSH window and a reboot. Create the file:

   ```bash
   mkdir -p ~/.config/systemd/user
   nano ~/.config/systemd/user/charness.service
   ```

   and paste this:

   ```ini
   [Unit]
   Description=Charness

   [Service]
   WorkingDirectory=%h/projects
   ExecStart=/bin/bash -c 'source %h/.nvm/nvm.sh && exec charness'
   KillMode=process
   Restart=on-failure
   RestartSec=10

   [Install]
   WantedBy=default.target
   ```

5. Start it:

   ```bash
   systemctl --user daemon-reload
   systemctl --user enable --now charness
   sudo loginctl enable-linger "$USER"
   ```

   The last line lets it start after a reboot without anyone logging in. The bot's log is `journalctl --user -u charness -f`.

## Talk to Claude from your phone

1. From the Telegram account whose id you gave, create a group, add your bot and turn on **Topics** in the group's settings. Make the bot
   an admin with the rights to manage topics, pin messages and delete messages.

2. Create a topic with the same name as a project folder. The bot finds the folder by itself:

   ![A new topic named bakery-site: the bot has bound it to the folder of that name and offers to start Claude](topic-bound.png)

   With another name, send `/bind` in the topic and pick the folder.

3. Tap **▶️ Claude** or send `/claude`, then write what you want done, as in the first picture. Now lock the phone. The answer will be in
   the topic when you come back.

## Watch for

- Every admin of the group can give the agent commands, and it runs commands without asking you first. Whatever the
  user `dev` can do on the server, it can do too. Keep the group to people
  you trust with the server.
- Don't start a second copy of the bot with the same token, on the laptop for example. Telegram gives each message to only one of them.
- The bot connects to Telegram by itself, so it needs no open port. Your SSH access is still yours to protect.
