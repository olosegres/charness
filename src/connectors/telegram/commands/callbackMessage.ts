/**
 * The message a callback button sits on.
 */
import { Markup, type Context } from 'telegraf';
import type { SessionKey } from '../../../sessionKey';

/**
 * @description Id of the message a callback button sits on, or `null` when
 * Telegram did not attach one (a very old message). Callbacks that resolve an
 * INDEX against a per-message snapshot need it to reject a stale keyboard
 * rather than resolve against another message's list.
 */
export function getCallbackMessageId(ctx: Context): number | null {
  return ctx.callbackQuery?.message?.message_id ?? null;
}

/**
 * @description The text of the message a callback button sits on, as Telegram shows it (formatting marks resolved away), or
 * `null` when the message carries none (a photo, a very old message). What a handler needs to rewrite a message it holds no record of.
 */
export function getCallbackMessageText(ctx: Context): string | null {
  const message = ctx.callbackQuery?.message;
  return message !== undefined && 'text' in message ? message.text : null;
}

/**
 * @description The map key of a per-MESSAGE snapshot (the list a keyboard's indexes resolve against, the rung a
 * question waits to add). A Telegram message id is unique only within ONE chat, so the chat (`key.space`) is part of
 * the key: with several groups, or the DM and group transports side by side, two chats' messages never meet.
 */
export function buildMessageSnapshotKey(key: SessionKey, messageId: number): string {
  return `${key.platform}:${key.space}:${messageId}`;
}

/**
 * @description A counter of DRAWINGS: each drawing of a screen's message takes the next number, stores it with what its keyboard
 * indexes and bakes it into its buttons, so a tap queued from an older drawing of the same message is refused instead of resolving
 * against a newer list (the `charness/CLAUDE.md` § Inline keyboards rule). In memory: after a restart every old button is stale.
 */
export function createDrawingRevisions(): { allocate: () => number } {
  let last = 0;
  return { allocate: () => { last += 1; return last; } };
}

/**
 * A button as the pure screen plans draw it: its caption (`label` in some plans, `text` in others) and its callback data (`data`, or
 * `callbackData` in the older plans).
 */
export type PlanButton = { label: string; data: string } | { text: string; data: string } | { label: string; callbackData: string };

/** @description The inline keyboard of a screen drawn as plain rows of buttons (the pure screen plans' shape). */
export function buildButtonKeyboard(rows: ReadonlyArray<ReadonlyArray<PlanButton>>) {
  return Markup.inlineKeyboard(rows.map((row) => row.map((button) => Markup.button.callback(
    'text' in button ? button.text : button.label,
    'data' in button ? button.data : button.callbackData,
  ))));
}

/**
 * @description Store a per-MESSAGE snapshot, keeping only the newest `limit`: the oldest is dropped, so a map keyed by
 * message never grows without bound and an older keyboard resolves to «out of date». Storing again refreshes the entry's age.
 */
export function rememberBoundedSnapshot<TSnapshot>(snapshots: Map<string, TSnapshot>, snapshotKey: string, snapshot: TSnapshot, limit: number): void {
  snapshots.delete(snapshotKey);
  snapshots.set(snapshotKey, snapshot);
  while (snapshots.size > limit) {
    const oldest = snapshots.keys().next().value;
    if (oldest === undefined) break;
    snapshots.delete(oldest);
  }
}
