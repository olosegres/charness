/**
 * @description Wiring guard — a voice note or a file sent as a Telegram REPLY (or a
 * FORWARD) reaches the agent with the same message-context block a typed one does (the
 * reply quote, the forwarded mark), on every route it can take: forwarded to a live
 * session, or buffered behind a session start (a fresh start, a resume of a sleeping
 * conversation, an idle or per-turn stop in progress).
 *
 * Why a structural test (and not a behavioural one): the handlers live in the
 * side-effecting `bot.ts` entrypoint and depend on Telegram + download +
 * transcription I/O, so they cannot be exercised in isolation. The pieces they
 * wire are pure and covered behaviourally — reading the block off a voice or file
 * message in `telegramInbound.test.ts` (`getTelegramMessageContext`), folding it
 * into a prompt in `messageContext.test.ts` (`getPromptWithMessageContext`). This guard
 * locks the seam between them: the startup buffer used to forward the bare
 * transcript, and a file announcement never carried the block at all, so either
 * reached the agent without the message it pointed at. The process-level proof is
 * `messageContextE2e.test.ts`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { botSource, getFunctionBody, getSourceSlice } from './botSource';

test('the voice handler starts reading the message-context block off the voice message and hands it to the job, which awaits it', () => {
  const handler = getSourceSlice("bot.on(message('voice')", 'async function processVoiceJob(');
  // Not awaited in the handler: a replied-to image the bot fetches for the quote must not hold the update loop. Its failure is caught
  // where it is made: the job may wait in line behind an earlier voice note, and a rejection nobody listens to yet ends the process.
  assert.match(handler, /const\s+pendingMessageContext\s*=\s*getMessageContext\(\s*key\s*,\s*ctx\.message\s*\)\.catch\(\(err: unknown\)\s*=>\s*\{[\s\S]*?return\s+undefined;\s*\}\);/);
  assert.match(
    handler,
    /processVoiceJob\(\s*key\s*,\s*fileId\s*,.*,\s*pendingMessageContext\s*\)/,
    'the block must ride into the job, which no longer has ctx',
  );
});

test('the voice job reads the message context only after recognition, inside its own error reporting — the fetch and the recognition run side by side', () => {
  const job = getFunctionBody('processVoiceJob');
  const awaitAt = job.indexOf('const messageContext = await pendingMessageContext;');
  assert.ok(awaitAt >= 0, 'the job awaits the context the handler started');
  assert.equal(job.split('await pendingMessageContext').length - 1, 1, 'once');
  assert.ok(awaitAt > job.indexOf('try {'), 'inside the job\'s try: a failure is reported to the user, never lost');
  assert.ok(awaitAt > job.indexOf('result = await transcribeVoiceFile('), 'after recognition, not before the voice is even downloaded');
  assert.ok(awaitAt < job.indexOf('answerSetAsideQuestionByReply('), 'before the first route that reads it');
  assert.equal(job.indexOf('messageContext'), awaitAt + 'const '.length, 'nothing reads the context before it is awaited');
});

test('the text handler and a talker\'s text read the message context BEFORE choosing the route, so the route is read on the state after a fetch', () => {
  const handler = getSourceSlice("bot.on(message('text'), async (ctx) => {", '//  Voice message handler');
  const contextAt = handler.indexOf('const messageContext = await getMessageContext(key, ctx.message);');
  assert.ok(contextAt >= 0);
  assert.equal(handler.split('getMessageContext(').length - 1, 1, 'read once, every route takes that one');
  assert.ok(contextAt < handler.indexOf('if (checkIsArrivalRoutedAtWrite(key))'), 'before the start-window route');
  assert.ok(contextAt < handler.indexOf('const adapter = getThreadAdapter(key);'), 'before the adapter the live routes ask is read');
  assert.ok(contextAt < handler.indexOf('if (adapter.checkIsActive(key)) {\n    await deliverActivePrompt('), 'before the live route');

  const talker = getFunctionBody('deliverTalkerText');
  const talkerContextAt = talker.indexOf('const messageContext = await getMessageContext(key, ctx.message);');
  assert.ok(talkerContextAt >= 0);
  assert.ok(talkerContextAt < talker.indexOf('const adapter = getThreadAdapter(key);'), 'before the adapter is read');
  assert.ok(talkerContextAt < talker.indexOf('if (checkIsArrivalRoutedAtWrite(key))'), 'before the start-window route');
});

test('reading a message\'s context first fetches the image a reply points at, and hands the connector the bot\'s copy and its album record', () => {
  const body = getFunctionBody('getMessageContext');
  assert.match(body, /const\s+repliedImage\s*=\s*await\s+repliedImageFetcher\.fetchFor\(\s*key\s*,\s*message\s*\)/);
  assert.match(body, /findSavedFile:[\s\S]*findThreadSavedFile\(\s*key\s*,\s*meta\s*\)[\s\S]*repliedImage\s*===\s*'fetchFailed'\s*\?\s*\{\s*isFetchFailed:\s*true\s*\}/);
  assert.match(body, /findMediaGroup:\s*\(mediaGroupId\)\s*=>\s*state\.findMediaGroup\(\s*key\s*,\s*mediaGroupId\s*\)/);
  // What is fetched, once per replied file, is `repliedImageFetch.test.ts`; here: the bot's ports.
  const fetcher = getSourceSlice('const repliedImageFetcher = createRepliedImageFetcher({', '\n});');
  assert.match(fetcher, /findSavedFile:\s*\(key,\s*meta\)\s*=>\s*findThreadSavedFile\(key,\s*meta\)/);
  assert.match(fetcher, /saveTelegramFileToThread\(\s*bot\.telegram\s*,\s*key\s*,\s*meta\s*,\s*\{\s*retries:\s*repliedImageDownloadRetries,\s*timeoutMs:\s*repliedImageDownloadTimeoutMs\s*\}\)/, 'through the one download every file the bot takes in uses, with the shorter deadline of an optional fetch');
  // Every file the bot takes in reaches its saved name only once whole (`botFileStorage.test.ts` proves the rule).
  assert.match(getFunctionBody('saveTelegramFileToThread'), /const\s+savedPath\s*=\s*await\s+writeFileWhole\(\s*dir\s*,\s*fileName\s*,\s*\(partialPath\)\s*=>\s*fetchTelegramFile\(\s*fileSource\s*,\s*partialPath\s*,/);
  assert.match(getFunctionBody('downloadIncomingFile'), /saveTelegramFileToThread\(\s*ctx\.telegram\s*,\s*key\s*,\s*meta\s*\)/);
});

test('every album the bot sees is recorded: one a person sends, before the gate, and one the bot sends, from Telegram\'s answer', () => {
  const incoming = getFunctionBody('handleIncomingFile');
  const recordAt = incoming.indexOf('state.recordMediaGroupItems(key, [{ mediaGroupId, messageId: ctx.message.message_id, caption: meta.caption }])');
  assert.ok(recordAt >= 0, 'a person\'s album item is recorded');
  assert.ok(recordAt < incoming.indexOf('handleAlbumFile('), 'before the album path, which may stop at the gate');
  const gateway = getSourceSlice('sendMediaGroup: async (key, mediaGroup, signal) => {', 'recordMessageIds:');
  assert.match(gateway, /const\s+sent\s*=\s*await\s+bot\.telegram\.callApi\(\s*'sendMediaGroup'/);
  assert.match(gateway, /await\s+recordSentMediaGroup\(\s*key\s*,\s*sent\s*\);\s*return\s+sent;/);
  assert.match(getFunctionBody('recordSentMediaGroup'), /catch\s*\(err\)\s*\{\s*console\.warn/, 'a record that cannot be written never fails a send that went out');
});

test('the bot reads a message\'s context with the connector\'s one reader — the reply quote AND the forwarded mark', () => {
  assert.match(
    getFunctionBody('getMessageContext'),
    /return\s+getTelegramMessageContext\(\s*message\s*,\s*\{\s*userId:\s*bot\.botInfo\?\.id\s*\}\s*,/,
  );
});

test('the bot reads a message\'s context WITH the access of its conversation — no route can read it without telling the operator\'s words from anyone else\'s', () => {
  assert.match(
    getFunctionBody('getMessageContext'),
    /getTelegramMessageContext\(\s*message\s*,\s*\{\s*userId:\s*bot\.botInfo\?\.id\s*\}\s*,\s*getMessageAccess\(\s*key\s*\)\s*,/,
  );
  const access = getFunctionBody('getMessageAccess');
  assert.match(access, /if\s*\(checkIsDmKey\(key\)\)\s*return\s*\{\s*adminIds:\s*new Set\(\[getOwnerUserId\(\)\.toString\(\)\]\)\s*,\s*talkerIds:\s*new Set\(\)\s*\}/, 'the DM surface: the owner is the operator, nobody talks');
  assert.match(access, /adminIds:\s*adminCache\.getCachedAdminIds\(\)\s*,\s*talkerIds:\s*state\.getEffectiveTalkerIds\(key,\s*getGroupGeneralKey\(key\)\)/, 'General\'s list is group-wide');
  assert.match(getFunctionBody('getGroupGeneralKey'), /makeTelegramKey\(getTelegramChatId\(key\),\s*GENERAL_THREAD_ID\)/);
});

test('the thread-context preamble learns whether the topic has talkers, from the same access that marks their messages', () => {
  assert.match(getFunctionBody('getPromptWithThreadContext'), /hasTalkers:\s*checkIsTelegramKey\(key\)\s*&&\s*getMessageAccess\(key\)\.talkerIds\.size\s*>\s*0/);
});

test('a request names who sent the message, and keeps that name in the prompt it stores', () => {
  const opener = getFunctionBody('openTopicRequest');
  assert.match(opener, /buildTopicRequestPrompt\(\{[^}]*\bsender:\s*messageContext\?\.nonOperatorSender\b[^}]*\}\)/);
  assert.match(opener, /buildTopicRequestHeader\([^)]*,\s*messageContext\?\.nonOperatorSender\s*\)/);
});

test('a voice transcript that arrives in a session\'s start window keeps its reply quote', () => {
  assert.match(
    getFunctionBody('processVoiceJob'),
    /await\s+deliverPromptDuringStartup\(\s*key\s*,\s*transcript\s*,\s*\{\s*source:\s*'voice'\s*,\s*requesterId\s*\}\s*,\s*messageContext\s*,\s*arrival\s*\)/,
  );
});

test('a voice transcript forwarded to a live session keeps its reply quote', () => {
  assert.match(
    getFunctionBody('processVoiceJob'),
    /await\s+deliverActivePrompt\([^;]*\{\s*source:\s*'voice'\s*,\s*requesterId\s*\}\s*,\s*sentAtMs\s*,\s*messageContext\s*[,)]/,
  );
});

test('a typed text that arrives in a session\'s start window keeps its reply quote too', () => {
  assert.match(
    botSource,
    /await\s+deliverPromptDuringStartup\(\s*key\s*,\s*text\s*,\s*\{\s*source:\s*'text'[^}]*\}\s*,\s*messageContext\s*,\s*arrival\s*\)/,
  );
});

test('every route folds the block with the one rule', () => {
  // The live forward and the finished-text helper end in the same agent-facing
  // shape only while they share the pure fold; an inline copy is how one of them
  // drifts (or loses the shell guard).
  for (const name of ['getPromptWithThreadMessageContext', 'forwardPromptToLiveAgent']) {
    assert.match(getFunctionBody(name), /getPromptWithMessageContext\(/, `${name} must fold through getPromptWithMessageContext`);
    assert.match(getFunctionBody(name), /isShellInput:\s*[^,\n]*\.name\s*===\s*'terminal'/, `${name} must keep the block out of a terminal`);
  }
  // A person's prompt buffered behind a window carries the block folded in (the replay forwards it as is); one forwarded gets it
  // from `forwardPromptToLiveAgent`, through the context the helper hands on.
  const atWrite = getFunctionBody('deliverPersonPromptAtWrite');
  assert.match(atWrite, /getPromptWithThreadMessageContext\(\s*key\s*,\s*text\s*,\s*messageContext\s*\)/);
  assert.match(atWrite, /forwardPromptToAgent\([^;]*\{\s*messageContext\s*,\s*requestHeader\s*,/);
});

test('a single file sent as a reply carries the quote into its announcement', () => {
  const body = getFunctionBody('handleSingleFile');
  assert.match(body, /const\s+messageContext\s*=\s*await\s+getMessageContext\(\s*key\s*,\s*ctx\.message\s*\)/);
  assert.match(body, /deliverPromptByState\(\s*key\s*,\s*promptText\s*,\s*\{[^}]*\}\s*,\s*undefined\s*,\s*messageContext\s*,\s*false\s*,\s*arrival\s*\)/);
});

// Which member's quote and caption the album takes: telegramFileIntake.test.ts › "an album's prompt".
test('an album sent as a reply carries the quote: each member records it, one whose file failed too, the flush hands over the album\'s', () => {
  assert.doesNotMatch(getFunctionBody('handleAlbumFile'), /savedPath === null\) return/);
  assert.match(getFunctionBody('handleAlbumFile'), /const\s+messageContext\s*=\s*await\s+getMessageContext\(\s*key\s*,\s*ctx\.message\s*\);\s*albumCollector\.collect\([^;]*\bmessageContext,/);
  const flush = getSourceSlice('const albumCollector = ', 'function buildAlbumGroupKey(');
  assert.match(flush, /const\s*\{[^}]*\bmessageContext\b[^}]*\}\s*=\s*albumPrompt/);
  assert.match(flush, /deliverPromptByState\(\s*key\s*,\s*promptText\s*,\s*\{[^}]*\}\s*,\s*undefined\s*,\s*messageContext\s*,\s*false\s*,\s*arrival\s*\)/);
});

test('the request ledger keeps the prompt WITH its message context, at every entry point that carries one', () => {
  // A stored prompt is what is posted again when the session never took the first post in; kept raw, a forwarded message
  // would come back as the operator's own words.
  const opener = getFunctionBody('openTopicRequest');
  assert.match(opener, /const\s+promptBody\s*=\s*getPromptWithThreadMessageContext\(\s*key\s*,\s*text\s*,\s*messageContext\s*\)/);
  assert.match(opener, /buildTopicRequestPrompt\(\{[^}]*\bpromptBody\b[^}]*\}\)/);
  assert.match(getFunctionBody('deliverPromptDuringStartup'), /deliverPromptByState\(\s*key\s*,\s*text\s*,\s*intake\s*,\s*undefined\s*,\s*messageContext\s*,\s*false\s*,\s*arrival\s*\)/);
  const active = getFunctionBody('deliverActivePrompt');
  assert.equal(active.match(/deliverPersonPromptInRequest\(\s*key\s*,\s*text\s*,\s*intake\s*,\s*messageContext\s*,/g)?.length, 1, 'the question-cancel route');
  assert.match(getFunctionBody('deliverPromptByState'), /deliverPersonPromptInRequest\(\s*key\s*,\s*text\s*,\s*intake\s*,\s*messageContext\s*,/, 'and the plain route, which a late answer shares');
  assert.match(getFunctionBody('deliverPersonPromptInRequest'), /openTopicRequest\(\s*key\s*,\s*text\s*,\s*intake\s*,\s*messageContext\s*,/, 'which opens the request with the context');
  assert.match(active, /return\s+deliverPromptByState\(\s*key\s*,\s*text\s*,\s*intake\s*,\s*sentAtMs\s*,\s*messageContext\s*,\s*options\.isTapped\s*,\s*arrival\s*\)/, 'that deliverActivePrompt ends in');
  // A file, an album and `/schedule` open theirs in that one helper too, with the context they carry.
  assert.match(getFunctionBody('handleSingleFile'), /deliverPromptByState\([^;]*,\s*messageContext\s*,\s*false\s*,\s*arrival\s*\)/);
  const flush = getSourceSlice('const albumCollector = ', 'function buildAlbumGroupKey(');
  assert.match(flush, /deliverPromptByState\([^;]*,\s*messageContext\s*,\s*false\s*,\s*arrival\s*\)/);
});

test('a FORWARDED text is content: the text handler never takes it for a command, a pick or a selector answer', () => {
  const handler = getSourceSlice("bot.on(message('text'), async (ctx) => {", "//  Voice message handler");
  assert.match(handler, /const\s+isForwarded\s*=\s*checkIsTelegramForward\(\s*ctx\.message\s*\)/);
  assert.match(handler, /const\s+isSlashText\s*=\s*!isForwarded\s*&&\s*text\.startsWith\('\/'\)/);
  assert.equal(handler.match(/text\.startsWith\('\/'\)/g)?.length, 1, 'the one definition of «a slash command»; every other route asks isSlashText');
  assert.match(handler, /!isForwarded\s*&&\s*\/\^\\d\+\$\/\.test\(text\)\s*&&\s*awaitingModelSelection/, 'the numeric model pick');
  assert.match(handler, /!isForwarded\s*&&\s*awaitingSessionSelection\.has/, 'the session pick');
  assert.match(handler, /isQuestionPending:\s*!isForwarded\s*&&/, 'the TUI selector answer');
});

test('a FORWARDED message answers no pending question and wipes no context, whatever its words are', () => {
  const active = getFunctionBody('deliverActivePrompt');
  assert.match(active, /const\s+isForwarded\s*=\s*messageContext\?\.isForwarded\s*===\s*true/);
  assert.match(active, /intake\s*!==\s*null\s*&&\s*!isForwarded\s*&&\s*await\s+answerReAskedQuestionByNumber\(key, text, messageContext, arrival\)/);
  assert.match(active, /route\.kind\s*===\s*'answer'\s*&&\s*!isForwarded/);
  assert.match(active, /text\s*===\s*forwardedClearCommand\s*&&\s*!checkIsForeignWords\(messageContext\)/, 'foreign words include the forwarded ones');
  assert.match(getFunctionBody('deliverPromptDuringStartup'), /messageContext\?\.isForwarded\s*!==\s*true\s*&&\s*await\s+answerReAskedQuestionByNumber\(key, text, messageContext, arrival\)/);
});

test('the decoration of a forwarded prompt and the request it opens ask «is it a slash command» with the context, not the bare text', () => {
  const live = getFunctionBody('forwardPromptToLiveAgent');
  assert.match(live, /const\s+isSlashCommand\s*=\s*checkIsSlashCommandPrompt\(\s*text\s*,\s*options\.messageContext\s*\)/);
  assert.doesNotMatch(live, /checkShouldSkipPreambleForText\(/, 'no bare-text slash test is left in the live forward');
  assert.match(getFunctionBody('openTopicRequest'), /checkShouldOpenTopicRequest\(\s*view\s*,\s*checkIsSlashCommandPrompt\(\s*text\s*,\s*messageContext\s*\)\s*\)/);
});

test('a forwarded /pair re-points the bot to no group, and goes on to the text handler instead of being swallowed', () => {
  const pairHandler = getSourceSlice('bot.command(/^pair$/i, async (ctx, next) => {', 'const routeChat');
  assert.match(pairHandler, /if\s*\(checkIsTelegramForward\(ctx\.message\)\)\s*return\s+next\(\);/);
  assert.ok(pairHandler.indexOf('checkIsTelegramForward') < pairHandler.indexOf('const userId'), 'asked before anything else');
});

test('a topic member\'s words wipe no context: the /clear purge asks the one foreign-words predicate', () => {
  assert.match(getFunctionBody('deliverActivePrompt'), /text\s*===\s*forwardedClearCommand\s*&&\s*!checkIsForeignWords\(messageContext\)/);
});

/** The late-answer route of the voice job: its `isForwarded` test is the one allowed outside the two answer routes of the prompt helpers. */
const lateAnswerRouteCall = /answerSetAsideQuestionByReply\(reply\.from, key, \{[^}]*\}, reply\.role, arrival\)/g;

