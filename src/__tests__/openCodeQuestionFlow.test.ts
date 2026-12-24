/**
 * @description Pure logic for the OpenCode question UX (plan
 * `2026-06-09-question-ux.md`). These tests are the PRIMARY safety net for the
 * question-answer path: every save auto-deploys to the live bot and OpenCode
 * questions can't be force-triggered on demand, so a regression here would
 * silently break question answering for real users.
 *
 * Coverage:
 *  - S1: option descriptions rendered under each numbered label (and NOT on the
 *    button — that is asserted in the body line shape; buttons are bot-side).
 *  - A description that only repeats its option's label is not printed (the option would show twice); a different one stays.
 *  - S2: the sequential answer state machine — answering a non-final question
 *    advances WITHOUT submitting; answering the last builds the full matrix with
 *    the REAL collected answers and signals exactly one submit.
 *  - S2 restore-compat: an OLD persisted entry (no `answers`/`currentIndex`) is
 *    migrated to the new shape instead of crashing.
 *  - A question that ends keeps its text: the closed text is the posted body plus a note.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildClosedQuestionPlainText,
  buildClosedQuestionText,
  buildClosedQuestionForms,
  buildQuestionBodyLines,
  buildQuestionBodyLinesPlain,
  getOptionDescriptionToShow,
  recordAnswerAndAdvance,
  migratePendingQuestionState,
  getQuestionReplyRoute,
} from '../openCodeQuestionFlow';
import { renderAgentEmphasisHtml } from '../connectors/telegram/renderAgentHtml';
import type {
  OpenCodeQuestion,
  PendingQuestionState,
} from '../types';

// An identity "escape" makes the assertions read the raw text; the renderer is
// `renderAgentEmphasisHtml` — what matters here is the line SHAPE (numbering,
// description placement), not the escape rules.
const noEscape = (text: string): string => text;

function makeQuestion(partial: Partial<OpenCodeQuestion>): OpenCodeQuestion {
  return {
    question: 'Q?',
    options: [{ label: 'A' }, { label: 'B' }],
    ...partial,
  };
}

function makePending(
  questions: OpenCodeQuestion[],
  answers: (string[] | null)[],
  currentIndex: number,
): PendingQuestionState {
  return {
    data: { requestId: 'req-1', questions },
    messageId: 100,
    answers,
    currentIndex,
  };
}

// ── S1: option descriptions in the body ─────────────────────────────────────

test('S1: option WITH a description renders the description on an indented sub-line', () => {
  const question = makeQuestion({
    header: 'Pick a DB',
    question: 'Which database?',
    options: [
      { label: 'Postgres', description: 'relational, ACID' },
      { label: 'SQLite' },
    ],
  });

  const lines = buildQuestionBodyLines(question, noEscape);

  assert.deepEqual(lines, [
    '❓ <b>Pick a DB</b>',
    'Which database?',
    '1. Postgres',
    '   relational, ACID',
    '2. SQLite',
  ]);
});

test('S1: when header equals question, the question line is not duplicated', () => {
  const question = makeQuestion({
    header: 'Confirm?',
    question: 'Confirm?',
    options: [{ label: 'Yes', description: 'do it' }, { label: 'No' }],
  });

  const lines = buildQuestionBodyLines(question, noEscape);

  assert.deepEqual(lines, [
    '❓ <b>Confirm?</b>',
    '1. Yes',
    '   do it',
    '2. No',
  ]);
});

test('S1: no descriptions → just the numbered labels, no stray indented lines', () => {
  const question = makeQuestion({
    header: 'Pick',
    question: 'Pick one',
    options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
  });

  const lines = buildQuestionBodyLines(question, noEscape);

  assert.deepEqual(lines, [
    '❓ <b>Pick</b>',
    'Pick one',
    '1. A',
    '2. B',
    '3. C',
  ]);
});

test('S1: the text renderer is applied to header, question, label and description', () => {
  const question = makeQuestion({
    header: 'H*',
    question: 'Q*',
    options: [{ label: 'L*', description: 'D*' }],
  });

  const lines = buildQuestionBodyLines(question, text => text.replace(/\*/g, '\\*'));

  assert.deepEqual(lines, [
    '❓ <b>H\\*</b>',
    'Q\\*',
    '1. L\\*',
    '   D\\*',
  ]);
});

