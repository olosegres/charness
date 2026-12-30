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

test('the saved requests are shown only after the saved questions are back, also those of a conversation opened after the start', () => {
  assert.match(botSource, /restorePendingQuestion\(key, saved, [^\n]*\n\s*toolRequests\.showWaitingRequests\(\(other\) => keyToString\(other\) === keyToString\(key\)\)/);
  const restore = botSource.indexOf('      restorePendingQuestions();');
  assert.ok(restore !== -1 && botSource.indexOf('toolRequests.showWaitingRequests((key) => !openCodeReopening.checkIsLeft(key))') > restore);
});

/** What a command does, up to the end of its registration. */
function getCommandBody(registration: string): string {
  const startIdx = botSource.indexOf(registration);
  assert.notEqual(startIdx, -1, `${registration} must exist in bot.ts`);
  return botSource.slice(startIdx, botSource.indexOf('\n});', startIdx));
}

test('a cleared topic gets what still waits for the person back, also when only some messages could be deleted', () => {
  const body = getCommandBody("command('clear_messages'");
  const again = /await showDeletedRequestsAgain\(key\);/g;
  assert.equal(body.match(again)?.length, 2);
  assert.match(body, /await showDeletedRequestsAgain\(key\);\n\s+return;/, 'the way out for missing rights');
  assert.match(getFunctionBody('showDeletedRequestsAgain'), /showPendingQuestionAgainWhenGone\(key\)[\s\S]*showReAskedQuestionAgainWhenGone\(key\)[\s\S]*toolRequests\.showAgainWhenGone\(key\)[\s\S]*webSearchConsent\.showAgainWhenGone\(key\)/);
});

test('a conversation that ends takes its requests along, whether it still ran or not', () => {
  const end = /toolRequests\.endRequests\(key\);/;
  // Every release for good: /new, /quit, /quitall, leaving the folder.
  assert.match(getFunctionBody('releaseConversationIds'), end);
  // Another agent takes the topic: before the old one is stopped, which reaches only one that runs.
  assert.match(getFunctionBody('switchThreadAdapter').split('prev.stopSession(key)')[0], end);
  // Another conversation is picked: before it is up, whose own requests are not to be ended.
  assert.match(getFunctionBody('resumePickedSession').split('await adapter.resumeSession(')[0], end);
  // The topic is gone: before the question's end shows what waits behind it.
  assert.match(getFunctionBody('clearInMemoryThreadState').split('clearPendingQuestion(key)')[0], end);
  for (const registration of ["command('c'", "command(escapeCommandNames"]) assert.match(getCommandBody(registration), end, registration);
});

test('an answer to the agent\'s question leaves the web search question alone', () => {
  const body = getFunctionBody('deliverActivePrompt');
  const answered = body.indexOf('await applyQuestionAnswer(');
  assert.notEqual(answered, -1);
  assert.ok(body.indexOf('await rejectConsent()') > answered, 'asked only of a text that answered nothing');
  assert.equal(body.match(/webSearchConsent\.rejectByMessage\(/g)?.length, 1);
});
