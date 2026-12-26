/**
 * @description Why a call to an OpenCode 2 server failed, in the words a topic is shown: no key, no path of the machine
 * and no session id in them. The log gets the error itself.
 */

import { t } from '../i18n';
import { redactOpenCodeCredentials } from '../utils/openCodeErrorText';
import { OpenCodeV2HttpError } from './client';
import { OpenCodeV2StopFailedError } from './stopRunning';

/** A path on the machine, which is nothing for a chat. */
const filePathPattern = /(?<![\w/:])\/[\w.@~+-]+(?:\/[^\s'"),;]*)?/g;

/** Called in the locale of the topic that is told. */
export function getOpenCodeV2FailureReason(error: unknown): string {
  if (error instanceof OpenCodeV2StopFailedError) return t('openCodeServer.stopFailedReason');
  const message = error instanceof Error ? error.message : String(error);
  return redactOpenCodeCredentials(error instanceof OpenCodeV2HttpError ? error.serverMessage : message).replace(filePathPattern, '…');
}