test('S1: plain fallback mirrors the body but without bold/escaping', () => {
  const question = makeQuestion({
    header: 'Pick a DB',
    question: 'Which database?',
    options: [
      { label: 'Postgres', description: 'relational' },
      { label: 'SQLite' },
    ],
  });

  assert.deepEqual(buildQuestionBodyLinesPlain(question), [
    '❓ Pick a DB',
    'Which database?',
    '1. Postgres',
    '   relational',
    '2. SQLite',
  ]);
});

// ── A description that repeats its label is not printed ─────────────────────

test('an option whose description is its label shows the label once, in the body and in the plain fallback', () => {
  const question = makeQuestion({
    header: 'Color',
    question: 'Which color do you prefer?',
    options: [
      { label: 'Red', description: 'Red' },
      { label: 'Blue', description: 'Blue' },
    ],
  });

  assert.deepEqual(buildQuestionBodyLines(question, noEscape), [
    '❓ <b>Color</b>',
    'Which color do you prefer?',
    '1. Red',
    '2. Blue',
  ]);
  assert.deepEqual(buildQuestionBodyLinesPlain(question), [
    '❓ Color',
    'Which color do you prefer?',
    '1. Red',
    '2. Blue',
  ]);
});

test('a repeat is the same words trimmed, in any case, with or without trailing punctuation — on either side', () => {
  const repeats: Array<{ label: string; description: string }> = [
    { label: 'Red', description: '  Red  ' },
    { label: 'Red', description: 'RED' },
    { label: 'Red', description: 'red.' },
    { label: 'Red', description: 'Red!' },
    { label: 'Red', description: 'Red?' },
    { label: 'Red', description: 'Red…' },
    { label: 'Red', description: 'Red,' },
    { label: 'Red', description: 'Red;' },
    { label: 'Red', description: 'Red:' },
    { label: 'Red', description: 'Red。' },
    { label: 'Red', description: 'Red. ' },
    { label: 'Red.', description: 'Red' },
    { label: 'Red!', description: 'red.' },
    { label: 'Красный', description: 'КРАСНЫЙ.' },
  ];

  for (const repeat of repeats) {
    assert.equal(getOptionDescriptionToShow(repeat), undefined, `«${repeat.description}» repeats «${repeat.label}»`);
    const question = makeQuestion({ options: [repeat] });
    assert.deepEqual(buildQuestionBodyLines(question, noEscape), ['❓ <b>Q?</b>', `1. ${repeat.label}`], `body: «${repeat.description}»`);
    assert.deepEqual(buildQuestionBodyLinesPlain(question), ['❓ Q?', `1. ${repeat.label}`], `plain: «${repeat.description}»`);
  }
});

test('a description that says more than the label stays, even when it starts with the label', () => {
  const stays: Array<{ label: string; description: string }> = [
    { label: 'Red', description: 'Red wine' },
    { label: 'Red wine', description: 'Red' },
    { label: 'Red', description: 'The warm one.' },
    { label: 'Red', description: 'Red, like a rose' },
    { label: 'Red', description: 'Re d' },
    { label: 'Red', description: '...' },
  ];

  for (const option of stays) {
    assert.equal(getOptionDescriptionToShow(option), option.description, `«${option.description}» is kept for «${option.label}»`);
    assert.deepEqual(buildQuestionBodyLines(makeQuestion({ options: [option] }), noEscape), ['❓ <b>Q?</b>', `1. ${option.label}`, `   ${option.description}`]);
  }
});

test('an option with no description (absent or empty) has none to show', () => {
  assert.equal(getOptionDescriptionToShow({ label: 'Red' }), undefined);
  assert.equal(getOptionDescriptionToShow({ label: 'Red', description: '' }), undefined);
});

