/**
 * @description The skills restore's pure core (`utils/skillsRestore.ts`): which skills a Claude transcript shows were
 * loaded since the previous compaction, which of them Claude's own re-attach carries whole, what each comes back as, and
 * the text the agent gets — whole for OpenCode, cut into labelled hook parts for Claude. The records are shaped like the
 * ones Claude Code 2.1.322 writes (measured for the plan's S0).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import {
  buildClaudeSkillsRestoreParts,
  claudeSkillBaseDirPrefix,
  buildSkillChanges,
  collectClaudeEpochSkills,
  getOpenCodeLoadedSkills,
  parseSkillsRestoreList,
  planClaudeSkillsRestore,
  planOpenCodeSkillsRestore,
  skillsRestorePartMaxChars,
  skillsRestoreSlotCount,
  stripSkillFrontmatter,
  type ClaudeEpochSkills,
  type OpenCodeRestoreMessage,
  type SkillFolderReader,
} from '../utils/skillsRestore';
import {
  buildSkillsRestoreText,
  renderSkillsRestoreList,
  renderSkillsRestoreSection,
  skillsRestoreHeader,
  skillsRestoreTexts,
  type SkillsRestoreEntry,
} from '../opencodePlugin/skillsRestoreText';
import { minSkillsReattachCarriedClaudeCodeVersion } from '../utils/claudeCodeVersion';
import { agentLaunchedAtVariableName, readAgentLaunchedAtMs } from '../utils/agentLaunchTime';

const skillsRoot = '/home/user/project/.claude/skills';
const pluginSkillsRoot = '/home/user/charness/agent-plugin/skills';

function getSkillDir(name: string): string {
  return `${skillsRoot}/${name}`;
}

/** Claude's skill message: the `Base directory…` line, a blank line, the body. */
function buildSkillMessage(dir: string, body: string): string {
  return `${claudeSkillBaseDirPrefix}${dir}\n\n${body}`;
}

function toLine(record: Record<string, unknown>): string {
  return JSON.stringify(record);
}

/** The three records of a successful Skill tool call, as the CLI writes them. */
function buildSkillToolLoad(toolUseId: string, skillName: string, dir: string, body: string): string[] {
  return [
    toLine({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Skill', input: { skill: skillName } }] } }),
    toLine({ type: 'user', isSidechain: false, toolUseResult: { success: true, commandName: skillName }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: `Launching skill: ${skillName}` }] } }),
    toLine({ type: 'user', isSidechain: false, isMeta: true, sourceToolUseID: toolUseId, message: { role: 'user', content: [{ type: 'text', text: buildSkillMessage(dir, body) }] } }),
  ];
}

/** A skill the person invoked with a slash command: the command record, then the skill message (no tool call) under it. */
function buildSlashLoad(skillName: string, dir: string, body: string): string[] {
  const commandUuid = `uuid-command-${skillName}`;
  return [
    toLine({ type: 'user', uuid: commandUuid, isSidechain: false, message: { role: 'user', content: `<command-message>${skillName}</command-message>\n<command-name>/${skillName}</command-name>` } }),
    toLine({ type: 'user', uuid: `uuid-skill-${skillName}`, parentUuid: commandUuid, isSidechain: false, isMeta: true, message: { role: 'user', content: [{ type: 'text', text: buildSkillMessage(dir, body) }] } }),
  ];
}

function buildInvokedSkills(skills: ReadonlyArray<{ name: string; content: string }>): string {
  return toLine({ type: 'attachment', attachment: { type: 'invoked_skills', skills: skills.map((skill) => ({ ...skill, path: `projectSettings:${skill.name}` })) } });
}

function buildHookContext(contents: readonly string[]): string {
  return toLine({ type: 'attachment', attachment: { type: 'hook_additional_context', content: contents, hookName: 'SessionStart', hookEvent: 'SessionStart' } });
}

const reviewBody = '# review\n\nRead the diff line by line.\n';
const commitBody = '# commit\n\nCommit per scope.\n';

// ── collectClaudeEpochSkills ──

test('collectClaudeEpochSkills: a Skill tool load is named by the call, newest first, one per skill', () => {
  const lines = [
    ...buildSkillToolLoad('toolu_1', 'review', getSkillDir('review'), reviewBody),
    ...buildSkillToolLoad('toolu_2', 'charness:charness-orchestration', `${pluginSkillsRoot}/charness-orchestration`, '# orchestration\n'),
    ...buildSkillToolLoad('toolu_3', 'review', getSkillDir('review'), `${reviewBody}v2\n`),
  ];
  const epoch = collectClaudeEpochSkills(lines);
  assert.deepEqual(epoch.loads.map((load) => load.name), ['review', 'charness:charness-orchestration'], 'the namespaced name stays whole; review once, as its newest load');
  assert.equal(epoch.loads[1].baseDir, `${pluginSkillsRoot}/charness-orchestration`);
});

test('collectClaudeEpochSkills: a FAILED Skill call counts for nothing — no skill message followed it', () => {
  const lines = [
    toLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_9', name: 'Skill', input: { skill: 'missing-skill' } }] } }),
    toLine({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_9', is_error: true, content: 'Unknown skill: missing-skill' }] } }),
  ];
  assert.deepEqual(collectClaudeEpochSkills(lines).loads, []);
});

test('collectClaudeEpochSkills: a slash-invoked skill is named by its command; with no command, by its folder', () => {
  const lines = [
    ...buildSlashLoad('commit', getSkillDir('commit'), commitBody),
    // A slash command that is no skill (no skill message follows) names nothing.
    toLine({ type: 'user', uuid: 'uuid-compact', message: { role: 'user', content: '<command-name>/compact</command-name>' } }),
    toLine({ type: 'user', uuid: 'uuid-plain', parentUuid: 'uuid-compact', message: { role: 'user', content: 'plain words with Skill in them' } }),
    toLine({ type: 'user', isMeta: true, parentUuid: 'uuid-plain', message: { role: 'user', content: [{ type: 'text', text: buildSkillMessage(getSkillDir('folder-named'), 'x') }] } }),
  ];
  assert.deepEqual(collectClaudeEpochSkills(lines).loads.map((load) => load.name), ['folder-named', 'commit']);
});

test('collectClaudeEpochSkills: a sub-agent\'s records, the CLI\'s request copies and garbage lines are not loads', () => {
  const lines = [
    ...buildSkillToolLoad('toolu_s', 'sub-skill', getSkillDir('sub-skill'), 'x').map((line) => line.replace('"isSidechain":false', '"isSidechain":true')),
    toLine({ type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: buildSkillMessage(getSkillDir('copy'), 'x') }] } }),
    '{"type":"user","isMeta":true,"message":{"content":"Base directory for this skill: /half',
    'not json Skill',
    // A skill message that is not `isMeta` is something the person typed.
    toLine({ type: 'user', message: { role: 'user', content: buildSkillMessage(getSkillDir('typed'), 'x') } }),
  ];
  assert.deepEqual(collectClaudeEpochSkills(lines).loads, []);
});

