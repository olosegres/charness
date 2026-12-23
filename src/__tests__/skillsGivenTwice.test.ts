/**
 * @description The check that a compaction gave the agent a skill's full text twice (`utils/skillsGivenTwice.ts`), on the record
 * shapes the Claude transcript holds right after a compaction (Claude Code's own re-attach `invoked_skills` and the bot's restore in
 * `hook_additional_context`, built by the restore's own code) and on the messages the OpenCode plugin sees. The process-level flow
 * that shows the line in a topic is `skillsRestoreE2e.test.ts` ("an OLDER CLI…"); the switch and the post are pinned in
 * `skillsGivenTwiceAlert.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import {
  buildClaudeSkillsRestoreParts,
  claudeSkillBaseDirPrefix,
  collectClaudeEpochSkills,
  skillsRestorePartMaxChars,
  skillsRestoreSlotCount,
  type OpenCodeRestoreMessage,
  type SkillFolderReader,
} from '../utils/skillsRestore';
import {
  skillsRestoreTexts,
  type SkillsRestoreEntry,
  type SkillsRestoreStatus,
} from '../opencodePlugin/skillsRestoreText';
import { findClaudeSkillsGivenTwice, findOpenCodeSkillsGivenTwice, getApproxTokenCount, getSkillsGivenTwiceTokens, type OpenCodeCheckedMessage } from '../utils/skillsGivenTwice';

const skillsRoot = '/home/user/project/.claude/skills';
const frontmatter = '---\nname: x\ndescription: y\n---\n\n';
const reviewBody = '# review\n\nRead the diff line by line.\n';
const bigBody = Array.from({ length: 900 }, (_value, index) => `Rule ${index}: a rule of the big skill.`).join('\n');
/** Claude Code 2.1.322's re-attach of a skill past 20,000 characters: the start, then its notice. */
const bigCutCopy = `${bigBody.slice(0, 19_000)}\n\n[... skill content truncated for compaction; use Read on the skill path if you need the full text]`;

function getSkillDir(name: string): string {
  return `${skillsRoot}/${name}`;
}

function createFolders(files: Record<string, string>): SkillFolderReader {
  return { readSkillFile: (skillFile) => files[skillFile] ?? null };
}

const folders = createFolders({
  [`${getSkillDir('review')}/SKILL.md`]: `${frontmatter}${reviewBody}`,
  [`${getSkillDir('big')}/SKILL.md`]: `${frontmatter}${bigBody}`,
});

/** Claude Code's re-attach as the transcript holds it: each skill's message, its base directory line first. */
function buildInvokedSkills(skills: ReadonlyArray<{ name: string; dir: string; body: string }>): string {
  return JSON.stringify({
    type: 'attachment',
    attachment: { type: 'invoked_skills', skills: skills.map((skill) => ({ name: skill.name, path: `projectSettings:${skill.name}`, content: `${claudeSkillBaseDirPrefix}${skill.dir}\n\n${skill.body}` })) },
  });
}

/** The bot's restore as the transcript holds it: its parts, built by the restore's own code, in one hook record. */
function buildRestoreRecord(skills: ReadonlyArray<{ name: string; status: SkillsRestoreStatus; body: string | null }>): string {
  const entries: SkillsRestoreEntry[] = skills.map((skill) => ({ name: skill.name, status: skill.status, baseDir: getSkillDir(skill.name), skillFile: `${getSkillDir(skill.name)}/SKILL.md`, body: skill.body }));
  const parts = buildClaudeSkillsRestoreParts(entries, skillsRestoreTexts, skillsRestoreSlotCount, skillsRestorePartMaxChars);
  return JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', content: [...parts].reverse(), hookName: 'SessionStart', hookEvent: 'SessionStart' } });
}

function findInEpoch(lines: readonly string[], reader: SkillFolderReader = folders) {
  return findClaudeSkillsGivenTwice(collectClaudeEpochSkills(lines), reader);
}

test('Claude: the bot gave a skill whole AND Claude Code re-attached it whole → it arrived twice, with the size of the copy', () => {
  const found = findInEpoch([
    buildInvokedSkills([{ name: 'review', dir: getSkillDir('review'), body: reviewBody }]),
    buildRestoreRecord([{ name: 'review', status: 'text', body: reviewBody }]),
  ]);
  assert.deepEqual(found, [{ name: 'review', chars: reviewBody.length }]);
});

