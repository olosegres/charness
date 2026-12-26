/**
 * @description The skills Charness ships to its agents (`agent-plugin/`): the plugin manifest names the plugin
 * `charness`, every skill folder holds a `SKILL.md` whose frontmatter `name` equals the folder (OpenCode names a
 * skill by the frontmatter, Claude Code by the folder — they must agree) and carries the `charness-` prefix
 * (OpenCode has no namespaces: an unprefixed name would replace a project's own skill of that name), every skill has a
 * description (OpenCode hides a skill without one), and nothing in the folder holds a real-looking identifier
 * (the repository is public).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
  workerWatchArmedFileName,
  workerWatchCheckCommand,
  workerWatchCheckCron,
  workerWatchStatusArguments,
  workerWatchUnreportedMinutes,
} from '../scheduler/workerWatch';
import { answeredViaMcpFinalText } from '../scheduler/sentReplyRule';

const pluginDir = path.resolve(__dirname, '..', '..', 'agent-plugin');
const skillsDir = path.join(pluginDir, 'skills');
const expectedSkillNames = ['charness-delegate-claude', 'charness-delegate-opencode', 'charness-delivery-loop', 'charness-orchestration'];
/** The Agent Skills limits OpenCode applies: lowercase words joined by single hyphens, at most 64 characters. */
const skillNamePattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const maxSkillNameLength = 64;
const maxDescriptionLength = 1024;
const frontmatterPattern = /^---\n([\s\S]*?)\n---\n/;
/** Shapes of real instance identifiers: a home folder other than the placeholder `/home/user`, a private-chat link, a
 * supergroup id, an e-mail address. */
const realIdentifierPatterns = [/\/home\/(?!user\b)[a-z]/, /\/Users\/(?!user\b)[a-z]/, /t\.me\/c\//, /-100\d{7,}/, /[\w.+-]+@[\w-]+\.[a-z]{2,}/i];

type SkillFrontmatter = { name: string; description: string };

function readFrontmatter(skillFile: string): SkillFrontmatter {
  const match = frontmatterPattern.exec(fs.readFileSync(skillFile, 'utf8'));
  assert.ok(match, `${skillFile} starts with a frontmatter block`);
  const fields = new Map<string, string>();
  for (const line of match[1].split('\n')) {
    const separator = line.indexOf(':');
    if (separator > 0) fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim().replace(/^"(.*)"$/, '$1'));
  }
  return { name: fields.get('name') ?? '', description: fields.get('description') ?? '' };
}

function readSkill(folder: string): string {
  return fs.readFileSync(path.join(skillsDir, folder, 'SKILL.md'), 'utf8');
}

function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(entryPath) : [entryPath];
  });
}