test('collectClaudeEpochSkills: Claude\'s re-attach of the previous compaction carries the older skills, newest first', () => {
  const reattached = buildInvokedSkills([
    { name: 'commit', content: buildSkillMessage(getSkillDir('commit'), commitBody) },
    { name: 'review', content: buildSkillMessage(getSkillDir('review'), reviewBody) },
  ]);
  const epoch = collectClaudeEpochSkills([reattached]);
  assert.deepEqual(epoch.reattached.map((load) => [load.name, load.baseDir]), [['commit', getSkillDir('commit')], ['review', getSkillDir('review')]]);
});

test('collectClaudeEpochSkills: the bot\'s previous restore is counted — its list, not the lines of the skill texts after it', () => {
  const entries: SkillsRestoreEntry[] = [
    { name: 'test-guru', status: 'text', baseDir: getSkillDir('test-guru'), skillFile: `${getSkillDir('test-guru')}/SKILL.md`, body: '# test-guru\n\n- not-a-skill: a list line inside a skill\n' },
    { name: 'commit', status: 'inContext', baseDir: getSkillDir('commit'), skillFile: `${getSkillDir('commit')}/SKILL.md`, body: null },
    { name: 'gone', status: 'unavailable', baseDir: getSkillDir('gone'), skillFile: `${getSkillDir('gone')}/SKILL.md`, body: null },
    { name: 'no-dir', status: 'loadWithTool', baseDir: null, skillFile: null, body: null },
  ];
  const parts = buildClaudeSkillsRestoreParts(entries, skillsRestoreTexts, skillsRestoreSlotCount, skillsRestorePartMaxChars);
  // The hook's texts reach the transcript in the order the hooks finished, so the list's part need not come first.
  const epoch = collectClaudeEpochSkills([buildHookContext([...parts].reverse()), buildHookContext(['someone else\'s hook text'])]);
  assert.deepEqual(epoch.previousRestore, [
    { name: 'test-guru', baseDir: getSkillDir('test-guru'), status: 'text' },
    { name: 'commit', baseDir: getSkillDir('commit'), status: 'inContext' },
    { name: 'gone', baseDir: getSkillDir('gone'), status: 'unavailable' },
    { name: 'no-dir', baseDir: null, status: 'loadWithTool' },
  ], 'a later hook text that holds no restore does not wipe the restore before it');
  assert.deepEqual(epoch.restoredSectionNames, ['test-guru'], 'only the skill whose text the restore holds has a section — never a list line inside a skill');
});

// ── planClaudeSkillsRestore (the resolver) ──

/** The skill files on "disk", by their full path: the planner reads exactly the path it shows. */
function createFolders(files: Record<string, string>): SkillFolderReader {
  return { readSkillFile: (skillFile) => files[skillFile] ?? null };
}

const frontmatter = '---\nname: x\ndescription: y\n---\n\n';

test('planClaudeSkillsRestore: every skill on disk comes back with its CURRENT text — also a small one Claude Code may re-attach itself; gone → not available now', () => {
  const epoch: ClaudeEpochSkills = {
    loads: [
      { name: 'review', baseDir: getSkillDir('review'), loadedAtMs: null, loadedBody: '' },
      { name: 'commit', baseDir: getSkillDir('commit'), loadedAtMs: null, loadedBody: '' },
      { name: 'gone', baseDir: getSkillDir('gone'), loadedAtMs: null, loadedBody: '' },
    ],
    reattached: [],
    previousRestore: [], restoredSectionNames: [],
  };
  const folders = createFolders({
    [`${getSkillDir('review')}/SKILL.md`]: `${frontmatter}${reviewBody}`,
    [`${getSkillDir('commit')}/SKILL.md`]: `${frontmatter}${commitBody}`,
  });
  assert.deepEqual(planClaudeSkillsRestore(epoch, folders, { unavailableDir: null, cliVersion: carryingVersion, processLaunchedAtMs: null }), [
    { name: 'review', status: 'text', baseDir: getSkillDir('review'), skillFile: `${getSkillDir('review')}/SKILL.md`, body: reviewBody },
    { name: 'commit', status: 'text', baseDir: getSkillDir('commit'), skillFile: `${getSkillDir('commit')}/SKILL.md`, body: commitBody },
    { name: 'gone', status: 'unavailable', baseDir: getSkillDir('gone'), skillFile: `${getSkillDir('gone')}/SKILL.md`, body: null },
  ]);
});

