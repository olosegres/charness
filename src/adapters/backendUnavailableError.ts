import { t } from '../i18n';

/**
 * @description An agent backend whose server could not be brought up within the adapter's own retries (OpenCode:
 * `opencode serve` would not start, its binary missing or the server never ready). The conversation itself is
 * intact, so a resume that fails this way must not be taken for a lost conversation and replaced by a fresh one;
 * the message is for the log only — the topic is told in one localized line (`agent.serverUnavailableNotice`).
 */
export class AgentBackendUnavailableError extends Error {
  constructor(readonly backendLabel: string, lastAttemptError: unknown) {
    super(`${backendLabel} server unavailable: ${lastAttemptError instanceof Error ? lastAttemptError.message : String(lastAttemptError)}`);
    this.name = 'AgentBackendUnavailableError';
  }
}

/**
 * @description A backend that cannot serve the topic and has its own line for it (a wrong server, a refused password). The
 * conversation is intact, as for the class above.
 */
export class AgentBackendNoticeError extends AgentBackendUnavailableError {
  constructor(backendLabel: string, readonly notice: string, cause: unknown) {
    super(backendLabel, cause);
    this.name = 'AgentBackendNoticeError';
  }
}

/**
 * @description The conversation could not be brought from the store of another OpenCode 2 account. It is whole where it was, and
 * `reason` is told by a caller that has a line of its own (a move the person picked, which goes back to the account before).
 */
export class ConversationNotMovedError extends AgentBackendNoticeError {
  constructor(backendLabel: string, notice: string, readonly reason: string, cause: unknown) {
    super(backendLabel, notice, cause);
    this.name = 'ConversationNotMovedError';
  }
}

/** @description The topic's line for a backend that cannot serve it. */
export function getAgentBackendUnavailableText(backendLabel: string, error: AgentBackendUnavailableError): string {
  return error instanceof AgentBackendNoticeError ? error.notice : t('agent.serverUnavailableNotice', { label: backendLabel });
}