test('only the repeating options lose their sub-line: the numbering and the other descriptions are as before', () => {
  const question = makeQuestion({
    header: 'Pick a DB',
    question: 'Which database?',
    options: [
      { label: 'Postgres', description: 'Postgres' },
      { label: 'SQLite', description: 'embedded, zero-config' },
      { label: 'MySQL', description: 'mysql.' },
    ],
  });

  assert.deepEqual(buildQuestionBodyLines(question, noEscape), [
    '❓ <b>Pick a DB</b>',
    'Which database?',
    '1. Postgres',
    '2. SQLite',
    '   embedded, zero-config',
    '3. MySQL',
  ]);
});

test('the text a closed question is edited to leaves the repeat out too, as the question was posted', () => {
  const question = makeQuestion({
    options: [{ label: 'Red', description: 'Red.' }, { label: 'Blue', description: 'Cold' }],
  });

  assert.deepEqual(buildClosedQuestionText(question, '✅ Answer: Red', noEscape).split('\n'), ['❓ <b>Q?</b>', '1. Red', '2. Blue', '   Cold', '', '✅ Answer: Red']);
  assert.deepEqual(buildClosedQuestionPlainText(question, '✅ Answer: Red').split('\n'), ['❓ Q?', '1. Red', '2. Blue', '   Cold', '', '✅ Answer: Red']);
});

// ── S2: sequential answer state machine ─────────────────────────────────────

test('S2: answering the first of three advances to Q2 and does NOT submit', () => {
  const questions = [
    makeQuestion({ header: 'Q1' }),
    makeQuestion({ header: 'Q2' }),
    makeQuestion({ header: 'Q3' }),
  ];
  const pending = makePending(questions, [null, null, null], 0);

  const { nextState, action } = recordAnswerAndAdvance(pending, ['ans1']);

  assert.equal(action.kind, 'showQuestion');
  assert.equal(action.kind === 'showQuestion' && action.index, 1);
  assert.equal(nextState.currentIndex, 1);
  // The answer was recorded; the rest stay unanswered (NOT blanked).
  assert.deepEqual(nextState.answers, [['ans1'], null, null]);
});

test('S2: answering the second advances to Q3 and does NOT submit', () => {
  const questions = [
    makeQuestion({ header: 'Q1' }),
    makeQuestion({ header: 'Q2' }),
    makeQuestion({ header: 'Q3' }),
  ];
  const pending = makePending(questions, [['ans1'], null, null], 1);

  const { nextState, action } = recordAnswerAndAdvance(pending, ['ans2']);

  assert.equal(action.kind, 'showQuestion');
  assert.equal(action.kind === 'showQuestion' && action.index, 2);
  assert.equal(nextState.currentIndex, 2);
  assert.deepEqual(nextState.answers, [['ans1'], ['ans2'], null]);
});

test('S2: answering the LAST builds the full matrix with the REAL answers and submits once', () => {
  const questions = [
    makeQuestion({ header: 'Q1' }),
    makeQuestion({ header: 'Q2' }),
    makeQuestion({ header: 'Q3' }),
  ];
  const pending = makePending(questions, [['ans1'], ['ans2'], null], 2);

  const { action } = recordAnswerAndAdvance(pending, ['ans3']);

  assert.equal(action.kind, 'submit');
  // Load-bearing: the matrix carries every REAL answer, not empties — the exact
  // bug the plan targets (answering Q1 used to close with '' for Q2/Q3).
  assert.deepEqual(
    action.kind === 'submit' ? action.matrix : null,
    [['ans1'], ['ans2'], ['ans3']],
  );
});

test('S2: a single-question set submits immediately on the first answer', () => {
  const questions = [makeQuestion({ header: 'Only' })];
  const pending = makePending(questions, [null], 0);

  const { action } = recordAnswerAndAdvance(pending, ['theAnswer']);

  assert.equal(action.kind, 'submit');
  assert.deepEqual(action.kind === 'submit' ? action.matrix : null, [['theAnswer']]);
});

