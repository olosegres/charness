/**
 * @description How `bot.ts` wires the typed «own time» of `/question_wait` (`bot.ts` cannot be imported by a test): where the text is read,
 * what ends the step, and whom it gives way to. The behaviour itself: `questionWaitCommand.test.ts`, `questionWaitTimeE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

const botSource = fs.readFileSync(path.resolve(__dirname, '../bot.ts'), 'utf8');

/** The source of the top-level function `name`, from its head to the closing brace at the start of a line. */
function getFunctionBody(name: string): string {
  const start = botSource.search(new RegExp(`\\n(export )?(async )?function ${name}\\b`));
  assert.ok(start >= 0, name);
  return botSource.slice(start, botSource.indexOf('\n}\n', start));
}

test('the typed time is read before every other reading of the operator\'s text: a reply that answers a question ends the step too', () => {
  const body = getFunctionBody('handleSpeakerText');
  const ownTime = body.indexOf('questionWait.takeOwnTimeText(');
  const replyAnswer = body.indexOf('await answerOpenQuestionByReply(');
  const talker = body.indexOf('await handleTalkerText(');
  const retry = body.indexOf('cancelApiRetry(key);');
  assert.ok(ownTime >= 0 && replyAnswer > ownTime && talker > ownTime && retry > ownTime, `${ownTime} < ${replyAnswer}, ${talker}, ${retry}`);
  assert.match(
    body,
    /speaker\.role !== 'talker' && !ctx\.message\.text\.trim\(\)\.startsWith\('\/'\) && \(await questionWait\.takeOwnTimeText\(/,
    'a talker\'s words are never a setting, and a command is no time',
  );
  assert.ok(body.indexOf('await deliverOperatorText(') > ownTime);
});

test('a command of the bot and of the agent ends the step', () => {
  assert.match(getFunctionBody('exitPendingInputModes'), /questionWait\.endOwnTimeStepInBackground\(key\);/);
  const body = getFunctionBody('handleSpeakerText');
  const slashBranch = body.slice(body.indexOf('if (isSlashText) {'), body.indexOf('if (botCommands.has(cmd)) {'));
  assert.match(slashBranch, /questionWait\.endOwnTimeStepInBackground\(key\);/);
});

test('a new question of the agent, a tool server\'s request and a pinned terminal question end the step', () => {
  assert.match(getFunctionBody('sendQuestionMessage'), /questionWait\.endOwnTimeStepInBackground\(key\);[\s\S]*replyChunkDetailed/);
  assert.match(botSource, /landStreamedOutput: async \(key: SessionKey\) => \{\s*\/\/[^\n]*\n\s*questionWait\.endOwnTimeStepInBackground\(key\);/);
  assert.match(botSource, /pinMessage: \(key, messageId\) => \{\s*questionWait\.endOwnTimeStepInBackground\(key\);\s*return pinThreadQuestion\(key, messageId\);/);
});

test('arming the step ends every other typed step, and it gives way to any of them armed later', () => {
  assert.match(botSource, /exitOtherInputSteps: async \(key\) => \{\s*cancelProfileNameCapture\(key\);\s*cancelRunnersAddressWait\(key\);\s*await exitPendingInputModes\(key, ''\);\s*\},\s*checkIsOtherInputAwaited,/);
  const body = getFunctionBody('checkIsOtherInputAwaited');
  for (const step of [
    'checkIsAuthLoginAwaitingCode(key)', 'checkIsOpenCodeOAuthAwaitingReply(key)', 'checkIsAwaitingProfileName(key)', 'checkIsAwaitingTopicInput(key)',
    'getAwaitedSttStep(key) !== null', 'pendingProviderConnects.has(keyString)', 'awaitingFolderName.has(keyString)', 'checkIsRunnersAddressAwaited(key)',
  ]) assert.ok(body.includes(step), step);
});

test('a waiting step counts as an open wizard: the bot does not update itself under it', () => {
  assert.match(botSource, /checkIsAnySttInputAwaited\(\) \|\|\s*questionWait\.checkIsOwnTimeAwaited\(\),/);
});

test('only a typed text is read as the time: a voice note and a file never reach the step, so it stays', () => {
  assert.equal(botSource.match(/questionWait\.takeOwnTimeText\(/g)?.length, 1);
});
