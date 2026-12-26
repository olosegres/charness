import { stripCommandBotMention } from '../utils';
import { anthropicSecretInTextRe } from './claudeProfiles';
import { checkIsProviderKeyShaped, parseOAuthCallbackFromReply } from './openCodeAuthLogin';

/** Recorded instead of a pasted provider API key while `/connect` is pending. */
export const redactedConnectKeyPreview = '[redacted: provider API key]';

/** Recorded instead of a pasted speech-engine key while `/stt` waits for one. */
export const redactedSttKeyPreview = '[redacted: speech engine key]';

/**
 * Recorded instead of a custom speech-engine address while `/stt` waits for one: an address may carry a login
 * (`http://user:pass@host`), and the message is deleted from the topic for that reason.
 */
export const redactedSttAddressPreview = '[redacted: speech engine address]';

/** What `/stt` waits for as plain text: the next non-command message of the topic IS that secret-bearing input. */
export type SttAwaitedInputStep = 'url' | 'key';

/** Recorded instead of the message a sign-in waits for — Claude's code, OpenCode's code or callback link — and of such a link pasted when none waits. */
export const redactedSignInCodePreview = '[redacted: sign-in code]';

/** What a message goes into when its words must not be kept: a waiting sign-in, or the terminal of the topic. */
export type RecvTextTarget = 'signInCode' | 'terminal';

/**
 * Recorded in place of every Anthropic credential (`sk-ant-…`) a text carries, wherever it was typed: the key an API
 * account's sign-in takes is pasted as a plain message, and one pasted by mistake elsewhere is no less a secret.
 */
export const redactedAnthropicSecretPreview = '[redacted: Anthropic key]';

/**
 * Recorded in place of every other token shaped like a provider's API key ({@link checkIsProviderKeyShaped}), wherever it was typed:
 * `/accounts add <key>` or a key pasted where a name was asked is deleted from the topic, and the trace keeps no copy either.
 */
export const redactedKeyShapedPreview = '[redacted: key]';

/** Runs of key characters long enough to be a key; each is judged whole, so `key=AIza…` is caught as well as a bare token. */
const keyCharacterRunRe = /[A-Za-z0-9_-]{16,}/g;

/** Recorded instead of a `/connect …` invocation — its arguments may carry the key inline. */
export const redactedConnectCommandPreview = '/connect <redacted>';

/**
 * @description Is `rawText` a `/connect` command invocation (any argument
 * shape, `@botmention` tolerated)? Shared by the command wrapper (a re-issued
 * `/connect` keeps the pending state without a "cancelled" notice) and the
 * recv-trace redaction below.
 */
export function checkIsConnectCommandText(rawText: string): boolean {
  const [commandName = ''] = stripCommandBotMention(rawText.trim()).split(/\s+/, 1);
  return commandName === '/connect';
}

/**
 * @description Decide what the output-trace `recv` preview may show for an
 * incoming text message. Security: a provider API key must never land in the
 * on-disk trace log. Mirrors the text handler's own routing: while the thread
 * is in the pending `/connect` state, the next non-command text IS the pasted
 * key → the preview is fully redacted (a command text cancels the flow instead,
 * so it is not a secret). The same holds while `/stt` waits for a speech-engine
 * key or for a custom server's address (it may carry a login). Independently of the pending state, an inline `/connect <key>` carries
 * the key in its arguments → only a fixed command marker is recorded, and any Anthropic credential (`sk-ant-…`) in
 * the text is replaced by {@link redactedAnthropicSecretPreview}, and every other key-shaped token by {@link redactedKeyShapedPreview}.
 * The answer to a waiting sign-in and a callback link pasted after it (the bot deletes that one from the topic too) are recorded as
 * {@link redactedSignInCodePreview}, and what is typed into a terminal — a password at a prompt too — by its length.
 * Everything else records unchanged.
 */
export function getRecvTracePreview(
  messageText: string,
  isThreadPendingProviderConnect: boolean,
  awaitedSttStep: SttAwaitedInputStep | null = null,
  textTarget: RecvTextTarget | null = null,
): string {
  if (checkIsConnectCommandText(messageText)) return redactedConnectCommandPreview;
  const isPlainText = !messageText.trim().startsWith('/');
  if (isThreadPendingProviderConnect && isPlainText) return redactedConnectKeyPreview;
  if (awaitedSttStep === 'key' && isPlainText) return redactedSttKeyPreview;
  if (awaitedSttStep === 'url' && isPlainText) return redactedSttAddressPreview;
  if (isPlainText && (textTarget === 'signInCode' || parseOAuthCallbackFromReply(messageText))) return redactedSignInCodePreview;
  if (textTarget === 'terminal') return `[terminal input: ${messageText.length} characters]`;
  return messageText
    .replace(anthropicSecretInTextRe, redactedAnthropicSecretPreview)
    .replace(keyCharacterRunRe, (run) => (checkIsProviderKeyShaped(run) ? redactedKeyShapedPreview : run));
}
