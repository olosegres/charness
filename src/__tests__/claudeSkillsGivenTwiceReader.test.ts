/**
 * @description The read of a Claude compaction's records for the skills-given-twice check (`utils/claudeSkillsGivenTwiceReader.ts`), on
 * a transcript file: a compaction is reported ONCE — a read that still sees the records checked last (the previous compaction's,
 * this one's not written yet) is tried again after the next delay and finds the new ones; a later read of the same compaction
 * reports nothing; the other hooks' texts that keep arriving in the epoch never make the same compaction look new. The detection
 * itself is `skillsGivenTwice.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readNewClaudeCompactionSkillsGivenTwice } from '../utils/claudeSkillsGivenTwiceReader';
import { buildClaudeSkillsRestoreParts, claudeSkillBaseDirPrefix, skillsRestorePartMaxChars, skillsRestoreSlotCount, type SkillFolderReader } from '../utils/skillsRestore';
import { skillsRestoreTexts } from '../opencodePlugin/skillsRestoreText';

const skillDir = '/home/user/project/.claude/skills/review';
const reviewBody = '# review\n\nRead the diff line by line.\n';
const folders: SkillFolderReader = { readSkillFile: (skillFile) => (skillFile === `${skillDir}/SKILL.md` ? `---\nname: review\n---\n\n${reviewBody}` : null) };
const noWait = async (): Promise<void> => {};

/** One compaction's records as the CLI writes them: the boundary, its re-attach, the bot's restore (giving review whole). */
function buildCompactionLines(compactionId: string): string[] {
  const parts = buildClaudeSkillsRestoreParts([{ name: 'review', status: 'text', baseDir: skillDir, skillFile: `${skillDir}/SKILL.md`, body: reviewBody }], skillsRestoreTexts, skillsRestoreSlotCount, skillsRestorePartMaxChars);
  return [
    { type: 'system', subtype: 'compact_boundary', uuid: `boundary-${compactionId}` },
    { type: 'attachment', uuid: `invoked-${compactionId}`, attachment: { type: 'invoked_skills', skills: [{ name: 'review', path: 'projectSettings:review', content: `${claudeSkillBaseDirPrefix}${skillDir}\n\n${reviewBody}` }] } },
    { type: 'attachment', uuid: `restore-${compactionId}`, attachment: { type: 'hook_additional_context', content: parts, hookName: 'SessionStart', hookEvent: 'SessionStart' } },
  ].map((record) => JSON.stringify(record));
}

/** A later hook's text in the epoch (the inbox hook's): not the bot's restore. */
const inboxHookLine = JSON.stringify({ type: 'attachment', uuid: 'inbox-1', attachment: { type: 'hook_additional_context', content: ['[todo board] 3 open items'], hookName: 'PostToolUse', hookEvent: 'PostToolUse' } });

function withTranscript(run: (transcriptPath: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-twice-reader-'));
  return run(path.join(dir, 'session.jsonl')).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function appendLines(transcriptPath: string, lines: readonly string[]): void {
  fs.appendFileSync(transcriptPath, lines.map((line) => `${line}\n`).join(''));
}

test('a compaction is reported once: the first read finds it, a later read of the same records — other hooks\' texts arrived since — finds nothing new', async () => {
  await withTranscript(async (transcriptPath) => {
    appendLines(transcriptPath, buildCompactionLines('a'));
    const first = await readNewClaudeCompactionSkillsGivenTwice(transcriptPath, undefined, { delaysMs: [0], folders, wait: noWait });
    assert.ok(first, 'found');
    assert.deepEqual(first.skills, [{ name: 'review', chars: reviewBody.length }]);
    appendLines(transcriptPath, [inboxHookLine]);
    assert.equal(await readNewClaudeCompactionSkillsGivenTwice(transcriptPath, first.recordsId, { delaysMs: [0, 0], folders, wait: noWait }), null);
  });
});

test('a read that comes before the compaction\'s records still sees the previous compaction\'s: it waits for the next delay and finds the new ones', async () => {
  await withTranscript(async (transcriptPath) => {
    appendLines(transcriptPath, buildCompactionLines('a'));
    const previous = await readNewClaudeCompactionSkillsGivenTwice(transcriptPath, undefined, { delaysMs: [0], folders, wait: noWait });
    assert.ok(previous);
    const waits: number[] = [];
    const found = await readNewClaudeCompactionSkillsGivenTwice(transcriptPath, previous.recordsId, {
      delaysMs: [3, 10, 30],
      folders,
      // The CLI writes the new compaction's records between the first read and the second.
      wait: async (ms) => { waits.push(ms); if (waits.length === 2) appendLines(transcriptPath, buildCompactionLines('b')); },
    });
    assert.deepEqual(waits, [3, 10], 'two reads, the second finds them');
    assert.ok(found && found.recordsId !== previous.recordsId);
    assert.deepEqual(found.skills.map((skill) => skill.name), ['review']);
  });
});

test('no restore of the bot by the last delay (no skill to give back, a transcript never written): nothing', async () => {
  await withTranscript(async (transcriptPath) => {
    assert.equal(await readNewClaudeCompactionSkillsGivenTwice(transcriptPath, undefined, { delaysMs: [0, 0], folders, wait: noWait }), null, 'no file');
    appendLines(transcriptPath, [JSON.stringify({ type: 'system', subtype: 'compact_boundary' }), inboxHookLine]);
    assert.equal(await readNewClaudeCompactionSkillsGivenTwice(transcriptPath, undefined, { delaysMs: [0, 0], folders, wait: noWait }), null, 'no restore');
  });
});