describe('agent-plugin', () => {
  test('the manifest names the plugin charness — the namespace Claude Code lists the skills under', () => {
    const manifest: { name?: string } = JSON.parse(fs.readFileSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'charness');
  });

  test('it ships exactly the orchestration add-on, the fallback delivery loop and the two delegate skills — no skill that is itself a manager', () => {
    const folders = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    assert.deepEqual(folders.sort(), expectedSkillNames);
  });

  for (const folder of expectedSkillNames) {
    test(`${folder}: frontmatter name = folder, charness- prefix, a description within the limits`, () => {
      const { name, description } = readFrontmatter(path.join(skillsDir, folder, 'SKILL.md'));
      assert.equal(name, folder);
      assert.ok(name.startsWith('charness-'), 'prefixed: OpenCode has no namespaces');
      assert.match(name, skillNamePattern);
      assert.ok(name.length <= maxSkillNameLength);
      assert.ok(description.length > 0, 'OpenCode never lists a skill without a description');
      assert.ok(description.length <= maxDescriptionLength, `${description.length} characters`);
    });
  }

  test('charness-orchestration carries the bot\'s worker watch recipe verbatim — the one the bot\'s own tool texts teach', () => {
    const text = readSkill('charness-orchestration');
    assert.ok(text.includes(workerWatchCheckCommand), 'the checkCommand');
    assert.ok(text.includes(`cron \`${workerWatchCheckCron}\``), 'the cron');
    assert.doesNotMatch(text, /isPinSilent/, 'the pin argument is gone: nothing a check posts is pinned');
    assert.ok(text.includes(`\`${workerWatchStatusArguments}\``), 'the status arguments: the bot posts the topic\'s status line itself');
    assert.match(text, /Never arm a schedule of your own for status lines/);
  });

  test('charness-orchestration teaches the third watch signal: touch the marker right before arming (a resume too), 2 h 30 min without a report, keep the SAME check when the worker is fine, and what the missing-marker code means', () => {
    const flat = readSkill('charness-orchestration').replace(/\s+/g, ' ');
    assert.equal(workerWatchUnreportedMinutes, 150, 'the «2 h 30 min» the skill and the topic sentence say');
    assert.ok(flat.includes(`\`touch "<run-dir>/${workerWatchArmedFileName}"\``), 'the touch before the check is armed');
    assert.match(flat, /It fails on ANY of three signals: the worker's process is gone, nothing in its run directory changed for 45 minutes, or the watch was armed 2 h 30 min ago/);
    assert.match(flat, /The third signal counts from the age of `<run-dir>\/watch-armed`: `touch` it right before you arm the check — also when you resume a worker and arm a new check on its reused run directory, where the marker of the first run is old\./);
    assert.match(flat, /A check alerts once per failing episode and passes again when its tests do: after you looked at a worker that is fine, `touch` the marker again and KEEP the same check — it passes at its next run and watches on \(the topic reads «Worker … is working again»\); never arm a second one beside it\./);
    assert.doesNotMatch(flat, /a check fires only once/i, 'the old reason was wrong: a check alerts once per failing episode');
    assert.match(flat, /A run directory without that file fails at the first run with its own exit code 4 \(the topic reads «Check fired», the output «watch-armed: missing»\): `touch` it and the check passes again\./);
    assert.ok(flat.includes('[ -e "<run-dir>/watch-armed" ] || { echo "<run-dir>/watch-armed: missing, touch it when you arm the watch"; exit 4; }'), 'the missing marker has its own code, judged before the age');
    assert.match(flat, /«… running 2 h 30 min without a report»/, 'the sentence the topic reads');
    assert.match(flat, /One check may cover several runs of one step .* The `watch-armed` marker of the third test goes in the first of them\./, 'a watch over several runs keeps one marker');
    assert.match(flat, /running 2 h 30 min without a report → look at what it is doing now and step in, or, when it is fine, `touch` the marker and KEEP this check \(do not cancel it\)/);
    assert.match(flat, /Then cancel the check \(`schedule_list` → `schedule_cancel`\) — unless you kept it for a worker that is fine/, 'the cancel step does not contradict keeping the check');
    assert.doesNotMatch(flat, /checking the same two signals/);
    assert.doesNotMatch(flat, /etimes/, 'a macOS ps may lack it: the clock is the marker');
  });

  test('charness-orchestration, in a Jira issue: the same watch tools, nothing posted on the issue, answer progress and END the turn, answer a wake only with a result, a finished request\'s jobs are cancelled — and no polling', () => {
    const flat = readSkill('charness-orchestration').replace(/\s+/g, ' ');
    const section = flat.slice(flat.indexOf('## A tracker conversation (Jira)'), flat.indexOf('## Closing a task that ran on a runner'));
    assert.ok(section.length > 0, 'the section exists');
    assert.match(section, /The same tools and the same watch recipe as in a topic/);
    assert.match(section, /the bot posts NOTHING there for a scheduled run, a check or a status/);
    assert.match(section, /answer `answer_request` kind `progress` .*, then END your turn\. Do not poll the worker\./);
    assert.match(section, /kind `progress` \(what runs, where — its link — and when it should end, never only «I'll report when it finishes»\)/, 'a progress note says what to expect');
    assert.match(section, /At a wake read the worker's result first and decide as above; never give a `final` answer with a run you have not read\./);
    assert.match(section, /it resumes you in THIS issue, behind a header that names the request open then/);
    assert.match(section, /A new comment on the issue reaches you at the bot's next poll of the issue, asleep or not; while a turn runs it waits up to 10 minutes for it to end, then joins it\./);
    assert.match(section, /Answer the request the header names \(`answer_request` with that id\) only with a result the requester needs/);
    assert.match(section, /A wake you handled with nothing to report ends silently: no comment, no "still waiting"\./);
    assert.match(section, /The exception is a header that says the request still owes the requester an answer\s+\(a comment the bot lost track of\): answer it in this turn\./);
    assert.match(section, /A header that says `no request is open`: the request you armed the job under is finished\. An answer to it still becomes a comment but hands nothing back/);
    assert.match(section, /cancel the job \(`schedule_cancel`\) if it served only that request/);
    assert.match(section, /A watchdog meant to outlive the work \(a health check, a daily job\) is armed and then the request is answered `final`: the job keeps running and its fires say `no request is open`, or ride\s+the request open at the time \(a later hand-over, a mention: answer that request only with what its requester must know, not about the\s+job\)\./);
    assert.match(section, /task-agent slot taken for as long as the job lives/);
    assert.match(section, /its path in `answer_request`'s `files`/, 'the file note stays');
    assert.doesNotMatch(flat, /There are no `schedule_\*` tools|nothing will wake you|Do not end your turn while a worker runs|foreground polls/, 'the polling paragraph is gone');
  });

  test('charness-orchestration tells a Jira agent that nothing reminds it on a clock: a note with nothing armed gets one nudge, the next such turn end gives the request up', () => {
    const flat = readSkill('charness-orchestration').replace(/\s+/g, ' ');
    const section = flat.slice(flat.indexOf('## A tracker conversation (Jira)'), flat.indexOf('## Closing a task that ran on a runner'));
    assert.match(section, /Nothing reminds you on a clock\. A turn that ends with the request open, a `progress` note sent and nothing set to wake you \(no watch or job under it, no background work of yours running\) gets ONE nudge from the bot;/);
    assert.match(section, /if your next turn ends the same way — another note, or silence — the request is given up: the issue gets a comment that you stopped, and a hand-over goes back to its requester\./);
    assert.match(section, /So end a turn with kind `final`, with `question`, or with a watch armed for what you wait on\./);
    assert.match(section, /Your own background work holds the request for at most 6 hours from your last prompt or reminder \(your own turns and notes do not extend it\), and never while a requester's comment waits for your answer\./);
  });

  test('charness-orchestration lets a scheduled run\'s header that asks for an answer only with a result go unanswered — a woken agent with nothing to report ends silently, in a topic too', () => {
    const flat = readSkill('charness-orchestration').replace(/\s+/g, ' ');
    const section = flat.slice(flat.indexOf('## Talking to the user'), flat.indexOf('## ', flat.indexOf('## Talking to the user') + 3));
    assert.match(section, /A header that says to answer only when you have a result \(a scheduled run\) may be left unanswered: with nothing to report, end the turn silently\./);
    assert.match(section, /Never say “I'm watching” or promise a reminder until `schedule_create` succeeds\./);
  });

  test('charness-orchestration cleans the runner copy when the LAST open task of a project folder is done — in that folder, before the folder goes, before the report — and leaves the copies of other tasks alone', () => {
    const text = readSkill('charness-orchestration').replace(/\s+/g, ' ');
    assert.match(text, /the LAST open task of its project folder \(the tasks of one folder share ONE copy on a runner\)/);
    assert.match(text, /Run `charness runners clean` in that folder BEFORE you remove the folder or worktree/);
    assert.match(text, /never delete other tasks' copies by hand\. Report one line of outcome\./);
    assert.ok(text.indexOf('charness runners clean') < text.indexOf('Report one line of outcome'), 'the closing step comes before the report');
    assert.equal(text.split('charness runners clean').length - 1, 1, 'said once: the skill is loaded text too');
  });

  test('charness-orchestration is an add-on: it holds no delivery loop, follows the session\'s own manager skill, names the fallback, and never says «instead of» another manager', () => {
    const text = readSkill('charness-orchestration');
    const flat = text.replace(/\s+/g, ' ');
    const { description } = readFrontmatter(path.join(skillsDir, 'charness-orchestration', 'SKILL.md'));
    assert.match(description, /^Adds the bot's tools to a manager skill; it holds no delivery loop\./);
    assert.match(description, /together with this session's general manager skill/);
    assert.match(description, /No general manager skill listed → load `charness-delivery-loop` as well\./);
    assert.match(flat, /Follow the session's general manager skill .* for modes, the loop, review, parallel work, the queue, briefing and finishing\. None listed → load `charness-delivery-loop` too\./);
    assert.match(flat, /this skill wins only on the mechanics below: launching, detaching, watching, waking, accounts and reaching the user/);
    assert.doesNotMatch(text, /\bINSTEAD\b/, 'the root of the clash: the bot skill switched the general manager off');
    for (const loopHeading of [/^## Modes/m, /^## Rules that never bend/m, /^## Delivery loop/m, /^## No plan yet/m, /^## Finally/m]) {
      assert.doesNotMatch(text, loopHeading, 'the loop lives in the general manager skill, else in the fallback');
    }
    assert.doesNotMatch(flat, /same checkout/i, 'the parallel rule that mixed two released tasks\' commits is not here');
    assert.doesNotMatch(flat, /a commit YOU make yourself/, 'bookkeeping commits are the general skill\'s policy');
  });

  test('charness-delivery-loop is the fallback: loaded only when no other manager skill is listed; separately released tasks get their own worktree; the finish merges, rebases, and keeps a reviewer\'s report outside the worktree', () => {
    const text = readSkill('charness-delivery-loop');
    const flat = text.replace(/\s+/g, ' ');
    const { description } = readFrontmatter(path.join(skillsDir, 'charness-delivery-loop', 'SKILL.md'));
    assert.match(description, /^Only when this session lists NO other manager skill/);
    assert.match(description, /A general manager skill is listed → follow that one and do not load this\./);
    assert.match(flat, /each separately released task — one that could be reviewed, merged or reverted on its own; every separate ask in the queue counts, even when the project ships one release a day — gets its own git worktree and branch, named in its brief; the builder commits only there\. A lone task, or the scopes of ONE plan or task, works on the current checkout\./, 'what «separately released» means: a daily release does not make two asks one task');
    assert.doesNotMatch(flat, /tasks of one release/, 'the phrase that had nothing to anchor it in a loop with no batch');
    assert.match(flat, /Any fixes in 3 → a separate reviewer reviews just those fixes \(same report path rule\), then back to 3\. Push only after a full green run with no fixes after it\./, 'fixes are covered by a full green run before the push');
    assert.doesNotMatch(flat, /a change it makes sends you back/, 'a reviewer changes nothing, so that rule could never fire');
    assert.doesNotMatch(flat, /no worktree needed/i, 'the old same-checkout rule is gone');
    assert.match(flat, /A long run never holds the queue: .*start the next independent task — in its own worktree when it is released separately\./);
    assert.match(flat, /the absolute path of its report file outside the worktree \(e\.g\. its run directory\) — it writes nothing inside the worktree/);
    assert.match(flat, /merge the task's branch into the base by fast-forward and remove its worktree/);
    assert.match(flat, /A builder fetches; if the branch or its base moved on the remote, it pulls and rebases; then it runs ALL test suites in full/);
    assert.match(flat, /Your own bookkeeping commits .* need no approval, in either mode/);
    assert.doesNotMatch(flat, /schedule_create|claude_profiles|answer_request/, 'the bot\'s tools are the add-on\'s');
  });

  test('both delegate skills are add-ons of the orchestration skill and of the general delegate skill of their CLI: they load both, leave the role policy to the general one and win only on the launch, the detaching and the watch', () => {
    for (const [folder, general] of [['charness-delegate-claude', 'delegate-claude'], ['charness-delegate-opencode', 'delegate-opencode']] as const) {
      const text = readSkill(folder);
      const flat = text.replace(/\s+/g, ' ');
      assert.match(flat, /Load charness-orchestration first/, `${folder}: the description`);
      assert.match(flat, /Load `charness-orchestration` first — it holds the watch check this skill arms \(the delivery loop is in the session's general manager skill, else in `charness-delivery-loop`\)\./, folder);
      // A manager that loaded only the bot's add-on lost the project's role policy (test runs went to Sonnet, not Haiku: 2026-12-15).
      assert.ok(flat.includes(`Load it beside the general delegate skill \`${general}\` when the session lists it, never instead of it: that one keeps the role policy`), folder);
      assert.match(flat, /this one wins on the launch, (the account, )?detaching and the watch/, folder);
      assert.match(flat, /arm the watch check from `charness-orchestration`/, folder);
    }
  });

  test('charness-orchestration: the manager loads the general delegate skill of its own CLI first, the other one too when it knows workers of that kind can run, and the bot\'s delegate skills only beside them', () => {
    const flat = readSkill('charness-orchestration').replace(/\s+/g, ' ');
    assert.ok(flat.includes('First load the general delegate skill of the CLI you run on, when the session lists it — on Claude `delegate-claude`, on any other model `delegate-opencode` — and also the other one when you know workers of that kind can run: `claude_profiles` shows usable accounts of that kind, or the project\'s instructions, the user\'s own instructions or the user\'s words name such workers.'));
    assert.ok(flat.includes('Before the first launch on a CLI load `charness-delegate-claude` or `charness-delegate-opencode` too — an add-on to the general delegate skill, never a replacement — and follow it'));
    assert.ok(flat.indexOf('First load the general delegate skill') < flat.indexOf('Before the first launch on a CLI'), 'the general one first');
  });

  test('charness-orchestration: a mid-turn user message with no [Request] header is answered through send_messages_to_user, and a native question of the same step repeats it; the request bullet comes first', () => {
    const flat = readSkill('charness-orchestration').replace(/\s+/g, ' ');
    assert.match(flat, /A user message with no `\[Request …\]` header that arrives while you are working \(mid-turn\) → answer it through `send_messages_to_user` \(a message that needs no reply too: acknowledge it briefly\); if the same step asks a native question, repeat the answer briefly in its text\./);
    const requestRuleIndex = flat.indexOf('is answered through `answer_request`');
    const midTurnRuleIndex = flat.indexOf('arrives while you are working (mid-turn)');
    assert.ok(requestRuleIndex >= 0, 'the request rule is there');
    assert.ok(requestRuleIndex < midTurnRuleIndex, 'the request rule is read first');
  });

  test('charness-orchestration: a message delivered through send_messages_to_user IS the reply (TGC-69) — never repeated in plain text, more to say through the tool again, the last message may end the turn with `end_turn`, a turn that goes on ends with exactly «Answered via MCP.»; a turn with no delivery answers in plain text', () => {
    const flat = readSkill('charness-orchestration').replace(/\s+/g, ' ');
    const section = flat.slice(flat.indexOf('## Talking to the user'), flat.indexOf('## ', flat.indexOf('## Talking to the user') + 3));
    assert.match(section, /A message delivered through `send_messages_to_user` IS your reply to the user\. Never repeat, summarise or translate it in plain text\. If you have something more to tell the user, call `send_messages_to_user` again\./);
    // The mark ends the turn at the call (the owner, 2026-12-13): only for the last message, never for an answer sent mid-work.
    assert.match(section, /When it is your last message and you will do nothing more in this turn, set `end_turn: true`: the turn ends right at that call once every item is delivered \(on Claude Code; elsewhere the mark is only advice\)\. Never set it on an answer sent in the middle of work\./);
    assert.match(section, /If your turn goes on after your last send anyway and you have nothing more to say, your whole final text is exactly: `Answered via MCP\.` A turn that delivered nothing through it answers in plain text as usual; a failed delivery is not an answer\./);
    assert.ok(section.includes(`\`${answeredViaMcpFinalText}\``), 'the same phrase the bot\'s tool names');
    assert.doesNotMatch(flat, /does NOT replace your normal reply/);
  });

  test('charness-orchestration is the ONE home of the account rules: ONE ask before EVERY launch or resume, take the answer without asking, the busy answers, hand an old worker\'s work to a NEW worker asked for once more, the mid-run limit exception, the `[Accounts …]` note', () => {
    const flat = readSkill('charness-orchestration').replace(/\s+/g, ' ');
    assert.match(flat, /Before EVERY worker launch or resume, Claude or OpenCode, call `claude_profiles` ONCE for that worker \(with `model` OR `role`, never both: the tool refuses the pair\): a new worker with its `role` when nothing you follow names its model, else with the model \(an OpenCode one as `model: "<provider>\/<model>"`\); a Claude resume always with the model it ran on, plus `currentProfile` \(the profile name recorded at launch\), `lastRunEndedAt` \(the last write of its log, an ISO instant\) and `resumeSessionId` \(its session id\); an OpenCode resume with `model: "<provider>\/<model>"` and `resumeSessionId`\./);
    // An OpenCode worker needs no Claude account: the account verdicts must never hold it back.
    assert.match(flat, /A role whose first line names an OpenCode launch and «no Claude account needed» → no account to take: the account verdicts do not apply — launch it with `charness-delegate-opencode`\./);
    // A role the bot cannot run here falls back to the conversation's own CLI and model: on Claude that worker takes an account too.
    assert.match(flat, /A role the first line says cannot run here → the worker runs on this conversation's CLI and model: on Claude, call `claude_profiles` again with that model and take its account as for any Claude worker; on OpenCode, again with `model: "<provider>\/<model>"`\./);
    assert.doesNotMatch(flat, /`worker\.cli: opencode` → no account/, 'the OpenCode exemption is never keyed on the CLI alone');
    assert.doesNotMatch(flat, /`recommended`|resume\.profile|nextAvailable|openCodeAccounts|`worker\./, 'the short answer has no JSON fields: the skill reads its lines');
    // The account to start under is the one the first line names, with the conversation's mark beside it.
    assert.match(flat, /Start the worker with what the answer's first line names \(`env -u … CLAUDE_CONFIG_DIR=<dir>`; the default profile: its `env -u …` alone, or nothing\): without it the worker drains YOUR account or pays with an API key\. Never start `claude` on an account without its line: its sign-in could go to a gateway this machine sets; the user named an account the answer does not pick → tell them\. Put the answer's `workerEnvironment` \(`CHARNESS_CONVERSATION_ID=…`\) on the launch line too\./);
    assert.match(flat, /A `start it with: --settings …` line goes on the launch line as it is: without it a setting of this machine may replace the account's sign-in or send it elsewhere\. It covers the settings of YOUR folder: for a worker in another one, run `charness claude-profiles` there and launch from its answer\./);
    assert.match(flat, /Take it without asking: it follows the operator's \/limits auto-switch list — an API-credit account first, then the fewest places in use when a cap is set, then the soonest weekly reset, so what expires first is spent first\. Its pick is held for 3 minutes: launch from that answer\. Ask again at once only after a role the first line says cannot run here or a hand-over/);
    // The busy answers: workersBusy AHEAD of the OpenCode launch rule, accountsBusy ahead of the nothing-usable rule; one wording.
    assert.match(flat, /`reason: workersBusy` \(the first line says your workers are busy\) → launch nothing, of either CLI: end the turn with a watch armed on one of YOUR running workers and ask again when it wakes you; none of yours running → `schedule_create` a one-off retry about 5 minutes ahead/);
    assert.ok(flat.indexOf('`reason: workersBusy`') < flat.indexOf('A role whose first line names an OpenCode launch'), 'workersBusy goes ahead of the OpenCode launch rule');
    assert.match(flat, /`reason: accountsBusy` \(the first line says all accounts are busy: every place in use\) → launch nothing; `schedule_create` a one-off retry about 5 minutes ahead \(`onceAt`; its prompt stands on its own: what to launch, «call `claude_profiles` again»\), then end the turn; no question to the user\./);
    assert.ok(flat.indexOf('`reason: accountsBusy`') < flat.indexOf('A first line `none usable'), 'accountsBusy goes ahead of the nothing-usable rule');
    assert.match(flat, /A first line `hand over: …` → do not resume that worker on another account\. Give its work to a NEW worker: call `claude_profiles` again for it as for any new worker \(by `role` or `model`, no `currentProfile` \/ `resumeSessionId`\) and take that answer's account/);
    assert.match(flat, /The exception: a worker cut off MID-RUN by a usage limit .* a fresh worker would redo the unfinished run, so call `claude_profiles` with `currentProfile`, `isStoppedByLimit: true` and `resumeSessionId`, and resume the SAME session at once under the account the answer names\./);
    assert.match(flat, /An `\[Accounts …\]` note \(at a wake, in a send tool's result, during a turn\) says where the limits stand: plan your next launch on it and call `claude_profiles` right before it — a worker you already asked for launches from that answer\. No reply is needed; a worker that is running stays where it is\./);
    assert.match(flat, /In a folder that serves several topics pass `threadKey`/);
    assert.match(flat, /A role the user allowed on both CLIs: start it where the limit resets sooner and still has room\./);
    assert.match(flat, /A first line `none usable — next: <id> at <instant>` \(nothing picked — except `workersBusy` and `accountsBusy`, above\) → no Claude account is usable: do not launch a Claude worker\. `schedule_create` a one-off resume \(`onceAt` = that instant\)/);
    assert.equal(flat.split('## Accounts and usage limits').length - 1, 1);
  });

  test('charness-delegate-claude keeps only what is specific to launching `claude -p` and points at the account rules — it repeats none of them', () => {
    const flat = readSkill('charness-delegate-claude').replace(/\s+/g, ' ');
    assert.ok(flat.includes('The account is `charness-orchestration` § Accounts and usage limits: call `claude_profiles` first'), 'the pointer, in § Account, model, effort');
    assert.ok(flat.includes('The account of a resume — where it runs, a hand-over to a NEW worker, a run stopped by a usage limit — is `charness-orchestration` § Accounts and usage limits: every resume, the limit-stop one too, asks with `resumeSessionId` (`<uuid>`). Launch under the `CLAUDE_CONFIG_DIR` the answer names (a hand-over: the one the NEW worker\'s own ask names, never this answer\'s) and record that account\'s id.'), 'the pointer, in § Resume — the account the answer names (a hand-over: the NEW worker\'s own ask)');
    for (const specific of ["claude --settings '…' auth status --text", 'The first `system`/`init` event must name the requested model', 'Never `--continue` or `--fork-session`', '`--resume "<uuid>"`']) {
      assert.ok(flat.includes(specific), `${specific} stays: it is about launching the CLI`);
    }
    assert.doesNotMatch(flat, /ANTHROPIC_API_KEY/, 'the answer says when the key goes: a gateway\'s own one stays');
    assert.ok(flat.includes('setsid nohup env <account> CHARNESS_CONVERSATION_ID="<mark>"') && flat.includes("`env <account> claude --settings '…' auth status --text`"), 'the launch and the check take the account\'s words from the answer');
    assert.doesNotMatch(flat, /nextAvailable|isStoppedByLimit|currentProfile|`recommended`|schedule_create/, 'the account rules live in the orchestration skill');
  });

  test('no shipped skill names a model or effort value: each states the order — the user → a general delegate skill that names the role → `claude_profiles` asked with the `role` («the bot\'s default — your own instructions win») → the conversation\'s own', () => {
    for (const folder of expectedSkillNames) {
      const text = readSkill(folder);
      assert.doesNotMatch(text, /--model\s+["']?(?:fable|opus|sonnet|haiku)\b|--effort\s+["']?(?:low|medium|high|xhigh|max)\b|--variant\s+["']?(?:none|low|medium|high|xhigh|max)\b/i, `${folder} names a concrete model or effort`);
      assert.doesNotMatch(text, /Never Fable|Role defaults/, `${folder}: the operator's /workers setting is the rule now`);
    }
    const claude = readSkill('charness-delegate-claude').replace(/\s+/g, ' ');
    const order = [
      '1. what the user named for this worker — in the conversation, the plan, the brief or their own always-loaded instructions — or an agent `.md` frontmatter;',
      '2. a general delegate skill the session lists that names this role\'s model or effort',
      '3. the launch the first line of `claude_profiles` asked with the worker\'s `role` opens with (the tool says what each role covers): the bot\'s default — your own instructions win; an `opencode run` launch → launch it with `charness-delegate-opencode`;',
      '4. the role cannot run here (its first line says why), or the tool refuses `role` → the CLI, model and effort this conversation runs on.',
    ];
    let previousAt = claude.indexOf('### Model and effort');
    assert.ok(previousAt > 0, 'the heading');
    for (const step of order) {
      const at = claude.indexOf(step);
      assert.ok(at > previousAt, `in order: ${step}`);
      previousAt = at;
    }
    assert.ok(claude.includes('A NEW worker, a hand-over included, takes what this order gives now; a resumed one keeps its first run\'s model and effort (a change empties its prompt cache) — ask `claude_profiles` with that model, not the role.'), 'a resume keeps its model and asks with it');
    assert.ok(claude.indexOf('The first `system`/`init` event must name the requested model') < claude.indexOf('### Model and effort'), 'the model check is about launching, not the order');
    assert.match(
      readSkill('charness-delegate-opencode').replace(/\s+/g, ' '),
      /The first that names them decides: the model and variant the user named \(the conversation, the plan, the brief, their own always-loaded instructions\); otherwise a general delegate skill the session lists that names the role's model; otherwise the launch the first line of `claude_profiles` asked with the worker's `role` opens with, when it is an `opencode run` — the bot's default, your own instructions win; otherwise \(a role that cannot run here, a refused `role`\) the ones this conversation runs on\./,
    );
    assert.match(
      readSkill('charness-orchestration').replace(/\s+/g, ' '),
      /the CLI the user named, otherwise the one a general delegate skill names for the role, otherwise the CLI the first line of `claude_profiles` asked with the worker's `role` opens with \(the bot's default — your own instructions win\), otherwise the CLI you run in\./,
    );
  });

  test('an OpenCode worker\'s account is chosen by provider from the OpenCode lines, launched with every variable they say to unset removed, its data home and `--model <provider>/<model>`', () => {
    const delegate = readSkill('charness-delegate-opencode').replace(/\s+/g, ' ');
    assert.match(delegate, /Choose the account by provider: a signed-in account on an OpenCode line of the ONE `claude_profiles` answer for this worker \(the role ask's, else ask with `model: "<provider>\/<model>"`; or `charness claude-profiles`\) whose provider serves the model — `<id>\/<provider>` names it; `default` is OpenCode's own login of that provider\. `workersBusy` → launch nothing/);
    // The short answer factors the shared environment into the section's header: the skill must read both.
    assert.match(delegate, /Add `-u <name>` for every variable the OpenCode section's header and the account's line say to unset, and `XDG_DATA_HOME="<data home>"` — the line's own, else the header's — plus the answer's `workerEnvironment` \(`CHARNESS_CONVERSATION_ID="…"`\) right after `env` below, and pass `--model <provider>\/<model>`\./);
    // A resume asks too (one ask per worker), with the session it resumes.
    assert.match(delegate, /Confirm the old PID is gone, ask `claude_profiles` once with `model: "<provider>\/<model>"` and `resumeSessionId`, launch only on an answer that is not `workersBusy`/);
    assert.doesNotMatch(delegate, /-u OPENAI_API_KEY/, 'no fixed list: a provider\'s own key variables come with the account');
    assert.match(readSkill('charness-orchestration').replace(/\s+/g, ' '), /Before launching an OpenCode worker \(even one whose model is already named\), pick a signed-in account of the model's provider from the OpenCode lines of that same answer \(ask with `model: "<provider>\/<model>"` when no role answer gave it\)/);
  });

  test('charness-delegate-claude records the session id in <run-dir>/session at launch and resumes only from it or the first run\'s init event — never from memory or a shortened prefix', () => {
    const flat = readSkill('charness-delegate-claude').replace(/\s+/g, ' ');
    assert.match(flat, /echo \$! > "<run-dir>\/pid" printf '%s\\n' "<uuid>" > "<run-dir>\/session"/, 'written beside the pid, in the launch block');
    assert.match(flat, /Record the UUID \(it is in `<run-dir>\/session`\)/);
    assert.match(flat, /`<uuid>` comes only from `<run-dir>\/session` or the `session_id` of the first \(`system`\/`init`\) event of the first run's log — never from memory or a shortened prefix\./);
  });

  test('both delegate skills touch the watch-armed marker when they resume a worker: the run directory is reused, so the marker of the first run is already old', () => {
    for (const folder of ['charness-delegate-claude', 'charness-delegate-opencode']) {
      const flat = readSkill(folder).replace(/\s+/g, ' ');
      assert.match(flat, /new log files \(`events-2\.jsonl`, …\), `touch "<run-dir>\/watch-armed"` \(the run directory is reused, so the marker of the first run is old\) and arm a new check/, folder);
    }
  });

  test('no skill names the old charness-manager: the rename left no dangling pointer', () => {
    for (const folder of expectedSkillNames) assert.doesNotMatch(readSkill(folder), /charness-manager/, folder);
  });

  test('both delegate skills name the resume log files events-2.jsonl, … — the bot reads the newest events*.jsonl for its status line, and no other name', () => {
    for (const folder of ['charness-delegate-claude', 'charness-delegate-opencode']) {
      const text = fs.readFileSync(path.join(skillsDir, folder, 'SKILL.md'), 'utf8');
      assert.match(text, /new\s+log\s+files\s+\(`events-2\.jsonl`, …\)/, folder);
    }
  });

  test('both delegate skills check the recorded PID is the worker before the watch is armed on it', () => {
    // A launcher that hands over to another process leaves `$!` on a process that exits at once: the watch would fire
    // "worker exited" right after the launch.
    for (const folder of ['charness-delegate-claude', 'charness-delegate-opencode']) {
      const text = fs.readFileSync(path.join(skillsDir, folder, 'SKILL.md'), 'utf8');
      // The run dir quoted inside `$(…)` too: a path with a space would otherwise fail the check.
      assert.match(text, /Check the PID: `ps -o args= -p "\$\(cat "<run-dir>\/pid"\)"`/, folder);
      assert.match(text, /`pgrep (-n )?-f "/, `${folder}: the fallback that finds the worker`);
    }
    // OpenCode's launcher may run the binary as a child: the fallback takes the newest match, one PID.
    assert.match(fs.readFileSync(path.join(skillsDir, 'charness-delegate-opencode', 'SKILL.md'), 'utf8'), /`pgrep -n -f "opencode/);
  });

  test('no file holds a real-looking identifier', () => {
    for (const file of listFiles(pluginDir)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const pattern of realIdentifierPatterns) {
        assert.doesNotMatch(text, pattern, `${path.relative(pluginDir, file)} matches ${pattern}`);
      }
    }
  });
});
