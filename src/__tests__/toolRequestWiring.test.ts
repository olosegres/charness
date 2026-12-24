/**
 * @description How `bot.ts` (which a test cannot import: its module-scope `parseEnv()` exits the process) hands a tool server's
 * requests (`connectors/telegram/commands/toolRequests.ts`) what they decide on: the message a text was written in, a voice note's
 * own one for its transcript, and the agent's question, which stands in line with them. What they decide is
 * `toolRequestsCommand.test.ts`; the routes at process level are `openCodeV2QuestionE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');

/** A top-level function's body — up to the next top-level declaration. */
function getFunctionBody(name: string): string {
  const startIdx = botSource.search(new RegExp(`\\n(?:async )?function ${name}\\(`));
  assert.notEqual(startIdx, -1, `${name} must exist in bot.ts`);
  const nextIdx = botSource.slice(startIdx + 1).search(/\n(?:async function|function|interface|const|\/\*\*)/);
  return botSource.slice(startIdx, nextIdx === -1 ? undefined : startIdx + 1 + nextIdx);
}

test('every delivery of a person\'s words names the message they were written in', () => {
  const calls = botSource.match(/await deliverActivePrompt\([^\n]*(?:\n[^\n]*message:[^\n]*)?/g) ?? [];
  assert.equal(calls.length, 6, calls.join('\n'));
  for (const call of calls) assert.match(call, /\bmessage(?:: \w+\(ctx\.message\)|: \{|, isStartText: true)/, call);
});

test('a transcript is judged by its voice note\'s message, not by when it was ready', () => {
  assert.match(getFunctionBody('processVoiceJob'), /message: \{ messageId: reply\.messageId, replyToMessageId: reply\.replyToMessageId,/);
});

test('the text of a start command says so', () => {
  assert.match(getFunctionBody('deliverStartText'), /isStartText: true/);
});

test('a question of the agent goes through the line, asked for the first time or anew', () => {
  assert.match(getFunctionBody('handleAgentQuestion'), /\n {2}postAgentQuestionInTurn\(key, questionData\);/);
  assert.match(botSource, /postQuestionAnew: postAgentQuestionInTurn,/);
  assert.match(getFunctionBody('dropPendingQuestion'), /toolRequests\.handleQuestionDropped\(key\);/);
  assert.match(getFunctionBody('handleQuestionLost'), /toolRequests\.dropHeldQuestion\(key, requestId\);/);
});

test('a stop also ends a question that stands in line, unseen', () => {
  assert.equal(botSource.match(/if \(checkHasUnansweredQuestion\(key\)\) await retirePendingQuestion\(key\);/g)?.length, 3);
  assert.doesNotMatch(botSource, /if \(pendingQuestions\.has\([^)]*\)+ await retirePendingQuestion/);
});

test('the saved requests are shown only after the saved questions are back', () => {
  const restore = botSource.indexOf('      restorePendingQuestions();');
  assert.ok(restore !== -1 && botSource.indexOf('toolRequests.showWaitingRequests()') > restore);
});
