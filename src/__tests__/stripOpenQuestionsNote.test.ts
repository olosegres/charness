/**
 * @description The note about the open questions is the bot's glue: a stored prompt is shown without it — in the resume recap, in the
 * hand-over to another backend and in a session's title (`getUserPromptWithoutGlue`). The note here is the one `buildOpenQuestionsNote`
 * writes, so a change of its wording that the stripping does not know fails this file.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { buildThreadContextPreamble, getUserPromptWithoutGlue, prependThreadContextPreamble } from '../threadContextPreamble';
import type { OpenQuestionRecord } from '../types';
import { joinMessageContextBlocks, getPromptWithMessageContext } from '../utils/messageContext';
import { buildOpenQuestionsNote } from '../utils/openQuestionPlan';

const askedAt = Date.UTC(2026, 11, 30, 14, 5);

function createRecord(id: string, question: string, messageId: number | null = 4312): OpenQuestionRecord {
  return {
    id,
    messageId,
    askedAt,
    setAsideAt: askedAt,
    questions: [{ header: 'Deploy', question, options: [{ label: 'Push now', description: '' }, { label: 'Wait', description: '' }] }],
    answers: [null],
    lateFromIndex: 0,
  };
}

/** The note about these questions, as the bot writes it. */
function buildNote(...records: OpenQuestionRecord[]): string {
  const note = buildOpenQuestionsNote(records, askedAt);
  assert.ok(note, 'precondition: open questions make a note');
  return note;
}

/** A prompt the way it is forwarded while questions are open: the note leads what else the message carries, then the words. */
function buildPrompt(words: string, note: string, otherBlock?: string): string {
  const block = joinMessageContextBlocks([note, otherBlock]);
  assert.ok(block);
  return getPromptWithMessageContext(words, { block, isForwarded: false });
}

const preamble = buildThreadContextPreamble({ key: makeTelegramKey(-1001111111111, 111), subdir: 'example' });

describe('a stored prompt is shown without the note about the open questions', () => {
  it('after the preamble, with one question or several: the person\'s words alone are left', () => {
    const one = buildNote(createRecord('a', 'Push now?'));
    const two = buildNote(createRecord('a', 'Push now?'), createRecord('b', 'Which "docs"?\nSay [one].', null));
    for (const note of [one, two]) {
      assert.equal(getUserPromptWithoutGlue(prependThreadContextPreamble(preamble, buildPrompt('look at the PR', note))), 'look at the PR', note);
      assert.equal(getUserPromptWithoutGlue(buildPrompt('look at the PR', note)), 'look at the PR', note);
    }
  });

  it('the note of an older version of the bot, still in the stored conversations', () => {
    const older = '[Your open questions in this topic; this message may answer one of them:\n- message id 4312, asked 14:05: "Push now?"\nIf it does, act on the answer and call close_question with that id.]';
    assert.equal(getUserPromptWithoutGlue(buildPrompt('look at the PR', older)), 'look at the PR');
  });

  it('what else the message carried stays', () => {
    const quote = '[In reply to the agent]\n> the build is green';
    assert.equal(getUserPromptWithoutGlue(buildPrompt('then ship it', buildNote(createRecord('a', 'Push now?')), quote)), `${quote}\n\nthen ship it`);
  });

  it('two messages the CLI stored as one turn lose both notes', () => {
    const note = buildNote(createRecord('a', 'Push now?'));
    assert.equal(getUserPromptWithoutGlue(`${buildPrompt('first', note)}\n${buildPrompt('second', note)}`), 'first\nsecond');
  });

  it('words that only look like the note stay as they are', () => {
    const [firstLine] = buildNote(createRecord('a', 'Push now?')).split('\n');
    for (const words of [`${firstLine}\nwhat is this line in the log?`, `why does it say ${buildNote(createRecord('a', 'Push now?'))}`]) {
      assert.equal(getUserPromptWithoutGlue(words), words);
    }
  });
});
