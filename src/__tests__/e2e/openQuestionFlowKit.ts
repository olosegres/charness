/**
 * @description What the flows of the agent's open questions (`questionSetAsideE2e.test.ts`, `questionSetAsideIdleE2e.test.ts`) assert
 * the same way: the words the agent read as the result of its question, and how the question looks in the topic while it is open.
 */

import assert from 'node:assert/strict';
import type { FakeTelegram, FakeTelegramMessage } from '../telegramE2e/fakeTelegram';
import type { TopicDriver } from '../telegramE2e/topicDriver';
import { fakeAskQuestion, type FakeClaudeControlResponse } from '../jiraE2e/fakeClaudeContract';
import type { OpenQuestionRecord } from '../../types';

/** The question of the fake agent's `ask` mode as the topic shows it: its header, its text and its option labels. */
export interface ShownQuestion {
  header: string;
  question: string;
  labels: readonly string[];
}

export const firstAskedQuestion: ShownQuestion = { header: fakeAskQuestion.header, question: fakeAskQuestion.question, labels: [fakeAskQuestion.shortOptionLabel, fakeAskQuestion.longOptionLabel] };

/** What the agent reads at once as the result of its question, which stands in the topic as message `messageId`. */
export function assertGoOnText(text: string | null | undefined, messageId: number): void {
  assert.equal(
    text?.split('\n').slice(0, 4).join('\n'),
    [
      '[Charness] Your question is in the topic; nobody has answered it yet. This is NOT an answer.',
      'Go on now with everything that does not depend on it; if nothing is left, end your turn. Do not wait for it and do not ask it again.',
      `Its message id is ${messageId}, for close_question, and for reply_to if you mention the question later. Never write it to the user.`,
      'An answer comes as a new message headed "[Answer to your question …]". The user may also answer in an ordinary message: then act on it and call close_question with this id. Call it too when the question no longer matters. The user sees in the topic that a question is over: do not tell them so.',
    ].join('\n'),
  );
}

/** {@link assertGoOnText} on a Claude agent: the text denies its tool call. */
export function assertToldToGoOn(response: FakeClaudeControlResponse, messageId: number): void {
  assert.equal(response.behavior, 'deny', 'the question\'s tool call is denied, not answered');
  assertGoOnText(response.message, messageId);
}

/** The question is on screen as an open one: exactly its own words, its options as buttons that name the record, pinned. */
export function assertShownAsOpen(
  fakeTelegram: FakeTelegram,
  topic: TopicDriver,
  message: FakeTelegramMessage,
  record: OpenQuestionRecord,
  question: ShownQuestion,
  questionIndex = 0,
): void {
  const current = fakeTelegram.getMessage(message.message_id);
  assert.ok(current && !current.isDeleted, `message ${message.message_id} is still in the topic`);
  for (const part of [question.header, question.question, ...question.labels]) assert.ok(current.text.includes(part), `the question's «${part.slice(0, 40)}…» stays: ${current.text}`);
  assert.ok(!/✅ Answer|❌|⌛|↓/.test(current.text), `no note stands under an open question: ${current.text.slice(-120)}`);
  const questionPart = questionIndex === 0 ? '' : `_${questionIndex}`;
  assert.deepEqual(topic.getKeyboardData(current), question.labels.map((_, optionIndex) => [`qs_${record.id}_${optionIndex}${questionPart}`]), 'one button per option, naming the record');
  assert.ok(fakeTelegram.listPinnedMessageIds().includes(current.message_id), 'the question is pinned');
}