test('the one thing a topic member\'s words may do in the shared prompt helpers is answer the agent\'s question with a bare number — those routes, and only those, ask `isForwarded` alone', () => {
  const active = getFunctionBody('deliverActivePrompt');
  const forwardOnlyGuards = active.match(/!isForwarded/g) ?? [];
  assert.equal(forwardOnlyGuards.length, 2, 'the re-asked number and the pending-question digit — nothing else in deliverActivePrompt');
  assert.match(active, /answerReAskedQuestionByNumber\(key,\s*text,\s*messageContext,\s*arrival\)/);
  assert.match(active, /route\.kind\s*===\s*'answer'\s*&&\s*!isForwarded/);
  assert.match(active, /members may answer questions, the one thing foreign words may do here/, 'the carve-out says why');
  const buffer = getFunctionBody('deliverPromptDuringStartup');
  assert.match(buffer, /messageContext\?\.isForwarded\s*!==\s*true\s*&&\s*await\s+answerReAskedQuestionByNumber\(key,\s*text,\s*messageContext,\s*arrival\)/);
  assert.match(buffer, /the one thing foreign words may do here/, 'the carve-out says why');
  // Every other control guard of the three prompt helpers asks the one predicate (or the slash test built on it): no forward-only
  // test of a control action is left outside the two answer routes.
  for (const name of ['processVoiceJob', 'forwardPromptToLiveAgent', 'openTopicRequest']) {
    assert.doesNotMatch(getFunctionBody(name).replace(lateAnswerRouteCall, ''), /isForwarded\s*(!==|===)\s*(true|false)/, `${name} asks checkIsForeignWords, not isForwarded`);
  }
  // The one carve-out outside deliverActivePrompt: a voice REPLY to a set-aside question is its late answer, and a forwarded voice note never is.
  const voiceAnswerRoutes = getFunctionBody('processVoiceJob').match(lateAnswerRouteCall) ?? [];
  assert.equal(voiceAnswerRoutes.length, 1, 'the voice job asks `isForwarded` alone in its late-answer route only');
  assert.match(voiceAnswerRoutes[0], /isForwarded:\s*messageContext\?\.isForwarded\s*===\s*true\s*\},\s*reply\.role, arrival\)/);
});
