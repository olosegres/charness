/**
 * @description The messages of a person on their way to the agent (`utils/arrivingInputs.ts`), and that `bot.ts` keeps its list by it. The
 * whole path — the stop, the line under the message, the agent that never gets it — is in `messageContextE2e.test.ts`; that an update
 * waits, in `selfUpdateCheckoutE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createArrivingInputs, type ArrivingInput, type ArrivingInputTicket, type ArrivingInputs, type LostInput } from '../utils/arrivingInputs';
import { botSource, getFunctionBody, getSourceSlice } from './botSource';

const file: ArrivingInput<string> = { key: 'topic A', kind: 'file', messageId: 11 };
const voice: ArrivingInput<string> = { key: 'topic B', kind: 'voice', messageId: 12 };
const waitLimitMs = 1000;

/** What a stop names of a message no request was opened for. */
function getAsLost(input: ArrivingInput<string>): LostInput<string> {
  return { ...input, requestId: null };
}

/** A message whose handling goes on until `finish` (or `fail`). */
function startHandling(inputs: ArrivingInputs<string>, input: ArrivingInput<string>): { ticket: ArrivingInputTicket; finish: () => Promise<void>; fail: () => Promise<void> } {
  const tickets: ArrivingInputTicket[] = [];
  let resolve = (): void => {};
  let reject = (_error: Error): void => {};
  const handled = inputs.track(input, (ticket) => {
    tickets.push(ticket);
    return new Promise<void>((resolveHandling, rejectHandling) => {
      resolve = resolveHandling;
      reject = rejectHandling;
    });
  });
  assert.equal(tickets.length, 1, 'its handling begins at once');
  return {
    ticket: tickets[0],
    finish: async () => { resolve(); await handled; },
    fail: async () => { reject(new Error('the handler broke')); await assert.rejects(handled, /the handler broke/); },
  };
}

