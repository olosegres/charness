/** What the topics are told of a failure to set the chosen OpenCode version up: never the error's own words, which name files and accounts. */

import { t } from '../i18n';
import { getErrnoCode } from '../utils/errnoCode';

const refusedWriteCodes: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EROFS']);
const noSpaceCodes: ReadonlySet<string> = new Set(['ENOSPC', 'EDQUOT']);

/** The code of an error, or of the one that caused it. */
function findErrnoCode(error: unknown): string | undefined {
  return getErrnoCode(error) ?? (error instanceof Error && error.cause !== undefined ? findErrnoCode(error.cause) : undefined);
}

export function checkIsNoSpaceError(error: unknown): boolean {
  const code = findErrnoCode(error);
  return code !== undefined && noSpaceCodes.has(code);
}

/** @description The reason in the bot's language, with no full stop: it stands inside a sentence. */
export function getOpenCodeSetupFailureReason(error: unknown, { isReadingAccounts }: { isReadingAccounts: boolean }): string {
  if (checkIsNoSpaceError(error)) return t('openCodeSwitch.noSpaceReason');
  const code = findErrnoCode(error);
  if (code !== undefined && refusedWriteCodes.has(code)) return t('openCodeSwitch.notWritableReason');
  return t(isReadingAccounts ? 'openCodeSwitch.accountsUnreadableReason' : 'openCodeSwitch.setupFailedReason');
}
