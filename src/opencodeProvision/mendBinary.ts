import { AgentBackendNoticeError } from '../adapters/backendUnavailableError';
import { t } from '../i18n';
import { installOpenCodeBinary, OpenCodeInstallError } from './installBinary';
import { getOpenCodeInstallFailureReason } from './installFailureReason';
import { getProcessLibc, pickAsset } from './releaseAssets';

/** Every account has a server of its own, and they start together: one look at the binary, and one download, does for all. */
let attempt: Promise<void> | null = null;

/**
 * @description Have the binary of the OpenCode 2 in use there and whole before a server is started from it: `tools` may have been cleaned
 * up, or left out of a backup, and nobody can go back to OpenCode 1. Rejects with the line the topics are told.
 */
export function mendOpenCodeBinary(dataDirectory: string, asset = pickAsset(process.platform, process.arch, getProcessLibc())): Promise<void> {
  // The operator put it there: the bot has no build for this system.
  if (asset === null) return Promise.resolve();
  attempt ??= installOpenCodeBinary({
    dataDirectory,
    asset,
    onDownload: () => console.warn('[OpenCode 2] its binary is missing or damaged and is downloaded again'),
  }).then(() => undefined, (error: unknown) => {
    console.error('[OpenCode 2] its binary could not be downloaded again:', error instanceof Error ? error.message : error);
    if (!(error instanceof OpenCodeInstallError) || error.kind === 'cancelled') throw error;
    throw new AgentBackendNoticeError('OpenCode', t('openCodeSwitch.binaryLostNotice', { reason: getOpenCodeInstallFailureReason(error.kind) }), error);
  }).finally(() => { attempt = null; });
  return attempt;
}
