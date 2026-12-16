/**
 * @description Every way `bot.ts` brings a conversation's session up — each call of `ensureAgentSession`, `ensureAgentSessionNow` and
 * `resumeTopicOnNewSession` — is named here as either a BOT wake that passes the wake queue's gate first (`accountLoad/wakeQueue.ts`,
 * plan `2026-12-14-account-load-and-context-caps` B: a reset never wakes a herd), a PERSON's (never queued), or one that needs no slot
 * by construction (the session is live or warm: a command on a live topic, a limit move of the conversation its limit just stopped). A
 * new caller fails this test until it is named — a bot wake added without the gate would bring the herd back. The composition root
 * cannot be imported by a test, so its source is read; the gate itself is tested in `wakeQueue.test.ts`, `apiRetryKick.test.ts`,
 * `postToSession.test.ts` and `wakeUpEngine.test.ts`, the whole loop in `wakeQueueE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { botSource, getFunctionBody, getSourceSlice } from './botSource';

/** The calls that bring a session up. */
const sessionStarterCallPattern = /\b(ensureAgentSession|ensureAgentSessionNow|resumeTopicOnNewSession)\(/;
/** A top-level line a call is inside of: a declaration, the end of a destructured `const` (`} = createX(`), or a statement. */
const topLevelLinePattern = /^(?:export )?(?:async )?function (\w+)|^(?:export )?(?:const|let) (\w+)|^\} = (\w+)\(|^(\w+)\('([\w-]*)'/;

/** Each call site as `<the top-level declaration it is in>: <its line>`, the definitions themselves left out. */
function listSessionStarterCalls(): string[] {
  const calls: string[] = [];
  let enclosing = '(top)';
  for (const line of botSource.split('\n')) {
    const topLevel = topLevelLinePattern.exec(line);
    if (topLevel !== null) enclosing = topLevel[1] ?? topLevel[2] ?? topLevel[3] ?? `${topLevel[4]}('${topLevel[5]}')`;
    if (/^(?:export )?(?:async )?function /.test(line) || !sessionStarterCallPattern.test(line)) continue;
    calls.push(`${enclosing}: ${line.trim()}`);
  }
  return calls;
}

/** Why each caller may bring a session up as it does. */
const namedCallers: Record<string, string> = {
  // A bot wake, gated:
  'apiRetryKickDeps: ensureSession: (key) => ensureAgentSession(key),': 'the retry kick — `runApiRetryKick` awaits `awaitWakeSlot` before its claim and its ensure',
  'releaseAccountWait: await resumeTopicOnNewSession(key, {': 'an account wait\'s release — `awaitColdWakeSlot` first',
  'prepareRequestWakeUpSession: const ensured = await ensureAgentSession(key, { fallbackAdapterName, isResumeOnly: !isFreshStartAllowed });': 'a wake-up — the engine\'s `coldWakeGate` before it',
  'remindAnswerTail: const ensured = await ensureAgentSession(key, { isResumeOnly: true });': 'an answer-tail reminder — the engine\'s `coldWakeGate` before it',
  'createSessionPostDeps: const result = await ensureAgentSession(keyFromString(conversationKey), { fallbackAdapterName });': '`postToSession` — its `awaitWakeSlot` before each ensure (a bot post waits; a tracker requester\'s post only logs)',
  // A person's (never queued):
  'wakeSleepingSessionForPrompt: return ensureAgentSessionNow(key, {});': 'a person\'s message to a sleeping topic (its cold wake is logged)',
  'wakeSleepingSession: return (await ensureAgentSessionNow(key, {})).message;': '`/compact`, `/model`, `/effort` on a sleeping topic',
  'handleAgentStart: ? (await ensureAgentSession(key, { args })).message': '`/claude`, `/opencode` on a sleeping topic',
  "command('schedule'): const result = await ensureAgentSession(key);": '`/schedule`',
  'executeBackendSwitch: await resumeTopicOnNewSession(key, {': 'the operator\'s move onto the other backend',
  // No slot needed by construction:
  'ensureAgentSession: return sessionTransitions.run(keyToString(key), () => ensureAgentSessionNow(key, options));': 'the queued form of the ensure itself',
  'resumeTopicOnNewSession: const ensured = await ensureAgentSession(key, { args: options.args });': 'the second half of a move; its callers are named here',
  'resumeForHeldPrompts: const ensured = await ensureAgentSessionNow(key, {});': 'the prompts a stop held, right after that stop: warm',
  'createCompaction: resumeSleepingSessionForCompaction: async (key) => (await ensureAgentSession(key, { isResumeOnly: true })).ok && getThreadAdapter(key).checkIsActive(key),': 'the idle compaction of a per-turn session while its cache is warm (L-D7)',
  'switchTopicToFallbackEntryNow: await resumeTopicOnNewSession(key, {': 'a limit or sign-in move of the conversation its turn just stopped (warm), an operator\'s pick during a wait, or the retry kick\'s move after its slot',
};

test('every caller that brings a session up is named: a bot wake passes the wake queue\'s gate, a person\'s and a warm one need none', () => {
  const calls = listSessionStarterCalls();
  assert.ok(calls.length >= Object.keys(namedCallers).length, 'the scan finds the calls');
  const unnamed = calls.filter((call) => namedCallers[call] === undefined);
  assert.deepEqual(unnamed, [], 'a new caller: if it is a bot wake of a sleeping conversation it must await `awaitColdWakeSlot` first; then name it here');
  const gone = Object.keys(namedCallers).filter((call) => !calls.includes(call));
  assert.deepEqual(gone, [], 'a named caller that is gone: drop it here');
});

test('the gated callers really pass the gate before their ensure', () => {
  assert.match(getSourceSlice('const apiRetryKickDeps: ApiRetryKickDeps = {', '\n};'), /awaitWakeSlot: async \(key, options\) => \{[^]*?return await awaitColdWakeSlot\(key, \{ \.\.\.options, isMoveLeftToCaller: true \}\);/);
  const release = getFunctionBody('releaseAccountWait');
  assert.ok(release.indexOf('await awaitColdWakeSlot(key, { heldSinceMs: sinceMs })') < release.indexOf('await resumeTopicOnNewSession(key, {'), 'the slot before the resume');
  assert.match(getFunctionBody('createSessionPostDeps'), /awaitWakeSlot: async \(conversationKey\) => \{\s*const key = keyFromString\(conversationKey\);\s*if \(wakeOrigin === 'person'\) noteColdWakeByPerson\(key\);\s*else await awaitColdWakeSlot\(key\);/);
  assert.match(botSource, /coldWakeGate: \{\s*checkIsNeeded: \(key\) => checkNeedsColdWakeSlot\(key\),\s*awaitSlot: async \(key\) => \{ await awaitColdWakeSlot\(key\); \},/);
  // The bot's posts wait; the tracker requester's post (a person's) never does.
  assert.match(botSource, /createScheduleDelivery\(\{\s*\.\.\.createSessionPostDeps\('bot'\),/);
  assert.match(getFunctionBody('createLostWorkPostDeps'), /\.\.\.createSessionPostDeps\('bot'\),/);
  assert.match(getFunctionBody('createJiraSessionDeps'), /const sessionPostDeps = createSessionPostDeps\('person'\);/);
});

test('what ends a wait ends its queued wake: a person\'s message to a conversation waiting for an account, a release, a cancelled limit wait', () => {
  assert.match(getFunctionBody('notePersonActivity'), /if \(state\.checkIsWaitingForClaudeAccount\(key\)\) \{\s*wakeQueue\.cancel\(key\);/);
  const release = getFunctionBody('releaseConversationIds');
  assert.match(release, /wakeQueue\.cancel\(key\);\s*await state\.setWaitingForClaudeAccount\(key, false\);/);
  assert.match(getFunctionBody('cancelApiRetry'), /apiRetryTimers\.delete\(k\);[^]*?wakeQueue\.cancel\(key\);/);
});

test('a pass runs on what may let a wake go: a usage poll (and every 30 minutes the limit re-check), an account usable again, the boot once its waits joined', () => {
  assert.match(botSource, /onPollEnded: \(\) => \{\s*logColdWakesAtPoll\(\);\s*recheckLimitMarksIfDue\(\);\s*wakeQueue\.requestPass\(\);\s*\},/);
  assert.match(getFunctionBody('noteClaudeProfileUsability'), /resumeConversationsWaitingForAccount\(\);\s*\/\/[^\n]*\n\s*wakeQueue\.requestPass\(\);/);
  const restored = getSourceSlice('onSessionsRestored: () => {', 'healActiveSessions: () => {');
  assert.ok(restored.indexOf('openOperatorAlerts();') < restored.indexOf('wakeQueue.open(ENV.testTimings.wakeQueueBootSettleMs ?? wakeQueueBootSettleMs);'), 'the account waits join before the queue opens');
  const recheck = getFunctionBody('recheckLimitMarksIfDue');
  assert.match(recheck, /state\.setClaudeProfileLimitedUntil\(name, null\);/);
  assert.ok(recheck.indexOf('fireLimitWaitsForClearedAccounts(new Set(cleared));') < recheck.indexOf('wakeQueue.requestPass();'), 'the fired waits join, then the pass');
  assert.match(recheck, /resumeConversationsWaitingForAccount\(\);/);
});

test('an account pick keeps who made it: only the operator\'s pins', () => {
  assert.match(getFunctionBody('switchTopicToFallbackEntryNow'), /const overrideSource: ClaudeProfileOverrideSource = options\.isAutomatic === true \? \(reason === 'signIn' \? 'signIn' : 'limit'\) : 'operator';/);
  assert.match(getFunctionBody('switchTopicToFallbackEntryNow'), /state\.setClaudeProfileOverride\(key, to\.profile, overrideSource\)/);
  assert.match(getFunctionBody('switchTopicByOperator'), /state\.setClaudeProfileOverride\(key, to\.profile, 'operator'\)/);
  assert.match(getFunctionBody('executeBackendSwitch'), /\{ name: target\.profile, source: 'operator' \}/);
  assert.match(getFunctionBody('recordWakeAdmissionMove'), /const source = getWakeMoveSource\(getClaudeProfileUsageView\(own\), Date\.now\(\)\);[^]*?state\.setClaudeProfileOverride\(key, account, source\)/);
  assert.doesNotMatch(botSource, /setClaudeProfileOverride\(key, [\w.]+\)/, 'no pick is recorded without saying who made it');
});

test('the waiting line (`onWaitNotice` after 10 minutes): in a topic only, silent, edited in place, its steps in order per topic, its id kept over a restart and the line deleted once the wait ends', () => {
  const post = getFunctionBody('noteWakeWaitNotice');
  assert.match(post, /if \(!checkIsTelegramKey\(key\) \|\| !ENV\.isTelegramServed\) return;\s*runWakeWaitNoticeStep\(key, async \(\) => \{/, 'nothing at all in a Jira issue; one step after another');
  assert.match(post, /t\('accountLoad\.wakeWaitNotice', \{ count: aheadCount \}\)/);
  assert.match(post, /const messageId = state\.getWakeWaitNotice\(key\);/, 'one line, edited in place (posted again only when gone: the test below)');
  assert.match(post, /const postedId = await replyToThread\(key, text, \{ disable_notification: true \}\);\s*state\.setWakeWaitNotice\(key, postedId\);/, 'silent, never pinned; its id kept in the state');
  assert.match(getFunctionBody('runWakeWaitNoticeStep'), /const next = \(wakeWaitNoticeSteps\.get\(k\) \?\? Promise\.resolve\(\)\)\.then\(step\)/, 'a count change while the first post waits edits that post (review of S2, warning 2 b)');
  const end = getFunctionBody('endWakeWaitNotice');
  assert.match(end, /runWakeWaitNoticeStep\(key, async \(\) => \{\s*const messageId = state\.getWakeWaitNotice\(key\);\s*if \(messageId === undefined\) return;\s*state\.setWakeWaitNotice\(key, null\);\s*await deleteThreadMessage\(key, messageId\);/);
  assert.match(getFunctionBody('removeLeftoverWakeWaitNotices'), /for \(const \{ key \} of state\.listWakeWaitNotices\(\)\) \{\s*if \(!wakeQueue\.has\(key\)\) endWakeWaitNotice\(key\);/, 'a line a restart left goes once the queue is open (review of S2, warning 2 a)');
  assert.match(botSource, /onWaitNotice: noteWakeWaitNotice,\s*onWaitEnded: endWakeWaitNotice,\s*onOpened: removeLeftoverWakeWaitNotices,/);
});

test('the lost-work note keeps its record until it is written, and the topic\'s line goes before the resume (review of S2, critical 1)', () => {
  assert.match(getFunctionBody('resumeConversationForLostWork'), /return resumeConversationWithLostWorkNote\(\{/, 'the behaviour: `lostWorkResume.test.ts`');
  assert.doesNotMatch(getFunctionBody('resumeConversationForLostWork'), /clearLostWork\(key\);\s*const posted/, 'no clear before the post');
  assert.match(getFunctionBody('createLostWorkPostDeps'), /forwardPrompt: async \(conversationKey\) => \{\s*const note = await notePost\.takeNoteForWrite\(\);\s*if \(note === null\) return;/);
  const note = getFunctionBody('noteLostWork');
  assert.ok(note.indexOf('replyToThread(key, formatLostWorkTopicLine(record, plan,') < note.indexOf('await resumeConversationForLostWork(key)'), 'the line is posted before the resume, which may wait for a slot');
  assert.match(note, /if \(messageId !== null\) await editThreadMessage\(key, messageId, formatLostWorkTopicLine\(record, getHeldLostWorkPlan\(\{ reason, isLimitWaitArmed \}\), pendingWorkHoldHours, t\)\);/, 'a resume that failed edits the line to say the note rides the next prompt');
});

test('every pass reads the accounts once and shares them; a conversation that keeps its own account is offered its own as soon as it can take the wake (usable, no weekly window used up)', () => {
  assert.match(botSource, /beginPass: readWakeAccounts,\s*readConversation: readWakeQueueConversation,/);
  const candidates = getFunctionBody('getWakeCandidatesOf');
  assert.match(candidates, /const \{ nowMs, views, viewsByName \} = reading;/);
  assert.doesNotMatch(candidates, /getClaudeProfileUsageViews\(\)/, 'no second reading of every account per conversation');
  assert.match(candidates, /canTakeKeptWake: \(account\) => \{\n\s*const view = viewsByName\.get\(account\);\n\s*return view !== undefined && checkCanAccountTakeKeptWake\(view, model, nowMs\);/);
});

test('a lost-work resume a restart cut short is started again at the boot — only one still marked in flight, never one that failed (mini-review of S2 rework 1, warning 1; mini-review 2, critical 1)', () => {
  const resume = getFunctionBody('resumeLostWorkCutByRestart');
  assert.match(resume, /const marked = state\.listLostWorkResumesInFlight\(\)\.filter\(\(key\) => checkIsTelegramKey\(key\) && checkIsServedConversation\(key, ENV\.servedPlatforms\)\);/);
  assert.match(resume, /checkHasRecord: \(key\) => state\.getLostWork\(key\) !== undefined,/, 'a mark and its record: the resume was in flight');
  assert.match(resume, /checkIsRunning: \(key\) => lostWorkResumesRunning\.has\(keyToString\(key\)\),/, 'a resume started since the boot (a process found dead) clears its own mark');
  assert.match(resume, /for \(const key of drop\) void state\.setLostWorkResumeInFlight\(key, null\);/, 'a mark without its record goes');
  assert.match(resume, /for \(const key of redo\) \{[\s\S]*resumeConversationForLostWork\(key\)/, 'through the same post: the wake queue, and told once (`checkIsStillDue`)');
  assert.doesNotMatch(resume, /getLostWorkResumedAt/, 'the stamp is the cooldown\'s: a resume that ended (and failed) carries it too');
  const restored = getSourceSlice('onSessionsRestored: () => {', 'healActiveSessions: () => {');
  assert.ok(restored.indexOf('wakeQueue.open(') < restored.indexOf('resumeLostWorkCutByRestart();'), 'once the queue is opened: it joins the boot\'s waits');
});

test('every lost-work resume is marked in flight while it runs, and the persisted mark goes when the last one ends, whatever the outcome (mini-review of S2 rework 2, critical 1)', () => {
  assert.match(getFunctionBody('resumeConversationForLostWork'), /setResumeInFlight: \(isInFlight\) => noteLostWorkResumeRunning\(key, isInFlight\),/);
  const running = getFunctionBody('noteLostWorkResumeRunning');
  assert.match(running, /if \(isRunning && count === 1\) await state\.setLostWorkResumeInFlight\(key, Date\.now\(\)\);/, 'set by the first');
  assert.match(running, /else if \(!isRunning && count === 0\) await state\.setLostWorkResumeInFlight\(key, null\);/, 'dropped by the last');
});

test('the forward marks the lost-work note in flight right before its try, which ends only once the write\'s outcome is attached: any throw between releases it (mini-review of S2 rework 2, warning 1)', () => {
  const forward = getFunctionBody('forwardPromptToLiveAgent');
  const markAt = forward.indexOf('const releaseLostWorkNote = lostWorkRecord ? markLostWorkNoteInFlight(key) : null;');
  const tryAt = forward.indexOf('  try {\n', markAt);
  const catchAt = forward.indexOf('  } catch (error) {\n', tryAt);
  assert.ok(markAt > 0 && tryAt > markAt && catchAt > tryAt, 'the mark, its try, its catch');
  assert.ok(forward.indexOf("getOutboundFor(key).setActivity(key, 'working');") < markAt, 'every sync step that builds the prompt runs before the mark');
  const between = forward.slice(markAt, tryAt).split('\n').slice(1).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('//'));
  assert.deepEqual(between, ['let written: Promise<void>;'], 'nothing that may throw between the mark and the try');
  const tried = forward.slice(tryAt, catchAt);
  for (const step of ['await adapter.interruptAndWaitIdle(key);', 'getLimitNotes().noteTurnStart(', 'written = adapter.sendInputAndWait ? ', 'if (releaseLostWorkNote !== null) void written.catch(() => releaseLostWorkNote());', "startClaudeLiveness(key, 'busyOnset');"]) {
    assert.ok(tried.includes(step), `inside the try: ${step}`);
  }
  assert.ok(tried.indexOf('void written.catch(() => releaseLostWorkNote())') > tried.indexOf('written = adapter.sendInputAndWait'), 'the write\'s failure is attached at once');
});

test('the lost-work post is told-aware: still due only while the record is there and no prompt carries it; the hold keeps the note as the record is then (mini-review of S2 rework 1, critical 1)', () => {
  const post = getFunctionBody('createLostWorkPostDeps');
  assert.match(post, /holdForLimitResume: \(conversationKey, _text, heldText\) => holdPromptForLimitResume\(keyFromString\(conversationKey\), notePost\.readNote\(\), heldText\),/);
  assert.match(getFunctionBody('resumeConversationForLostWork'), /checkIsNoteInFlight: \(\) => checkIsLostWorkNoteInFlight\(key\),/);
  assert.match(getFunctionBody('resumeConversationForLostWork'), /\{ checkIsStillDue: notePost\.checkIsStillDue \}/);
  const forward = getFunctionBody('forwardPromptToLiveAgent');
  assert.match(forward, /const releaseLostWorkNote = lostWorkRecord \? markLostWorkNoteInFlight\(key\) : null;/, 'a prompt that carries the note marks it in flight from its reading');
  assert.match(forward, /void state\.clearLostWork\(key\)\.finally\(\(\) => releaseLostWorkNote\?\.\(\)\)/, 'until the record is gone');
  assert.match(forward, /\} catch \(error\) \{\n\s*releaseLostWorkNote\?\.\(\);\n\s*throw error;\n\s*\}/, 'or the forward failed before its write');
  assert.match(forward, /if \(releaseLostWorkNote !== null\) void written\.catch\(\(\) => releaseLostWorkNote\(\)\);/, 'or its write failed: never left in flight for good');
});

test('the waiting line is posted again only when the old one is gone; a failed edit keeps the id (mini-review of S2 rework 1, warning 2)', () => {
  const post = getFunctionBody('noteWakeWaitNotice');
  assert.match(post, /const edit = messageId === undefined \? 'gone' : await editThreadMessageDetailed\(key, messageId, text\);\s*if \(edit !== 'gone'\) return;/);
});
