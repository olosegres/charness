import type { Message, Update } from 'telegraf/typings/core/types/typegram';
import type { ArrivingInputKind } from '../../utils/arrivingInputs';
import { getMediaGroupId, getTelegramFileMeta } from './fileIntake';

/** A message a stop of the bot finds in its topic's line, or begun and not in its handler's hands yet. */
export interface WaitingInput {
  /** Says who sent it and where. */
  update: Update.MessageUpdate;
  kind: ArrivingInputKind;
  /** An album's: its first item. */
  messageId: number;
  mediaGroupId?: string;
}

function getInputKind(message: Message): ArrivingInputKind | null {
  if ('text' in message) return 'text';
  if ('voice' in message) return 'voice';
  if (getTelegramFileMeta(message) === null) return null;
  return getMediaGroupId(message) === undefined ? 'file' : 'album';
}

/**
 * @description The messages among the updates nobody had taken over when the bot stopped (`updateDispatcher.ts` `close`): Telegram does not
 * send them again, so their senders are told to. In the order they came, an album once. Left out is what nobody would send again: a tap,
 * whose button is still there, an edit, a sticker, a service message.
 */
export function getWaitingInputs(updates: Update[]): WaitingInput[] {
  const namedAlbums = new Set<string>();
  const inputs: WaitingInput[] = [];
  for (const update of updates) {
    if (!('message' in update)) continue;
    const { message } = update;
    const kind = getInputKind(message);
    if (kind === null) continue;
    const mediaGroupId = getMediaGroupId(message);
    if (mediaGroupId !== undefined) {
      const albumKey = `${message.chat.id}|${mediaGroupId}`;
      if (namedAlbums.has(albumKey)) continue;
      namedAlbums.add(albumKey);
    }
    inputs.push({ update, kind, messageId: message.message_id, mediaGroupId });
  }
  return inputs;
}
