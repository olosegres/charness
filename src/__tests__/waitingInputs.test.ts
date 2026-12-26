/**
 * @description Which of the updates a stop of the bot finds waiting in line are messages to tell their sender about
 * (`connectors/telegram/waitingInputs.ts`), and that `bot.ts` tells them. The whole path, the lines in the topic included:
 * `messageContextE2e.test.ts`, «a slow document and what was sent behind it»; the list of who is still to be told: `lostInputs.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Chat, Update, User } from 'telegraf/typings/core/types/typegram';
import { getWaitingInputs } from '../connectors/telegram/waitingInputs';
import { botSource, getFunctionBody, getSourceSlice } from './botSource';

const chat: Chat.SupergroupChat = { id: -1001111111111, type: 'supergroup', title: 'ExampleGroup' };
const operator: User = { id: 555, is_bot: false, first_name: 'Alice' };

interface ServiceFields {
  message_id: number;
  date: number;
  chat: Chat.SupergroupChat;
  from: User;
  message_thread_id: number;
}

function getServiceFields(messageId: number, chatId: number = chat.id): ServiceFields {
  return { message_id: messageId, date: 1_700_000_000, chat: { ...chat, id: chatId }, from: operator, message_thread_id: 7 };
}

function buildText(messageId: number, text: string): Update {
  return { update_id: messageId, message: { ...getServiceFields(messageId), text } };
}

function buildPhoto(messageId: number, mediaGroupId?: string, chatId?: number): Update {
  const photo = [{ file_id: `photo-${messageId}`, file_unique_id: `unique-${messageId}`, width: 9, height: 6 }];
  return { update_id: messageId, message: { ...getServiceFields(messageId, chatId), photo, ...(mediaGroupId === undefined ? {} : { media_group_id: mediaGroupId }) } };
}

/** What is named of each: its message and what it is told as. */
function getNamed(updates: Update[]): Array<{ messageId: number; kind: string }> {
  return getWaitingInputs(updates).map(({ messageId, kind }) => ({ messageId, kind }));
}

describe('getWaitingInputs', () => {
  it('a text, a command, a voice note and a file, each as what it is, in the order they came', () => {
    const voice: Update = { update_id: 3, message: { ...getServiceFields(3), voice: { file_id: 'voice', file_unique_id: 'unique-voice', duration: 2 } } };
    const updates = [buildText(1, 'go on'), buildText(2, '/compact'), voice, buildPhoto(4)];
    assert.deepEqual(getNamed(updates), [
      { messageId: 1, kind: 'text' },
      { messageId: 2, kind: 'text' },
      { messageId: 3, kind: 'voice' },
      { messageId: 4, kind: 'file' },
    ]);
    assert.deepEqual(getWaitingInputs(updates).map(({ update }) => update), updates, 'with the update that says who sent it and where');
  });

  it('an album is one input, named by its first item; another album, or the same id in another chat, is another', () => {
    const updates = [buildPhoto(1, 'album-a'), buildPhoto(2, 'album-a'), buildPhoto(3, 'album-b'), buildPhoto(4, 'album-a'), buildPhoto(5, 'album-a', -1002222222222)];
    assert.deepEqual(getNamed(updates), [{ messageId: 1, kind: 'album' }, { messageId: 3, kind: 'album' }, { messageId: 5, kind: 'album' }]);
    assert.deepEqual(getWaitingInputs(updates).map(({ mediaGroupId }) => mediaGroupId), ['album-a', 'album-b', 'album-a']);
  });

  it('nothing a person would send again: a sticker, a tap, an edit, a service message', () => {
    const sticker: Update = {
      update_id: 1,
      message: { ...getServiceFields(1), sticker: { file_id: 's', file_unique_id: 'u', type: 'regular', width: 1, height: 1, is_animated: false, is_video: false } },
    };
    const tap: Update = { update_id: 2, callback_query: { id: 'tap', from: operator, chat_instance: 'x', data: 'pick' } };
    const edit: Update = { update_id: 3, edited_message: { ...getServiceFields(3), edit_date: 1_700_000_100, text: 'edited' } };
    const closed: Update = { update_id: 4, message: { ...getServiceFields(4), forum_topic_closed: {} } };
    assert.deepEqual(getNamed([sticker, tap, edit, closed]), []);
  });
});

/** A top-level function alone, without the comment of the one behind it. */
function getOwnBody(name: string): string {
  const body = getFunctionBody(name);
  return body.slice(0, body.indexOf('\n}\n') + 2);
}