test('Claude: no double copy — the restore only NAMED the re-attached skill, gave whole one the CLI did not carry, or there was no restore', () => {
  const reattached = buildInvokedSkills([{ name: 'review', dir: getSkillDir('review'), body: reviewBody }]);
  assert.deepEqual(findInEpoch([reattached, buildRestoreRecord([{ name: 'review', status: 'inContext', body: null }])]), [], 'named only');
  assert.deepEqual(findInEpoch([buildRestoreRecord([{ name: 'review', status: 'text', body: reviewBody }])]), [], 'the CLI re-attached nothing');
  assert.deepEqual(findInEpoch([reattached]), [], 'no restore of the bot');
  assert.deepEqual(findInEpoch([]), [], 'nothing at all');
});

test('Claude: a copy the CLI CUT short is no second full text — the bot gives such a skill whole on purpose', () => {
  const found = findInEpoch([
    buildInvokedSkills([{ name: 'big', dir: getSkillDir('big'), body: bigCutCopy }]),
    buildRestoreRecord([{ name: 'big', status: 'text', body: bigBody }]),
  ]);
  assert.deepEqual(found, []);
});

test('Claude: an OLDER CLI (2.1.322) cuts the big skill and carries the small one whole while the bot gives both whole → only the small one arrived twice', () => {
  const found = findInEpoch([
    buildInvokedSkills([{ name: 'big', dir: getSkillDir('big'), body: bigCutCopy }, { name: 'review', dir: getSkillDir('review'), body: reviewBody }]),
    buildRestoreRecord([{ name: 'big', status: 'text', body: bigBody }, { name: 'review', status: 'text', body: reviewBody }]),
  ]);
  assert.deepEqual(found.map((skill) => skill.name), ['review']);
});

test('Claude: an outdated copy re-attached beside the current text is a second full text too; a same-named skill of ANOTHER folder is not', () => {
  const oldBody = reviewBody.replace('line by line', 'once');
  assert.deepEqual(findInEpoch([
    buildInvokedSkills([{ name: 'review', dir: getSkillDir('review'), body: oldBody }]),
    buildRestoreRecord([{ name: 'review', status: 'text', body: reviewBody }]),
  ]), [{ name: 'review', chars: oldBody.length }]);
  assert.deepEqual(findInEpoch([
    buildInvokedSkills([{ name: 'review', dir: '/home/user/other/.claude/skills/review', body: reviewBody }]),
    buildRestoreRecord([{ name: 'review', status: 'text', body: reviewBody }]),
  ]), []);
});

test('Claude: listed as given whole but its section never landed (a slot that printed nothing) → not counted: the alert must never be false', () => {
  const entries: SkillsRestoreEntry[] = [{ name: 'big', status: 'text', baseDir: getSkillDir('big'), skillFile: `${getSkillDir('big')}/SKILL.md`, body: bigBody }];
  const parts = buildClaudeSkillsRestoreParts(entries, skillsRestoreTexts, skillsRestoreSlotCount, skillsRestorePartMaxChars);
  assert.ok(parts.length > 2, 'the big skill takes several parts');
  const listOnly = JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', content: [parts[0]], hookName: 'SessionStart', hookEvent: 'SessionStart' } });
  const invoked = buildInvokedSkills([{ name: 'big', dir: getSkillDir('big'), body: bigBody }]);
  assert.ok(!parts[0].includes('## Skill: big\n'), 'part 1 holds the list only');
  assert.deepEqual(findInEpoch([invoked, listOnly]), []);
  const whole = JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', content: parts, hookName: 'SessionStart', hookEvent: 'SessionStart' } });
  assert.deepEqual(findInEpoch([invoked, whole]).map((skill) => skill.name), ['big'], 'with every part it counts');
});

