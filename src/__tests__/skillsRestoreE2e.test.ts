/**
 * @description The skills restore after a compaction on the Claude json-stream backends, at PROCESS level: the BUILT
 * charness started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API of
 * `telegramE2e/fakeTelegram.ts`, with the fake `claude` (`jiraE2e/fakeClaude.ts`) loading the project's skills when a turn
 * says `[skill:<name>]` and running the launch's `SessionStart` `compact` hooks after every compaction the way the real CLI
 * 2.1.322 was measured to (before the compaction reaches the transcript; the hook text stored in the transcript and held by
 * every later model request; the fake takes the hooks' outputs in the order they finish, as the real CLI does, starting them
 * last slot first). The fake writes the CLI version 2.1.347 on its transcript records (`fakeClaudeTranscriptVersionFileName`)
 * and re-attaches as that version was measured to: every skill whole, the previous re-attach carried. One flow, in order —
 * every restore below arrives with its parts strictly in order 1..n:
 *
 *   boot → a topic is bound, the agent loads a small skill and a big one — nothing to restore yet
 *   → the CLI compacts by itself MID-TURN and the agent goes on alone: that continuation already holds the restore — both skills
 *     only NAMED: this very process loaded them (after the launch time the bot handed it), so Claude Code re-attaches them by
 *     itself; nothing arrived twice, the check logs nothing
 *   → General turns the dev warning ON (`/compact_on_idle` → `coi_st_on`): `settings.json` says so; a topic's `/compact_on_idle` hides the warning setting
 *   → `/compact` with the summary SHOWN, then a message: that message's request holds the restore — both skills only NAMED
 *     (Claude's re-attach of the previous compaction carries them unchanged: no second copy); the posted summary has no skills
 *     block, no marker
 *   → `/compact` with the summary HIDDEN, then a message: the same
 *   → per-turn: a compaction in a turn, the process stops after it, the bot restarts, the next message starts a NEW process
 *     that resumes the conversation — and holds the restore, from the transcript
 *   → the small skill's file changes: the next compaction gives only what changed (Claude's copy is outdated), not its text
 *   → an OLDER CLI (2.1.322, whose re-attach cuts the big skill and may drop a skill past its budget) takes the conversation:
 *     the next compaction gives both skills whole again, as before — and as the CLI carries the small one whole, the topic gets
 *     ONE silent line naming the small skill only (the big one's copy was cut: no second full text)
 *   → the small skill's folder is deleted: the next compaction calls it "not available now" and still restores the big one
 *   → a CLI that re-attaches (2.1.347) again: Claude Code still puts back its copy of the deleted skill, so the restore tells the
 *     agent not to follow it (the copy itself cannot be kept out); the big skill, whose copy the older CLI cut, comes back whole
 *   → the slots' chain left no marker behind in `DATA_DIR`
 *   → NOTHING of the restore reached the topic, in any message or edit; the skills-given-twice line came exactly once
 *
 * The tmux backend's launches carry no restore (`claudeTmuxUsageWarningE2e.test.ts`); the hook itself, the parts and the
 * transcript reading are pinned in `claudeSkillsRestoreHook.test.ts` and `skillsRestore.test.ts`.
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is
 * stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { getSessionLaunches, restartCharnessWithState } from './e2e/fallbackFlowKit';
import {
  fakeClaudeCompactionSummaryFileName,
  fakeClaudeLogFileNames,
  fakeClaudeTranscriptVersionFileName,
  getFlagValues,
  type FakeClaudeRestoreContext,
  type FakeClaudeSessionStartHookRun,
  type FakeClaudeTurn,
} from './jiraE2e/fakeClaudeContract';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getUnservedPort,
  IsolatedCharness,
  listTmuxSessions,
  readJsonLines,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { claudeJsonStreamUsageLogPrefix } from '../adapters/claudeJsonStreamAdapter';
import { enDict } from '../i18n/en';
import { compactionChecklistSkillsItem, compactionSkillsBlockEndMarker, compactionSkillsBlockStartMarker } from '../opencodePlugin/compactionGuidance';
import { claudeLaunchSettingsFileStems, getClaudeLaunchSettingsFileName, getSkillsRestoreOrderDir } from '../utils/claudeCompactHook';
import { claudeFullAutoCompactWindowTokens } from '../utils/claudeAutoCompactWindow';
import { claudeSkillBaseDirPrefix, skillsRestorePartMaxChars, skillsRestoreSlotCount } from '../utils/skillsRestore';
import { skillsRestoreHeader } from '../opencodePlugin/skillsRestoreText';
import { minSkillsReattachCarriedClaudeCodeVersion } from '../utils/claudeCodeVersion';
import { agentLaunchedAtVariableName } from '../utils/agentLaunchTime';
import { instanceSettingsFileName } from '../instanceSettings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 111;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'skills-restore';
const topicKey = `${group.id}:${topicThreadId}`;
const launchLine = 'Launching Telegraf bot (long polling';
/** What the bot logs when a compaction gave the agent skills twice, and how the topic's line opens. */
const skillsTwiceLogText = 'a compaction gave the agent skills twice';
const skillsTwiceNoticeStart = '⚠️ Dev warning: this compaction gave the agent the same skill twice:';