test('planClaudeSkillsRestore: a skill Claude cuts comes back whole; the bot\'s own skills of a process started without them are not available now', () => {
  const bigBody = 'b'.repeat(30_000);
  const epoch: ClaudeEpochSkills = {
    loads: [
      { name: 'big', baseDir: getSkillDir('big'), loadedAtMs: null, loadedBody: '' },
      { name: 'charness:charness-orchestration', baseDir: `${pluginSkillsRoot}/charness-orchestration`, loadedAtMs: null, loadedBody: '' },
    ],
    reattached: [],
    previousRestore: [], restoredSectionNames: [],
  };
  const folders = createFolders({ [`${getSkillDir('big')}/SKILL.md`]: bigBody, [`${pluginSkillsRoot}/charness-orchestration/SKILL.md`]: 'o' });
  assert.deepEqual(planClaudeSkillsRestore(epoch, folders, { unavailableDir: pluginSkillsRoot, cliVersion: carryingVersion, processLaunchedAtMs: null }).map((entry) => [entry.name, entry.status, entry.body?.length ?? null]), [
    ['big', 'text', 30_000],
    ['charness:charness-orchestration', 'unavailable', null],
  ]);
  // The same process WITH the bot's skills: available, and given whole (Claude's own re-attach is not relied on).
  assert.equal(planClaudeSkillsRestore(epoch, folders, { unavailableDir: null, cliVersion: carryingVersion, processLaunchedAtMs: null })[1].status, 'text');
});

test('planClaudeSkillsRestore: skills the previous restore carried come back again; a name with no known folder gets the load line', () => {
  const epoch: ClaudeEpochSkills = {
    loads: [],
    reattached: [],
    previousRestore: [{ name: 'test-guru', baseDir: getSkillDir('test-guru'), status: 'text' }, { name: 'mystery', baseDir: null, status: 'loadWithTool' }], restoredSectionNames: [],
  };
  const folders = createFolders({ [`${getSkillDir('test-guru')}/SKILL.md`]: `${frontmatter}# test-guru\n` });
  assert.deepEqual(planClaudeSkillsRestore(epoch, folders, { unavailableDir: null, cliVersion: carryingVersion, processLaunchedAtMs: null }), [
    { name: 'test-guru', status: 'text', baseDir: getSkillDir('test-guru'), skillFile: `${getSkillDir('test-guru')}/SKILL.md`, body: '# test-guru\n' },
    { name: 'mystery', status: 'loadWithTool', baseDir: null, skillFile: null, body: null },
  ]);
});

// ── planClaudeSkillsRestore: what Claude Code's own re-attach carries ──

/** A CLI measured to carry its previous re-attach (2.1.347): the carried branches apply. */
const carryingVersion = minSkillsReattachCarriedClaudeCodeVersion;

/** Claude Code's carried copy of a skill (its previous re-attach), with the body it carries. */
function buildCarried(name: string, carriedBody: string, baseDir: string = getSkillDir(name)): ClaudeEpochSkills['reattached'][number] {
  return { name, baseDir, carriedBody };
}

test('planClaudeSkillsRestore: a skill Claude Code\'s own re-attach carries whole and unchanged is only named — no second copy of its text; one it does not carry still comes back whole', () => {
  // Measured on Claude Code 2.1.347: a compaction re-attaches the skills of its previous re-attach (also in a `--resume`d process)
  // with the text they were loaded with. The bot's restore used to add the same text again (~28k tokens per compaction).
  const epoch: ClaudeEpochSkills = {
    loads: [],
    reattached: [buildCarried('commit', commitBody)],
    previousRestore: [{ name: 'commit', baseDir: getSkillDir('commit'), status: 'text' }, { name: 'review', baseDir: getSkillDir('review'), status: 'text' }], restoredSectionNames: [],
  };
  const folders = createFolders({
    [`${getSkillDir('review')}/SKILL.md`]: `${frontmatter}${reviewBody}`,
    [`${getSkillDir('commit')}/SKILL.md`]: `${frontmatter}${commitBody}`,
  });
  assert.deepEqual(planClaudeSkillsRestore(epoch, folders, { unavailableDir: null, cliVersion: carryingVersion, processLaunchedAtMs: null }), [
    { name: 'commit', status: 'inContext', baseDir: getSkillDir('commit'), skillFile: `${getSkillDir('commit')}/SKILL.md`, body: null },
    { name: 'review', status: 'text', baseDir: getSkillDir('review'), skillFile: `${getSkillDir('review')}/SKILL.md`, body: reviewBody },
  ]);
});

test('planClaudeSkillsRestore: the carried copy counts as unchanged when only what Claude Code fills in differs — the arguments, the skill folder, an appended ARGUMENTS line', () => {
  const body = '# git\n\nIf user provides `$ARGUMENTS`, use it.\nScripts live in ${CLAUDE_SKILL_DIR}/scripts.\n';
  const carried = `# git\n\nIf user provides \`\`, use it.\nScripts live in ${getSkillDir('git')}/scripts.\n`;
  const folders = createFolders({
    [`${getSkillDir('git')}/SKILL.md`]: `${frontmatter}${body}`,
    [`${getSkillDir('plain')}/SKILL.md`]: `${frontmatter}${reviewBody}`,
  });
  const epoch: ClaudeEpochSkills = { loads: [], reattached: [buildCarried('git', carried), buildCarried('plain', `${reviewBody}\n\nARGUMENTS: fix the tests`)], previousRestore: [] , restoredSectionNames: [] };
  assert.deepEqual(planClaudeSkillsRestore(epoch, folders, { unavailableDir: null, cliVersion: carryingVersion, processLaunchedAtMs: null }).map((entry) => [entry.name, entry.status]), [['git', 'inContext'], ['plain', 'inContext']]);
});

/** A skill long enough that a one-line change is much shorter than its text: 30 numbered rules. */
const longBody = `# long\n\n${Array.from({ length: 30 }, (_value, index) => `Rule ${index + 1}: keep the long skill's rule ${index + 1}.`).join('\n')}\n`;
const longEdited = longBody.replace('Rule 12: keep the long skill\'s rule 12.', 'Rule 12: keep the CHANGED rule 12.');

