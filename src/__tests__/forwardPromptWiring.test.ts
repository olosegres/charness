/**
 * @description Wiring guard for the single prompt-forward choke point (`forwardPromptToAgent` in `bot.ts`), which cannot be
 * imported by a test (its module-scope `parseEnv()` exits the process). Two invariants a flow can only show by luck:
 *  - with no adopt replay pending the forward runs in the CALLER'S TICK: nothing is awaited ahead of the live forward, so a
 *    stop queued in the same tick (the per-turn stop at a turn's end) cannot begin before the prompt is written;
 *  - with a replay pending the prompt waits for it and is ROUTED AGAIN afterwards (`deliverLatePrompt`: buffer when the stop
 *    window is open, wake when the session is gone, else forward) — a blind forward after the wait wrote to the process the
 *    replayed turn's end had just started to stop.
 * The behaviours themselves are covered by `adoptReplayGate.test.ts` (the wait) and the `adoptReplayE2e` flow (the per-turn
 * topic that lost its resume prompt).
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

test('with no replay pending the forward awaits nothing ahead of the live forward', () => {
  const body = getFunctionBody('forwardPromptToAgent');
  const pendingCheck = body.indexOf('if (!adapter.checkIsAdoptReplayPending?.(key)) {');
  const liveForward = body.indexOf('return forwardPromptToLiveAgent(key, adapter, text, sentAtMs, options);');
  assert.ok(pendingCheck > 0 && liveForward > pendingCheck, 'the pending check comes first and its branch forwards live');
  const codeAhead = body.slice(0, liveForward).split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  assert.equal(codeAhead.includes('await'), false, 'no await ahead of the live forward in the no-replay branch');
});

test('after the replay wait the prompt is routed again like a late prompt, not forwarded blindly', () => {
  const body = getFunctionBody('forwardPromptToAgent');
  const wait = body.indexOf('await waitForAdoptedReplay(adapter, key);');
  const route = body.indexOf('await deliverLatePrompt({');
  assert.ok(wait > 0 && route > wait, 'the wait, then the late-prompt routing');
  assert.match(body.slice(route), /checkIsWindowOpen: \(\) => startupPromptBuffer\.checkIsStarting\(keyToString\(key\)\)/);
  assert.match(body.slice(route), /forward: \(\) => forwardPromptToLiveAgent\([^\n]*\),/, 'the live forward says itself where the prompt went');
  assert.equal(body.slice(wait, route).includes('forwardPromptToLiveAgent('), false, 'no forward between the wait and the routing');
});

test('a technical prompt is routed as one after the wait, and the reminder that is dropped is not reported as posted', () => {
  const body = getFunctionBody('forwardPromptToAgent');
  const route = body.slice(body.indexOf('await deliverLatePrompt({'));
  assert.match(route, /isTechnical: isTechnicalPrompt,/, 'the routing knows the prompt is technical (no buffer, no wake, no report)');
  assert.match(route, /checkIsSessionActive: \(\) => checkIsTakingPrompts\(key\) && !\(isTechnicalPrompt && \(adapter\.checkIsBusy\?\.\(key\) \?\? false\)\),/, 'and wants a session that takes input and is idle (review 25 nit 7)');
  const reminder = getFunctionBody('postTodoReminder');
  assert.match(reminder, /!== 'forwarded'/, 'the reminder reads the outcome: whatever is not in the session was not posted');
  assert.match(reminder, /return isPosted && !isDropped;/, 'a dropped reminder is not posted');
});

test('the live forward awaits nothing between its start and the write to the agent, except the OpenCode hooks', () => {
  // Merged code once put the todo board's read there (async); a stop queued in the caller's tick then began before the write.
  const body = getFunctionBody('forwardPromptToLiveAgent');
  const beforeWrite = body.slice(0, body.indexOf('adapter.sendInput('));
  assert.ok(beforeWrite.length > 0, 'the write is in the live forward');
  const awaited = beforeWrite.split('\n').map((line) => line.trim()).filter((line) => !line.startsWith('//') && line.includes('await'));
  assert.deepEqual(awaited, ['await adapter.interruptAndWaitIdle(key);', 'await adapter.detachRunningSubagents(key);']);
});

test('the live forward awaits the write\'s outcome — except for a person\'s own message, whose write never holds the topic\'s queue and whose failure is told in the topic', () => {
  // A json-stream stdin write that failed was only logged once, and a hand-over prompt counted as delivered was never read.
  const body = getFunctionBody('forwardPromptToLiveAgent');
  assert.match(body, /\n\s*written = adapter\.sendInputAndWait \? adapter\.sendInputAndWait\(key, promptText, sendInputOptions\) : \(adapter\.sendInput\(key, promptText, sendInputOptions\), Promise\.resolve\(\)\);/);
  // The write carries the mid-turn answer watch decided at the person's write (`utils/midTurnAnswerWatch.ts`), never re-derived here.
  assert.match(body, /const sendInputOptions: SendInputOptions = \{\n\s*isMidTurnAnswerWatched: options\.isMidTurnAnswerWatched === true,\n\s*isPersonInput: options\.isPersonInput === true,\n/);
  const personBranch = body.indexOf('if (options.isPersonInput === true && options.keptPrompt === undefined) {');
  const awaitWritten = body.indexOf('await written;');
  assert.ok(personBranch > body.indexOf('written = adapter.sendInputAndWait'), 'the write is handed over first');
  assert.match(body.slice(personBranch), /^if \(options\.isPersonInput === true && options\.keptPrompt === undefined\) \{\n\s*void written\.then\(noteToldIfDelivered, \(error: unknown\) => reportUndeliveredTopicPrompt\(key, error\)\);\n\s*return 'forwarded';\n\s*\}/, 'a person\'s message: not awaited, the person told on failure');
  assert.ok(!body.includes('checkIsTelegramKey(key)'), 'decided by who wrote the prompt, never by the platform: a wake-up, a scheduled run, a retry\'s nudge in a topic await it');
  assert.ok(awaitWritten > personBranch, 'every other prompt awaits it');
  assert.ok(body.indexOf('noteToldIfDelivered();') > awaitWritten, 'the note counts as told only after the write');
  assert.ok(body.indexOf("startClaudeLiveness(key, 'busyOnset');") < personBranch, 'the busy-onset arm still starts at the write, not after its outcome');
  assert.match(getFunctionBody('reportUndeliveredTopicPrompt'), /replyToThread\(key, t\('agent\.prompt_not_delivered', \{ error: message \}\)\)/);
});

test('only a person\'s own prompts are marked as such: the text, voice and label path, the buffered startup prompt, a file, an album, /schedule and what a usage-limit wait held — a wake-up, a nudge or a reminder is not', () => {
  // The state-routed write every person's prompt ends in (`deliverPromptByState`: text, voice, a file, an album, /schedule, a label, a
  // late answer), and the question-cancelling free text.
  const atWrite = getFunctionBody('deliverPersonPromptAtWrite');
  assert.match(atWrite, /forward: \(\) => forwardPromptToAgent\(key, getThreadAdapter\(key\), text, sentAtMs, \{ messageContext, requestHeader, requestId, isPersonInput: true, isMidTurnAnswerWatched, isAccountsNoteCarrier, shellInput, isTapped, arrival \}\),/);
  assert.match(atWrite, /, createPersonBufferedSettle\(key, requestId, arrival\), \{ isPersonInput: true, isMidTurnAnswerWatched, isAccountsNoteCarrier, shellInput, arrival \}\);/, 'and its buffered twin');
  assert.match(getFunctionBody('deliverPromptByState'), /\(opening\) => deliverPersonPromptAtWrite\(key, text, /, 'inside its request, marked in delivery (review 27 #1)');
  assert.match(getFunctionBody('deliverActivePrompt'), /return deliverPromptByState\(key, text, intake, sentAtMs, messageContext, options\.isTapped, arrival\);/, 'a person\'s prompt ends in it');
  assert.match(getFunctionBody('deliverPromptDuringStartup'), /await deliverPromptByState\(key, text, intake, undefined, messageContext, false, arrival\);/, 'one that arrived in a window too');
  assert.match(getFunctionBody('cancelPendingQuestionAndForward'), /return deliverPersonPromptAtWrite\(key, text, \{/);
  for (const name of ['forwardRequestWakeUp', 'remindAnswerTail', 'postTodoReminder']) {
    assert.ok(!getFunctionBody(name).includes('isPersonInput'), `${name} awaits its write`);
  }
  // A buffered prompt replays with the options it was buffered with (its person flag among them).
  assert.ok(botSource.includes('const outcome = await forwardPromptToAgent(key, adapter, prompt, undefined, options);'));
  // R23: what people asked for during a usage-limit wait, released to the next session — a failed write was only logged.
  assert.match(getFunctionBody('replayBufferedPrompts'), /await forwardPromptToAgent\(key, adapter, heldText, undefined, \{ isPersonInput: true, heldPrompts \}\);/);
});

test('the lost-work wake of a request a passing watch holds tells the requester only if they must know: the wake message\'s flag reaches the note the prompt carries', () => {
  assert.match(getFunctionBody('forwardRequestWakeUp'), /lostWorkTelling: message\.isAnswerOptional === true \? 'watchHeld' : 'plain',/);
  assert.match(getFunctionBody('forwardPromptToLiveAgent'), /buildLostWorkNote\(lostWorkRecord, replyLanguage, \{ telling: options\.lostWorkTelling \?\? 'plain' \}\)/);
  // After `/sleep` the loss rides the sleep's own note instead: ONE block (`utils/sleepPlan.ts` `buildSleepNote`).
  assert.match(getFunctionBody('forwardPromptToLiveAgent'), /if \(sleepNote\) wakeNote = buildSleepNote\(sleepNote, lostWorkRecord \?\? null, replyLanguage\);\n\s*else if \(lostWorkRecord\) wakeNote = buildLostWorkNote\(/);
});

test('a tracker fire whose ridden request owes nothing, or with no request open, asks for the lost-work note\'s optional wording — the fire\'s header already says to answer only if the requester must know (review 14 #3)', () => {
  const body = getFunctionBody('forwardScheduledRun');
  assert.match(body, /const lostWorkTelling: LostWorkTelling = !checkIsTelegramKey\(key\) && ridden\?\.isAnswerOwed !== true \? 'runHeader' : 'plain';/);
  assert.match(body, /\{ isAccountsNoteCarrier: true, lostWorkTelling, keptPrompt \}/);
});

test('the turn probe reads the startup buffer\'s replay as the start, and the held prompts of a limit wait are forwarded inside the replay (review 15 #1)', () => {
  assert.ok(botSource.includes('checkIsReplayingBufferedPrompts: (keyString) => startupPromptBuffer.checkIsReplaying(keyString),'));
  const replay = getFunctionBody('replayBufferedPrompts');
  assert.match(replay, /afterReplay: async \(\) => \{/);
  assert.ok(replay.indexOf('afterReplay') < replay.indexOf('limitHeldPrompts.listForStart(key)'), 'the held prompts are the replay\'s after-step');
});

test('a turn\'s end is decided at the adapter\'s own turn-end event, after a per-turn stop is queued — the stop would otherwise leave the watch to «session gone» (review 15 P1)', () => {
  const body = getFunctionBody('handleAgentTurnEnded');
  assert.match(body, /settleEndedTurnsAndHandOver\(key\);/);
  assert.ok(body.indexOf('suspendThreadSession(key)') < body.indexOf('settleEndedTurnsAndHandOver(key)'), 'after the stop is queued: its window opens only in a later tick');
  assert.doesNotMatch(body.slice(0, body.indexOf('settleEndedTurnsAndHandOver(key)')), /return;/, 'no early return skips it for another backend');
  // The write choke point settles before its write, the same way.
  assert.match(getFunctionBody('forwardPromptToLiveAgent'), /^[^]*?settleEndedTurnsAndHandOver\(key\);[^]*?noteThreadActivity\(key\);/);
});

test('the write choke point names the process a buffered prompt\'s replay writes into — at a replayed write only: right after its settle, before the write, in the same tick (review 18 #2, review 19 #1)', () => {
  const body = getFunctionBody('forwardPromptToLiveAgent');
  const settle = body.indexOf('settleEndedTurnsAndHandOver(key);');
  const named = body.indexOf('if (startupPromptBuffer.checkIsReplaying(keyToString(key))) requestWakeUpEngine?.noteReplayedWrite(key);');
  assert.doesNotMatch(botSource, /noteSessionWrite/, 'no write that is not a replay names anything');
  assert.ok(settle > 0 && named > settle, 'after the settle, which decides the ended watches by what they had');
  assert.equal(body.slice(settle, named).includes('await'), false, 'nothing awaited between them');
  assert.ok(named < body.indexOf('noteThreadActivity(key);'), 'ahead of the write');
});

test('the write choke point stamps every write with the process it goes to, before the write and in the same tick: a watch tracked after that process went down is named from it (review 22 nit 2)', () => {
  const body = getFunctionBody('forwardPromptToLiveAgent');
  const stamped = body.indexOf('requestWakeUpEngine?.noteWrite(key);');
  const settle = body.indexOf('settleEndedTurnsAndHandOver(key);');
  assert.ok(settle > 0 && stamped > settle, 'after the settle');
  assert.equal(body.slice(settle, stamped).includes('await'), false, 'nothing awaited between them');
  assert.ok(stamped < body.indexOf('noteThreadActivity(key);'), 'ahead of the write');
});

test('a settle\'s reminders — at a turn end and at the write choke point (a todo reminder written at the turn end included) — are handed to a post waiting for that turn; the post\'s settle takes them, and the post registers itself in flight (review 16 #2, review 17 nit 6)', () => {
  assert.match(getFunctionBody('settleEndedTurnsAndHandOver'), /engine\.settleEndedTurnsOf\(key\)\.then\(\(deliverSettledWakes\) => engine\.deliverOrHandOverWake\(key, deliverSettledWakes\)\)/);
  assert.doesNotMatch(botSource, /settleEndedTurnsOf\(key\)\.then\(\(deliverSettledWakes\) => deliverSettledWakes\(\)\)/, 'no settle delivers past a post in flight');
  const postDeps = getFunctionBody('createSessionPostDeps');
  assert.match(postDeps, /settleEndedTurns: \(conversationKey\) => requestWakeUpEngine\?\.settleEndedTurnsForPost\(keyFromString\(conversationKey\)\)/);
  assert.match(postDeps, /notePostInFlight: \(conversationKey\) => requestWakeUpEngine\?\.notePostInFlight\(keyFromString\(conversationKey\)\)/);
});

test('an API error that arms nothing holds the turn end until its stop, move or wait has landed — «wait for reset» off, a used-up balance, an account refusal or a logged-out notice (review 16 #1)', () => {
  const handler = getFunctionBody('handleApiError');
  assert.match(handler, /holdTurnEndWhileHandlingApiError\(key, handleBalanceExhausted\(key, cls\)\);/);
  assert.match(handler, /holdTurnEndWhileHandlingApiError\(key, announceUsageLimitOrSwitch\(key, cls, Date\.now\(\), wait, 0, isFirstOffNotice\)\);/);
  assert.match(handler, /holdTurnEndWhileHandlingApiError\(key, getThreadAdapter\(key\) instanceof ClaudeJsonStreamAdapter \? handleClaudeAuthRefusal\(key, cls\) : surfaceLoggedOutNotice\(key\)\);/);
  assert.doesNotMatch(handler, /void (handleBalanceExhausted|handleClaudeAuthRefusal|surfaceLoggedOutNotice)\(/, 'no branch that arms nothing is left fire-and-forget');
  assert.match(getFunctionBody('holdTurnEndWhileHandlingApiError'), /void handling\.finally\(apiErrorsInHandling\.begin\(keyToString\(key\)\)\);/, 'held from the synchronous branch (`begin` counts at once) to the handling\'s end');
  assert.ok(botSource.includes('checkIsApiErrorInHandling: (keyString) => apiErrorsInHandling.has(keyString),'), 'the probe reads it');
});

test('a prompt that waits for an adopted replay keeps its lost-work wording when it lands in a start window (review 16 nit 7)', () => {
  const body = getFunctionBody('forwardPromptToAgent');
  assert.ok(body.includes('const bufferedOptions: PromptDeliveryOptions = { isPersonInput: options.isPersonInput, isMidTurnAnswerWatched: options.isMidTurnAnswerWatched, isAccountsNoteCarrier: options.isAccountsNoteCarrier, lostWorkTelling: options.lostWorkTelling, waitBeforeRoute: options.waitBeforeRoute, arrival: options.arrival, keptPrompt: options.keptPrompt };'));
  assert.equal(body.match(/, bufferedOptions\)/g)?.length, 2, 'a person\'s prompt and a bot-made one alike');
});

test('a bot-made prompt that waits for an adopt replay behind a start counts only once replayed', () => {
  const body = getFunctionBody('forwardPromptToAgent');
  const buffer = body.slice(body.indexOf('buffer: async () => {'));
  // Through the one helper that waits for the replay only when the delivery came out `buffered`: routed again after its wait, a window
  // that closed meanwhile forwards it and never settles (`promptDelivery.test.ts` › "waitForPromptInSession").
  assert.match(buffer, /reroute\.delivery = await waitForPromptInSession\(\(onBufferedSettled\) => deliverPromptOrBuffer\(key, bufferedText, onBufferedSettled, bufferedOptions\)\);/);
  // A re-route that found no session is the forward's answer: the caller closes what it opened for the prompt — the scheduler's request
  // a topic fire opened (review 2 of t80, #1).
  assert.match(body, /if \(outcome === 'buffered' && reroute\.delivery !== 'forwarded'\) return reroute\.delivery;\n\s*return outcome;\n\}/);
  // A person's prompt there has the person's own settle (review 19 #1): told and its request closed when it is dropped.
  assert.match(buffer, /if \(isPersonInput && options\.keptPrompt === undefined\) \{\n\s*options\.arrival\?\.keepPastHandling\(\);\n\s*await deliverPromptOrBuffer\(key, bufferedText, createPersonBufferedSettle\(key, options\.requestId \?\? null, options\.arrival\), bufferedOptions\);\n\s*return;\n\s*\}/);
});

test('a session post (a tracker\'s request or update, a scheduled run, the lost-work note) whose prompt waited for the session start counts only once it was replayed', () => {
  const postDeps = botSource.slice(botSource.indexOf('function createSessionPostDeps('), botSource.indexOf('function createSessionPostDeps(') + 3000);
  // Wrapped in `deliverHeldOrWrittenPost`: a task pause that holds the prompt at its last check reads as held (S4b), any other failure stays the post's.
  assert.match(postDeps, /return deliverHeldOrWrittenPost\(\(\) => deliverPromptToSession\(\(onBufferedSettled\) => deliverPostPrompt\(/);
  const lostWork = getFunctionBody('createLostWorkPostDeps');
  assert.match(lostWork, /return deliverHeldOrWrittenPost\(\(\) => deliverPromptToSession\(\(onBufferedSettled\) => deliverPostPrompt\(/);
});

test('an untold lost-work note rides a request\'s reminder too (the restart wake of a tracker request), never a slash command, a technical prompt or a shell line', () => {
  const body = getFunctionBody('forwardPromptToLiveAgent');
  assert.match(body, /\{\n\s*if \(adapter\.name === terminalAdapterName\) return typeIntoShell\(key, adapter, options\);\n/, 'a shell leaves ahead of everything the bot adds');
  assert.match(body, /const isLostWorkNoteCarried = isReplayable \|\| options\.isRequestReminder === true;/);
  assert.match(body, /const lostWorkRecord = isLostWorkNoteCarried \? state\.getLostWork\(key\) : undefined;/);
});

test('a prompt that finds no session after the wait is answered with the no-session reply, unless the wake already said why', () => {
  const body = getFunctionBody('forwardPromptToAgent');
  const report = body.slice(body.indexOf('reportNoSession: async (isAlreadyTold) => {'));
  assert.match(report, /^reportNoSession: async \(isAlreadyTold\) => \{[\s\S]*?if \(!isAlreadyTold\) await replyToThread\(key, t\('agent\.no_session'\)\);/, 'the person is told, unless the wake said why');
});

test('the live forward does not wait for the replay itself', () => {
  assert.equal(getFunctionBody('forwardPromptToLiveAgent').includes('waitForAdoptedReplay'), false);
});