const bootTimeoutMs = 60 * 1000;
const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;
const compactionTimeoutMs = 60 * 1000;

const smallSkillName = 'small-skill';
const bigSkillName = 'big-skill';
const smallSkillMarker = 'SMALL-SKILL-BODY-MARK';
const bigSkillHeadMarker = 'BIG-SKILL-HEAD-MARK';
const bigSkillTailMarker = 'BIG-SKILL-TAIL-MARK';
/** Longer than Claude 2.1.322's own re-attach kept whole (20,000 characters): several parts of the restore when it comes back. */
const bigSkillBody = [bigSkillHeadMarker, ...Array.from({ length: 900 }, (_value, index) => `Rule ${index}: follow the big skill's step ${index}.`), bigSkillTailMarker, ''].join('\n');
/** Twenty rules besides its marker: one changed line is much shorter than the whole text, so a change comes back as the changes alone. */
const smallSkillBody = `# small\n\n${smallSkillMarker}: keep the counter 4242.\n${Array.from({ length: 20 }, (_value, index) => `Small rule ${index + 1}: keep it.`).join('\n')}\n`;

const summaryBody = 'SR-SUMMARY-BODY: the refactor is half done.';
/** Item 1 as a model writes it when it follows the guidance: the guidance's own text, then the names. */
const checklistLine = `1. ${compactionChecklistSkillsItem} ${bigSkillName}, ${smallSkillName}`;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
let general: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

function removeInstanceSync(): void {
  removeIsolatedInstanceSync(layout, charness);
}

function getSkillDir(name: string): string {
  return path.join(getLayout().workRoot, projectFolder, '.claude', 'skills', name);
}

/** The full path of a skill's `SKILL.md`: what the restore names. */
function getSkillFile(name: string): string {
  return path.join(getSkillDir(name), 'SKILL.md');
}

function writeSkill(name: string, body: string): void {
  fs.mkdirSync(getSkillDir(name), { recursive: true });
  fs.writeFileSync(path.join(getSkillDir(name), 'SKILL.md'), `---\nname: ${name}\ndescription: A skill of the restore flow.\n---\n\n${body}`);
}

function listAgentTurns(label: string): FakeClaudeTurn[] {
  return readJsonLines<FakeClaudeTurn>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.turns)).filter((turn) => turn.issueKey === label);
}

function listCompactions(): Array<{ sessionId: string; pid: number }> {
  return readJsonLines<{ sessionId: string; pid: number }>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.compactions));
}

function listSessionStartHookRuns(): FakeClaudeSessionStartHookRun[] {
  return readJsonLines<FakeClaudeSessionStartHookRun>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.sessionStartHooks));
}

