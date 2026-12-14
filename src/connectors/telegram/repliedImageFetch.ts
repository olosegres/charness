/**
 * @description The fetch of the image a REPLY points at — a photo, or an image sent as a file — when the conversation keeps no copy
 * of it (one the bot sent itself, one it never took in, one the retention sweep removed): the reply quote then hands the agent that
 * very image by its saved path, the way a photo sent to the bot reaches it.
 *
 * The fetch is optional and the message waits for it, so it is done at most once per replied file at a time:
 *   - callers asking for a file already on its way share that one fetch (every item of an album sent as a reply carries the same
 *     reply, and a voice note's job may fetch while the next typed reply to the same photo arrives);
 *   - a failed fetch is remembered for {@link repliedImageFailureMemoMs}, so the album's other items, and replies right after, go
 *     on at once with «could not be downloaded» instead of each waiting for a stalled download again — which would also split an
 *     album into prompts of its own, its items arriving further apart than the album's debounce.
 * After the window a new reply tries again. A fetch that succeeded needs no memo: the saved copy is found by its name.
 */

import type { Message } from 'telegraf/typings/core/types/typegram';
import { keyToString, type SessionKey } from '../../sessionKey';
import { checkIsImageFile, type TelegramFileMeta } from './fileIntake';
import { getRepliedFileMeta } from './inbound';

/** How long a failed fetch of a replied-to image is remembered before a new reply may try it again. */
export const repliedImageFailureMemoMs = 60_000;

/**
 * @description What became of the replied-to image: `saved` (fetched now), `fetchFailed` (the fetch failed now or within the
 * memo window), `none` (no image to fetch: the message replies to no image, or the conversation already keeps its copy).
 */
export type RepliedImageFetchOutcome = 'saved' | 'fetchFailed' | 'none';

export interface RepliedImageFetchPorts {
  /** The conversation's saved copy of the file, or `undefined` when it keeps none. */
  findSavedFile: (key: SessionKey, meta: TelegramFileMeta) => string | undefined;
  /** Fetch the file into the conversation's files folder; `true` when it is saved. May reject — counted as a failure. */
  saveFile: (key: SessionKey, meta: TelegramFileMeta) => Promise<boolean>;
  /** Told of every failure (what failed and why); the message goes on regardless. */
  reportFailure: (key: SessionKey, meta: TelegramFileMeta, reason: string) => void;
  /** The clock of the failure memo; `Date.now` by default. */
  now?: () => number;
}

export interface RepliedImageFetcher {
  /** Fetch the image `message` replies to when the conversation keeps no copy of it. Never rejects. */
  fetchFor: (key: SessionKey, message: Message) => Promise<RepliedImageFetchOutcome>;
}

/** @description The one fetcher of replied-to images of a bot (see the module's description). */
export function createRepliedImageFetcher(ports: RepliedImageFetchPorts): RepliedImageFetcher {
  const now = ports.now ?? Date.now;
  const fetchesInFlight = new Map<string, Promise<RepliedImageFetchOutcome>>();
  const failedAt = new Map<string, number>();

  const forgetExpiredFailures = (at: number): void => {
    for (const [memoKey, failedAtMs] of failedAt) {
      if (at - failedAtMs >= repliedImageFailureMemoMs) failedAt.delete(memoKey);
    }
  };

  const runFetch = async (key: SessionKey, meta: TelegramFileMeta, memoKey: string): Promise<RepliedImageFetchOutcome> => {
    let reason: string;
    try {
      if (await ports.saveFile(key, meta)) return 'saved';
      reason = 'not saved';
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
    }
    failedAt.set(memoKey, now());
    ports.reportFailure(key, meta, reason);
    return 'fetchFailed';
  };

  return {
    fetchFor: async (key, message) => {
      const meta = getRepliedFileMeta(message);
      if (!meta || !checkIsImageFile(meta) || ports.findSavedFile(key, meta) !== undefined) return 'none';
      const memoKey = `${keyToString(key)}|${meta.fileUniqueId}`;
      const inFlight = fetchesInFlight.get(memoKey);
      if (inFlight) return inFlight;
      forgetExpiredFailures(now());
      if (failedAt.has(memoKey)) return 'fetchFailed';
      const fetch = runFetch(key, meta, memoKey).finally(() => fetchesInFlight.delete(memoKey));
      fetchesInFlight.set(memoKey, fetch);
      return fetch;
    },
  };
}