test('planClaudeSkillsRestore: the skill CHANGED since Claude Code\'s copy was loaded → only its changes, no second copy; a change of blank space only → named; changes no shorter than the text → its text', () => {
  const carriedOld: ClaudeEpochSkills = { loads: [], reattached: [buildCarried('long', longBody)], previousRestore: [], restoredSectionNames: [] };
  const planWith = (fileBody: string, epoch: ClaudeEpochSkills = carriedOld, processLaunchedAtMs: number | null = null): SkillsRestoreEntry => planClaudeSkillsRestore(epoch, createFolders({ [`${getSkillDir('long')}/SKILL.md`]: `${frontmatter}${fileBody}` }), { unavailableDir: null, cliVersion: carryingVersion, processLaunchedAtMs })[0];
  assert.deepEqual(planWith(longEdited), {
    name: 'long', status: 'changedSinceLoad', baseDir: getSkillDir('long'), skillFile: `${getSkillDir('long')}/SKILL.md`,
    body: ['@@ line 12 @@', 'Rule 10: keep the long skill\'s rule 10.', 'Rule 11: keep the long skill\'s rule 11.', '-Rule 12: keep the long skill\'s rule 12.', '+Rule 12: keep the CHANGED rule 12.', ' Rule 13: keep the long skill\'s rule 13.', ' Rule 14: keep the long skill\'s rule 14.'].map((line, index) => (index === 1 || index === 2 ? ` ${line}` : line)).join('\n'),
  });
  assert.equal(planWith(longBody.replace("rule 3.", "rule 3.  ").replace('\n\nRule 1', '\n\n\nRule 1')).status, 'inContext', 'trailing blank space and an extra blank line are no change');
  assert.equal(planWith('# long\n\nsomething else entirely\n').status, 'text', 'the changes would be no shorter than the text: the text');
  // Loaded again this epoch by an EARLIER process (before the launch of the one compacting now): that load is gone with its process,
  // Claude Code carries the previous re-attach's copy — compared as above. With no launch time the load tells nothing: the text.
  const reloadedEarlier: ClaudeEpochSkills = { ...carriedOld, loads: [{ name: 'long', baseDir: getSkillDir('long'), loadedAtMs: 1_000, loadedBody: longEdited }] };
  assert.equal(planWith(longEdited, reloadedEarlier, 2_000).status, 'changedSinceLoad');
  assert.equal(planWith(longEdited, reloadedEarlier, null).status, 'text');
});

test('planClaudeSkillsRestore: a skill THIS process loaded (at or after its launch) is put back by Claude Code with the text it loaded — named only, its changes since, or deleted', () => {
  const launchedAt = Date.parse('2026-12-15T10:00:00Z');
  const loadedThisProcess = { name: 'long', baseDir: getSkillDir('long'), loadedAtMs: launchedAt + 3_000, loadedBody: longBody };
  const epoch: ClaudeEpochSkills = { loads: [loadedThisProcess], reattached: [], previousRestore: [], restoredSectionNames: [] };
  const planWith = (files: Record<string, string>, processLaunchedAtMs: number | null, cliVersion: string = carryingVersion): SkillsRestoreEntry => planClaudeSkillsRestore(epoch, createFolders(files), { unavailableDir: null, cliVersion, processLaunchedAtMs })[0];
  const unchanged = { [`${getSkillDir('long')}/SKILL.md`]: `${frontmatter}${longBody}` };
  assert.equal(planWith(unchanged, launchedAt).status, 'inContext', 'the first compaction of the process that loaded it: no second copy');
  assert.equal(planWith(unchanged, launchedAt + 3_000).status, 'inContext', 'a load in the very millisecond of the launch counts');
  assert.equal(planWith(unchanged, launchedAt + 60_000).status, 'text', 'a process launched after the load (a resume) carries nothing of it: the text');
  assert.equal(planWith(unchanged, null).status, 'text', 'no launch time (a process launched before the bot handed one over): the text, as before');
  assert.equal(planWith(unchanged, launchedAt, '2.1.322').status, 'text', 'an older CLI is not believed');
  assert.equal(planWith({ [`${getSkillDir('long')}/SKILL.md`]: `${frontmatter}${longEdited}` }, launchedAt).status, 'changedSinceLoad', 'changed since this process loaded it: its changes');
  assert.deepEqual(planWith({}, launchedAt), { name: 'long', status: 'deletedSinceLoad', baseDir: getSkillDir('long'), skillFile: `${getSkillDir('long')}/SKILL.md`, body: null }, 'deleted since: Claude Code still puts its copy back — the agent is told not to follow it');
  assert.equal(planWith({}, launchedAt + 60_000).status, 'unavailable', 'deleted, and no copy put back: not available now');
});

test('buildSkillChanges: hunks with two kept lines around each change, numbered by the current text; lines gone at the end; a rewrite too large to compare', () => {
  const lines = (count: number, label: string): string => Array.from({ length: count }, (_value, index) => `${label} ${index + 1}`).join('\n');
  const before = lines(12, 'line');
  const after = before.replace('line 2\n', '').replace('line 9', 'line nine') + '\nline 13';
  const changes = buildSkillChanges(before, after);
  assert.deepEqual(changes, { kind: 'changed', text: ['@@ line 1 @@', ' line 1', '-line 2', ' line 3', ' line 4', '@@ line 6 @@', ' line 7', ' line 8', '-line 9', '+line nine', ' line 10', ' line 11', ' line 12', '+line 13'].join('\n') });
  assert.deepEqual(buildSkillChanges(before, before.split('\n').slice(0, 10).join('\n')), { kind: 'changed', text: ['@@ line 9 @@', ' line 9', ' line 10', '-line 11', '-line 12'].join('\n') });
  assert.deepEqual(buildSkillChanges(lines(1_200, 'old'), lines(1_200, 'new')), { kind: 'notComparable' });
  assert.deepEqual(buildSkillChanges('a\r\nb\n\n', 'a\n\nb'), { kind: 'unchanged' });
});

test('readAgentLaunchedAtMs: the launch time the bot hands a Claude process, or null', () => {
  assert.equal(readAgentLaunchedAtMs({ [agentLaunchedAtVariableName]: '1797339087525' }), 1_797_339_087_525);
  for (const value of [undefined, '', 'soon', '12.5', '-3']) assert.equal(readAgentLaunchedAtMs({ [agentLaunchedAtVariableName]: value }), null, String(value));
});

