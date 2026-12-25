/**
 * @description Which sign-in `/login` opens in an OpenCode topic: that of the account the topic runs on, told by what the bot
 * reads of the topic.
 */

import { parseOpenCodeModelLabel } from './fallbackChain';
import type { OpenCodeProfile } from './openCodeProfiles';

export interface OpenCodeSignInTarget {
  providerId: string;
  /** The named login; absent = OpenCode's own store login of the provider. */
  profile?: OpenCodeProfile;
}

/**
 * @description The topic's named login signs in its own provider whatever model the topic runs: another provider's sign-in must
 * never be written into it. On OpenCode's own store the model's provider names the account. `modelLabel` is the
 * `provider/model` the topic runs, or a sleeping one will run. `null`: neither tells, so the caller shows what a bare
 * `/connect` does.
 */
export function getOpenCodeSignInTarget(input: { modelLabel: string | null; login: OpenCodeProfile | undefined }): OpenCodeSignInTarget | null {
  const { modelLabel, login } = input;
  if (login !== undefined) return { providerId: login.provider, profile: login };
  const model = modelLabel === null ? null : parseOpenCodeModelLabel(modelLabel);
  return model === null ? null : { providerId: model.providerId };
}
