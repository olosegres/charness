import { t } from '../i18n';
import type { OpenCodeInstallFailure } from './installBinary';

/** @description Why OpenCode 2 is not on the disk, in the bot's language, with no full stop: it stands inside a sentence. */
export function getOpenCodeInstallFailureReason(cause: Exclude<OpenCodeInstallFailure, 'cancelled'>): string {
  switch (cause) {
    case 'download':
      return t('openCodeSwitch.screen.downloadReason');
    case 'checksum':
      return t('openCodeSwitch.screen.checksumReason');
    case 'unpack':
      return t('openCodeSwitch.screen.unpackReason');
    case 'version':
      return t('openCodeSwitch.screen.binaryReason');
    case 'disk':
      return t('openCodeSwitch.screen.saveReason');
  }
}