test('S2: answering out of order fills the answered slot and advances to the FIRST still-unanswered', () => {
  // currentIndex points at Q3 (e.g. after a restore), Q1 already answered.
  const questions = [
    makeQuestion({ header: 'Q1' }),
    makeQuestion({ header: 'Q2' }),
    makeQuestion({ header: 'Q3' }),
  ];
  const pending = makePending(questions, [['ans1'], null, null], 2);

  const { nextState, action } = recordAnswerAndAdvance(pending, ['ans3']);

  // Q3 recorded; the next unanswered is Q2 (index 1), so we go back to it.
  assert.equal(action.kind, 'showQuestion');
  assert.equal(action.kind === 'showQuestion' && action.index, 1);
  assert.deepEqual(nextState.answers, [['ans1'], null, ['ans3']]);
});

test('S2: answering the last hole when an earlier one is already filled submits with both answers', () => {
  const questions = [makeQuestion({ header: 'Q1' }), makeQuestion({ header: 'Q2' })];
  // Q2 already answered, Q1 is the only hole and is current.
  const pending = makePending(questions, [null, ['ans2']], 0);

  const { action } = recordAnswerAndAdvance(pending, ['ans1']);

  assert.equal(action.kind, 'submit');
  assert.deepEqual(action.kind === 'submit' ? action.matrix : null, [['ans1'], ['ans2']]);
});

// ── S1 (cancel-on-free-form): reply routing ─────────────────────────────────

test('route: a bare digit in range answers with that option label', () => {
  const question = makeQuestion({
    options: [{ label: 'first' }, { label: 'second' }],
  });

  const route = getQuestionReplyRoute('2', question);

  assert.equal(route.kind, 'answer');
  assert.deepEqual(route.kind === 'answer' ? route.labels : null, ['second']);
});

test('route: a digit with surrounding whitespace still answers', () => {
  const question = makeQuestion({ options: [{ label: 'first' }, { label: 'second' }] });

  const route = getQuestionReplyRoute('  1  ', question);

  assert.equal(route.kind, 'answer');
  assert.deepEqual(route.kind === 'answer' ? route.labels : null, ['first']);
});

test('route: a digit OUT of range cancels (no such option)', () => {
  const question = makeQuestion({ options: [{ label: 'first' }, { label: 'second' }] });

  assert.equal(getQuestionReplyRoute('3', question).kind, 'cancel');
  assert.equal(getQuestionReplyRoute('0', question).kind, 'cancel');
});

test('route: free-form prose cancels (a real message means move on)', () => {
  const question = makeQuestion({ options: [{ label: 'first' }, { label: 'second' }] });

  assert.equal(getQuestionReplyRoute('forget it, let us do something else', question).kind, 'cancel');
});

test('route: empty / whitespace text cancels', () => {
  const question = makeQuestion({ options: [{ label: 'first' }] });

  assert.equal(getQuestionReplyRoute('', question).kind, 'cancel');
  assert.equal(getQuestionReplyRoute('   ', question).kind, 'cancel');
});

test('route: a digit mixed with text is NOT a bare digit → cancels', () => {
  const question = makeQuestion({ options: [{ label: 'first' }, { label: 'second' }] });

  assert.equal(getQuestionReplyRoute('1 please', question).kind, 'cancel');
});

test('route: with no current question, any text cancels', () => {
  assert.equal(getQuestionReplyRoute('1', undefined).kind, 'cancel');
});

// ── S2: restore-compat migration ────────────────────────────────────────────

test('S2 restore: an OLD entry (no answers/currentIndex) is migrated, not left to crash', () => {
  const questions = [makeQuestion({ header: 'Q1' }), makeQuestion({ header: 'Q2' })];
  // Simulate an entry persisted before the shape change: only data + messageId.
  const oldEntry = {
    data: { requestId: 'req-old', questions },
    messageId: 555,
  } as unknown as PendingQuestionState;

  const migrated = migratePendingQuestionState(oldEntry);

  assert.deepEqual(migrated.answers, [null, null]);
  assert.equal(migrated.currentIndex, 0);
  assert.equal(migrated.messageId, 555);
  assert.equal(migrated.data.requestId, 'req-old');
});