test('planClaudeSkillsRestore: a copy Claude Code CUT (older CLIs) or carried from another folder comes back whole — loading it again would not help', () => {
  const bigBody = Array.from({ length: 900 }, (_value, index) => `Rule ${index}: a rule of the big skill.`).join('\n');
  const cutCopy = `${bigBody.slice(0, 19_000)}\n\n[... skill content truncated for compaction; use Read on the skill path if you need the full text]`;
  const folders = createFolders({
    [`${getSkillDir('big')}/SKILL.md`]: `${frontmatter}${bigBody}`,
    [`${getSkillDir('review')}/SKILL.md`]: `${frontmatter}${reviewBody}`,
  });
  const epoch: ClaudeEpochSkills = {
    loads: [{ name: 'review', baseDir: getSkillDir('review'), loadedAtMs: null, loadedBody: '' }],
    reattached: [buildCarried('big', cutCopy), buildCarried('review', reviewBody, '/home/user/other/.claude/skills/review')],
    previousRestore: [], restoredSectionNames: [],
  };
  assert.deepEqual(planClaudeSkillsRestore(epoch, folders, { unavailableDir: null, cliVersion: carryingVersion, processLaunchedAtMs: null }).map((entry) => [entry.name, entry.status, entry.body?.length ?? null]), [
    ['review', 'text', reviewBody.length],
    ['big', 'text', bigBody.length],
  ]);
});

test('collectClaudeEpochSkills: Claude Code\'s re-attach keeps the text it carries for each skill — its message after the base directory line', () => {
  const epoch = collectClaudeEpochSkills([buildInvokedSkills([{ name: 'commit', content: buildSkillMessage(getSkillDir('commit'), commitBody) }])]);
  assert.deepEqual(epoch.reattached, [{ name: 'commit', baseDir: getSkillDir('commit'), carriedBody: commitBody }]);
});

test('buildClaudeSkillsRestoreParts: every skill already re-attached by Claude Code → ONE short part, the list alone', () => {
  const entries: SkillsRestoreEntry[] = ['commit', 'review'].map((name) => ({ name, status: 'inContext', baseDir: getSkillDir(name), skillFile: `${getSkillDir(name)}/SKILL.md`, body: null }));
  entries.push({ name: 'git', status: 'deletedSinceLoad', baseDir: getSkillDir('git'), skillFile: `${getSkillDir('git')}/SKILL.md`, body: null });
  const parts = buildClaudeSkillsRestoreParts(entries, skillsRestoreTexts, skillsRestoreSlotCount, skillsRestorePartMaxChars);
  assert.equal(parts.length, 1);
  assert.ok(parts[0].length < 1_500, `a list only: ${parts[0].length} characters`);
  assert.ok(parts[0].includes(`- commit: its full text is already in your context (skill file: ${getSkillDir('commit')}/SKILL.md)`));
  assert.ok(parts[0].includes(`- git: Claude Code put back the copy loaded earlier, but the skill has been deleted since: do not follow it any more (skill file: ${getSkillDir('git')}/SKILL.md)`));
  assert.ok(!parts[0].includes('## Skill:'), 'no skill text');
  assert.deepEqual(parseSkillsRestoreList(parts).map((mention) => mention.name), ['commit', 'review', 'git'], 'the next compaction still reads every name back');
});

test('planClaudeSkillsRestore: an OLDER or unknown CLI is never taken to carry its previous re-attach — every carried skill comes back whole, as before', () => {
  // Claude Code 2.1.322 (measured) re-attached newest first within ~100,000 characters: a skill of the previous re-attach could be
  // dropped at the next compaction, so the record proves nothing there. Only a CLI measured to carry it (2.1.347 on) is believed.
  const epoch: ClaudeEpochSkills = { loads: [], reattached: [buildCarried('commit', commitBody), buildCarried('review', longBody)], previousRestore: [] , restoredSectionNames: [] };
  const folders = createFolders({
    [`${getSkillDir('commit')}/SKILL.md`]: `${frontmatter}${commitBody}`,
    [`${getSkillDir('review')}/SKILL.md`]: `${frontmatter}${longEdited}`,
  });
  const statusesAt = (cliVersion: string | null): string[] => planClaudeSkillsRestore(epoch, folders, { unavailableDir: null, cliVersion, processLaunchedAtMs: null }).map((entry) => `${entry.name}:${entry.status}`);
  for (const olderOrUnknown of ['2.1.346', '2.1.322', null, 'dev']) {
    assert.deepEqual(statusesAt(olderOrUnknown), ['commit:text', 'review:text'], `CLI ${String(olderOrUnknown)}: full restore`);
  }
  for (const carrying of ['2.1.347', '2.1.400']) {
    assert.deepEqual(statusesAt(carrying), ['commit:inContext', 'review:changedSinceLoad'], `CLI ${carrying}: the carried branches`);
  }
});

test('planClaudeSkillsRestore: every fill-in Claude Code makes — `$ARGUMENTS[N]`, `$N` (also a shell snippet\'s `$1` or a price), a command\'s output, one at the very start or end — keeps an unchanged skill only named; an edit away from them reads as changed', () => {
  const body = `$ARGUMENTS[0] first.\nRun \`awk '{print $1}'\`; it costs $5.\n${longBody}Today: !\`date +%F\`\nLast: $ARGUMENTS`;
  const carried = `fix the tests first.\nRun \`awk '{print fix}'\`; it costs .\n${longBody}Today: 2026-12-15\nLast: fix the tests`;
  const edited = body.replace('first.', 'second.');
  const epoch: ClaudeEpochSkills = { loads: [], reattached: [buildCarried('fills', carried)], previousRestore: [] , restoredSectionNames: [] };
  const statusOf = (fileBody: string): string => planClaudeSkillsRestore(epoch, createFolders({ [`${getSkillDir('fills')}/SKILL.md`]: `${frontmatter}${fileBody}` }), { unavailableDir: null, cliVersion: carryingVersion, processLaunchedAtMs: null })[0].status;
  assert.equal(statusOf(body), 'inContext', 'fill-ins at the start, the middle and the end');
  assert.equal(statusOf(edited), 'changedSinceLoad', 'an edit outside the fill-ins');
});