test('Claude: a skill whose file is gone is passed over — whether the copy was cut cannot be told, and the alert must never be false', () => {
  const found = findInEpoch([
    buildInvokedSkills([{ name: 'review', dir: getSkillDir('review'), body: reviewBody }]),
    buildRestoreRecord([{ name: 'review', status: 'text', body: reviewBody }]),
  ], createFolders({}));
  assert.deepEqual(found, []);
});

// ── OpenCode: what the plugin sees before it adds its restore ──

const offered: SkillsRestoreEntry[] = [
  { name: 'review', status: 'text', baseDir: '/x/review', skillFile: '/x/review/SKILL.md', body: reviewBody },
  { name: 'commit', status: 'inContext', baseDir: '/x/commit', skillFile: '/x/commit/SKILL.md', body: null },
];

test('OpenCode: a restore OpenCode adds itself beside the plugin\'s (another part holding the skill\'s text) → that skill arrives twice', () => {
  const messages: OpenCodeRestoreMessage[] = [
    { info: { role: 'user' }, parts: [{ type: 'compaction' }, { id: 'prt_own_restore', type: 'text', text: `<skill name="review">\r\n${reviewBody.replace(/\n/g, '\r\n')}</skill>` }] },
    { info: { role: 'assistant' }, parts: [{ type: 'text', text: 'the summary' }] },
  ];
  assert.deepEqual(findOpenCodeSkillsGivenTwice(messages, offered), [{ name: 'review', chars: reviewBody.trim().length }]);
});

test('OpenCode: as measured today — nothing else after the summary holds the skill\'s text → nothing; a skill only named is never counted', () => {
  const messages: OpenCodeRestoreMessage[] = [
    { info: { role: 'user' }, parts: [{ type: 'compaction' }] },
    { info: { role: 'assistant' }, parts: [{ type: 'text', text: 'the summary names review' }] },
    { info: { role: 'assistant' }, parts: [{ type: 'tool', tool: 'skill', state: { status: 'completed', input: { name: 'commit' }, output: '# commit\n\nCommit per scope.\n' } }] },
  ];
  assert.deepEqual(findOpenCodeSkillsGivenTwice(messages, offered), []);
  assert.deepEqual(findOpenCodeSkillsGivenTwice(messages, [{ ...offered[0], body: '\n\n' }]), [], 'an empty skill is passed over');
});

test('OpenCode: a message or part of an unexpected shape holds nothing and never throws — the restore it runs beside must not be lost', () => {
  const messages: Array<OpenCodeCheckedMessage | null> = [null, { parts: null }, {}, { parts: [null, { type: 'text' }, { type: 'text', text: reviewBody }] }];
  assert.deepEqual(findOpenCodeSkillsGivenTwice(messages, offered).map((skill) => skill.name), ['review']);
});

test('OpenCode: a tool output that holds the whole skill (a read of its file) counts as a second copy', () => {
  const messages: OpenCodeRestoreMessage[] = [{ info: { role: 'assistant' }, parts: [{ type: 'tool', tool: 'read', state: { status: 'completed', output: `${frontmatter}${reviewBody}` } }] }];
  assert.deepEqual(findOpenCodeSkillsGivenTwice(messages, offered).map((skill) => skill.name), ['review']);
});

test('findOpenCodeSkillsGivenTwice is self-contained — it works from its own source alone, as the plugin embeds it', () => {
  // `__name`: the helper the test runner's transform injects into function bodies (the built `dist/` has none).
  const embedded: typeof findOpenCodeSkillsGivenTwice = new Function(`const __name = (target) => target; ${findOpenCodeSkillsGivenTwice.toString()}; return findOpenCodeSkillsGivenTwice;`)();
  const messages: OpenCodeRestoreMessage[] = [{ info: { role: 'user' }, parts: [{ type: 'text', text: reviewBody }] }];
  assert.deepEqual(embedded(messages, offered), findOpenCodeSkillsGivenTwice(messages, offered));
});

test('the size the operator reads: about four characters per token, all the skills together', () => {
  assert.equal(getApproxTokenCount(28_000), 7_000);
  assert.equal(getSkillsGivenTwiceTokens([{ name: 'a', chars: 40_000 }, { name: 'b', chars: 2_000 }]), 10_500);
  assert.equal(getSkillsGivenTwiceTokens([]), 0);
});