test('S2 restore: a NEW-shape entry with valid fields is preserved verbatim', () => {
  const questions = [makeQuestion({ header: 'Q1' }), makeQuestion({ header: 'Q2' })];
  const entry = makePending(questions, [['ans1'], null], 1);

  const migrated = migratePendingQuestionState(entry);

  assert.deepEqual(migrated.answers, [['ans1'], null]);
  assert.equal(migrated.currentIndex, 1);
});

test('restore keeps which message the question was first asked in, and an entry saved before the mark has none', () => {
  const questions = [makeQuestion({ header: 'Q1' })];
  const marked = { ...makePending(questions, [null], 0), messageId: 12, originalMessageId: 10 };
  assert.equal(migratePendingQuestionState(marked).originalMessageId, 10, 'the original survives the restore, so a restart cannot make a copy the record');

  const unmarked = makePending(questions, [null], 0);
  assert.equal(migratePendingQuestionState(unmarked).originalMessageId, undefined, 'an older state has none: the message found is taken for the original');
});

test('S2 restore: an answers array of the WRONG length is rebuilt to the question count', () => {
  const questions = [makeQuestion({ header: 'Q1' }), makeQuestion({ header: 'Q2' }), makeQuestion({ header: 'Q3' })];
  // A corrupt entry whose answers length no longer matches the questions.
  const entry = {
    data: { requestId: 'req-corrupt', questions },
    messageId: 1,
    answers: [['stale']],
    currentIndex: 9,
  } as PendingQuestionState;

  const migrated = migratePendingQuestionState(entry);

  assert.deepEqual(migrated.answers, [null, null, null]);
  // Out-of-range currentIndex resets to 0.
  assert.equal(migrated.currentIndex, 0);
});

// ── a closed question keeps its text ────────────────────────────────────────

test('the closed text is the question exactly as it was posted, a blank line, then the note', () => {
  const question = makeQuestion({
    header: 'Fruit',
    question: 'Which fruit do you prefer?',
    options: [{ label: 'Apple', description: 'Crisp.' }, { label: 'Pear' }],
  });
  const closedLines = buildClosedQuestionText(question, '✅ Answer: Pear', noEscape).split('\n');
  assert.deepEqual(closedLines, [...buildQuestionBodyLines(question, noEscape), '', '✅ Answer: Pear']);
  // The question, every option and its description are still there to read.
  for (const expected of ['❓ <b>Fruit</b>', 'Which fruit do you prefer?', '1. Apple', '   Crisp.', '2. Pear']) {
    assert.ok(closedLines.includes(expected), `${expected} survives the closing`);
  }
});

test('the note goes through the same escaper as the body: a chosen label with markup cannot break the edit', () => {
  const escapeUnderscore = (text: string): string => text.replace(/_/g, '\\_');
  const question = makeQuestion({ header: 'Name', question: 'Which id?', options: [{ label: 'get_user_id' }] });
  const closedText = buildClosedQuestionText(question, '✅ Answer: get_user_id', escapeUnderscore);
  assert.ok(closedText.endsWith('✅ Answer: get\\_user\\_id'), closedText);
  assert.ok(!closedText.includes('get_user_id'), 'no unescaped underscore is left anywhere');
});

test('a formula, a wildcard and a name of a question reach the person as the agent wrote them, its emphasis bold', () => {
  const question = makeQuestion({
    header: 'Is 19*21 larger than 17*23?',
    question: 'Pick for `my_file_name` [x] & <y>, *one* only.',
    options: [{ label: '*.ts and *.js', description: '2 * 3 and 4 * 5' }, { label: '**Both** a_b' }],
  });
  assert.deepEqual(buildClosedQuestionText(question, '✅ Answer: *.ts and *.js', renderAgentEmphasisHtml).split('\n'), [
    '❓ <b>Is 19*21 larger than 17*23?</b>',
    'Pick for `my_file_name` [x] &amp; &lt;y&gt;, <b>one</b> only.',
    '1. *.ts and *.js',
    '   2 * 3 and 4 * 5',
    '2. <b>Both</b> a_b',
    '',
    '✅ Answer: *.ts and *.js',
  ]);
});

