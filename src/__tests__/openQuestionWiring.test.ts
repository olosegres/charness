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
 *   • the buttons are registered once; a button an older bot left (`qa_`, `reask_`) is the module's too.
 * The real flows are `questionSetAsideE2e.test.ts` (the release, `/new`, a restart) and `openCodeQuestionE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { botSource, getFunctionBody, getSourceSlice } from './botSource';

const closeCall = /closeOpenQuestionsInBackground\(\s*key\s*\)/;

test('the conversations that end or are replaced close their open questions', () => {
  assert.match(getFunctionBody('releaseConversationIds'), closeCall, '/new, /quit, /quitall, leaving the folder');
  const quit = getSourceSlice("command(['quit', 'q'], async (_ctx, key) => {", '── /sleep — put the topic to sleep now');
  assert.equal(quit.match(/await state\.clearAgentSessionIds\(key\);\n(?:\s*noteConversationChanged\(key\);\n)?\s*closeOpenQuestionsInBackground\(key\);/g)?.length, 2, '/quit of a running agent, on both of its ways out');
  assert.match(getFunctionBody('switchThreadAdapter'), closeCall, 'another backend');
  assert.match(getFunctionBody('resumePickedSession'), closeCall, 'another conversation');
  assert.match(getFunctionBody('closeOpenQuestionsInBackground'), /closeOpenQuestions\(\s*key\s*\)\.catch\(/, 'not awaited, a failure is logged');
});

test('a conversation that only sleeps or died keeps its open questions: no stop, suspend or unexpected exit closes them', () => {
  for (const name of ['handleAgentSuspended', 'handleAgentStopped', 'handleAgentClosed', 'clearGoneProcessFrames', 'notePersonActivity', 'deliverActivePrompt']) {
    assert.doesNotMatch(getFunctionBody(name), /closeOpenQuestions/, name);
  }
});

test('the boot: what an older bot saved is converted ahead of the reattach, which raises what the agents stand on; then the questions of a conversation that cannot be resumed are closed', () => {
  assert.match(botSource, /reattachSessions: async \(\) => \{\n(?:\s*\/\/[^\n]*\n)*\s*await convertSavedQuestions\(getServedConversationKey\);[^}]*return reattachExistingSessions\(/);
  const restore = getFunctionBody('restoreOpenQuestions');
  const restoreOne = getFunctionBody('restoreOpenQuestionsOf');
  assert.match(restore, /state\.getOpenQuestions\(\)[^\n]*state\.getWithdrawnQuestions\(\)[^\n]*state\.getUntoldQuestions\(\)/);
  assert.match(botSource, /checkIsConversationUnopened: openCodeReopening\.checkIsLeft,/);
  assert.match(restore, /if \(key === null\) continue;\s*restoreOpenQuestionsOf\(key\);/);
  assert.match(restoreOne, /getThreadAdapter\(key\)\.checkIsActive\(key\)\s*\|\|\s*checkHasConversationToGoOnWith\(key\)\)\s*\{\s*postUnpostedQuestions\(key\)/, 'one that can be resumed keeps them, and one the bot died on before it was in the topic goes there');
  assert.match(restoreOne, closeCall);
  assert.match(getSourceSlice('onSettled: (key) => {', 'onAccountDone:'), /restoreOpenQuestionsOf\(key\);/, 'one the start left unopened is looked at again once it is settled');
  assert.match(restore, /showConvertedQuestions\(\)/);
  assert.match(getSourceSlice('restoreAfterReattach: () => {', 'recoverLimitEpisodesFromDisk();'), /restoreOpenQuestions\(\);/, 'the step runs in the restore that follows the reattach');
});

test('a reply to an open question\'s message is taken before the talker branch of the text handler', () => {
  const handler = getSourceSlice("bot.on(message('text'), async (ctx) => {", "//  Voice message handler");
  const replyAt = handler.indexOf('answerOpenQuestionByReply(ctx.from, key, getOpenQuestionReplyCandidate(ctx.message), speaker.role, arrival)');
  assert.notEqual(replyAt, -1);
  assert.ok(replyAt < handler.indexOf("speaker.role === 'talker'"), 'before an admin or a topic member is routed on');
  assert.match(getFunctionBody('getOpenQuestionReplyCandidate'), /replyToMessageId: getTelegramReplyTargetId\(message\), isForwarded: checkIsTelegramForward\(message\)/, 'the genuine reply target, and a forward is told apart');
});

test('the buttons of an open question are registered once', () => {
  assert.equal(botSource.match(/registerOpenQuestionCallbacks\(bot\);/g)?.length, 1);
});

test('an answer is delivered past the route of a person\'s own words: it stops no turn', () => {
  const late = getFunctionBody('deliverLateAnswerPrompt');
  assert.match(late, /deliverPromptByState\(\s*key\s*,\s*text\s*,\s*null\s*,\s*undefined\s*,\s*undefined\s*,\s*isTapped\s*,\s*arrival\s*\)/, 'no request opened for it, and no message context: a member\'s attribution travels inside the answer');
  for (const name of ['deliverLateAnswerPrompt', 'deliverPromptByState', 'deliverPersonPromptAtWrite']) assert.doesNotMatch(getFunctionBody(name), /checkIsStuckOnQuestion|SIGINT/, name);
});

test('a person\'s own words stop a turn only when the agent stands on a question the bot is not about to tell it to leave', () => {
  const active = getFunctionBody('deliverActivePrompt');
  assert.match(active, /else if \(requestOutcome !== 'kept' && await checkIsStuckOnQuestion\(key, adapter\)\) \{/);
  assert.doesNotMatch(active, /rejectQuestion|closeOpenQuestions/, 'the question in the topic stays open');
  const stuck = getFunctionBody('checkIsStuckOnQuestion');
  assert.equal(stuck.match(/checkIsQuestionInWork\(key\)/g)?.length, 2, 'asked again after the server was read');
});

test('a late answer cancels an armed usage-limit wait first, like typed text — before anything is written to the session', () => {
  const late = getFunctionBody('deliverLateAnswerPrompt');
  assert.ok(late.indexOf('cancelApiRetry(key)') !== -1 && late.indexOf('cancelApiRetry(key)') < late.indexOf('deliverPromptByState('), 'the wait is cancelled before the answer is delivered');
});

test('a VOICE reply to an open question is a late answer: its transcript goes through the same function as a typed reply, before the other voice routes', () => {
  const handler = getSourceSlice("bot.on(message('voice'), async (ctx) => {", "/**\n * @description Background worker for a single voice note");
  assert.match(handler, /reply:\s*VoiceReply\s*=\s*\{[^}]*role:\s*speaker\.role[^}]*replyToMessageId:\s*getTelegramReplyTargetId\(ctx\.message\)[^}]*\}/, 'the genuine reply target and the role ride to the job');
  assert.match(handler, /processVoiceJob\([^;]*progressNote,\s*arrival,\s*reply,/);
  const job = getFunctionBody('processVoiceJob');
  assert.match(job, /const replyCandidate: OpenQuestionReplyCandidate = \{ message_id: reply\.messageId, text: transcript, replyToMessageId: reply\.replyToMessageId, isForwarded: messageContext\?\.isForwarded === true \};/, 'a forward is told apart');
  const routeAt = job.indexOf('if (await answerOpenQuestionByReply(reply.from, key, replyCandidate, reply.role, arrival)) return;');
  assert.notEqual(routeAt, -1);
  assert.ok(routeAt > job.indexOf("t('voice.transcribed'") && routeAt < job.indexOf('claimReminderTextCapture'), 'after the echo, before the reminder step and the startup buffer');
  assert.ok(routeAt < job.indexOf('deliverActivePrompt('), 'and before the transcript is delivered as a prompt');
});

test('an option typed or said right below the question is its answer: asked once what waits for a number had its turn, before anything reaches the agent', () => {
  const operator = getFunctionBody('deliverOperatorText');
  const operatorAt = operator.indexOf("answerQuestionAboveByPlainWords(ctx.from, key, getOpenQuestionReplyCandidate(ctx.message), 'admin', arrival)");
  assert.ok(operatorAt !== -1 && operatorAt < operator.indexOf('checkIsArrivalRoutedAtWrite(key)'), 'also while a session starts: the answer waits for it itself');
  const talker = getFunctionBody('deliverTalkerText');
  const talkerAt = talker.indexOf("answerQuestionAboveByPlainWords(ctx.from, key, getOpenQuestionReplyCandidate(ctx.message), 'talker', arrival)");
  assert.ok(talkerAt !== -1 && talkerAt < talker.indexOf('cancelApiRetry(key)'));
  const job = getFunctionBody('processVoiceJob');
  const voiceAt = job.indexOf('answerQuestionAboveByPlainWords(reply.from, key, replyCandidate, reply.role, arrival)');
  assert.ok(voiceAt > job.indexOf('claimReminderTextCapture') && voiceAt < job.indexOf('checkIsArrivalRoutedAtWrite(key)'), 'a reminder\'s text step takes the words first');
  const gate = getFunctionBody('answerQuestionAboveByPlainWords');
  for (const waiting of ['awaitingModelSelection.has(kStr)', 'awaitingSessionSelection.has(kStr)', 'awaitingFolderName.has(kStr)', 'toolRequests.checkHasToolRequest(key)', 'state.getWebSearchConsent()?.threadKey === kStr']) assert.ok(gate.includes(waiting), waiting);
});

test('a new question of the agent drops the numbered lists opened before it, so the next number is its answer', () => {
  const send = getFunctionBody('sendQuestionMessage');
  const posted = send.indexOf('await replyChunkDetailed(');
  for (const list of ['awaitingModelSelection', 'awaitingSessionSelection']) {
    const dropped = send.indexOf(`${list}.delete(keyToString(key));`);
    assert.ok(dropped !== -1 && dropped < posted, `${list} is dropped before the question is posted: one opened after it stays`);
  }
});

test('what the agent says takes the number away from the question above it: its shown text, its messages and files, a summary', () => {
  assert.match(getFunctionBody('deliverAgentOutput'), /if \(!checkIsProgressChunk\(output\)\) noteAgentSpoke\(key\);/);
  assert.match(botSource, /const postInToolSendTurn: PostInToolSendTurn<SessionKey> = \(key, signal, post\) =>\s*toolSendLine\(key, signal, \(turn\) => \{\s*noteAgentSpoke\(key\);/);
  assert.match(botSource, /noteAgentSpoke: \(key\) => noteAgentSpoke\(key\),/, 'the compaction\'s posts');
});

test('the operator\'s own words carry the open questions, nobody else\'s; the agent closes one with close_question', () => {
  assert.match(getFunctionBody('deliverPromptByState'), /const messageContext = addOpenQuestionsNote\(key, text, intake, sentContext\);/);
  const note = getFunctionBody('addOpenQuestionsNote');
  assert.match(note, /if \(!isWritten \|\| checkIsForeignWords\(messageContext\) \|\| checkIsSlashCommandPrompt\(text, messageContext\) \|\| checkIsTerminalTopic\(key\)\) return messageContext;/);
  assert.match(botSource, /closeQuestion: \(threadKeyStr, request\) => closeQuestionByAgent\(keyFromString\(threadKeyStr\), request\),/);
});

test('a backend switch closes the open questions only when the operator chose it, and then once the agent there is up: an AUTOMATIC usage-limit fallback keeps the conversation, parked and bridged', () => {
  assert.match(getFunctionBody('switchThreadAdapter'), /if\s*\(options\.isConversationKept\s*!==\s*true\)\s*closeOpenQuestionsInBackground\(key\)/);
  assert.match(getFunctionBody('moveTopicToOtherBackend'), /switchThreadAdapter\([^;]*,\s*options\)/, 'the flag is handed on');
  assert.match(getFunctionBody('switchTopicToFallbackEntryNow'), /moveTopicToOtherBackend\([^;]*\{\s*isConversationKept:\s*true,\s*endReading,\s*openCodeAccount:[^}]*\}\);\s*if \(!isAutomatic\) move\.shared\.areQuestionsLeftBehind = true;/);
  assert.match(getFunctionBody('switchTopicToFallbackEntryNow'), /const isAutomatic = options\.isAutomatic === true;/);
  // The automatic callers say so …
  // The retry kick's port, from its key to the next port (it decides first whether the wait's end moves the conversation at all).
  const resumeOnRungStart = botSource.indexOf('resumeOnRung: async (key, rung, move) => {');
  const resumeOnRungEnd = botSource.indexOf('clearSavedRetry: clearSavedApiRetry,', resumeOnRungStart);
  assert.ok(resumeOnRungStart >= 0 && resumeOnRungEnd > resumeOnRungStart, 'the retry kick\'s resumeOnRung port');
  assert.match(botSource.slice(resumeOnRungStart, resumeOnRungEnd), /await checkIsWorkMoved\(key, from, rung, move\)/, 'the wait that ends on another rung');
  assert.match(getFunctionBody('checkIsWorkMoved'), /switchTopicToFallbackEntry\(key, from, rung, \{ isAnnounced: true, isAutomatic: true, move, picked, isFailedPickLeftToCaller: true \}\)/, 'and its move');
  assert.match(getFunctionBody('moveInterruptedWork'), /switchTopicToFallbackEntry\(key, from, to, \{ isAnnounced: true, isAutomatic: true, reason, ending, move, picked, isFailedPickLeftToCaller: true \}\)/, 'the bot\'s own move of stopped work');
  assert.match(getFunctionBody('announceUsageLimitOrSwitch'), /await moveInterruptedWork\(key, plan, move\)/, 'after a usage limit');
  assert.match(getFunctionBody('decideAfterUsedUpBalance'), /await moveInterruptedWork\(key, plan, move, /, 'after a used-up balance');
  assert.match(getFunctionBody('moveOffRefusedClaudeAccount'), /await moveInterruptedWork\(key, plan, move, \{\s*reason: 'signIn',/, 'off an account the CLI refused');
  // … and an operator's own move (a pick, a tapped offer, `/claude` · `/opencode`) does not.
  assert.equal(botSource.match(/await switchTopicToFallbackEntry\([^\n]*\bisAutomatic\b/g)?.length, 2, 'two automatic callers, no more');
  // What becomes of the questions then: `topicMovesWiring.test.ts`.
  assert.match(getFunctionBody('executeBackendSwitch'), /isConversationKept: stopped !== undefined,/, 'the operator\'s manual switch ends the conversation it leaves, at once with no stopped work to return to');
});

test('the withdrawal: started once the wake queue is open, stopped with the bot; what a person writes is noted for its note', () => {
  const opened = botSource.indexOf('wakeQueue.open(ENV.testTimings.wakeQueueBootSettleMs');
  const started = botSource.indexOf('questionWithdrawal.start();');
  assert.ok(opened !== -1 && started > opened && started < botSource.indexOf('void openCodeHold.openAll();', opened));
  assert.match(botSource, /cleanupTimers: \(\) => \{[^]*?questionWithdrawal\.stop\(\);/);
  // Every message, command and tap of a person goes through one of the two gates, also a typed time of a settings screen.
  const accepted = getFunctionBody('noteAcceptedUpdate');
  assert.match(accepted, /if \(ctx\.message\) state\.notePersonWroteBesideQuestions\(key, ctx\.message\.date \* 1000\);/);
  assert.match(accepted, /else if \(ctx\.callbackQuery\) state\.notePersonWroteBesideQuestions\(key, Date\.now\(\)\);/, 'a tap says no time of its own');
  assert.match(getFunctionBody('authoriseContext'), /noteAcceptedUpdate\(ctx, key\);\s*return key;/);
  assert.match(getFunctionBody('authoriseTopicSpeaker'), /noteAcceptedUpdate\(ctx, groupSpeaker\.key\);/);
  assert.match(getFunctionBody('restoreOpenQuestions'), /Object\.keys\(state\.getWithdrawnQuestions\(\)\)/, 'a conversation released while the bot was down drops its withdrawn questions too');
});

test('the note about withdrawn questions is a bot\'s post: held without a copy, worded at the write', () => {
  const deps = getFunctionBody('createWithdrawnNotePostDeps');
  assert.match(deps, /\.\.\.createSessionPostDeps\('bot'\),/);
  assert.match(deps, /forwardPrompt: \(conversationKey\) => notePost\.writeNote\(\(note\) =>/);
  assert.match(deps, /holdForLimitResume: \(conversationKey\) => checkIsWithdrawnNoteHeld\(keyFromString\(conversationKey\)\),/);
  const held = getFunctionBody('checkIsWithdrawnNoteHeld');
  for (const reason of ["getArmedApiRetry(key)?.kind === 'usageLimit'", 'taskPause?.checkIsHolding(key) === true', 'openCodeHold.checkIsLineNeeded(key)']) assert.ok(held.includes(reason), reason);
  assert.match(held, /state\.getSleepNote\(key\) !== undefined/, 'also a note that waits for its slot when /sleep comes');
  assert.match(botSource, /checkIsNoteHeld: checkIsWithdrawnNoteHeld,/);
});

test('the withdrawal reads the bot as it is: what Telegram brought and the queue still holds, a running agent, the topic\'s language, the setting', () => {
  const ports = getSourceSlice('const questionWithdrawal = createQuestionWithdrawal({', '/** What a tool server\'s request and the web search question');
  for (const port of [
    'checkHasHeardSince: (sinceMs) => firstUpdateBatch.checkHasHeardSince(sinceMs, updateDispatcher.size()),',
    'checkIsHearing: firstUpdateBatch.checkIsHearing,',
    'checkIsSessionLive: (key) => getThreadAdapter(key).checkIsActive(key),',
    'readReplyLanguage: (key) => withThreadLocale(key, () => getLocaleEndonym(getActiveLang())),',
    "postNote: (notePost) => postToSession(createWithdrawnNotePostDeps(notePost), keyToString(notePost.key), '', undefined, { checkIsStillDue: notePost.checkIsStillDue }),",
  ]) assert.ok(ports.includes(port), port);
  const questions = getSourceSlice('} = createOpenQuestions({', 'const questionWithdrawal = createQuestionWithdrawal({');
  assert.ok(questions.includes('checkIsWithdrawnInTime: (key) => readQuestionWithdrawHours(key) !== neverWithdrawHours,'), 'an agent is promised a withdrawal only where there is one');
  assert.ok(questions.includes('unpinMessage: tryUnpinMessage,'), 'a pin that did not come off for now is told apart');
  const hours = 'hourMs: ENV.testTimings.questionHourMs ?? questionHourMs,';
  assert.ok(ports.includes(hours) && questions.includes(hours), 'the message and the note count the same hours');
});

test('a cold start takes the answers that waited like live ones and notes what it does not; the launch drops what waits only when that read did not get to the end', () => {
  const start = getFunctionBody('handleUpdatesThatWaitedForColdStart');
  assert.match(start, /checkIsQuestionMessage,/);
  assert.match(start, /checkIsQuestionButton,/);
  assert.match(start, /\(request\) => callTelegramAtBoot\('getUpdates', \(\) => bot\.telegram\.callApi\('getUpdates', request\)\)/, 'one dropped connection costs nobody an answer');
  assert.match(start, /for \(const update of answers\) await bot\.handleUpdate\(update\);/, 'authorisation, roles, voice and the wording are the live path\'s');
  assert.match(start, /state\.noteWordsMissedTill\(Date\.now\(\)\);/);
  assert.match(start, /if \(await checkIsSpeakerInTopic\(keyToString\(key\), senderId\)\) state\.notePersonWordsMissed\(key, Date\.now\(\)\);/, 'nobody the bot does not listen to counts');
  const called = botSource.indexOf('const isBacklogRead = await handleUpdatesThatWaitedForColdStart();');
  assert.ok(called !== -1 && called < botSource.indexOf('drop_pending_updates: isBacklogDropped'));
  assert.match(botSource, /let isBacklogDropped = bootMode\.dropPendingUpdates;\s*if \(isBacklogDropped\) \{\s*try \{\s*const isBacklogRead = await handleUpdatesThatWaitedForColdStart\(\);\s*isBacklogDropped = !isBacklogRead;/);
  assert.match(botSource, /bot\.launch\(\{\s*dropPendingUpdates: isBacklogDropped,/);
});

test('an edit of a question\'s message Telegram never answered is told apart, so that it is made again', () => {
  assert.match(getFunctionBody('editQuestionMessageWithNote'), /if \(outcome === 'edited' \|\| outcome === 'unknown'\) return outcome;/);
});

test('/question_wait is a registered, listed command wired to the one reader of the setting', () => {
  assert.match(botSource, /createQuestionWait\(\{\s*\.\.\.botCore,\s*readInstanceQuestionWithdrawHours,\s*readQuestionWithdrawHours,\s*getSettingsPath:\s*\(\)\s*=>\s*getInstanceSettingsPath\(\),/);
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