test('planClaudeSkillsRestore: line endings never count — a CRLF skill file and its carried copy, in either form, are the same text', () => {
  const crlfFile = `---\r\nname: x\r\n---\r\n\r\n# crlf\r\nKeep it.\r\n`;
  for (const carriedBody of ['# crlf\nKeep it.\n', '# crlf\r\nKeep it.\r\n']) {
    const epoch: ClaudeEpochSkills = { loads: [], reattached: [buildCarried('crlf', carriedBody)], previousRestore: [] , restoredSectionNames: [] };
    assert.equal(planClaudeSkillsRestore(epoch, createFolders({ [`${getSkillDir('crlf')}/SKILL.md`]: crlfFile }), { unavailableDir: null, cliVersion: carryingVersion, processLaunchedAtMs: null })[0].status, 'inContext', JSON.stringify(carriedBody));
  }
});

test('planClaudeSkillsRestore: no skill was ever loaded → nothing at all', () => {
  assert.deepEqual(planClaudeSkillsRestore({ loads: [], reattached: [], previousRestore: [] , restoredSectionNames: [] }, createFolders({}), { unavailableDir: null, cliVersion: carryingVersion, processLaunchedAtMs: null }), []);
  assert.deepEqual(buildClaudeSkillsRestoreParts([], skillsRestoreTexts, skillsRestoreSlotCount, skillsRestorePartMaxChars), []);
  assert.equal(buildSkillsRestoreText([], skillsRestoreTexts, 'skill'), '');
});

test('stripSkillFrontmatter: the body as the CLI loads it — no frontmatter, no blank lines before it', () => {
  assert.equal(stripSkillFrontmatter(`${frontmatter}# x\n\nbody\n`), '# x\n\nbody\n');
  assert.equal(stripSkillFrontmatter('---\r\nname: x\r\n---\r\n\r\n# x\r\n'), '# x\n');
  assert.equal(stripSkillFrontmatter('# no frontmatter\n'), '# no frontmatter\n');
  assert.equal(stripSkillFrontmatter('---\nname: x\nnever closed'), '---\nname: x\nnever closed');
});

// ── the payload ──

test('buildSkillsRestoreText (OpenCode, one text): the header, every skill with where its text is, then each restored skill whole', () => {
  const entries: SkillsRestoreEntry[] = [
    { name: 'review', status: 'text', baseDir: getSkillDir('review'), skillFile: `${getSkillDir('review')}/SKILL.md`, body: reviewBody },
    { name: 'commit', status: 'inContext', baseDir: getSkillDir('commit'), skillFile: `${getSkillDir('commit')}/SKILL.md`, body: null },
    { name: 'gone', status: 'unavailable', baseDir: '/x/gone', skillFile: null, body: null },
    { name: 'later', status: 'loadWithTool', baseDir: null, skillFile: null, body: null },
  ];
  const text = buildSkillsRestoreText(entries, skillsRestoreTexts, 'skill');
  assert.ok(text.startsWith(`${skillsRestoreHeader}\n`));
  assert.ok(text.includes(`- review: its current full text is below (skill file: ${getSkillDir('review')}/SKILL.md)`), 'the list names the skill FILE');
  assert.ok(text.includes(`- commit: its full text is already in your context (skill file: ${getSkillDir('commit')}/SKILL.md)`));
  assert.ok(text.includes('- gone: was loaded before but is not available now (base directory: /x/gone)'), 'no file known: the folder');
  assert.ok(text.includes('- later: not restored here: load it with the skill tool\n') || text.endsWith('- later: not restored here: load it with the skill tool'));
  assert.ok(
    text.includes(`## Skill: review\n${claudeSkillBaseDirPrefix}${getSkillDir('review')}\nSkill file: ${getSkillDir('review')}/SKILL.md\n\n${reviewBody}`),
    `the skill whole, its base directory and right under it the full path of its skill file: ${text}`,
  );
  assert.ok(!text.includes('## Skill: commit'), 'a skill already in the context is only named');
  assert.ok(!text.includes('(part'), 'one text has no part labels');
});

/** The bodies a set of parts carries, reassembled by part number whatever the order they arrive in. */
function reassembleParts(parts: readonly string[]): string {
  return parts.map((part) => part.split('\n').slice(1).join('\n')).join('\n');
}

test('buildClaudeSkillsRestoreParts: every part fits a hook\'s cap, carries its label, and every skill comes back WHOLE — one too long for a part goes on over several', () => {
  const longLines = Array.from({ length: 600 }, (_value, index) => `Rule ${index}: a line of the long skill that keeps the counter ${index}.`);
  const entries: SkillsRestoreEntry[] = [
    { name: 'test-guru', status: 'text', baseDir: getSkillDir('test-guru'), skillFile: `${getSkillDir('test-guru')}/SKILL.md`, body: longLines.join('\n') },
    { name: 'review', status: 'text', baseDir: getSkillDir('review'), skillFile: `${getSkillDir('review')}/SKILL.md`, body: reviewBody },
  ];
  const parts = buildClaudeSkillsRestoreParts(entries, skillsRestoreTexts, skillsRestoreSlotCount, skillsRestorePartMaxChars);
  assert.ok(parts.length > 3, `the long skill needs several parts: ${parts.length}`);
  for (const [index, part] of parts.entries()) {
    assert.ok(part.length <= skillsRestorePartMaxChars, `part ${index + 1} is ${part.length} characters`);
    assert.ok(part.startsWith(`${skillsRestoreHeader} (part ${index + 1} of ${parts.length})\n`), `part ${index + 1} label`);
  }
  assert.ok(parts[0].includes(skillsRestoreTexts.multiPartNote), 'the list says the parts may come in any order');
  const joined = reassembleParts(parts);
  // Every line of the long skill is there, in order, each whole — only the "continued" headings come between parts.
  const withoutContinued = joined.split('\n').filter((line) => !line.startsWith('## Skill: test-guru (continued from part ')).join('\n');
  assert.ok(withoutContinued.includes(longLines.join('\n')), 'the long skill is whole across its parts');
  // Each skill names its skill file right under its base directory; the part caps above count that line too.
  assert.ok(joined.includes(`## Skill: test-guru\n${claudeSkillBaseDirPrefix}${getSkillDir('test-guru')}\nSkill file: ${getSkillDir('test-guru')}/SKILL.md\n\nRule 0:`));
  assert.ok(joined.includes(`## Skill: review\n${claudeSkillBaseDirPrefix}${getSkillDir('review')}\nSkill file: ${getSkillDir('review')}/SKILL.md\n\n${reviewBody}`));
  assert.ok(parts.slice(1).every((part) => part.split('\n')[1].startsWith('## Skill: ')), 'a part after the first opens with a skill heading');
});

