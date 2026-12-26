---
name: charness-delegate-claude
description: "In a Charness-run session, use to launch, watch, finish and resume a builder, test runner, reviewer, investigator or planner as a detached `claude -p` process instead of an in-process sub-agent: the account from claude_profiles, the role's model and effort, a full-privilege worker with deny rules, its event log, the bot watch check, resuming the same session. Load charness-orchestration first."
---

# Detached Claude Code worker (Charness session)

A worker is `claude -p`: one turn per process, the conversation kept between runs by its session id. Load
`charness-orchestration` first — it holds the watch check this skill arms (the delivery loop is in the session's
general manager skill, else in `charness-delivery-loop`). Load it beside the general delegate skill `delegate-claude`
when the session lists it, never instead of it: that one keeps the role policy (model and effort per role); this one
wins on the launch, the account, detaching and the watch.

## Account, model, effort

- The account is `charness-orchestration` § Accounts and usage limits: call `claude_profiles` first — never launch or resume a worker
  without it — and start the worker with the `CLAUDE_CONFIG_DIR=<dir>` its first line names (the default profile: nothing, or the `env -u CLAUDE_CONFIG_DIR` it names)
  and the answer's `workerEnvironment`; without it the worker drains YOUR account. A `start it with: --settings '…'` line → put
  that flag on the launch line as it is, else a setting of the machine may replace the account's sign-in. Claude Code reads only the
  LAST `--settings`: never add a second one.
- Confirm the login under that directory, with the same flag: `env -u ANTHROPIC_API_KEY claude --settings '…' auth status --text`.
- The first `system`/`init` event must name the requested model; on a mismatch stop the worker and tell the user.

### Model and effort

The first of these that names the worker's model decides its CLI, model and effort together:

1. what the user named for this worker — in the conversation, the plan, the brief or their own always-loaded
   instructions — or an agent `.md` frontmatter;
2. a general delegate skill the session lists that names this role's model or effort (what it leaves out is the
   model's own default);
3. the launch the first line of `claude_profiles` asked with the worker's `role` opens with (the tool says what each role
   covers): the bot's default — your own instructions win; an `opencode run` launch → launch it with `charness-delegate-opencode`;
4. the role cannot run here (its first line says why), or the tool refuses `role` → the CLI, model and effort this conversation runs on.

A NEW worker, a hand-over included, takes what this order gives now; a resumed one keeps its first run's model and
effort (a change empties its prompt cache) — ask `claude_profiles` with that model, not the role.

## Launch

0. Call `claude_profiles` first (§ Account, model, effort) — never launch or resume a worker without it.
1. Make a private run directory (an absolute path: a resume starts from the checkout), generate a UUID for the
   session, write the brief into `<run-dir>/brief.md`: the task and its context (the worker does not see this
   conversation), the skills it must load by name, every resource another live process holds, and "report every
   changed file and how you verified".
2. Run it in the target checkout:

```bash
setsid nohup env -u ANTHROPIC_API_KEY CLAUDE_CONFIG_DIR="<dir>" CHARNESS_CONVERSATION_ID="<mark>" \
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 BASH_MAX_TIMEOUT_MS=7200000 \
  claude -p --session-id "<uuid>" --model "<model>" --effort "<effort>" \
  --settings '<json>' --dangerously-skip-permissions \
  --disallowedTools Agent "Bash(git push *)" "Bash(git reset --hard *)" "Bash(git clean *)" "Bash(git branch -D *)" \
  --output-format stream-json --verbose --include-partial-messages \
  < "<run-dir>/brief.md" > "<run-dir>/events.jsonl" 2> "<run-dir>/stderr.log" &
echo $! > "<run-dir>/pid"
printf '%s\n' "<uuid>" > "<run-dir>/session"
```

- For the default profile leave out `CLAUDE_CONFIG_DIR=…`, or put `-u CLAUDE_CONFIG_DIR` behind the first `env -u …` when the first
  line says so; no `--settings` line in the answer → leave out the flag. `CHARNESS_CONVERSATION_ID` is the answer's `workerEnvironment`: it
  counts the worker as this conversation's (leave it out when the answer carries none).
- `setsid nohup` detaches the worker from your process, so the bot stopping your idle process never ends it.
- `--disallowedTools` takes several values, so an option must follow it, never the prompt.
- `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` stops the worker from backgrounding a run that would die when its turn
  ends; `BASH_MAX_TIMEOUT_MS` lets one foreground command run up to 2 hours. Longer work → split it.
- Full privileges with deny rules, never a restricted allowlist: a refused ordinary command ends the worker's
  turn early.
- A checkout below the folder that holds `.claude/skills` does not see those skills, nor does a worker started above
  it (skills in a subfolder of the checkout, e.g. a repository root whose agents work in one of its folders): add
  `--add-dir "<that folder>"` and check that the `init` event's `skills` lists every skill the brief names.
3. Check the PID: `ps -o args= -p "$(cat "<run-dir>/pid")"` must show `claude -p … <uuid>`. If it does not (the CLI
   handed over to a new process), take the newest match, `pgrep -n -f "^claude -p .*<uuid>"`, and write that one PID
   into the pid file. `$!` is often the wrapper shell that started it, gone a moment later: wait about 2 seconds after
   the launch, check, and never arm the watch on a PID this check has not confirmed. Neither finds it → the worker
   died at start: read `stderr.log` and the log, fix the cause and relaunch.
4. Record the UUID (it is in `<run-dir>/session`), the profile name you launched on, the checkout and the run directory
   in the plan, then arm the watch check from `charness-orchestration` with this PID and run directory.

## Watch and finish

- Progress: `python3 <this skill's base directory>/summarize-events.py <run-dir>/events.jsonl` — the tools it ran
  last, its last words, the final result, the account's usage windows.
- A quiet log alone does not prove a hang: look at the last tool call and API retries before stopping a worker.
- Done means ALL of: a final event `"type": "result"` with `"is_error": false`, the task's actual output in it,
  and the process gone. `"subtype": "success"` alone is not enough — it also appeared on an auth failure.

## Resume

- Confirm the old PID is gone, then repeat the launch with `--resume "<uuid>"` instead of `--session-id`, a new
  brief and new log files (`events-2.jsonl`, …), `touch "<run-dir>/watch-armed"` (the run directory is reused, so the
  marker of the first run is old) and arm a new check. Never `--continue` or `--fork-session`.
- Start it in the SAME checkout as the first run, in the same command: `cd "<checkout>" && setsid nohup …`. Your
  shell's working folder may have been reset since, and elsewhere the CLI may not find the session or loads another
  folder's rules. `$!` is then the shell running that line at best: the PID check of step 3 applies. Check that the
  new `init` event's `cwd` is the checkout; another folder → stop the worker and resume it from the checkout.
- `<uuid>` comes only from `<run-dir>/session` or the `session_id` of the first (`system`/`init`) event of the first
  run's log — never from memory or a shortened prefix.
- Keep the model, effort and flags of the first run.
- The account of a resume — where it runs, a hand-over to a NEW worker, a run stopped by a usage limit — is
  `charness-orchestration` § Accounts and usage limits: every resume, the limit-stop one too, asks with `resumeSessionId`
  (`<uuid>`). Launch under the `CLAUDE_CONFIG_DIR` the answer names (a hand-over: the one the NEW worker's own ask names, never
  this answer's) and record that account's id.
- To stop a worker: confirm the PID is that worker (`ps -o args= -p <pid>`), `kill -TERM <pid>`, confirm it is
  gone. Never kill by name, never a process you did not start.
