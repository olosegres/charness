import { checkIsRecord } from './checkIsRecord';

interface TelegramErrorLike {
  response?: {
    error_code?: number;
    description?: string;
  };
  on?: {
    method?: string;
  };
}

export function checkIsStaleAnswerCallbackQueryError(err: unknown): boolean {
  if (!checkIsRecord(err)) return false;
  const e = err as TelegramErrorLike;
  const description = e.response?.description ?? '';
  return (
    e.response?.error_code === 400 &&
    e.on?.method === 'answerCallbackQuery' &&
    /query is too old|query ID is invalid/i.test(description)
  );
}

/**
 * @description Whether a Telegram error says the message is not there (any more): the answer to deleting or editing a
 * message that was already deleted, by the person or by someone else. Not the one for a message Telegram refuses to delete
 * (older than 48 hours, no right) — that message stays.
 */
export function checkIsMessageNotFoundError(err: unknown): boolean {
  if (!checkIsRecord(err)) return false;
  const e = err as TelegramErrorLike;
  return e.response?.error_code === 400 && /message to (delete|edit) not found/i.test(e.response.description ?? '');
}

/**
 * @description Whether a Telegram error is the REFUSAL to delete a message — no right to delete (`not enough rights`,
 * `CHAT_ADMIN_REQUIRED`) or a message Telegram will not delete (`message can't be deleted`: older than 48 hours, say). The
 * answer is final until the right changes; a timeout, a reset or a 429 is none of these and a later try may well work.
 */
export function checkIsMessageDeletionRefusedError(err: unknown): boolean {
  if (!checkIsRecord(err)) return false;
  const e = err as TelegramErrorLike;
  return /not enough rights|CHAT_ADMIN_REQUIRED|message can't be deleted/i.test(e.response?.description ?? '');
}

/** Node's socket and DNS error codes for a request that could not reach Telegram, or that it never answered. */
const networkErrorCodes: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** The codes of a request that never left this machine: the host was not found, or the connection was refused or could not be made. */
const unsentRequestErrorCodes: ReadonlySet<string> = new Set(['ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** How Node words a connection that was never made, whatever its code: «connect ETIMEDOUT 192.0.2.1:443» (a bare ETIMEDOUT may be a write or a read). */
const unsentRequestMessagePattern = /\bconnect E[A-Z]+/;

/** What node-fetch (Telegraf's HTTP client) and Node say for a connection that closed or a request that timed out. */
const networkErrorMessagePattern = /socket hang up|network timeout/i;

/**
 * @description Whether an error is the network's rather than a Bot API answer or a bug of ours: node-fetch's `FetchError`
 * (any of its types — a system error, a timeout), a Node socket / DNS error code, or the «socket hang up» / «network timeout»
 * wording. A `TypeError` from our own code, a thrown string and the like are NOT: nothing about the network can fix them.
 */
export function checkIsNetworkError(err: unknown): boolean {
  if (!checkIsRecord(err)) return false;
  if (err.name === 'FetchError') return true;
  if (typeof err.code === 'string' && networkErrorCodes.has(err.code)) return true;
  return err instanceof Error && networkErrorMessagePattern.test(err.message);
}

/**
 * @description Whether a network error may hide a request Telegram did receive: the connection broke, or timed out, once the request
 * could be on its way. `false` for an error that is not the network's, and for one that says the request was never sent.
 */
export function checkIsDeliveryAmbiguousError(err: unknown): boolean {
  if (!checkIsNetworkError(err)) return false;
  if (err instanceof Error && unsentRequestMessagePattern.test(err.message)) return false;
  const code = checkIsRecord(err) ? err.code : undefined;
  return !(typeof code === 'string' && unsentRequestErrorCodes.has(code));
}

/**
 * @description Whether a failed Bot API call is worth trying again later: Telegram never answered (a dropped connection, a
 * timeout — the error carries no Bot API answer), asked the bot to slow down (429) or failed on its side (5xx). Any other answer
 * is final — the message is not there any more, is too old to delete, the bot lost its right, the chat is gone — and trying
 * again changes nothing.
 */
export function checkIsRetryableTelegramError(err: unknown): boolean {
  if (!checkIsRecord(err)) return true;
  const errorCode = (err as TelegramErrorLike).response?.error_code;
  if (errorCode === undefined) return true;
  return errorCode === 429 || errorCode >= 500;
}