function listRestoreContexts(): FakeClaudeRestoreContext[] {
  return readJsonLines<FakeClaudeRestoreContext>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.restoreContexts));
}

/** How many agent turns have ended so far: the usage line the bot logs at each. */
function countEndedTurns(): number {
  return getCharness().output.split(`${claudeJsonStreamUsageLogPrefix}${topicKey}`).length - 1;
}

/** Send a turn and wait until the agent has taken it and the turn has ended (the bot refuses `/compact` while one runs). */
async function runAgentTurn(label: string, text: string): Promise<void> {
  const turnsBefore = countEndedTurns();
  fakeTelegram.pushOperatorMessage(topicThreadId, `${label} ${text}`);
  await getCharness().waitFor(`the ${label} prompt to reach the agent`, agentStartTimeoutMs, () => listAgentTurns(label).length === 1);
  await getCharness().waitFor(`the ${label} turn to end`, agentStartTimeoutMs, () => countEndedTurns() > turnsBefore);
}

/** The restore record the fake logged for the turn that started after `recordsBefore` records, in `phase`. */
function getRestoreContextAfter(recordsBefore: number, phase: FakeClaudeRestoreContext['phase']): FakeClaudeRestoreContext {
  const record = listRestoreContexts().slice(recordsBefore).find((candidate) => candidate.phase === phase);
  assert.ok(record, `a ${phase} request after record ${recordsBefore}`);
  return record;
}

/** How a skill must come back in a restore: whole (`text`) or only named (`inContext`: Claude's own re-attach carries it unchanged). */
type ExpectedRestore = 'text' | 'inContext';

/**
 * A restore that brings each skill back as `expected` says, its parts strictly by number (the fake starts the hooks last slot
 * first and takes them as they finish, as the real CLI takes them) — several when the big skill comes back whole.
 */
function assertRestored(contexts: readonly string[], description: string, expected: { big: ExpectedRestore; small: ExpectedRestore }): void {
  assert.ok(contexts.length > 0, `${description}: a restore`);
  if (expected.big === 'text') assert.ok(contexts.length > 2, `${description}: the big skill takes several parts (${contexts.length})`);
  assert.ok(contexts.every((context) => context.length <= skillsRestorePartMaxChars), `${description}: every part fits a hook's cap`);
  assert.deepEqual(
    contexts.map((context) => context.split('\n')[0]),
    contexts.length === 1 ? [skillsRestoreHeader] : contexts.map((_context, index) => `${skillsRestoreHeader} (part ${index + 1} of ${contexts.length})`),
    `${description}: the parts arrive in order 1..${contexts.length}`,
  );
  const joined = contexts.join('\n');
  const markers = { big: [bigSkillHeadMarker, 'Rule 450: follow the big skill', bigSkillTailMarker], small: [smallSkillMarker] };
  for (const [kind, name] of [['big', bigSkillName], ['small', smallSkillName]] as const) {
    if (expected[kind] === 'text') {
      assert.ok(joined.includes(`- ${name}: its current full text is below (skill file: ${getSkillFile(name)})`), `${description}: ${name} is listed as restored, with its skill file`);
      assert.ok(joined.includes(`${claudeSkillBaseDirPrefix}${getSkillDir(name)}\nSkill file: ${getSkillFile(name)}\n`), `${description}: ${name} names its base directory and skill file`);
      for (const marker of markers[kind]) assert.ok(joined.includes(marker), `${description}: ${name} comes back whole (${marker})`);
      continue;
    }
    assert.ok(joined.includes(`- ${name}: its full text is already in your context (skill file: ${getSkillFile(name)})`), `${description}: ${name} is only named`);
    assert.ok(markers[kind].every((marker) => !joined.includes(marker)) && !joined.includes(`## Skill: ${name}`), `${description}: no second copy of ${name}'s text`);
  }
}