describe('the stop of the bot', () => {
  const noteLost = getOwnBody('noteInputsLostByStop');

  it('ends the line, the albums and what is on its way in one step: none of them hands anything over any more, none is told twice', () => {
    const closes = ['updateDispatcher.close()', 'albumCollector.close()', 'arrivingInputs.close()', 'lostInputTeller.add('].map((call) => noteLost.indexOf(call));
    assert.ok(closes.every((at) => at !== -1));
    assert.doesNotMatch(noteLost.slice(0, Math.max(...closes)), /\bawait\b/);
  });

  it('names an album that is still coming in by its first photo, so that its line is under the album', () => {
    assert.match(noteLost, /kind: 'album', messageId: state\.findMediaGroup\(key, mediaGroupId\)\?\.messageIds\[0\], mediaGroupId \}/);
    assert.match(getOwnBody('handleIncomingFile'), /await state\.recordMediaGroupItems\([^]*\n    await handleAlbumFile\(/, 'recorded before it goes onto the collector\'s list');
  });

  it('saves who is to be told before it tells, and tells within its time; the list is saved again whatever the time brought', () => {
    assert.match(botSource, /noteLostInput: \(\) => noteInputsLostByStop\(\),\n\s*tellLostInput: \(\) => tellInputsLostByStop\(\),/);
    const tellLost = getOwnBody('tellInputsLostByStop');
    assert.match(tellLost, /= lostInputTeller\.tellAll\(tally, \{ signal: timeUp\.signal \}\);[^]*await Promise\.race\(\[\s*telling,[^]*inputLostNoticeMaxMs[^]*\]\);[^]*timeUp\.abort\(\);[^]*await state\.flush\(\);\n\}$/);
  });

  it('saves that a line went out while its answer is awaited: a bot ended before the answer would have the next one send a third line', () => {
    const tellLost = getOwnBody('tellInputsLostByStop');
    const [counted, saved, awaited] = ['lostInputTeller.tellAll(', 'state.flush().catch(', 'await '].map((call) => tellLost.indexOf(call));
    assert.ok(counted !== -1 && saved !== -1 && awaited !== -1);
    assert.ok(counted < saved && saved < awaited, 'the count is there once the telling has begun; nothing holds the save up');
  });

  it('waits for the lines that started last, whoever is left to tell, and saves what became of them', () => {
    // What the wait is for, in a stop: shutdown.test.ts › "a line that starts late in the stop lands…".
    assert.match(botSource, /waitForLastSends: \(\) => waitForLastSendsOnShutdown\(\),/);
    assert.match(getOwnBody('waitForLastSendsOnShutdown'), /await waitAndSaveLastSends\(\{ drain: drainPendingSends, save: \(\) => state\.flush\(\) \}\);/);
  });

  it('tells of a waiting message only a sender the bot listens to in that topic: the rule of the gate every message goes through', () => {
    const record = getOwnBody('getWaitingInputRecord');
    assert.match(record, /!topicIsolationGate\.checkIsUpdateActive\(update\)\) return null;/);
    assert.match(record, /senderId \}/);
    assert.match(getOwnBody('checkIsSpeakerInTopic'), /await getRoleInTopic\(key, /);
    assert.match(getOwnBody('getGroupSpeakerRole'), /await getRoleInTopic\(key, /, 'the same role');
  });

  it('the next bot tells the rest, except of what Telegram hands over again', () => {
    assert.match(botSource, /startTellingLostInputs\(\{\s*teller: lostInputTeller,\s*checkIsReady: \(\) => firstUpdateBatch\.checkIsBacklogHandled\(0\),/);
    assert.match(botSource, /onArrival: \(update\) => strikeOffHandedOverAgain\(update\),/);
  });
});

describe('a message whose handling has begun', () => {
  const claim = 'updateDispatcher.claim(ctx.update)';

  it('goes from the line onto the list of what is on its way in one step, whatever it is', () => {
    assert.match(getOwnBody('trackArriving'), /^[^]*\{\n  if \(!updateDispatcher\.claim\(ctx\.update\)\) return;\n  await arrivingInputs\.track\(\{ isForShell: checkIsTerminalTopic\(input\.key\), \.\.\.input \}, handle\);\n\}$/);
    for (const [kind, handler] of [['text', 'handleSpeakerText(ctx, speaker, arrival)'], ['voice', 'getVoiceTranscriptionQueue(key)'], ['file', 'handleSingleFile(ctx, key, meta, isFromTalker, arrival)']]) {
      assert.ok(botSource.includes(`trackArriving(ctx, { key, kind: '${kind}', messageId: ctx.message.message_id }, (arrival) => ${handler}`), kind);
    }
    assert.equal(botSource.match(/arrivingInputs\.track\(/g)?.length, 2, 'the other one is an album that is complete');
    assert.match(getOwnBody('handleIncomingFile'), /if \(!updateDispatcher\.claim\(ctx\.update\)\) return;\n    await handleAlbumFile\(/);
    assert.match(getOwnBody('handleAlbumFile'), /\{\n  const groupKey = [^\n]*\n\n(?:  \/\/[^\n]*\n)*  let stopExpectingFile = albumCollector\.expectItem\(groupKey\);/, 'an album: onto the collector\'s list');
  });

  it('a command is the bot\'s from the moment it acts on it, and is not acted on once it is told as lost (its order: `routedCommandTrigger.test.ts`)', () => {
    assert.ok(botSource.includes(`claim: (ctx) => ${claim},`));
    const schedule = getSourceSlice("command('schedule', ", 'const reminderWizards = ');
    assert.match(schedule, /await trackArriving\(ctx, \{ key, kind: 'text', messageId: ctx\.message\.message_id, isForShell: false \}, async \(arrival\) => \{[^]*ensureAgentSessionForWordsNow\(key\)[^]*, false, arrival\);\n  \}\);/, 'one that wakes the agent for its words is on its way like a text');
    assert.match(botSource, /bot\.command\(\/\^pair\$\/i, async \(ctx, next\) => \{[^]{0,400}if \(checkIsTelegramForward\(ctx\.message\)\) return next\(\);\n  if \(!updateDispatcher\.claim\(ctx\.update\)\) return;/);
  });

  it('a refusal and a notice that end a voice note or a file are not sent beside the line that it is lost', () => {
    const voiceHandler = getSourceSlice("bot.on(message('voice')", 'interface VoiceReply');
    assert.match(voiceHandler, /refuseTalkerInTerminalTopic\(key, async \(text\) => \{\n\s*if \(updateDispatcher\.claim\(ctx\.update\)\)/);
    assert.match(voiceHandler, /engines\.length === 0\) \{\n\s*if \(!updateDispatcher\.claim\(ctx\.update\)\) return;/);
    assert.match(getSourceSlice('  incomingFileMessageFilter,', "bot.on('edited_message'"), /refuseTalkerInTerminalTopic\(key, async \(text\) => \{\n\s*if \(!updateDispatcher\.claim\(ctx\.update\)\) return;/);
  });
});

/** The calls of `route` that act on a text, each of which has to come behind the claim of its own route. */
function assertClaimedFirst(route: string, steps: string[]): void {
  for (const step of steps) {
    assert.ok(route.includes(step), step);
    for (let at = route.indexOf(step); at !== -1; at = route.indexOf(step, at + 1)) {
      const claimAt = route.lastIndexOf('arrival.claimHandOver()', at);
      assert.ok(claimAt !== -1, step);
      assert.doesNotMatch(route.slice(claimAt, at), /\n  \}\n/, `${step}: the claim is its own route's`);
    }
  }
}

describe('a text on its way to the agent', () => {
  it('has one ticket from the moment the bot knows its sender: the late answer, every step of the bot and the hand-over ask it', () => {
    const route = getOwnBody('handleSpeakerText');
    assert.match(route, /await answerSetAsideQuestionByReply\([^\n]*, arrival\);\n  if \(isLateAnswer \|\| arrival\.checkIsLost\(\)\) return;/);
    assert.ok(route.includes('await handleTalkerText(ctx, key, arrival);'));
    assert.match(route, /await deliverOperatorText\(ctx, key, text, arrival\);\n\}$/);
    assert.match(getOwnBody('handleTalkerText'), /await deliverTalkerText\(ctx, key, text, arrival\);\n\}$/);
  });

  it('answers a step of the bot only while it is not told as lost: a code, a key, a name, an address, a reminder', () => {
    assertClaimedFirst(getOwnBody('handleSpeakerText'), [
      'startClaudeAuthLogin(', 'showOpenCodeTopicSignIn(', 'submitClaudeAuthLoginCode(', 'submitOpenCodeOAuthReply(', 'submitProfileName(', 'submitTopicInput(',
      'submitSttInput(', 'deleteThreadMessage(', 'handleProviderConnectKey(', 'finishReminderWizard(',
    ]);
    assert.ok(getOwnBody('handleSpeakerText').includes('handleRunnersAddressText(key, text, ctx.from, arrival)'), 'claimed there: `runnersCommand.test.ts`');
    assertClaimedFirst(getOwnBody('handleTalkerText'), ["t('access.adminOnlyCommandRefusal')", 'deleteThreadMessage(']);
  });

  it('answers a step of the bot only while it is not told as lost: a folder name, a pick, a shell command', () => {
    assertClaimedFirst(getOwnBody('deliverOperatorText'), [
      'createAndBindFolder(', 'applyNumberedModelPick(', "t('session.invalid'", "t('session.cancelled'", 'resumeSessionByIndex(', 'adapter.sendInput(', "t('thread.no_binding'",
    ]);
  });
});
