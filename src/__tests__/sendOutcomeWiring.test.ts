/**
 * @description Wiring guard for the Bot API calls of unknown outcome in `bot.ts` (which a test cannot import: its module-scope
 * `parseEnv()` exits the process). A call the Bot API did not answer within the send queue's deadline may have landed, so it is
 * never made again — not as a fresh send after an edit, not as a plain-text retry, not as a second notice. The rules live in
 * helpers with their own tests (`sendOutcome.test.ts`, `pinnedNoticeSlot.test.ts`); this pins that `bot.ts` goes through them.
 * The question's plain retry is also covered live by the `questionKeptE2e` flow.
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

test('an edit of unknown outcome counts as made for every caller of the edit helpers', () => {
  assert.match(getFunctionBody('editThreadMessageDetailed'), /return getCallerEditResult\(await editThreadMessageWithOutcome\(/);
  assert.match(getFunctionBody('editThreadMessage'), /return \(await editThreadMessageDetailed\([^)]*\)\) === 'edited';/);
});

test('the output flush lands its chunks through sendOutputChunks and hands its result to the backlog as it is', () => {
  const body = getFunctionBody('sendOutputImmediate');
  assert.match(body, /const result = await sendOutputChunks\(chunks, shouldEditFirstChunk, msgState, \{/);
  assert.match(body, /editLastMessage: \(messageId, chunk\) => editThreadMessageWithOutcome\(/);
  assert.match(body, /sendChunk: \(chunk\) => replyChunkDetailed\(/);
  assert.match(body, /return result;/);
  assert.equal(body.includes('replyToThread('), false, 'no send of its own');
});

test('a failed send says whether trying again may help, by the one rule the unpins use: a refusal for good is not retried for ever', () => {
  const body = getFunctionBody('replyToThreadDetailed');
  const failures = body.match(/return (?:\{ kind: 'failed'[^}]*\}|getFailedSendOutcome\(\w+\))/g) ?? [];
  assert.deepEqual(failures, [
    "return { kind: 'failed', isRetryable: false }",
    "return { kind: 'failed', isRetryable: false, isCancelled: true }",
    "return { kind: 'failed', isRetryable: true, isCancelled: true }",
    "return { kind: 'failed', isRetryable: false, isCancelled: true }",
    "return { kind: 'failed', isRetryable: true, isCancelled: true }",
    'return getFailedSendOutcome(e2)',
    'return getFailedSendOutcome(e)',
  ], 'not a Telegram topic, aborted by the caller or not begun late in a stop (at the first send, at the plain twin), then the Bot API failures — by the one helper that also says whether Telegram refused for good (403)');
});

test('a failed edit says whether trying again may help, by the same rule: only one that will not pass has its text sent as a message of its own (TGC-146)', () => {
  const failures = getFunctionBody('editThreadMessageWithOutcome').match(/return (?:'failed'|'failedForNow'|getFailedEditOutcome\(\w+\));/g) ?? [];
  assert.deepEqual(failures, [
    "return 'failed';",
    "return 'failed';",
    "return 'failedForNow';",
    "return 'failed';",
    "return 'failed';",
    "return 'failedForNow';",
    'return getFailedEditOutcome(e2);',
    'return getFailedEditOutcome(e);',
  ], 'not a Telegram topic, aborted by the caller, not begun late in a stop, a topic that is gone or closed; the same two at the plain twin; then the Bot API failures');
});

test('words refused right before a conversation ends leave their message; before the bot itself ends they stay with it for the next one (TGC-146)', () => {
  assert.match(getFunctionBody('getGroupOutputDrainDeps'), /leaveMessage: \(\) => \{\n +if \(checkIsShutdownDrain\(\)\) return false;\n +const msgState = getThreadMessageState\(key\);\n +msgState\.lastMessageId = null;\n +msgState\.lastMessageText = null;\n +return true;/);
});

test('a chunk of unknown outcome is not sent again as plain text', () => {
  assert.match(getFunctionBody('replyChunkDetailed'), /if \(outcome\.kind !== 'failed'\) return outcome;/);
});

test('a batch message is sent again by the batch alone, which knows whether it may have landed: no plain twin follows a failure that may pass', () => {
  assert.match(getFunctionBody('replyChunkDetailed'), /if \(outcome\.isCancelled \|\| \(isRetriedByCaller && outcome\.isRetryable\)\) return outcome;/);
  assert.match(botSource, /sendChunk: async \(key, chunk, signal, replyToMessageId\) => getMessageChunkOutcome\(await replyChunkDetailed\([^\n]*\{ isRetriedByCaller: true, signal, replyToMessageId \}\)\),/);
  // A message still waiting for its turn is taken back when the batch stops: both sends of a chunk carry the signal.
  assert.equal(getFunctionBody('replyChunkDetailed').match(/replyToThreadDetailed\([^\n]*signal[^\n]*\)/g)?.length, 2);
});

test('a reply Telegram refuses does not lose the message: the last, plain attempt goes without it and says the link is lost', () => {
  const body = getFunctionBody('replyChunkDetailed');
  assert.match(body, /const outcome = await replyToThreadDetailed\([^\n]*\{ plainFallbackText: plainFallback, signal, replyToMessageId, answerLength \}\);/, 'the first attempt carries the reply');
  assert.match(body, /const plainOutcome = await replyToThreadDetailed\(key, plainFallback, markupExtra, \{ signal, answerLength \}\);/, 'the plain attempt goes without it');
  assert.match(body, /replyToMessageId !== undefined && plainOutcome\.kind === 'sent' \? \{ \.\.\.plainOutcome, isReplyLost: true \} : plainOutcome/);
});

test('a send asked to reply carries the reply parameters in both of its attempts, and compares the id it got back', () => {
  const body = getFunctionBody('replyToThreadDetailed');
  assert.match(body, /reply_parameters: \{ message_id: options\.replyToMessageId, allow_sending_without_reply: true \}/);
  assert.equal(body.match(/buildSendExtra\(key, (?:linkedExtra|plainExtra)\)/g)?.length, 2);
  assert.match(body, /const plainExtra = \{ \.\.\.linkedExtra \};/, 'the retry without markup keeps the reply');
  assert.match(body, /checkIsReplyLost\(sentMessage, options\.replyToMessageId\)/);
});

test('the topic\'s tool status frame goes before what a send tool posts, a waiting one and a posted one alike', () => {
  assert.match(getFunctionBody('dropToolStatusOfThread'), /supersedeStatusFrames\(key\);\n\s*await deleteStatusMessage\(key\)/);
  assert.match(botSource, /\n {2}dropToolStatus: dropToolStatusOfThread,\n/, 'the one line of files, messages and answers');
  // One that waits for its turn in the send queue is taken back, one on its way is waited for (`statusFrameSend.test.ts`).
  assert.match(getFunctionBody('deleteStatusMessage'), /const frameSendOver = takeBackStatusFrameSend\(s\);\n\s*if \(s\.statusMessageId === null\) return frameSendOver;/);
  assert.match(botSource, /return runStatusFrameSend\(getThreadMessageState\(key\), \(signal\) => postStatusFrame\(key, status, signal\)\);/);
  const creates = getFunctionBody('postStatusFrame').match(/replyChunkWithFallback\([^\n]*\)/g) ?? [];
  assert.deepEqual([creates.length, creates.every((create) => create.includes('{ signal }'))], [3, true], 'every message a frame creates can be taken back');
  // A frame already on screen is edited: that edit is taken back too, and quietly — the caller asked for it.
  assert.match(getFunctionBody('postStatusFrame'), /await editThreadMessage\(key, editId, firstRendered, \{\n\s*parse_mode: 'HTML',\n\s*\}, chunks\[0\], signal\);/);
  assert.match(getFunctionBody('editThreadMessage'), /editThreadMessageDetailed\([^)]*, signal\)/);
  assert.match(getFunctionBody('editThreadMessageDetailed'), /editThreadMessageWithOutcome\([^)]*, \{ signal \}\)/);
  const edit = getFunctionBody('editThreadMessageWithOutcome');
  assert.match(edit, /enqueueSend\(key, \(\) =>\n[^;]*\),\n\s*signal,\n\s*\{ answerLength \},\n\s*\);/);
  assert.equal(edit.match(/if \(signal\?\.aborted && checkIsAbortError\(e2?\)\) return 'failed';/g)?.length, 2, 'at the first edit and at its plain twin, before anything is logged');
});

test('a thinking line that is cleared while it waits for its turn in the send queue is taken back, its first message and an edit alike', () => {
  const send = getFunctionBody('sendThinkingFrame');
  assert.match(send, /return runStatusFrameSend\(getThreadMessageState\(key\)\.thinkingFrameSend, \(signal\) => postThinkingFrame\(key, frame, signal\)\);/);
  const post = getFunctionBody('postThinkingFrame');
  assert.match(post, /await editThreadMessage\(key, editId, frame\.html, \{ parse_mode: 'HTML' \}, frame\.plain, signal\);/);
  assert.match(post, /await replyChunkWithFallback\(key, frame\.html, frame\.plain, \{ signal \}\);/);
  // Taken back also when no message is known yet: that is the line which still waits.
  assert.match(getFunctionBody('clearThinkingMessage'), /void takeBackStatusFrameSend\(s\.thinkingFrameSend\);\n\s*if \(s\.thinkingMessageId === null\) return;/);
});

test('a sub-agent line that is closed while it waits for its turn is taken back, and one opened meanwhile never keeps its message', () => {
  const open = getFunctionBody('handleSubagentStatus');
  assert.match(open, /await runStatusFrameSend\(state\.subagentFrameSend, async \(signal\) => \{\n\s*const id = await replyToThread\([^\n]*\{ plainFallbackText: text, signal \}\);/);
  // Its own send says whether it was closed: a line opened meanwhile has set `subagentStartedAt` again.
  assert.match(open, /if \(signal\.aborted\) \{\n\s*await deleteThreadMessage\(key, id\);\n\s*return;/);
  assert.equal(open.includes('state.subagentStartedAt === null) {'), false);
  assert.match(getFunctionBody('refreshSubagentStatus'), /await runStatusFrameSend\(state\.subagentFrameSend, \(signal\) => editThreadMessage\(/);
  assert.match(getFunctionBody('clearSubagentStatus'), /void takeBackStatusFrameSend\(state\.subagentFrameSend\);/);
});

test('the question is posted again as plain text only after a post that failed', () => {
  // The send itself is `sendQuestionMessage`, which the first post, the next question of a call and a late answer's next question share.
  const body = getFunctionBody('sendQuestionMessage');
  assert.match(body, /if \(outcome\.kind === 'failed'\) \{\n\s*outcome = await replyToThreadDetailed\(/);
  assert.equal(body.includes('await replyToThread('), false, 'no send that cannot tell an unknown outcome from a failure');
  const post = getFunctionBody('postPendingQuestionAt');
  assert.match(post, /await sendQuestionMessage\(/, 'the post goes through it');
  assert.equal(post.includes('await replyToThread('), false, 'and has no send of its own that cannot tell an unknown outcome from a failure');
});

test('a question Telegram refuses as HTML goes out as its plain twin, never with its tags shown', () => {
  const body = getFunctionBody('sendQuestionMessage');
  assert.match(body, /const \{ html, plain \} = buildQuestionTexts\(question\);/);
  assert.match(body, /html, buildKeyboardExtra\(keyboard, \{ parse_mode: 'HTML' \}\), \{ plainFallbackText: plain \}\);/);
});

test('the logged-out and limit-resumed notices go through the one-notice slot', () => {
  assert.match(getFunctionBody('surfaceLoggedOutNotice'), /await surfacePinnedNotice\(authNoticePinnedMessageId, keyToString\(key\), getPinnedNoticePorts\(/);
  assert.match(getFunctionBody('surfaceLimitResumedNotice'), /await surfacePinnedNotice\(limitResumeNoticePinnedMessageId, keyToString\(key\), getPinnedNoticePorts\(/);
  assert.match(getFunctionBody('getPinnedNoticePorts'), /send: \(\) => replyToThreadDetailed\(key, text\),/);
});