describe('createArrivingInputs', () => {
  it('a message is on its way until its handling is over, however it ends', async () => {
    const inputs = createArrivingInputs<string>({ waitLimitMs });
    assert.equal(inputs.checkIsAnyExpected(), false);
    const first = startHandling(inputs, file);
    const second = startHandling(inputs, voice);
    await first.finish();
    assert.equal(inputs.checkIsAnyExpected(), true);
    await second.fail();
    assert.equal(inputs.checkIsAnyExpected(), false);
    assert.deepEqual(inputs.close(), []);
  });

  it('a stop names what is still on its way, in the order it came, once', async () => {
    const inputs = createArrivingInputs<string>({ waitLimitMs });
    const voiceHandling = startHandling(inputs, voice);
    const settled = startHandling(inputs, { key: 'topic A', kind: 'voice', messageId: 13 });
    const fileHandling = startHandling(inputs, file);
    await settled.finish();
    assert.equal(voiceHandling.ticket.checkIsLost(), false, 'nothing is lost while the bot runs');

    assert.deepEqual(inputs.close(), [voice, file].map(getAsLost));
    assert.deepEqual([voiceHandling, settled, fileHandling].map(({ ticket }) => ticket.checkIsLost()), [true, false, true]);
    assert.deepEqual(inputs.close(), [], 'nobody is told twice');
    assert.equal(inputs.checkIsAnyExpected(), false);
  });

  it('two messages alike are two inputs', async () => {
    const inputs = createArrivingInputs<string>({ waitLimitMs });
    await startHandling(inputs, { ...file }).finish();
    startHandling(inputs, { ...file });
    assert.deepEqual(inputs.close(), [getAsLost(file)]);
  });

  it('what comes after the stop is not handed over either', () => {
    const inputs = createArrivingInputs<string>({ waitLimitMs });
    inputs.close();
    const { ticket } = startHandling(inputs, file);
    assert.equal(ticket.checkIsLost(), true);
    assert.equal(ticket.claimHandOver(), false);
    assert.deepEqual(inputs.close(), []);
  });

  it('it is either handed over or told as lost, whichever comes first: a stop says nothing of what was claimed, though its handling goes on', () => {
    const inputs = createArrivingInputs<string>({ waitLimitMs });
    const handedOver = startHandling(inputs, voice).ticket;
    const cutOff = startHandling(inputs, file).ticket;
    assert.equal(handedOver.claimHandOver(), true);
    assert.deepEqual(inputs.close(), [getAsLost(file)]);
    assert.equal(cutOff.claimHandOver(), false);
    cutOff.settle();
    assert.equal(cutOff.claimHandOver(), false, 'told as lost, it stays lost');
    assert.equal(handedOver.checkIsLost(), false);
  });

  it('one that waits for an agent that is starting is on its way beyond its handling, until it is claimed or settled', async () => {
    const inputs = createArrivingInputs<string>({ waitLimitMs });
    const claimed = startHandling(inputs, { ...file, messageId: 21 });
    const settled = startHandling(inputs, { ...file, messageId: 22 });
    const waiting = startHandling(inputs, { ...file, messageId: 23 });
    for (const { ticket, finish } of [claimed, settled, waiting]) {
      ticket.keepPastHandling();
      await finish();
    }
    assert.equal(claimed.ticket.claimHandOver(), true);
    settled.ticket.settle();
    assert.deepEqual(inputs.close().map(({ messageId }) => messageId), [23]);
    assert.equal(waiting.ticket.claimHandOver(), false);
  });

  it('a stop names the open request that keeps the words of a lost one', () => {
    const inputs = createArrivingInputs<string>({ waitLimitMs });
    startHandling(inputs, file).ticket.noteRequest('request-1');
    startHandling(inputs, voice);
    assert.deepEqual(inputs.close(), [{ ...file, requestId: 'request-1' }, getAsLost(voice)]);
  });

  it('an update does not wait for ever for one that hangs, and a stop still tells of it', () => {
    let nowMs = 5000;
    const inputs = createArrivingInputs<string>({ waitLimitMs, getNowMs: () => nowMs });
    startHandling(inputs, file);
    nowMs += waitLimitMs - 1;
    assert.equal(inputs.checkIsAnyExpected(), true);
    nowMs += 1;
    assert.equal(inputs.checkIsAnyExpected(), false);
    startHandling(inputs, voice);
    assert.equal(inputs.checkIsAnyExpected(), true, 'a newer one is waited for');
    assert.deepEqual(inputs.close(), [file, voice].map(getAsLost));
  });
});

