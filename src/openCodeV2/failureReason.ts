/** @description Why a call to an OpenCode 2 server failed, in the words a topic is shown: no key and no path of the machine in them. */

import { redactOpenCodeCredentials } from '../utils/openCodeErrorText';
import { OpenCodeV2HttpError } from './client';

/** A path on the machine, which is nothing for a chat. */
const filePathPattern = /(?<![\w/:])\/[\w.@~+-]+(?:\/[^\s'"),;]*)?/g;

export function getOpenCodeV2FailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactOpenCodeCredentials(error instanceof OpenCodeV2HttpError ? error.serverMessage : message).replace(filePathPattern, '…');
}