test('the plain closed text is the plain body and the raw note: no bold marker, no escaping', () => {
  const question = makeQuestion({
    header: 'Name',
    question: 'Which id?',
    options: [{ label: 'get_user_id', description: 'the *real* one' }],
  });
  const plainText = buildClosedQuestionPlainText(question, '✅ Answer: get_user_id');
  assert.deepEqual(plainText.split('\n'), [...buildQuestionBodyLinesPlain(question), '', '✅ Answer: get_user_id']);
  assert.ok(!plainText.includes('*Name*') && !plainText.includes('\\'), plainText);
  assert.ok(plainText.includes('get_user_id') && plainText.includes('the *real* one'), 'the text itself is untouched');
});

// ── the plain closed text fits a message ────────────────────────────────────

test('the plain closed text is left whole when it fits, and without a limit', () => {
  const question = makeQuestion({ header: 'Way', question: 'Which way?', options: [{ label: 'Short', description: 'Quick.' }, { label: 'Long', description: 'Thorough.' }] });
  const whole = buildClosedQuestionPlainText(question, '✅ Answer: Short');
  assert.equal(buildClosedQuestionPlainText(question, '✅ Answer: Short', whole.length), whole, 'exactly at the limit');
  assert.ok(whole.includes('Quick.') && whole.includes('Thorough.'));
});

test('a question too long for its note gives up the option descriptions first and keeps the labels and the note', () => {
  const description = 'every step in detail, '.repeat(20);
  const question = makeQuestion({ header: 'Way', question: 'Which way?', options: [{ label: 'Short', description }, { label: 'Long', description }] });
  const note = '✅ Answer: Long';
  const whole = buildClosedQuestionPlainText(question, note);
  const closed = buildClosedQuestionPlainText(question, note, whole.length - 1);
  assert.ok(closed.length <= whole.length - 1);
  assert.ok(!closed.includes('every step'), 'the descriptions are what goes');
  assert.deepEqual(closed.split('\n'), ['❓ Way', 'Which way?', '1. Short', '2. Long', '', note]);
});

test('a question still too long without its descriptions is cut at the end of the body, with an ellipsis, and the note stays whole', () => {
  const question = makeQuestion({ header: 'Way', question: 'q'.repeat(300), options: [{ label: 'Short' }, { label: 'Long' }] });
  const note = '❌ Not answered';
  const closed = buildClosedQuestionPlainText(question, note, 120);
  assert.ok(closed.length <= 120, `${closed.length}`);
  assert.ok(closed.endsWith(`…\n\n${note}`), closed.slice(-40));
  assert.ok(closed.startsWith('❓ Way\nqqq'), 'the start of the body is what stays');
});

test('the cut never splits a character in two', () => {
  const question = makeQuestion({ header: 'Way', question: '🙂'.repeat(200), options: [{ label: 'A' }] });
  const closed = buildClosedQuestionPlainText(question, 'note', 61);
  assert.ok(closed.length <= 61);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(closed) && !/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(closed), 'no lone surrogate');
});

test('a closed question that fits a message as it is READ keeps its bold, however long its tags and entities are', () => {
  const question = makeQuestion({ header: 'Way', question: 'a<b && c>d; '.repeat(300), options: [{ label: '**Short**' }, { label: 'Long' }] });
  const forms = buildClosedQuestionForms(question, '✅ Answer: Short', renderAgentEmphasisHtml, 4000);
  assert.ok(forms.html !== null && forms.html.length > 4000, 'precondition: the source is longer than a message');
  assert.ok(forms.html.startsWith('❓ <b>Way</b>\n') && forms.html.includes('1. <b>Short</b>'));
  assert.equal(forms.plain, buildClosedQuestionPlainText(question, '✅ Answer: Short'), 'the plain twin is whole');
});

test('a closed question too long to be read in one message has only its shortened plain form', () => {
  const question = makeQuestion({ header: 'Way', question: 'q'.repeat(3990), options: [{ label: 'Short' }] });
  const forms = buildClosedQuestionForms(question, '✅ Answer: Short', renderAgentEmphasisHtml, 4000);
  assert.equal(forms.html, null);
  assert.equal(forms.plain, buildClosedQuestionPlainText(question, '✅ Answer: Short', 4000));
});
