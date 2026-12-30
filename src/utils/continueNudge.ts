import { getKeyInLang, localeCodes } from '../i18n';

/**
 * @description Whether a stored prompt is the bot's own «go on» after a usage limit or a failed answer (`apiRetry.continueNudge`): it is
 * sent in the topic's language and carries no mark, so it is known by its words, in every language the topic may have had then.
 */
export function checkIsContinueNudge(text: string): boolean {
  return localeCodes.some((locale) => getKeyInLang(locale, 'apiRetry.continueNudge') === text);
}