describe('the bot\'s list of what is on its way', () => {
  it('an update waits for it as for an album', () => {
    assert.match(getFunctionBody('getUpdateIdleVerdict'), /isInputArriving: albumCollector\.size > 0 \|\| arrivingInputs\.checkIsAnyExpected\(\),/);
  });

  it('a prompt is asked at the top whether it is lost, and claimed only in the tick of its write, after everything that is waited for', () => {
    const write = getFunctionBody('forwardPromptToLiveAgent');
    const lostAt = write.indexOf("if (options.arrival?.checkIsLost() === true) return 'noSession';");
    assert.ok(lostAt !== -1 && lostAt < write.indexOf('settleEndedTurnsAndHandOver(key)'));
    assert.doesNotMatch(write.slice(0, lostAt), /await /);
    const claimAt = write.indexOf("if (options.arrival?.claimHandOver() === false) return 'noSession';");
    for (const wait of ['await adapter.interruptAndWaitIdle(key);', 'await adapter.detachRunningSubagents(key);']) {
      const waitAt = write.indexOf(wait);
      assert.ok(waitAt > lostAt && waitAt < claimAt, `a stop of the bot during «${wait}» still tells the person`);
    }
    const writtenAt = write.indexOf('written = adapter.sendInputAndWait');
    assert.ok(claimAt < writtenAt);
    assert.doesNotMatch(write.slice(claimAt, writtenAt).replace(/^\s*\/\/.*$/gm, ''), /await /);
  });

  it('what a prompt carries besides its own words is taken only once the prompt is claimed: one that is lost leaves it for the next', () => {
    const write = getFunctionBody('forwardPromptToLiveAgent');
    const claimAt = write.indexOf("if (options.arrival?.claimHandOver() === false) return 'noSession';");
    for (const step of [
      'limitHeldPrompts.releaseWithForward(key, ownBody)',
      'state.getLostWork(key)',
      'state.getSleepNote(key)',
      'lastForwardedPrompt.set(keyToString(key), body)',
      'getPromptWithThreadContext(key, body)',
      'withdrawAccountsInbox(key)',
      'discardTodoInbox(key)',
      'takeTodoPromptBoard(key)',
      'takeTodoPromptReminder(key)',
      'getLimitNotes().takeTurnStartNote(key',
      'markLostWorkNoteInFlight(key)',
    ]) assert.ok(claimAt !== -1 && write.indexOf(step) > claimAt, step);
  });

  it('every route hands the ticket on to the write', () => {
    assert.match(getFunctionBody('deliverPromptByState'), /deliverPersonPromptAtWrite\(key, text, \{[^\n]*\barrival \}\)/);
    const atWrite = getFunctionBody('deliverPersonPromptAtWrite');
    assert.match(atWrite, /forward: \(\) => forwardPromptToAgent\([^\n]*\barrival \}\),/);
    assert.match(getFunctionBody('deliverPromptDuringStartup'), /await deliverPromptByState\(key, text, intake, undefined, messageContext, false, arrival\);/);
    const active = getFunctionBody('deliverActivePrompt');
    assert.match(active, /return deliverPromptByState\(key, text, intake, sentAtMs, messageContext, options\.isTapped, arrival\);/);
    assert.match(active, /cancelPendingQuestionAndForward\(key, adapter, text, sentAtMs, messageContext, opening, intake !== null, arrival\)/);
    assert.match(getFunctionBody('cancelPendingQuestionAndForward'), /return deliverPersonPromptAtWrite\(key, text, \{[^\n]*\barrival \}\);/);
    assert.match(getFunctionBody('deliverLateAnswerPrompt'), /return deliverPromptByState\([^\n]*, arrival\);/);
  });

  it('one that waits for an agent that is starting is still on its way: a stop tells of it, its replay is not written, and a drop settles it', () => {
    const buffers = botSource.match(/arrival\?\.keepPastHandling\(\);\n[^]*?await deliverPromptOrBuffer\(key, bufferedText, createPersonBufferedSettle\(/g) ?? [];
    assert.equal(buffers.length, 2, 'at its own write, and after an adopt replay');
    const settle = getFunctionBody('createPersonBufferedSettle');
    assert.match(settle, /if \(arrival\?\.checkIsLost\(\) === true\) return;\n\s*arrival\?\.settle\(\);/, 'its sender was told already, or is told now');
    assert.match(botSource, /forwardPrompt: \(key, text, options\) => forwardPromptToAgent\([^\n]*arrival: options\.arrival, keptPrompt: options\.keptPrompt \}\),/);
  });

  it('the open request that keeps the words of a lost message is closed on disk before its sender is told: it would post them after the start', () => {
    const delivery = getFunctionBody('deliverPersonPromptInRequest');
    assert.match(delivery, /if \(arrival\?\.checkIsLost\(\) === true\) return 'noSession';/, 'one told already opens none');
    assert.match(delivery, /personPromptsInDelivery\.set\(requestId, keyToString\(key\)\);\n\s*arrival\?\.noteRequest\(requestId\);/, 'in the tick it appears');
    assert.equal((botSource.match(/deliverPersonPromptInRequest\(key, text, intake, messageContext, [^\n]*, arrival\);/g) ?? []).length, 2, 'both ways to it');
    assert.match(getFunctionBody('noteInputsLostByStop'), /lostInputTeller\.add\(\[[^]*for \(const \{ key, requestId \} of arriving\) \{\n\s*if \(requestId !== null\) await settleTopicRequestAfterDelivery\(key, \{ requestId \}, 'noSession'\);\n\s*\}\n\}/, 'the save behind it holds both');
  });

  it('a voice note is handed over at the moment its words are taken: as a prompt, a late answer or a reminder', () => {
    const voiceJob = getFunctionBody('processVoiceJob');
    const echo = voiceJob.indexOf("t('voice.transcribed'");
    const firstCheck = voiceJob.indexOf('if (arrival.checkIsLost()) return;');
    assert.ok(firstCheck !== -1 && firstCheck < echo, 'after the recognition, before its text is shown');
    assert.match(voiceJob, /if \(await answerSetAsideQuestionByReply\([^\n]*, reply\.role, arrival\)\) return;/);
    assert.match(voiceJob, /if \(!arrival\.claimHandOver\(\)\) return;\n\s*await finishReminderWizard\(key, transcript\);/);
    assert.match(voiceJob, /await deliverPromptDuringStartup\(key, transcript, \{ source: 'voice', requesterId \}, messageContext, arrival\);/);
    assert.match(voiceJob, /await deliverActivePrompt\(key, getThreadAdapter\(key\), transcript, [^]*?\barrival,\n\s*\}\);/);
  });

  it('a file or a voice note that is not taken is claimed ahead of every line that says so: a stop during the line does not ask for it again, one before it sends no second line (TGC-145)', () => {
    // The whole of it, with the notice of a failed wake: openCodeV2LimitHeldMessageE2e.test.ts › "no agent takes their album".
    const gate = getFunctionBody('checkFileIntakeGatePassed');
    assert.match(gate, /if \(arrival\.claimHandOver\(\)\) await sendHint\(t\('agent\.queued_prompt_dropped_by_command'\)\);/);
    assert.match(gate, /const wake = await resumeSleepingSessionForPrompt\(key, arrival, sendHint\);\n\s*if \(wake\.isAwake\) return true;\n\s*if \(!wake\.isFailureTold && arrival\.claimHandOver\(\)\) await sendNoAgentGuidance\(key, isFromTalker, sendHint\);/);
    const single = getFunctionBody('handleSingleFile');
    assert.match(single, /await checkFileIntakeGatePassed\(\s*key,\s*arrival,/);
    assert.match(single, /await downloadIncomingFile\(ctx, key, meta, async \(text\) => \{\n\s*if \(arrival\.claimHandOver\(\)\) await replyToThread\(key, text\);\n\s*\}\);/);
    const voiceJob = getFunctionBody('processVoiceJob');
    assert.equal(voiceJob.match(/if \(!arrival\.claimHandOver\(\)\) return;\n(?:\s*\/\/[^\n]*\n|\s*const localFileReason[^\n]*\n)*\s*await replyToThread\(key, (?:[^\n]*t\('voice\.failed'\)|'Error processing voice message')/g)?.length, 3, 'not downloaded, not recognised, an error');
    assert.equal(voiceJob.match(/t\('voice\.failed'\)|'Error processing voice message'/g)?.length, 4, 'and there is no other such line: the download has two wordings');
    assert.match(voiceJob, /const wake = await resumeSleepingSessionForPrompt\(key, arrival\);\n\s*if \(!wake\.isAwake\) \{\n\s*if \(!wake\.isFailureTold && arrival\.claimHandOver\(\)\) await sendNoAgentGuidance\(/);
  });

  it('a refused album is not on the list of a stop: neither the photo the line went out for, nor the ones in line behind it (TGC-145)', () => {
    const album = getFunctionBody('handleAlbumFile');
    assert.match(album, /claimHandOver: \(\) => \{\n\s*if \(albumCollector\.isClosed\) return false;\n\s*noteRefused\(\);\n\s*return true;\n\s*\},/, 'the stop has told of it already, or never does');
    const note = getFunctionBody('noteInputsLostByStop');
    assert.match(note, /albumCollector\.close\(\)\.filter\(\(groupKey\) => !albumIntakeGate\.checkIsRefused\(groupKey\)\)/);
    assert.match(getFunctionBody('getWaitingInputRecord'), /if \(mediaGroupId !== undefined && albumIntakeGate\.checkIsRefused\(buildAlbumGroupKey\(key, mediaGroupId\)\)\) return null;/);
  });

  it('a wake is handed the ticket of the message it is for, and its request, by every caller that has them', () => {
    assert.match(getFunctionBody('deliverPersonPromptAtWrite'), /wake: \(\) => wakeSleepingSessionForPrompt\(key, undefined, 'person', !isTapped, \{ arrival, requestId \}\),/);
    assert.match(getFunctionBody('forwardPromptToAgent'), /wake: \(\) => wakeSleepingSessionForPrompt\([^\n]*, \{ arrival: options\.arrival, requestId: options\.requestId \}\),/);
    assert.match(getFunctionBody('deliverOperatorText'), /const wake = await resumeSleepingSessionForPrompt\(key, arrival\);\n\s*if \(wake\.isAwake\) \{/);
    assert.match(getFunctionBody('deliverTalkerText'), /const wake = await resumeSleepingSessionForPrompt\(key, arrival\);\n\s*if \(wake\.isAwake\) \{/);
    assert.match(getFunctionBody('wakeSleepingSessionForPrompt'), /claimUntaken: \(\) => claimUntakenMessage\(key, message\),/);
  });

  it('the request of a message no agent takes is closed ahead of the line that says so: a stop during the line would leave it open, and its words would be posted after the start', () => {
    assert.match(getFunctionBody('claimUntakenMessage'), /if \(arrival\?\.claimHandOver\(\) === false\) return false;\n\s*await settleTopicRequestAfterDelivery\(key, \{ requestId \}, 'noSession'\);\n\s*return true;/);
    for (const [name, requestId] of [['deliverPersonPromptAtWrite', 'requestId'], ['forwardPromptToAgent', 'requestId: options.requestId ?? null']]) {
      const body = getFunctionBody(name);
      const closedAt = body.indexOf(`await settleTopicRequestAfterDelivery(key, { ${requestId} }, 'noSession');`);
      assert.ok(closedAt !== -1 && closedAt < body.indexOf("await replyToThread(key, t('agent.no_session'));"), name);
    }
    assert.match(getFunctionBody('forwardPromptToAgent'), /if \(isPersonInput\) await settleTopicRequestAfterDelivery\(/, 'what the bot made for a request leaves it open: its person was told nothing');
  });

  it('what is told as lost answers no question of the agent and cancels none', () => {
    const active = getFunctionBody('deliverActivePrompt');
    const lostAt = active.indexOf("if (arrival?.checkIsLost() === true) return 'noSession';");
    assert.ok(lostAt !== -1 && lostAt < active.indexOf('answerReAskedQuestionByNumber('));
    assert.match(active, /if \(arrival\?\.claimHandOver\(\) === false\) return 'noSession';\n\s*await applyQuestionAnswer\(/);
    assert.match(active, /await answerReAskedQuestionByNumber\(key, text, messageContext, arrival\)/);
    assert.match(getFunctionBody('deliverPromptDuringStartup'), /await answerReAskedQuestionByNumber\(key, text, messageContext, arrival\)/);
    assert.match(active, /claimHandOver: \(\) => arrival\?\.claimHandOver\(\) !== false,/, 'the field of a tool server\'s request');
  });

  it('a message is on its way before anything slow starts', () => {
    const voiceHandler = getSourceSlice("bot.on(message('voice')", 'interface VoiceReply');
    assert.match(voiceHandler, /trackArriving\(ctx, \{ key, kind: 'voice', messageId: ctx\.message\.message_id \}, \(arrival\) => getVoiceTranscriptionQueue\(key\)/);
    assert.match(getFunctionBody('handleIncomingFile'), /await trackArriving\(ctx, \{ key, kind: 'file', messageId: ctx\.message\.message_id \}, \(arrival\) => handleSingleFile\(ctx, key, meta, isFromTalker, arrival\)\);/);
    assert.match(getFunctionBody('handleSingleFile'), /await deliverPromptByState\([^\n]*, messageContext, false, arrival\);/);
  });
});