/** The summary the fake leaves in its transcript at every compaction: a body, the skills block, the checklist. */
function writeFakeSummary(): void {
  const summary = [summaryBody, compactionSkillsBlockStartMarker, bigSkillName, smallSkillName, compactionSkillsBlockEndMarker, checklistLine].join('\n');
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeCompactionSummaryFileName), summary);
}

function getSummarySwitchConfirmation(isVisible: boolean): string {
  return enDict['compactSummary.setThisTopic'].replace('{state}', isVisible ? enDict['compactSummary.on'] : enDict['compactSummary.off']);
}

async function setSummaryVisible(isVisible: boolean): Promise<void> {
  await topic.sendAndAwaitReply(`/compact_summary ${isVisible ? 'on' : 'off'}`, getSummarySwitchConfirmation(isVisible));
}

function getNewestMessageId(): number {
  return topic.listMessages().at(-1)?.message_id ?? 0;
}

/** `/compact`, then its completion notice in the topic. */
async function compactByCommand(): Promise<void> {
  const compactionsBefore = listCompactions().length;
  const messageBefore = getNewestMessageId();
  fakeTelegram.pushOperatorMessage(topicThreadId, '/compact');
  await getCharness().waitFor('the compaction to reach the agent', compactionTimeoutMs, () => listCompactions().length > compactionsBefore);
  await topic.waitForMessage('the completion notice', (message) => message.message_id > messageBefore && message.text.startsWith('✅ Context compacted'));
}

/** The bot's console lines that say a compaction gave the agent skills twice. */
function listSkillsTwiceLogLines(): string[] {
  return getCharness().output.split('\n').filter((line) => line.includes(skillsTwiceLogText));
}

/** The skills-given-twice lines the topic got. */
function listSkillsTwiceNotices(): string[] {
  return topic.listMessages().map((message) => message.text).filter((text) => text.startsWith(skillsTwiceNoticeStart));
}

/** Every text the bot sent or edited into the chat, whatever the method. */
function listEveryBotText(): string[] {
  return ['sendMessage', 'editMessageText', 'sendDocument', 'sendMessageDraft'].flatMap((method) => fakeTelegram.listCalls(method).map((call) => JSON.stringify(call.payload)));
}

