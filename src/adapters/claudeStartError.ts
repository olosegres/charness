import { t } from '../i18n';

/**
 * @description Claude's process did not come up. `message` is for the log: which step of the start failed. The person gets
 * {@link getChangeFailureReason}. `cliWords`: what the CLI itself wrote before it ended; `null` when it wrote nothing.
 */
export class ClaudeStartError extends Error {
  constructor(message: string, readonly cliWords: string | null) {
    super(message);
    this.name = 'ClaudeStartError';
  }
}

/**
 * @description Why a model or effort was not taken, as the person reads it. A start of Claude that failed is told in plain words with
 * what the CLI said (a sign-in it wants, a flag it does not know); any other error by its own message.
 */
export function getChangeFailureReason(error: unknown): string {
  if (!(error instanceof ClaudeStartError)) return error instanceof Error ? error.message : 'unknown error';
  return error.cliWords === null ? t('agent.claudeNotStartedReason') : t('agent.claudeNotStartedSaidReason', { words: error.cliWords });
}
