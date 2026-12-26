/**
 * @description The clearance a test gives a call that starts a turn on OpenCode 2 when the sign-in is not its subject: the answer
 * of the real question (`openCodeV2/turnGuard.ts`) for a provider that has its login.
 *
 * Imported by tests only; matches neither runner glob.
 */

import { OpenCodeV2TurnClearance } from '../openCodeV2/turnGuard';

export async function getTurnClearance(): Promise<OpenCodeV2TurnClearance> {
  const verdict = await OpenCodeV2TurnClearance.ask({ getProvider: () => 'openai', checkIsSignedOut: async () => false, checkIsWithheld: () => false, waitForFolder: async () => true });
  if (verdict.kind !== 'cleared') throw new Error(`a provider with its login was not cleared: ${verdict.kind}`);
  return verdict.clearance;
}
