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
const sessionStarterCallPattern = /\b(ensureAgentSession|ensureAgentSessionNow|ensureAgentSessionForWordsNow|resumeTopicOnNewSession)\(/;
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
  'releaseAccountWait: isAgentUp = await resumeTopicOnNewSession(key, { move, onAgentUp: endWait, getFirstPrompt: () => buildLimitResumeMessage(key) });': 'an account wait\'s release — `awaitColdWakeSlot` first',
  'prepareRequestWakeUpSession: const ensured = await ensureAgentSession(key, { fallbackAdapterName, isResumeOnly: !isFreshStartAllowed });': 'a wake-up — the engine\'s `coldWakeGate` before it',
  'remindAnswerTail: const ensured = await ensureAgentSession(key, { isResumeOnly: true });': 'an answer-tail reminder — the engine\'s `coldWakeGate` before it',
  'createSessionPostDeps: const result = await ensureAgentSession(keyFromString(conversationKey), { fallbackAdapterName, ...(wakeOrigin === \'person\' ? { accountChoice: \'person\' as const } : {}) });': '`postToSession` — its `awaitWakeSlot` before each ensure (a bot post waits; a tracker requester\'s post has none: its ensure chooses its account with places and logs its cold wake, S3)',
  // A person's (never queued):
  'wakeSleepingSessionForPrompt: return origin === \'person\' ? ensureAgentSessionForWordsNow(key) : ensureAgentSessionNow(key, {});': 'a person\'s message to a sleeping topic (the ensure chooses its account with places and logs its cold wake: S3); a bot prompt that finds it asleep again after its own gate takes the plain ensure, as before S3',
  'wakeSleepingSession: return (await ensureAgentSessionNow(key, {})).message;': '`/compact`, `/model`, `/effort` on a sleeping topic',
  'startAgentByCommand: const ensured = await ensureAgentSession(key, { args: freshStartText, claimArgs: claimText, accountChoice: \'person\' });': '`/claude`, `/opencode` on a sleeping topic (its account chosen with places: S3)',
  'startAgentByCommand: await resumeTopicOnNewSession(key, { move, getFirstPrompt: () => buildLimitResumeMessage(key) });': 'the same command taking the topic back from the bot\'s own move: the agent it just started goes on with the interrupted work (TGC-143)',
  'ensureAgentSessionForWordsNow: return await ensureAgentSessionNow(key, { accountChoice: \'person\' });': 'the ensure for a person\'s words; its two callers are named here (S3)',
  "command('schedule'): : await sessionTransitions.run(keyToString(key), () => ensureAgentSessionForWordsNow(key));": '`/schedule` (a person\'s words to the agent: its account chosen with places, S3)',
  'executeBackendSwitch: const isAgentUp = await resumeTopicOnNewSession(key, {': 'the operator\'s move onto the other backend',
  "startSessionForKeptPrompt: const ensured = await ensureAgentSession(key, { fallbackAdapterName: getConversationAdapterName(key), ...(isPerson ? { accountChoice: 'person' as const } : {}) });": 'what was kept until OpenCode was ready (`openCodeKeptPrompts.ts`): a bot\'s post after its own `awaitColdWakeSlot`, a person\'s message as if just sent',
  // No slot needed by construction:
  'ensureAgentSession: return sessionTransitions.run(keyToString(key), () => ensureAgentSessionNow(key, options));': 'the queued form of the ensure itself',
  'resumeTopicOnNewSession: const ensured = await ensureAgentSession(key);': 'the second half of a move; its callers are named here',
  'resumeForHeldPrompts: const ensured = await ensureAgentSessionNow(key, {}).catch((e) => {': 'the prompts a stop held, right after that stop: warm',
  'createCompaction: resumeSleepingSessionForCompaction: async (key) => (await ensureAgentSession(key, { isResumeOnly: true })).ok && getThreadAdapter(key).checkIsActive(key),': 'the idle compaction of a per-turn session while its cache is warm (L-D7)',
  'createTaskPause: ensureSession: async (key, isPersonWake) => (await ensureAgentSession(key, { fallbackAdapterName: getAdapterName(key), ...(isPersonWake ? { accountChoice: \'person\' as const } : {}) })).ok,': 'a task pause\'s continue prompt (S4b) — its `awaitBotWakeSlot` (`awaitColdWakeSlot`) before it, unless a person\'s word rides it (S3\'s person account choice then)',
  'openCodeSignInWaits: return await resumeTopicOnNewSession(key, {': 'a topic on OpenCode whose account was signed in, to be continued or to get its held messages: the queue spares the Claude accounts',
  'carryInterruptedWorkOn: await resumeTopicOnNewSession(key, { move, onAgentUp: () => endLimitWaitOfMove(key, move), getFirstPrompt: () => buildLimitResumeMessage(key) });': 'a topic on OpenCode, stays on OpenCode: the queue spares the Claude accounts',
  'runModelWayBack: continueWork: async () => { await resumeTopicOnNewSession(key, { move, getFirstPrompt }); },': 'a conversation whose turn just ended on a refused model: warm',
  'switchTopicToFallbackEntryNow: const isAgentUp = await resumeTopicOnNewSession(key, {': 'a limit or sign-in move of the conversation its turn just stopped (warm), an operator\'s pick during a wait, or the retry kick\'s move after its slot',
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
  assert.match(getSourceSlice('const apiRetryKickDeps: ApiRetryKickDeps<TopicMove<SharedMoveState>> = {', '\n};'), /awaitWakeSlot: async \(key, options\) => \{[^]*?return await awaitColdWakeSlot\(key, \{ \.\.\.options, isMoveLeftToCaller: true \}\);/);
  const release = getFunctionBody('releaseAccountWait');
  assert.ok(release.indexOf('await awaitColdWakeSlot(key, { heldSinceMs: sinceMs })') < release.indexOf('await resumeTopicOnNewSession(key, {'), 'the slot before the resume');
  assert.match(getFunctionBody('createSessionPostDeps'), /\.\.\.\(wakeOrigin === 'bot' \? \{ awaitWakeSlot: async \(conversationKey: string\) => \{ await awaitColdWakeSlot\(keyFromString\(conversationKey\)\); \} \} : \{\}\),/);
  assert.match(botSource, /coldWakeGate: \{\s*checkIsNeeded: \(key\) => checkNeedsColdWakeSlot\(key\),\s*awaitSlot: async \(key\) => \{ await awaitColdWakeSlot\(key\); \},/);
  // The bot's posts wait; the tracker requester's post (a person's) never does.
  assert.match(botSource, /createScheduleDeliveryDeps = \(keptPrompt\) => \(\{\s*\.\.\.createSessionPostDeps\('bot', keptPrompt\),/);
  for (const name of ['createLostWorkPostDeps', 'createWithdrawnNotePostDeps']) assert.match(getFunctionBody(name), /\.\.\.createSessionPostDeps\('bot'\),/, name);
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
  assert.match(getFunctionBody('switchTopicToFallbackEntryNow'), /const automaticSource: ClaudeProfileOverrideSource = options\.reason === 'signIn' \? 'signIn' : 'limit';/);
  assert.match(getFunctionBody('switchTopicToFallbackEntryNow'), /const accountSourceOfMove = picked !== undefined \? null : isAutomatic \? automaticSource : 'operator';\n\s*const accountSource = options\.accountSource !== undefined \? options\.accountSource : accountSourceOfMove;/, 'an account a person picked meanwhile is recorded by their pick, or the topic follows General onto it');
  assert.match(getFunctionBody('switchTopicToFallbackEntryNow'), /state\.setClaudeProfileOverride\(key, to\.profile, accountSource\)/);
  // A limit notice's button in General moves only its agent, and «↩» records nothing: neither is a person's choice of an account.
  assert.match(getFunctionBody('takeFallbackSwitchOffer'), /checkIsGeneral\(key\) \? \{ accountSource: 'limit' \} : \{\}/);
  assert.match(getFunctionBody('moveThreadToClaudePickNow'), /switchTopicToFallbackEntry\(key, from, to, \{ isAnnounced: true, accountSource: null, move \}\)/);
  assert.match(getFunctionBody('decideAndMakeOperatorSwitch'), /state\.setClaudeProfileOverride\(key, to\.profile, 'operator'\)/);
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
  assert.match(candidates, /const \{ nowMs, views, viewsByName, places, expiredApiNames \} = reading;/);
  assert.doesNotMatch(candidates, /getClaudeProfileUsageViews\(\)/, 'no second reading of every account per conversation');
  assert.match(candidates, /canTakeKeptWake: \(account\) => \{\n\s*const view = viewsByName\.get\(account\);\n\s*return view !== undefined && !checkIsStartHeld\(wait, account, nowMs\) && checkCanAccountTakeKeptWake\(view, model, nowMs\);/);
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
  const builtAt = forward.indexOf('promptText = appendLimitNote(promptText, accountsNote.text);');
  assert.ok(builtAt > 0 && builtAt < markAt, 'every sync step that builds the prompt runs before the mark');
  const readAt = forward.indexOf('state.getLostWork(key)');
  assert.ok(readAt > 0);
  assert.doesNotMatch(forward.slice(readAt, markAt).replace(/^\s*\/\/.*$/gm, ''), /await /, 'marked in the tick the note was read in: no queued lost-work post tells it meanwhile');
  const between = forward.slice(markAt, tryAt).split('\n').slice(1).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('//'));
  assert.deepEqual(between, ['let written: Promise<void>;'], 'nothing that may throw between the mark and the try');
  const tried = forward.slice(tryAt, catchAt);
  for (const step of ['getLimitNotes().noteTurnStart(', 'written = adapter.sendInputAndWait ? ', 'if (releaseLostWorkNote !== null) void written.catch(() => releaseLostWorkNote());', "startClaudeLiveness(key, 'busyOnset');"]) {
    assert.ok(tried.includes(step), `inside the try: ${step}`);
  }
  assert.ok(tried.indexOf('void written.catch(() => releaseLostWorkNote())') > tried.indexOf('written = adapter.sendInputAndWait'), 'the write\'s failure is attached at once');
});

test('the lost-work post is told-aware: still due only while the record is there and no prompt carries it; the hold keeps the note as the record is then (mini-review of S2 rework 1, critical 1)', () => {
  const post = getFunctionBody('createLostWorkPostDeps');
  assert.match(post, /holdForLimitResume: \(conversationKey, _text, heldText\) => holdPromptForLimitResume\(keyFromString\(conversationKey\), notePost\.readNote\(\), heldText, \{ kind: 'lostWork' \}\),/);
  assert.match(getFunctionBody('resumeConversationForLostWork'), /checkIsNoteInFlight: \(\) => checkIsLostWorkNoteInFlight\(key\),/);
  assert.match(getFunctionBody('resumeConversationForLostWork'), /\{ checkIsStillDue: notePost\.checkIsStillDue \}/);
  const forward = getFunctionBody('forwardPromptToLiveAgent');
  assert.match(forward, /const releaseLostWorkNote = lostWorkRecord \? markLostWorkNoteInFlight\(key\) : null;/, 'a prompt that carries the note marks it in flight from its reading');
  assert.match(forward, /void state\.clearLostWork\(key\)\.finally\(\(\) => releaseLostWorkNote\?\.\(\)\)/, 'until the record is gone');
  assert.match(forward, /\} catch \(error\) \{\n\s*releaseLostWorkNote\?\.\(\);\n\s*handover\?\.release\(\);\n\s*settleHeldPrompts\(false\);\n\s*throw error;\n\s*\}/, 'or the forward failed before its write: the earlier conversation and the held prompts it carried too');
  assert.match(forward, /if \(releaseLostWorkNote !== null\) void written\.catch\(\(\) => releaseLostWorkNote\(\)\);/, 'or its write failed: never left in flight for good');
});

test('the waiting line is posted again only when the old one is gone; a failed edit keeps the id (mini-review of S2 rework 1, warning 2)', () => {
  const post = getFunctionBody('noteWakeWaitNotice');
  assert.match(post, /const edit = messageId === undefined \? 'gone' : await editThreadMessageDetailed\(key, messageId, text\);\s*if \(edit !== 'gone'\) return;/);
});

test('S3: a person\'s start or cold wake chooses its account with places INSIDE the ensure, before the resume or the start, and logs a cold wake on the account chosen; a bot wake ranks with the pass\'s places; a turn\'s end counts again', () => {
  const ensure = getFunctionBody('bringAgentSessionUp');
  for (const [step, isColdWake] of [['const resumeFailure = await resumeSleepingSession(key, plan.sessionId);', 'isColdWake'], ['const message = await startAgentSession(key, options.args, options.claimArgs);', 'false']]) {
    const choice = ensure.lastIndexOf(`if (options.accountChoice === 'person') await choosePersonStartAccount(key, ${isColdWake});`, ensure.indexOf(step));
    assert.ok(choice !== -1 && choice < ensure.indexOf(step), `the choice comes before: ${step}`);
  }
  assert.ok(ensure.indexOf("const isColdWake = options.accountChoice === 'person' && checkIsColdSleepingWake(key);") < ensure.indexOf('await switchThreadAdapter(key, plan.adapterName);'), 'cold or warm is read from the conversation as it slept');
  const choose = getFunctionBody('choosePersonStartAccount');
  assert.ok(choose.indexOf('await applyPersonStartAccountChoice(key);') < choose.indexOf("if (isColdWake) logColdWake(key, state.resolveClaudeProfileName(key), 'person cold wake:');"), 'logged on the account the choice left');
  const apply = getFunctionBody('applyPersonStartAccountChoice');
  assert.ok(apply.indexOf('accountLoad.holdStart(keyToString(key), account);') < apply.indexOf('await '), 'the place is held before anything awaits: starts that come together see it');
  const start = getFunctionBody('startAgentByCommand');
  assert.ok(start.indexOf('await applyPersonStartAccountChoice(key);') < start.indexOf('const message = await startAgentSession(key, freshStartText, claimText);'), '`/claude` on a topic with nothing to resume chooses too');
  const pick = getFunctionBody('resumePickedSession');
  assert.ok(pick.indexOf('if (!workDirDecision.ok) return workDirDecision.message;') < pick.indexOf('await applyPersonStartAccountChoice(key, { pickedSessionId: sessionId });')
    && pick.indexOf('await applyPersonStartAccountChoice(key, { pickedSessionId: sessionId });') < pick.indexOf('adapter.resumeSession('), '`/resume`\'s pick chooses after the binding check, before the resume');
  // The pick is judged by the PICKED conversation: the topic's own as today, another off its own transcript, never off the left one's tracking.
  const choice = getFunctionBody('applyPersonStartAccountChoice');
  assert.match(choice, /pickedLastCallAtMs: options\.pickedSessionId === ownSessionId \? null : readSleepingTranscriptLastCallAt\(key, options\.pickedSessionId\),/);
  assert.match(choice, /\? \{ isLive: isOwnLive, isWarm: isOwnWarm \}\n\s*: getPickedConversationState\(\{/, 'no pick: the conversation itself, as before');
  assert.match(getFunctionBody('getConversationLastModelCallAt'), /readSleepingTranscriptLastCallAt\(key, state\.getAgent\(key\)\?\.claudeSessionId \?\? null\)/, 'the conversation\'s own transcript, as before');
  const fresh = getFunctionBody('startFreshSessionForNew');
  assert.ok(fresh.indexOf('await releaseThreadSession(key);') < fresh.indexOf('await applyPersonStartAccountChoice(key);') && fresh.indexOf('await applyPersonStartAccountChoice(key);') < fresh.indexOf('return startAgentSession(key);'), '`/new` chooses after the release, before the fresh start');
  assert.match(getFunctionBody('readWakeAccounts'), /places: readAccountPlaces\(null, leaveOutStartHoldOf\)/, 'one reading of the places per pass');
  assert.match(getFunctionBody('applyPersonStartAccountChoice'), /const reading = readWakeAccounts\(keyToString\(key\)\);/, 'a person\'s start is judged without its OWN earlier start\'s hold; every other one counts');
  assert.match(getFunctionBody('readAccountPlaces'), /accountLoad\.count\(\{\}, leaveOutStartHoldOf === null \? \{\} : \{ leaveOutStartHoldOf \}\)/);
  const candidates = getFunctionBody('getWakeCandidatesOf');
  assert.match(candidates, /\n\s*places,\n\s*isWarmOwnWaiting,\n/, 'the pass\'s one reading of the places, ranked by `rankClaudeAccountsByPlaces` as the workers\' pick is');
  assert.match(candidates, /moveOrder: getWakeMoveOrder\(\{ views, model, nowMs, chainScope, hasPlaces: places !== null, expiredApiNames, isFreeOnly: wait\?\.isFreeOnly \}\),/, 'with places the launch rank orders the moves, as the workers\'; an expired API account is never one');
  assert.match(getFunctionBody('readWakeAccounts'), /expiredApiNames: listExpiredApiProfileNames\(views, nowMs\)/, 'read once per pass');
  assert.match(getFunctionBody('handleAgentTurnEnded'), /accountLoad\.noteTurnEnded\(keyToString\(key\)\);/);
});
