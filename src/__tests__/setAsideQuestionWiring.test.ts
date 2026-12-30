/**
 * @description The places `bot.ts` hands the agent's open questions their lifecycle — the composition root cannot be imported by a
 * test (its module scope parses the environment and exits), so, like the other wiring guards, the source of the isolated functions
 * is read:
 *
 *   • every question an adapter raises goes to the one module, behind the text the agent said before it;
 *   • a conversation that ENDED or was REPLACED closes its open questions: the release of its saved ids (`/new`, `/quit`,
 *     `/quitall`, leaving the folder), a switch to another backend or conversation, and a boot that finds it released;
 *   • one that only SLEEPS or died keeps them: the idle stop, a suspend and an unexpected exit never close them — an answer
 *     wakes the conversation;
 *   • a message of a person's own words ends no question: it stops only a turn that still stands on one after the bot told it to go on;
 *   • a reply to a question's message is taken before the talker branch, so an operator and a topic member alike answer;
 *   • the buttons are registered once, ahead of the compaction's: a button an older bot left (`qa_`, `reask_`) is the module's.
 * The real flows are `questionSetAsideE2e.test.ts` (the release, `/new`, a restart) and `openCodeQuestionE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { botSource, getFunctionBody, getSourceSlice } from './botSource';

const closeCall = /closeSetAsideQuestionsInBackground\(\s*key\s*\)/;

test('the conversations that end or are replaced close their set-aside questions', () => {
  assert.match(getFunctionBody('releaseConversationIds'), closeCall, '/new, /quit, /quitall, leaving the folder');
  assert.match(getFunctionBody('switchThreadAdapter'), closeCall, 'another backend');
  assert.match(getFunctionBody('resumePickedSession'), closeCall, 'another conversation');
  assert.match(getFunctionBody('closeSetAsideQuestionsInBackground'), /closeSetAsideQuestions\(\s*key\s*\)\.catch\(/, 'not awaited, a failure is logged');
});

test('a conversation that only sleeps or died keeps its set-aside questions: no stop, suspend or unexpected exit closes them', () => {
  for (const name of ['handleAgentSuspended', 'handleAgentStopped', 'handleAgentClosed', 'clearGoneProcessFrames', 'notePersonActivity', 'deliverActivePrompt']) {
    assert.doesNotMatch(getFunctionBody(name), /closeSetAsideQuestions/, name);
  }
});

test('the boot: what an older bot saved is converted ahead of the reattach, which raises what the agents stand on; then the questions of a conversation that cannot be resumed are closed', () => {
  assert.match(botSource, /reattachSessions: async \(\) => \{\n(?:\s*\/\/[^\n]*\n)*\s*await convertSavedQuestions\(getServedConversationKey\);[^}]*return reattachExistingSessions\(/);
  const restore = getFunctionBody('restoreOpenQuestions');
  assert.match(restore, /getThreadAdapter\(key\)\.checkIsActive\(key\)\s*\|\|\s*checkHasConversationToGoOnWith\(key\)\)\s*\{\s*postUnpostedQuestions\(key\)/, 'one that can be resumed keeps them, and one the bot died on before it was in the topic goes there');
  assert.match(restore, closeCall);
  assert.match(restore, /showConvertedQuestions\(\)/);
  assert.match(getSourceSlice('restoreAfterReattach: () => {', 'recoverLimitEpisodesFromDisk();'), /restoreOpenQuestions\(\);/, 'the step runs in the restore that follows the reattach');
});

test('a reply to a set-aside question\'s message is taken before the talker branch of the text handler', () => {
  const handler = getSourceSlice("bot.on(message('text'), async (ctx) => {", "//  Voice message handler");
  const replyAt = handler.indexOf('answerSetAsideQuestionByReply(ctx.from, key,');
  assert.notEqual(replyAt, -1);
  assert.ok(replyAt < handler.indexOf("speaker.role === 'talker'"), 'before an admin or a topic member is routed on');
  assert.match(handler, /answerSetAsideQuestionByReply\(ctx\.from,\s*key,\s*\{[^}]*isForwarded:\s*checkIsTelegramForward\(ctx\.message\)[^}]*\},\s*speaker\.role,\s*arrival\s*\)/, 'a forward is told apart, and the role rides along');
});

test('the buttons of a set-aside question are registered once, ahead of the compaction\'s, which answers the `reask_` ones an older bot left', () => {
  assert.equal(botSource.match(/registerQuestionSetAsideCallbacks\(bot\);/g)?.length, 1);
  assert.ok(botSource.indexOf('registerQuestionSetAsideCallbacks(bot);') < botSource.indexOf('registerCompactionCallbacks();'));
});

test('an answer is delivered past the route of a person\'s own words: it stops no turn', () => {
  const late = getFunctionBody('deliverLateAnswerPrompt');
  assert.match(late, /deliverPromptByState\(\s*key\s*,\s*text\s*,\s*null\s*,\s*undefined\s*,\s*undefined\s*,\s*isTapped\s*,\s*arrival\s*\)/, 'no request opened for it, and no message context: a member\'s attribution travels inside the answer');
  for (const name of ['deliverLateAnswerPrompt', 'deliverPromptByState', 'deliverPersonPromptAtWrite']) assert.doesNotMatch(getFunctionBody(name), /checkIsStuckOnQuestion|SIGINT/, name);
});

test('a person\'s own words stop a turn only when the agent stands on a question the bot is not about to tell it to leave', () => {
  const active = getFunctionBody('deliverActivePrompt');
  assert.match(active, /else if \(requestOutcome !== 'kept' && await checkIsStuckOnQuestion\(key, adapter\)\) \{/);
  assert.doesNotMatch(active, /rejectQuestion|closeSetAsideQuestions/, 'the question in the topic stays open');
  const stuck = getFunctionBody('checkIsStuckOnQuestion');
  assert.equal(stuck.match(/checkIsQuestionInWork\(key\)/g)?.length, 2, 'asked again after the server was read');
});

test('a late answer cancels an armed usage-limit wait first, like typed text — before anything is written to the session', () => {
  const late = getFunctionBody('deliverLateAnswerPrompt');
  assert.ok(late.indexOf('cancelApiRetry(key)') !== -1 && late.indexOf('cancelApiRetry(key)') < late.indexOf('deliverPromptByState('), 'the wait is cancelled before the answer is delivered');
});

test('a VOICE reply to a set-aside question is a late answer: its transcript goes through the same function as a typed reply, before the other voice routes', () => {
  const handler = getSourceSlice("bot.on(message('voice'), async (ctx) => {", "/**\n * @description Background worker for a single voice note");
  assert.match(handler, /reply:\s*VoiceReply\s*=\s*\{[^}]*role:\s*speaker\.role[^}]*replyToMessageId:\s*getTelegramReplyTargetId\(ctx\.message\)[^}]*\}/, 'the genuine reply target and the role ride to the job');
  assert.match(handler, /processVoiceJob\([^;]*progressNote,\s*arrival,\s*reply,/);
  const job = getFunctionBody('processVoiceJob');
  const routeAt = job.indexOf('answerSetAsideQuestionByReply(reply.from, key, { message_id: reply.messageId, text: transcript, replyToMessageId: reply.replyToMessageId');
  assert.notEqual(routeAt, -1);
  assert.match(job, /isForwarded:\s*messageContext\?\.isForwarded\s*===\s*true\s*\},\s*reply\.role,\s*arrival\)\)\s*return;/, 'a forward is told apart, the role rides along, and a taken reply ends the job');
  assert.ok(routeAt > job.indexOf("t('voice.transcribed'") && routeAt < job.indexOf('claimReminderTextCapture'), 'after the echo, before the reminder step and the startup buffer');
  assert.ok(routeAt < job.indexOf('deliverActivePrompt('), 'and before the transcript is delivered as a prompt');
});

test('a backend switch closes the set-aside questions only when the operator chose it: an AUTOMATIC usage-limit fallback keeps the conversation, parked and bridged', () => {
  assert.match(getFunctionBody('switchThreadAdapter'), /if\s*\(options\.isConversationKept\s*!==\s*true\)\s*closeSetAsideQuestionsInBackground\(key\)/);
  assert.match(getFunctionBody('moveTopicToOtherBackend'), /switchThreadAdapter\([^;]*,\s*options\)/, 'the flag is handed on');
  assert.match(getFunctionBody('switchTopicToFallbackEntryNow'), /moveTopicToOtherBackend\([^;]*\{\s*isConversationKept:\s*isAutomatic,\s*endReading,\s*openCodeAccount:[^}]*\}\)/);
  assert.match(getFunctionBody('switchTopicToFallbackEntryNow'), /const isAutomatic = options\.isAutomatic === true;/);
  // The automatic callers say so …
  // The retry kick's port, from its key to the next port (it decides first whether the wait's end moves the conversation at all).
  const resumeOnRungStart = botSource.indexOf('resumeOnRung: async (key, rung, move) => {');
  const resumeOnRungEnd = botSource.indexOf('clearSavedRetry: clearSavedApiRetry,', resumeOnRungStart);
  assert.ok(resumeOnRungStart >= 0 && resumeOnRungEnd > resumeOnRungStart, 'the retry kick\'s resumeOnRung port');
  assert.match(botSource.slice(resumeOnRungStart, resumeOnRungEnd), /switchTopicToFallbackEntry\(key,\s*from,\s*rung,\s*\{\s*isAnnounced:\s*true,\s*isAutomatic:\s*true,\s*move\s*\}\)/, 'the wait that ends on another rung');
  assert.match(getFunctionBody('announceUsageLimitOrSwitch'), /switchTopicToFallbackEntry\(key, [^\n]*, to, \{ isAnnounced: true, isAutomatic: true, move, picked \}\)/, 'a usage limit');
  assert.match(getFunctionBody('decideAfterUsedUpBalance'), /switchTopicToFallbackEntry\(key, from, to, \{ isAnnounced: true, isAutomatic: true, ending, move, picked \}\)/, 'a used-up balance, which hands its hold on the conversation along');
  assert.match(getFunctionBody('moveOffRefusedClaudeAccount'), /switchTopicToFallbackEntry\(key, [^\n]*, to, \{ isAnnounced: true, isAutomatic: true, reason: 'signIn', move, picked: [^\n]* \}\)/, 'the move off an account the CLI refused');
  // … and an operator's own move (a pick, a tapped offer, `/claude` · `/opencode`) does not.
  assert.equal(botSource.match(/await switchTopicToFallbackEntry\([^\n]*\bisAutomatic\b/g)?.length, 4, 'four automatic callers, no more');
  assert.doesNotMatch(getFunctionBody('executeBackendSwitch'), /isConversationKept/, 'the operator\'s manual switch ends the conversation it leaves');
});

test('/question_wait is a registered, listed command wired to the one reader of the instance value', () => {
  assert.match(botSource, /createQuestionWait\(\{\s*\.\.\.botCore,\s*readInstanceQuestionWait,\s*getSettingsPath:\s*\(\)\s*=>\s*getInstanceSettingsPath\(\),(?:\s*\/\/[^\n]*)*\s*noteQuestionWaitChanged:\s*\(\)\s*=>\s*rearmQuestionSetAsideTimers\(\)/, 'a changed wait sets the timers of the tool requests again');
  assert.equal(botSource.match(/registerQuestionWaitCommands\(\);/g)?.length, 1);
  assert.equal(botSource.match(/registerQuestionWaitCallbacks\(\);/g)?.length, 1);
  assert.match(botSource, /const botCommands = new Set\([^;]*'question_wait'/s, 'a stray /question_wait is never forwarded to the agent as text');
  assert.match(botSource, /\{ command: 'question_wait', description: /, 'and it is in the menu');
});

test('every question an adapter raises goes to the module, once what the agent said before it is settled', () => {
  const handler = getFunctionBody('handleAgentQuestion');
  assert.ok(handler.indexOf('answeredPhraseFilter.settle(key)') !== -1 && handler.indexOf('answeredPhraseFilter.settle(key)') < handler.indexOf('handleQuestionAsked(key, questionData)'));
  assert.equal(botSource.match(/handleQuestionAsked\(/g)?.length, 1);
  assert.doesNotMatch(botSource, /buildPendingQuestionKeyboard|`qa_/, 'no other question is posted');
});
