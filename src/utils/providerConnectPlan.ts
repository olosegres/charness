/**
 * @description What an API-key sign-in of OpenCode's own store login of a provider (`/connect <provider> <key>`, or the key the bot
 * asked for) did, and how it is told: the adapter says what happened ({@link ProviderConnectResult}), the command words a refusal in
 * the account's name, as the prompt that asked for the key named it.
 */

import { t } from '../i18n';

/**
 * @name ProviderConnectResult
 * @description What `AgentAdapter.connectProvider` did: `connected`; nothing asked of OpenCode for an id that is no provider's
 * (`invalidProvider`) or an empty key (`emptyKey`); a provider with no simple API-key sign-in (`unsupportedProvider`); or a request
 * that `failed` with its `reason`.
 */
export type ProviderConnectResult =
  | { kind: 'connected' }
  | { kind: 'invalidProvider' }
  | { kind: 'emptyKey' }
  | { kind: 'unsupportedProvider' }
  | { kind: 'failed'; reason: string };

/**
 * @description The answer to a key sign-in that did not go through: a failure names the account (`account`, «Team» (OpenRouter));
 * what is about the provider itself — an id that is no provider's, one with no API-key sign-in — names the id (`providerId`).
 */
export function getProviderConnectFailureReply(
  result: Exclude<ProviderConnectResult, { kind: 'connected' }>,
  names: { account: string; providerId: string },
): string {
  switch (result.kind) {
    case 'invalidProvider':
      return t('connect.invalid_provider', { provider: names.providerId });
    case 'emptyKey':
      return t('connect.empty_key');
    case 'unsupportedProvider':
      return t('connect.unsupported_provider', { provider: names.providerId });
    case 'failed':
      return t('connect.failed', { account: names.account, reason: result.reason });
  }
}
