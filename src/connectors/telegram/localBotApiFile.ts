import { t } from '../../i18n';
import { DownloadError } from '../../utils/download';

/**
 * @description The plain-words reason a voice note or a file could not be fetched from a self-hosted Bot API server run
 * with `--local`, which keeps it on its own disk and names only its path (`utils/download.ts`): the bot cannot see that
 * disk, or may not read the file there. `null` for any other failure — its own message says enough. The words never name
 * the path: it holds the bot token, and the reason is shown in the topic.
 */
export function getLocalBotApiFileFailureReason(error: unknown): string | null {
  if (!(error instanceof DownloadError)) return null;
  switch (error.localFileFailure) {
    case 'missing':
      return t('file.localBotApiFileMissingReason');
    case 'noAccess':
      return t('file.localBotApiFileNoAccessReason');
    default:
      return null;
  }
}
