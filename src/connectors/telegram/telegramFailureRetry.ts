import { checkIsRateLimitedError } from '../../rateLimiter';
import { checkIsApiError, checkIsForbiddenError, getErrorCode, getErrorDescription } from '../../sendErrorClassifier';
import { checkIsDeliveryAmbiguousError, checkIsMessageNotFoundError, checkIsNetworkError, checkIsRetryableTelegramError } from '../../utils/telegramError';
import type { ThreadEditOutcome, ThreadSendOutcome } from './sendOutcome';

/**
 * @description Whether a Bot API call that failed with `error` may succeed if made again later. A Bot API answer is judged by its
 * code (429 and 5xx pass, any other is final: the topic is closed, the message is gone, the bot lost its right, the chat is
 * gone); the pacer's own «rate limit survived the wait» error passes too; with no answer at all only the NETWORK may be at fault
 * (Telegram unreachable or silent). Anything else — a bug in our code, a TypeError, a thrown string — is final: the same
 * exception would come back at every try, for ever.
 */
export function checkIsTelegramFailureRetryable(error: unknown): boolean {
  if (checkIsRateLimitedError(error)) return true;
  if (checkIsApiError(error) && getErrorCode(error) !== undefined) return checkIsRetryableTelegramError(error);
  return checkIsNetworkError(error);
}

/** What stands for the reason of a failure that gave none. */
export const missingFailureReason = 'no reason given';

/** @description What a failed send says for itself: Telegram's own description, else the error's message. */
export function getSendFailureReason(error: unknown): string {
  const description = checkIsApiError(error) ? getErrorDescription(error) : '';
  if (description !== '') return description;
  return error instanceof Error && error.message !== '' ? error.message : missingFailureReason;
}

/**
 * @description The outcome of a send that FAILED with `error`: whether trying again later may help ({@link checkIsTelegramFailureRetryable}) and — set
 * only when true — that Telegram answered 403, so the bot may not write to that chat at all (a person who never opened a private chat with it, or blocked it),
 * and that the connection broke once the request could be on its way ({@link checkIsDeliveryAmbiguousError}).
 */
export function getFailedSendOutcome(error: unknown): Extract<ThreadSendOutcome, { kind: 'failed' }> {
  return {
    kind: 'failed',
    isRetryable: checkIsTelegramFailureRetryable(error),
    ...(checkIsForbiddenError(error) ? { isForbidden: true } : {}),
    ...(checkIsDeliveryAmbiguousError(error) ? { isPossiblyLanded: true } : {}),
    reason: getSendFailureReason(error),
  };
}

/** @description The outcome of an edit that FAILED with `error`: the message is gone, will not take it, or may take it later ({@link checkIsTelegramFailureRetryable}). */
export function getFailedEditOutcome(error: unknown): Extract<ThreadEditOutcome, 'gone' | 'failed' | 'failedForNow'> {
  if (checkIsMessageNotFoundError(error)) return 'gone';
  return checkIsTelegramFailureRetryable(error) ? 'failedForNow' : 'failed';
}
