/**
 * @description The note the bot's OpenCode compaction plugin leaves when a compaction gave the agent a skill twice, and how the OpenCode
 * adapter takes it (`utils/openCodeSkillsGivenTwiceNote.ts`): read once and removed; a broken note is removed and reads as none; a
 * session id that cannot name a file never reaches a path. The plugin's writing is pinned in `openCodeCompactPlugin.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getOpenCodeSkillsGivenTwiceDir, openCodeSkillsGivenTwiceDirName, parseOpenCodeSkillsGivenTwiceNote, takeNewOpenCodeSkillsGivenTwiceNote, takeOpenCodeSkillsGivenTwiceNote } from '../utils/openCodeSkillsGivenTwiceNote';

function withNoteDir(run: (noteDir: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-twice-note-'));
  try {
    const noteDir = path.join(root, openCodeSkillsGivenTwiceDirName);
    fs.mkdirSync(noteDir);
    run(noteDir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('the folder sits beside OpenCode\'s plugin folder, where the plugin finds it from its own file', () => {
  assert.equal(getOpenCodeSkillsGivenTwiceDir('/home/user/.config/opencode/plugins'), '/home/user/.config/opencode/charness-skills-given-twice');
});

test('a note is taken once: read, then removed', () => {
  withNoteDir((noteDir) => {
    fs.writeFileSync(path.join(noteDir, 'ses_a.json'), JSON.stringify({ summaryId: 'msg_s', skills: [{ name: 'review', chars: 120 }] }));
    assert.deepEqual(takeOpenCodeSkillsGivenTwiceNote(noteDir, 'ses_a'), { summaryId: 'msg_s', skills: [{ name: 'review', chars: 120 }] });
    assert.deepEqual(fs.readdirSync(noteDir), []);
    assert.equal(takeOpenCodeSkillsGivenTwiceNote(noteDir, 'ses_a'), null, 'nothing left to take');
    assert.equal(takeOpenCodeSkillsGivenTwiceNote(path.join(noteDir, 'missing'), 'ses_a'), null, 'no folder at all');
  });
});

test('a broken note reads as none and is removed; a session id that is not a plain id never reaches a path', () => {
  withNoteDir((noteDir) => {
    fs.writeFileSync(path.join(noteDir, 'ses_b.json'), '{"summaryId":');
    assert.equal(takeOpenCodeSkillsGivenTwiceNote(noteDir, 'ses_b'), null);
    assert.deepEqual(fs.readdirSync(noteDir), []);
    fs.writeFileSync(path.join(path.dirname(noteDir), 'escape.json'), JSON.stringify({ summaryId: 'x', skills: [] }));
    assert.equal(takeOpenCodeSkillsGivenTwiceNote(noteDir, '../escape'), null);
    assert.ok(fs.existsSync(path.join(path.dirname(noteDir), 'escape.json')), 'the file outside the folder is untouched');
  });
});

test('parse: a skill entry of the wrong shape is dropped, a note of the wrong shape is none', () => {
  assert.deepEqual(parseOpenCodeSkillsGivenTwiceNote(JSON.stringify({ summaryId: 's', skills: [{ name: 'a', chars: 4 }, { name: 'b' }, 'c'] })), { summaryId: 's', skills: [{ name: 'a', chars: 4 }] });
  assert.equal(parseOpenCodeSkillsGivenTwiceNote(JSON.stringify({ skills: [] })), null);
  assert.equal(parseOpenCodeSkillsGivenTwiceNote('[]'), null);
});

test('a summary is told once: the note the plugin writes again for the same summary (a server restart) is taken but not told; a new summary is', () => {
  withNoteDir((noteDir) => {
    const write = (summaryId: string): void => fs.writeFileSync(path.join(noteDir, 'ses_c.json'), JSON.stringify({ summaryId, skills: [{ name: 'review', chars: 120 }] }));
    write('msg_s1');
    const first = takeNewOpenCodeSkillsGivenTwiceNote(noteDir, 'ses_c', undefined);
    assert.equal(first?.summaryId, 'msg_s1');
    write('msg_s1');
    assert.equal(takeNewOpenCodeSkillsGivenTwiceNote(noteDir, 'ses_c', 'msg_s1'), null);
    assert.deepEqual(fs.readdirSync(noteDir), [], 'taken all the same');
    write('msg_s2');
    assert.equal(takeNewOpenCodeSkillsGivenTwiceNote(noteDir, 'ses_c', 'msg_s1')?.summaryId, 'msg_s2');
    fs.writeFileSync(path.join(noteDir, 'ses_c.json'), JSON.stringify({ summaryId: 'msg_s3', skills: [] }));
    assert.equal(takeNewOpenCodeSkillsGivenTwiceNote(noteDir, 'ses_c', 'msg_s2'), null, 'a note naming no skill tells nothing');
  });
});