describe('The skills restore after a compaction (Claude json-stream and per-turn): built charness, fake Bot API, fake claude', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-skills-restore-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);
    writeSkill(smallSkillName, smallSkillBody);
    writeSkill(bigSkillName, bigSkillBody);
    fs.writeFileSync(path.join(layout.fakeStateDir, fakeClaudeTranscriptVersionFileName), minSkillsReattachCarriedClaudeCodeVersion);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    const apiRoot = await fakeTelegram.start();
    writeInstanceEnvFile(layout, {
      TELEGRAM_BOT_TOKEN: fakeBotToken,
      TELEGRAM_API_ROOT: apiRoot,
      ALLOWED_GROUP_ID: group.id.toString(),
      CHAT_MODE: 'group',
      DATA_DIR: layout.dataDir,
      WORK_ROOT: layout.workRoot,
      TMUX_TMPDIR: layout.tmuxTmpDir,
      CLAUDE_BIN: writeFakeClaudeLauncher(layout, null),
      // A free port nothing listens on: the boot's OpenCode pre-start finds no server and no binary, and gives up.
      OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      ...getTelegramFlowTestTimingsEnv(),
    });
  });

  after(async () => {
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
  });

  it('boots, binds the topic, and the agent loads a small skill and a big one — nothing to restore yet', async () => {
    charness = new IsolatedCharness(getLayout());
    const pollsBefore = fakeTelegram.listCalls('getUpdates').length;
    await charness.start(bootTimeoutMs, (runOutput) => runOutput.includes(launchLine) && fakeTelegram.listCalls('getUpdates').length > pollsBefore);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
    writeFakeSummary();
    const recordsBefore = listRestoreContexts().length;
    await runAgentTurn('SR-1', `[skill:${smallSkillName}] [skill:${bigSkillName}] [fake:answer] load the skills`);
    assert.deepEqual(getRestoreContextAfter(recordsBefore, 'turn').contexts, [], 'no compaction yet, nothing restored');

    const launch = getSessionLaunches(getLayout()).at(-1);
    assert.ok(launch, 'the agent was launched');
    const settingsPath = getFlagValues(launch.argv, '--settings').at(-1);
    assert.equal(settingsPath, path.join(getLayout().dataDir, getClaudeLaunchSettingsFileName(claudeLaunchSettingsFileStems.withBotSkills, { tokens: claudeFullAutoCompactWindowTokens, perModelTokens: {} })), 'a json-stream launch with the bot\'s skills (and idle compaction on, the default)');
    const sessionStart: Array<{ matcher: string; hooks: object[] }> = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).hooks.SessionStart;
    assert.equal(sessionStart[0].matcher, 'compact');
    assert.equal(sessionStart[0].hooks.length, skillsRestoreSlotCount);
  });

  it('the CLI compacts by itself MID-TURN and the agent goes on alone: that continuation already holds the restore', async () => {
    const recordsBefore = listRestoreContexts().length;
    const hookRunsBefore = listSessionStartHookRuns().length;
    await runAgentTurn('SR-2', '[fake:overflow] go on');
    const hookRuns = listSessionStartHookRuns().slice(hookRunsBefore);
    assert.equal(hookRuns.length, 1, 'the overflow compaction ran the SessionStart hooks once');
    assert.equal(hookRuns[0].trigger, 'auto');
    // This process loaded both after its launch: Claude Code re-attaches them by itself, the restore only names them.
    assertRestored(getRestoreContextAfter(recordsBefore, 'continuation').contexts, 'the continuation after the CLI\'s own compaction', { big: 'inContext', small: 'inContext' });
    assert.ok(getSessionLaunches(getLayout()).at(-1)?.envNames?.includes(agentLaunchedAtVariableName), 'the launch handed the process its launch time');
  });

  it('General turns the skills-given-twice dev warning ON: settings.json says so; a topic\'s picker hides the warning setting', async () => {
    const picker = await general.sendAndAwaitReply('/compact_on_idle', '⚠️ Dev warning when a compaction gives the agent a skill twice: OFF');
    await general.tapAndAwaitAnswer(picker, 'coi_st_on');
    await general.waitForMessage('the confirmation', (message) => message.text === '✅ Dev warning when a compaction gives the agent a skill twice: ON for ALL topics.');
    const settings = JSON.parse(fs.readFileSync(path.join(path.dirname(getLayout().envFile), instanceSettingsFileName), 'utf8'));
    assert.equal(settings.compaction?.skillsGivenTwiceAlert, true);
    const topicPicker = await topic.sendAndAwaitReply('/compact_on_idle', '🧹 Auto-compact on idle in this topic:');
    assert.ok(!topicPicker.text.includes('Dev warning'));
    assert.ok(!JSON.stringify(topicPicker.reply_markup ?? {}).includes('coi_st_'), 'the switch is instance-wide: no button in a topic');
  });

  it('`/compact` with the summary SHOWN, then a message: that message\'s request holds the restore; the posted summary has no skills block', async () => {
    await setSummaryVisible(true);
    const messageBefore = getNewestMessageId();
    await compactByCommand();
    const summaryMessage = await topic.waitForMessage('the full summary', (message) => message.message_id > messageBefore && message.text.startsWith(enDict['compact.summaryHeader']));
    assert.ok(summaryMessage.text.includes(summaryBody) && summaryMessage.text.includes(checklistLine), 'the summary and its checklist are posted');
    assert.ok(!summaryMessage.text.includes('<<<') && !summaryMessage.text.includes('LOADED_SKILLS'), 'no marker');
    assert.ok(!summaryMessage.text.includes(`\n${bigSkillName}\n`) && !summaryMessage.text.endsWith(`\n${smallSkillName}`), `the block's names are gone with it: ${summaryMessage.text}`);

    const recordsBefore = listRestoreContexts().length;
    await runAgentTurn('SR-3', '[fake:answer] what next');
    assertRestored(getRestoreContextAfter(recordsBefore, 'turn').contexts, 'the message after /compact (summary shown)', { big: 'inContext', small: 'inContext' });
  });

  it('`/compact` with the summary HIDDEN, then a message: the same restore', async () => {
    await setSummaryVisible(false);
    await compactByCommand();
    const recordsBefore = listRestoreContexts().length;
    await runAgentTurn('SR-4', '[fake:answer] what next');
    assertRestored(getRestoreContextAfter(recordsBefore, 'turn').contexts, 'the message after /compact (summary hidden)', { big: 'inContext', small: 'inContext' });
  });

  it('per-turn: a compaction in a turn, the process stops, the bot restarts — the next message resumes in a NEW process that holds the restore', async () => {
    await topic.sendAndAwaitReply('/claude_mode perturn', 'same conversation resumed');
    const hookRunsBefore = listSessionStartHookRuns().length;
    await runAgentTurn('SR-5', '[fake:overflow] go on');
    const compactedPid = listSessionStartHookRuns().slice(hookRunsBefore).at(-1)?.pid;
    assert.ok(compactedPid, 'the turn compacted');

    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), () => {});
    const recordsBefore = listRestoreContexts().length;
    await runAgentTurn('SR-6', '[fake:answer] after the restart');
    const record = getRestoreContextAfter(recordsBefore, 'turn');
    assert.notEqual(record.pid, compactedPid, 'a new process took the message');
    const launch = getSessionLaunches(getLayout()).filter((candidate) => candidate.pid === record.pid).at(-1);
    assert.equal(getFlagValues(launch?.argv ?? [], '--resume').length, 1, 'it resumed the conversation');
    assertRestored(record.contexts, 'the resumed process after a bot restart', { big: 'inContext', small: 'inContext' });
  });

  it('the small skill\'s file changes since it was loaded: the next restore gives only what changed — not its text, Claude\'s copy is outdated', async () => {
    writeSkill(smallSkillName, smallSkillBody.replace('keep the counter 4242', 'keep the counter 4343'));
    const recordsBefore = listRestoreContexts().length;
    await runAgentTurn('SR-7', '[fake:overflow] go on');
    const joined = getRestoreContextAfter(recordsBefore, 'continuation').contexts.join('\n');
    assert.ok(joined.includes(`- ${smallSkillName}: Claude Code put back the copy loaded earlier, and the skill has changed since: only what changed is below — follow the skill with those changes, and do not load it again (skill file: ${getSkillFile(smallSkillName)})`), `the changed skill's line: ${joined.slice(0, 1_500)}`);
    assert.ok(joined.includes(`## Changes to skill ${smallSkillName} since the copy Claude Code put back`) && joined.includes(`\n-${smallSkillMarker}: keep the counter 4242.\n+${smallSkillMarker}: keep the counter 4343.\n`), `the changes: ${joined.slice(0, 2_000)}`);
    assert.ok(!joined.includes('Small rule 20: keep it.') && !joined.includes(`## Skill: ${smallSkillName}`), 'not the changed skill\'s whole text');
    assert.ok(joined.includes(`- ${bigSkillName}: its full text is already in your context (skill file: ${getSkillFile(bigSkillName)})`), 'the big skill is still only named');
  });

  it('an OLDER CLI (2.1.322) takes the conversation: its re-attach may drop a skill, so the next restore gives both skills whole again', async () => {
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeTranscriptVersionFileName), '2.1.322');
    const recordsBefore = listRestoreContexts().length;
    await runAgentTurn('SR-8', '[fake:overflow] go on');
    assertRestored(getRestoreContextAfter(recordsBefore, 'continuation').contexts, 'the restore on an older CLI', { big: 'text', small: 'text' });

    // The older CLI cut the big skill's copy but carried the small one whole: the small one arrived twice, and the dev warning is ON.
    const notice = await topic.waitForMessage('the skills-given-twice line', (message) => message.text.startsWith(skillsTwiceNoticeStart), compactionTimeoutMs);
    assert.ok(notice.text.startsWith(`${skillsTwiceNoticeStart} ${smallSkillName} — about `), `the small skill only: ${notice.text}`);
    assert.ok(!notice.text.includes(bigSkillName), 'the big skill\'s copy was cut: no second full text');
    assert.equal(notice.isSilent, true, 'a silent line');
    assert.deepEqual(fakeTelegram.pinEvents.filter((event) => event.messageId === notice.message_id), [], 'never pinned');
  });

  it('a skill whose folder is gone since: "not available now", no text, no crash — the big one still comes back', async () => {
    fs.rmSync(getSkillDir(smallSkillName), { recursive: true, force: true });
    const recordsBefore = listRestoreContexts().length;
    await runAgentTurn('SR-9', '[fake:overflow] go on');
    const joined = getRestoreContextAfter(recordsBefore, 'continuation').contexts.join('\n');
    assert.ok(joined.includes(`- ${smallSkillName}: was loaded before but is not available now (skill file: ${getSkillFile(smallSkillName)})`), 'the gone skill is named as not available, with the file it was read from');
    assert.ok(!joined.includes(smallSkillMarker));
    assert.ok(joined.includes(bigSkillHeadMarker) && joined.includes(bigSkillTailMarker), 'the big skill still comes back whole');
  });

  it('a CLI that re-attaches (2.1.347) again: Claude Code puts back its copy of the DELETED skill — the agent is told not to follow it; the big one, whose copy was cut, comes back whole', async () => {
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeTranscriptVersionFileName), minSkillsReattachCarriedClaudeCodeVersion);
    const recordsBefore = listRestoreContexts().length;
    await runAgentTurn('SR-10', '[fake:overflow] go on');
    const joined = getRestoreContextAfter(recordsBefore, 'continuation').contexts.join('\n');
    assert.ok(joined.includes(`- ${smallSkillName}: Claude Code put back the copy loaded earlier, but the skill has been deleted since: do not follow it any more (skill file: ${getSkillFile(smallSkillName)})`), `the deleted skill's line: ${joined.slice(0, 1_500)}`);
    assert.ok(joined.includes(bigSkillHeadMarker) && joined.includes(bigSkillTailMarker), 'the big skill comes back whole: the copy the older CLI carried is cut');
  });

  it('the chain left no marker behind: the slot with the last part cleared its compaction\'s', () => {
    const orderDir = getSkillsRestoreOrderDir(getLayout().dataDir);
    assert.ok(fs.existsSync(orderDir), 'the slots chained through the order folder');
    assert.deepEqual(fs.readdirSync(orderDir), [], 'nothing left after the compactions');
  });

  it('the skills-given-twice line came once: the compactions in between gave no skill twice', () => {
    assert.equal(listSkillsTwiceNotices().length, 1, listSkillsTwiceNotices().join('\n'));
    // Since the restart (the bot's console starts anew): only the older CLI's compaction logged a double copy.
    assert.equal(listSkillsTwiceLogLines().length, 1, listSkillsTwiceLogLines().join('\n'));
  });

  it('nothing of the restore reached the topic — in no message and no edit', () => {
    const texts = listEveryBotText();
    assert.ok(texts.length > 10, `the flow posted plenty: ${texts.length}`);
    for (const forbidden of [skillsRestoreHeader, 'Charness: skills restored', bigSkillHeadMarker, bigSkillTailMarker, 'Rule 450: follow the big skill', smallSkillMarker, claudeSkillBaseDirPrefix, compactionSkillsBlockStartMarker, compactionSkillsBlockEndMarker, 'hook_response', 'SessionStart']) {
      const leaks = texts.filter((text) => text.includes(forbidden));
      assert.deepEqual(leaks, [], `"${forbidden}" never reaches the topic`);
    }
  });
});
