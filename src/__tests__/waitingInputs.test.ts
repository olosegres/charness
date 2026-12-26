/**
 * @description Which of the updates a stop of the bot finds waiting in line are messages to tell their sender about
 * (`connectors/telegram/waitingInputs.ts`), and that `bot.ts` tells them. The whole path, the lines in the topic included:
 * `messageContextE2e.test.ts`, «a slow document and what was sent behind it».
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Chat, Update, User } from 'telegraf/typings/core/types/typegram';
import { getWaitingInputs } from '../connectors/telegram/waitingInputs';
import { botSource, getFunctionBody } from './botSource';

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

describe('the stop of the bot', () => {
  const tellLost = getFunctionBody('tellInputsLostByStop');

  it('ends the line, the albums and what is on its way in one step: none of them hands anything over any more, none is told twice', () => {
    const closes = ['updateDispatcher.close()', 'albumCollector.close()', 'arrivingInputs.close()'].map((call) => tellLost.indexOf(call));
    assert.ok(closes.every((at) => at !== -1));
    assert.doesNotMatch(tellLost.slice(0, Math.max(...closes)), /\bawait\b/);
  });

  it('tells of a waiting message only its sender in a topic they may talk in: the gate every message goes through answers', () => {
    const topic = getFunctionBody('getWaitingInputTopic');
    assert.match(topic, /if \([^\n]*!topicIsolationGate\.checkIsUpdateActive\(update\)\) return null;/);
    assert.match(topic, /await authoriseTopicSpeaker\(new Context\(update, bot\.telegram, botInfo\)\)/);
    assert.match(tellLost, /await getWaitingInputTopic\(update\)/);
  });
});

describe('a text on its way to the agent', () => {
  it('is on the list of what is on its way from the moment its handler takes it for one, whoever sent it', () => {
    for (const route of ['deliverOperatorText', 'deliverTalkerText', 'answerSetAsideQuestionByReply']) {
      assert.match(botSource, new RegExp(`arrivingInputs\\.track\\(\\{ key, kind: 'text', messageId: ctx\\.message\\.message_id \\}, \\(arrival\\) =>\\s*${route}\\(`), route);
    }
  });

  it('answers a step of the bot only while it is not told as lost: a folder name, a pick, a shell command', () => {
    const route = getFunctionBody('deliverOperatorText');
    const steps = ['createAndBindFolder(', 'applyNumberedModelPick(', "t('session.invalid'", "t('session.cancelled'", 'resumeSessionByIndex(', 'adapter.sendInput(', "t('thread.no_binding'"];
    for (const step of steps) {
      for (let at = route.indexOf(step); at !== -1; at = route.indexOf(step, at + 1)) {
        const claimAt = route.lastIndexOf('arrival.claimHandOver()) return;', at);
        assert.ok(claimAt !== -1, step);
        assert.doesNotMatch(route.slice(claimAt, at), /\n  \}\n/, `${step}: the claim is its own route's`);
      }
      assert.ok(route.includes(step), step);
    }
  });
});
