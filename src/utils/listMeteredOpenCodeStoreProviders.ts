import { listOpenCodeProviders } from './fallbackChain';
import { checkIsOpenCodeAccountMetered, type OpenCodeAccount } from './openCodeProfiles';

/**
 * @description The providers for `FallbackDetection.meteredOpenCodeProviders`. Only the server knows a key from the environment, so
 * while the list of the logins is not complete, a provider with models and no stored login counts as one: nobody pays unasked.
 */
export function listMeteredOpenCodeStoreProviders(
  { accounts, isComplete }: { accounts: ReadonlyArray<Pick<OpenCodeAccount, 'provider' | 'source' | 'authKind'>>; isComplete: boolean },
  openCodeModels: readonly string[],
): string[] {
  const metered = accounts.filter((account) => account.source !== 'named' && checkIsOpenCodeAccountMetered(account)).map(({ provider }) => provider);
  if (isComplete) return metered;
  const stored = new Set(accounts.filter(({ source }) => source === 'store').map(({ provider }) => provider));
  return [...new Set([...metered, ...listOpenCodeProviders(openCodeModels).filter((provider) => !stored.has(provider))])];
}
