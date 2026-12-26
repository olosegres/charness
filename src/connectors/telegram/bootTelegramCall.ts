/**
 * @description The Bot API calls the bot makes while it starts: `getMe` and the webhook reset, which the polling waits for, and the command
 * menus, which nothing waits for (`setCommandMenus` in `bot.ts`).
 *
 * One dropped connection there used to stop the whole process (TGC-95: right after an update the first `getMe` met ECONNRESET, the
 * bot exited and was offline until systemd started it again). Now a failure that may pass later — the network, a 429, a 5xx, the same
 * rule as a send's ({@link checkIsTelegramFailureRetryable}) — is tried again after a pause that doubles up to
 * {@link bootRetryMaxDelayMs}, for as long as it takes: without Telegram the bot has nothing to do, and a restart would only wait the same.
 * A refused token (401, or 404 for one Telegram does not even recognise) stops at once with {@link BotTokenRefusedError}; any other
 * answer is final and rethrown as it came.
 */

import { getErrorCode, getErrorRetryAfterSeconds, checkIsApiError } from '../../sendErrorClassifier';
import { checkIsRecord } from '../../utils/checkIsRecord';
import { checkIsTelegramFailureRetryable } from './telegramFailureRetry';

/** The pause after the first failure. */
export const bootRetryInitialDelayMs = 1000;
/** The longest pause between two tries: a network that comes back is noticed within half a minute. */
export const bootRetryMaxDelayMs = 30_000;

/** The Bot API codes that mean the token itself is refused: 401 a wrong or revoked one, 404 one that is not a token at all. */
const tokenRefusedCodes: ReadonlySet<number> = new Set([401, 404]);

/** @description Telegram refused the bot token: no try can help until the operator sets the right one. */
export class BotTokenRefusedError extends Error {
  constructor(readonly label: string, readonly errorCode: number, cause: unknown) {
    super(
      `Telegram refused the bot token (${errorCode} on ${label}): check TELEGRAM_BOT_TOKEN in the .env file — ` +
        'the token BotFather gave, not revoked since.',
      { cause },
    );
    this.name = 'BotTokenRefusedError';
  }
}

export interface BootTelegramCallDeps {
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

const defaultDeps: BootTelegramCallDeps = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (line) => console.warn(line),
};

/** @description The pause before try number `failures + 1`: {@link bootRetryInitialDelayMs} doubled per failure, capped. */
function getBootRetryDelayMs(failures: number): number {
  return Math.min(bootRetryMaxDelayMs, bootRetryInitialDelayMs * 2 ** (failures - 1));
}

/** What a log line says about a failure: its Bot API code or its network code, and its message (Telegraf redacts the token in it). */
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = checkIsRecord(error) ? error.code : undefined;
  return typeof code === 'string' && !error.message.includes(code) ? `${code}: ${error.message}` : error.message;
}

/**
 * @description Make the boot Bot API call `call` (named `label` in the log), trying again while the failure may pass later; see the
 * module description for which failures do.
 */
export async function callTelegramAtBoot<T>(label: string, call: () => Promise<T>, deps: BootTelegramCallDeps = defaultDeps): Promise<T> {
  for (let failures = 1; ; failures += 1) {
    try {
      return await call();
    } catch (error) {
      const errorCode = checkIsApiError(error) ? getErrorCode(error) : undefined;
      if (errorCode !== undefined && tokenRefusedCodes.has(errorCode)) throw new BotTokenRefusedError(label, errorCode, error);
      if (!checkIsTelegramFailureRetryable(error)) throw error;
      const retryAfterMs = checkIsApiError(error) ? (getErrorRetryAfterSeconds(error) ?? 0) * 1000 : 0;
      const delayMs = Math.max(getBootRetryDelayMs(failures), retryAfterMs);
      deps.log(`[boot] Telegram ${label} failed (${describeFailure(error)}), retrying in ${Math.round(delayMs / 1000)} s (try ${failures + 1})`);
      await deps.sleep(delayMs);
    }
  }
}