test('buildClaudeSkillsRestoreParts: a changed skill\'s changes that go on in a later part keep saying they are changes — never read as the skill\'s own text', () => {
  const changes = ['@@ line 1 @@', ...Array.from({ length: 600 }, (_value, index) => `+Rule ${index}: a new rule of the long skill.`)].join('\n');
  const parts = buildClaudeSkillsRestoreParts([{ name: 'long', status: 'changedSinceLoad', baseDir: getSkillDir('long'), skillFile: `${getSkillDir('long')}/SKILL.md`, body: changes }], skillsRestoreTexts, skillsRestoreSlotCount, skillsRestorePartMaxChars);
  assert.ok(parts.length > 2, `the changes take several parts (${parts.length})`);
  const joined = parts.join('\n');
  assert.ok(joined.includes('## Changes to skill long (continued from part 2)'), 'a later piece is headed as changes');
  assert.ok(!joined.includes('## Skill: long'), 'never as the skill\'s text');
});

test('buildClaudeSkillsRestoreParts: one part needs no label and no note', () => {
  const parts = buildClaudeSkillsRestoreParts([{ name: 'review', status: 'text', baseDir: getSkillDir('review'), skillFile: `${getSkillDir('review')}/SKILL.md`, body: reviewBody }], skillsRestoreTexts, skillsRestoreSlotCount, skillsRestorePartMaxChars);
  assert.equal(parts.length, 1);
  assert.equal(parts[0], buildSkillsRestoreText([{ name: 'review', status: 'text', baseDir: getSkillDir('review'), skillFile: `${getSkillDir('review')}/SKILL.md`, body: reviewBody }], skillsRestoreTexts, 'Skill'));
});

