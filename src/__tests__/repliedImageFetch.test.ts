/**
 * @description The fetch of the image a reply points at (`connectors/telegram/repliedImageFetch.ts`): at most one fetch per replied
 * file at a time, a failure remembered for a while — so an album sent as a reply to a photo whose download stalls waits for ONE
 * fetch, not one per item (which held the topic's queue and split the album into prompts of their own) — and nothing fetched for a
 * message that replies to no image or to one the conversation already keeps.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Message } from 'telegraf/typings/core/types/typegram';
import { createRepliedImageFetcher, repliedImageFailureMemoMs, type RepliedImageFetchPorts } from '../connectors/telegram/repliedImageFetch';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { TelegramFileMeta } from '../connectors/telegram/fileIntake';

const topicRootId = 50;
const key = makeTelegramKey(-1001111111111, topicRootId);
const otherKey = makeTelegramKey(-1001111111111, 60);

/** A photo the bot sent, as Telegram embeds it in a reply. */
const repliedPhoto = {
  message_id: 102,
  date: 0,
  chat: { id: -1001111111111, type: 'supergroup', title: 'g' },
  message_thread_id: topicRootId,
  media_group_id: 'album-1',
  photo: [{ file_id: 'p102', file_unique_id: 'pu102', width: 10, height: 10 }],
};

/** Item `messageId` of an album the operator sends as a reply to `replyTo` (every item carries the same reply). */
function makeReply(messageId: number, replyTo: object = repliedPhoto): Message {
  return {
    message_id: messageId,
    date: 0,
    chat: { id: -1001111111111, type: 'supergroup', title: 'g' },
    message_thread_id: topicRootId,
    is_topic_message: true,
    reply_to_message: replyTo,
    photo: [{ file_id: `own${messageId}`, file_unique_id: `ownu${messageId}`, width: 10, height: 10 }],
  } as unknown as Message;
}

interface FetcherProbe {
  saves: string[];
  failures: string[];
  savedCopies: Set<string>;
  clock: { now: number };
}

/** A fetcher over recording ports; `save` decides how each fetch ends. */
function makeFetcher(save: (meta: TelegramFileMeta) => Promise<boolean>): { fetcher: ReturnType<typeof createRepliedImageFetcher>; probe: FetcherProbe } {
  const probe: FetcherProbe = { saves: [], failures: [], savedCopies: new Set(), clock: { now: 1_000_000 } };
  const ports: RepliedImageFetchPorts = {
    findSavedFile: (_key, meta) => (probe.savedCopies.has(meta.fileUniqueId) ? `/files/${meta.fileUniqueId}.jpg` : undefined),
    saveFile: async (_key, meta) => {
      probe.saves.push(meta.fileUniqueId);
      const isSaved = await save(meta);
      if (isSaved) probe.savedCopies.add(meta.fileUniqueId);
      return isSaved;
    },
    reportFailure: (_key, meta, reason) => probe.failures.push(`${meta.fileUniqueId}: ${reason}`),
    now: () => probe.clock.now,
  };
  return { fetcher: createRepliedImageFetcher(ports), probe };
}

test('an album sent as a reply to a photo whose fetch fails: ONE fetch for all its items, each told at once that it failed', async () => {
  const { fetcher, probe } = makeFetcher(async () => false);
  const outcomes = [];
  for (const itemId of [201, 202, 203]) outcomes.push(await fetcher.fetchFor(key, makeReply(itemId)));
  assert.deepEqual(outcomes, ['fetchFailed', 'fetchFailed', 'fetchFailed']);
  assert.deepEqual(probe.saves, ['pu102'], 'the stalled download is waited for once, not once per item');
  assert.deepEqual(probe.failures, ['pu102: not saved']);
});

test('replies arriving while the fetch is on its way share it — a voice note\'s job and the next typed reply alike', async () => {
  // Every fetch started is finished, so a fetcher that started two fails on the count instead of hanging.
  const finishers: Array<(isSaved: boolean) => void> = [];
  const { fetcher, probe } = makeFetcher(() => new Promise<boolean>((resolve) => { finishers.push(resolve); }));
  const first = fetcher.fetchFor(key, makeReply(201));
  const second = fetcher.fetchFor(key, makeReply(202));
  await new Promise((resolve) => setImmediate(resolve));
  for (const finish of finishers) finish(true);
  assert.deepEqual(await Promise.all([first, second]), ['saved', 'saved']);
  assert.deepEqual(probe.saves, ['pu102']);
  assert.equal(await fetcher.fetchFor(key, makeReply(203)), 'none', 'once saved, the copy is found by its name and nothing is fetched');
  assert.deepEqual(probe.saves, ['pu102']);
});

test('a failure is remembered for the memo window only: a reply after it tries again', async () => {
  let isSaved = false;
  const { fetcher, probe } = makeFetcher(async () => isSaved);
  assert.equal(await fetcher.fetchFor(key, makeReply(201)), 'fetchFailed');
  probe.clock.now += repliedImageFailureMemoMs - 1;
  assert.equal(await fetcher.fetchFor(key, makeReply(202)), 'fetchFailed');
  assert.equal(probe.saves.length, 1);
  probe.clock.now += 1;
  isSaved = true;
  assert.equal(await fetcher.fetchFor(key, makeReply(203)), 'saved');
  assert.deepEqual(probe.saves, ['pu102', 'pu102']);
});

test('a fetch that throws counts as a failure, is reported with why, and never rejects', async () => {
  const { fetcher, probe } = makeFetcher(async () => {
    throw new Error('ETIMEDOUT');
  });
  assert.equal(await fetcher.fetchFor(key, makeReply(201)), 'fetchFailed');
  assert.deepEqual(probe.failures, ['pu102: ETIMEDOUT']);
});

test('a failure in one conversation does not stop the fetch of the same photo in another', async () => {
  const { fetcher, probe } = makeFetcher(async () => false);
  await fetcher.fetchFor(key, makeReply(201));
  await fetcher.fetchFor(otherKey, makeReply(201));
  assert.deepEqual(probe.saves, ['pu102', 'pu102']);
});

test('nothing is fetched for a reply to no image, to a video, or to an image the conversation already keeps', async () => {
  const { fetcher, probe } = makeFetcher(async () => true);
  const text = { message_id: 90, date: 0, chat: repliedPhoto.chat, message_thread_id: topicRootId, text: 'hi' };
  const video = { ...text, message_id: 91, text: undefined, video: { file_id: 'v', file_unique_id: 'vu', width: 1, height: 1, duration: 1 } };
  const topicRoot = { message_id: topicRootId, date: 0, chat: repliedPhoto.chat, forum_topic_created: { name: 't', icon_color: 1 } };
  assert.equal(await fetcher.fetchFor(key, makeReply(201, text)), 'none');
  assert.equal(await fetcher.fetchFor(key, makeReply(202, video)), 'none');
  assert.equal(await fetcher.fetchFor(key, makeReply(203, topicRoot)), 'none');
  probe.savedCopies.add('pu102');
  assert.equal(await fetcher.fetchFor(key, makeReply(204)), 'none');
  assert.deepEqual(probe.saves, []);
});

test('an image sent as a document is fetched like a photo', async () => {
  const { fetcher, probe } = makeFetcher(async () => true);
  const document = { message_id: 95, date: 0, chat: repliedPhoto.chat, message_thread_id: topicRootId, document: { file_id: 'd', file_unique_id: 'du', file_name: 'screen.png', mime_type: 'image/png' } };
  assert.equal(await fetcher.fetchFor(key, makeReply(201, document)), 'saved');
  assert.deepEqual(probe.saves, ['du']);
});