test('buildClaudeSkillsRestoreParts: a line too long for a part of its own is cut where the part ends, and nothing of it is lost', () => {
  const hugeLine = 'x'.repeat(skillsRestorePartMaxChars * 2);
  const parts = buildClaudeSkillsRestoreParts([{ name: 'minified', status: 'text', baseDir: getSkillDir('minified'), skillFile: `${getSkillDir('minified')}/SKILL.md`, body: hugeLine }], skillsRestoreTexts, skillsRestoreSlotCount, skillsRestorePartMaxChars);
  assert.ok(parts.every((part) => part.length <= skillsRestorePartMaxChars));
  const joined = reassembleParts(parts);
  const section = joined.slice(joined.indexOf(`${claudeSkillBaseDirPrefix}${getSkillDir('minified')}\nSkill file: ${getSkillDir('minified')}/SKILL.md\n\n`)).split('\n\n')[1];
  assert.equal(section.replace(/\n## Skill: minified \(continued from part \d+\)\n/g, ''), hugeLine);
});

test('buildClaudeSkillsRestoreParts: a skill that no longer fits the slots gets the load line — the newer skills keep their text', () => {
  const partBody = (seed: string): string => Array.from({ length: 120 }, (_value, index) => `${seed} line ${index} of a skill that fills about a part.`).join('\n');
  const entries: SkillsRestoreEntry[] = ['newest', 'middle', 'oldest'].map((name) => ({ name, status: 'text', baseDir: getSkillDir(name), skillFile: `${getSkillDir(name)}/SKILL.md`, body: partBody(name) }));
  const slotCount = 2;
  const parts = buildClaudeSkillsRestoreParts(entries, skillsRestoreTexts, slotCount, skillsRestorePartMaxChars);
  assert.ok(parts.length <= slotCount);
  const joined = reassembleParts(parts);
  assert.ok(joined.includes(partBody('newest')), 'the newest skill keeps its text');
  assert.ok(joined.includes('- oldest: not restored here: load it with the Skill tool'), `the oldest gets the load line: ${joined.slice(0, 900)}`);
  assert.ok(!joined.includes('## Skill: oldest'));
});

test('parseSkillsRestoreList: an earlier restore in either wording — the skill file (current) or the base directory (before it) — gives the folder back, and how the skill came back (a wording it does not know: null)', () => {
  const restoreOf = (lines: readonly string[]): string => [skillsRestoreHeader, 'intro', '', skillsRestoreTexts.listHeading, ...lines, ''].join('\n');
  assert.deepEqual(parseSkillsRestoreList([restoreOf(['- a: its current full text is below (skill file: /x/a/SKILL.md)', '- b: was loaded before but is not available now (base directory: /x/b)', '- c: not restored here: load it with the Skill tool', '- d: a wording of a later release (skill file: /x/d/SKILL.md)'])]), [
    { name: 'a', baseDir: '/x/a', status: 'text' },
    { name: 'b', baseDir: '/x/b', status: 'unavailable' },
    { name: 'c', baseDir: null, status: 'loadWithTool' },
    { name: 'd', baseDir: '/x/d', status: null },
  ]);
  // A restore written before the skill file was named: the base directory only.
  assert.deepEqual(parseSkillsRestoreList([restoreOf(['- old: its current full text is below (base directory: /home/user/project/.claude/skills/old)'])]), [{ name: 'old', baseDir: '/home/user/project/.claude/skills/old', status: 'text' }]);
});

test('parseSkillsRestoreList: reads the names back from the parts in any order, never from a skill\'s own text', () => {
  const entries: SkillsRestoreEntry[] = [
    { name: 'a', status: 'text', baseDir: '/x/a', skillFile: '/x/a/SKILL.md', body: '- b: looks like a list line\n' },
    { name: 'c', status: 'inContext', baseDir: '/x/c', skillFile: '/x/c/SKILL.md', body: null },
  ];
  const parts = buildClaudeSkillsRestoreParts(entries, skillsRestoreTexts, skillsRestoreSlotCount, skillsRestorePartMaxChars);
  assert.deepEqual(parseSkillsRestoreList([...parts].reverse()), [{ name: 'a', baseDir: '/x/a', status: 'text' }, { name: 'c', baseDir: '/x/c', status: 'inContext' }]);
  assert.deepEqual(parseSkillsRestoreList(['some other hook text\n- z: no']), []);
});

// ── OpenCode: the history, the block and the server ──

function buildSkillCall(name: string, status: 'completed' | 'error', dir: string | null): OpenCodeRestoreMessage {
  return {
    info: { role: 'assistant' },
    parts: [
      { type: 'step-start' },
      { type: 'tool', tool: 'skill', state: { status, input: { name }, metadata: status === 'completed' ? { name, ...(dir === null ? {} : { dir }) } : undefined } },
    ],
  };
}

test('getOpenCodeLoadedSkills: every COMPLETED skill call, newest first, one per name, with the folder it recorded', () => {
  const history: OpenCodeRestoreMessage[] = [
    { info: { role: 'user' }, parts: [{ type: 'text' }] },
    buildSkillCall('review', 'completed', '/x/review'),
    buildSkillCall('missing', 'error', null),
    { info: { role: 'assistant' }, parts: [{ type: 'tool', tool: 'read', state: { status: 'completed' } }] },
    buildSkillCall('commit', 'completed', '/x/commit'),
    buildSkillCall('review', 'completed', '/x/review'),
  ];
  assert.deepEqual(getOpenCodeLoadedSkills(history), [{ name: 'review', baseDir: '/x/review' }, { name: 'commit', baseDir: '/x/commit' }]);
});

const offeredSkills = [
  { name: 'review', location: '/x/review/SKILL.md', content: reviewBody },
  { name: 'commit', location: '/x/commit/SKILL.md', content: commitBody },
  { name: 'from-block', location: '/x/from-block/SKILL.md', content: '# from block\n' },
];

test('planOpenCodeSkillsRestore: the server\'s CURRENT text; a skill already after the summary only named; gone → not available now; a name ONLY the block holds gets a load line while the history is known', () => {
  const input = {
    loaded: [{ name: 'review', baseDir: '/old/review' }, { name: 'commit', baseDir: '/x/commit' }, { name: 'gone', baseDir: '/x/gone' }],
    blockNames: ['commit', 'from-block'],
    inContextNames: ['commit'],
    available: offeredSkills,
  };
  assert.deepEqual(planOpenCodeSkillsRestore({ ...input, isHistoryKnown: true }), [
    { name: 'review', status: 'text', baseDir: '/x/review', skillFile: '/x/review/SKILL.md', body: reviewBody },
    { name: 'commit', status: 'inContext', baseDir: '/x/commit', skillFile: '/x/commit/SKILL.md', body: null },
    { name: 'gone', status: 'unavailable', baseDir: '/x/gone', skillFile: null, body: null },
    { name: 'from-block', status: 'loadWithTool', baseDir: '/x/from-block', skillFile: '/x/from-block/SKILL.md', body: null },
  ]);
  // Without the history the block is the best record there is: its names come back whole.
  assert.deepEqual(planOpenCodeSkillsRestore({ ...input, isHistoryKnown: false }).at(-1), { name: 'from-block', status: 'text', baseDir: '/x/from-block', skillFile: '/x/from-block/SKILL.md', body: '# from block\n' });
});

test('planOpenCodeSkillsRestore: no answer from the server — every skill not in the context gets the load line; nothing loaded → nothing', () => {
  assert.deepEqual(
    planOpenCodeSkillsRestore({ loaded: [{ name: 'review', baseDir: '/x/review' }], blockNames: ['commit'], inContextNames: [], available: null, isHistoryKnown: true }).map((entry) => [entry.name, entry.status]),
    [['review', 'loadWithTool'], ['commit', 'loadWithTool']],
  );
  assert.deepEqual(planOpenCodeSkillsRestore({ loaded: [], blockNames: [], inContextNames: [], available: offeredSkills, isHistoryKnown: true }), []);
});

test('the OpenCode functions are self-contained — they work from their own source alone, as the plugin embeds them', () => {
  const sources = [getOpenCodeLoadedSkills, planOpenCodeSkillsRestore, renderSkillsRestoreList, renderSkillsRestoreSection, buildSkillsRestoreText].map((fn) => fn.toString()).join(';\n');
  // `__name`: the helper the test runner's transform injects into function bodies (the built `dist/` has none).
  const embedded: { build: typeof buildSkillsRestoreText; plan: typeof planOpenCodeSkillsRestore; loaded: typeof getOpenCodeLoadedSkills } = new Function(`const __name = (target) => target; ${sources}; return { build: buildSkillsRestoreText, plan: planOpenCodeSkillsRestore, loaded: getOpenCodeLoadedSkills };`)();
  const history = [buildSkillCall('review', 'completed', '/x/review')];
  const input = { loaded: embedded.loaded(history), blockNames: ['from-block'], inContextNames: [], available: offeredSkills, isHistoryKnown: false };
  assert.equal(
    embedded.build(embedded.plan(input), skillsRestoreTexts, 'skill'),
    buildSkillsRestoreText(planOpenCodeSkillsRestore({ ...input, loaded: getOpenCodeLoadedSkills(history) }), skillsRestoreTexts, 'skill'),
  );
});
