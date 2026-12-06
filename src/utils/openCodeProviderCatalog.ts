/**
 * @description OpenCode's provider catalog as `/accounts` needs it: every provider the server knows (`GET /provider`
 * `all[]` — its id, display name, how it is enabled and the environment variables that carry its key) and the ids it
 * counts as connected. Pure: the request and its cache are the adapter's (`getProviderCatalog`).
 */

import { checkIsRecord } from './checkIsRecord';

const providerIdRe = /^[a-z0-9][a-z0-9._-]*$/;

/** A provider id safe to put in a path, an argv or a callback: lowercase letters, digits, `.`, `_`, `-`. */
export function checkIsValidProviderId(providerId: string): boolean {
  return providerIdRe.test(providerId);
}

/**
 * How OpenCode enables a provider (`Provider.Info.source`): `env` — a key in an environment variable, `config` —
 * `opencode.json`, `api` — a credential in its own sign-in store, `custom` — a provider's own loader (OpenCode Zen's free
 * models, a plugin).
 */
export type OpenCodeProviderSource = 'env' | 'config' | 'api' | 'custom';

export interface OpenCodeProviderCatalogEntry {
  id: string;
  name: string;
  source: OpenCodeProviderSource | null;
  /** The environment variables OpenCode reads the provider's key from, in its order. */
  env: readonly string[];
}

export interface OpenCodeProviderCatalog {
  providers: readonly OpenCodeProviderCatalogEntry[];
  /** The ids OpenCode can use now: enabled by any source or signed in. */
  connected: readonly string[];
}

const providerSources: readonly OpenCodeProviderSource[] = ['env', 'config', 'api', 'custom'];

function readProviderSource(value: unknown): OpenCodeProviderSource | null {
  return providerSources.find((source) => source === value) ?? null;
}

/**
 * @description The catalog out of a `GET /provider` body (`{ all: [{ id, name, source, env, … }], connected: [id] }`); an
 * entry without a valid id is skipped, a missing name is the id, a body of another shape is an empty catalog.
 */
export function parseOpenCodeProviderCatalog(raw: unknown): OpenCodeProviderCatalog {
  if (!checkIsRecord(raw)) return { providers: [], connected: [] };
  const providers = (Array.isArray(raw.all) ? raw.all : []).flatMap((item): OpenCodeProviderCatalogEntry[] => {
    if (!checkIsRecord(item) || typeof item.id !== 'string' || !checkIsValidProviderId(item.id)) return [];
    return [{
      id: item.id,
      name: typeof item.name === 'string' && item.name.trim() !== '' ? item.name : item.id,
      source: readProviderSource(item.source),
      env: Array.isArray(item.env) ? item.env.filter((name): name is string => typeof name === 'string' && name !== '') : [],
    }];
  });
  const connected = Array.isArray(raw.connected) ? raw.connected.filter((id): id is string => typeof id === 'string' && checkIsValidProviderId(id)) : [];
  return { providers, connected };
}

/** The order OpenCode's own `auth login` lists providers in (`cli/cmd/providers.ts`); any other provider follows, by name. */
const openCodeProviderRanks: Readonly<Record<string, number>> = {
  opencode: 0,
  openai: 1,
  'github-copilot': 2,
  google: 3,
  anthropic: 4,
  openrouter: 5,
  vercel: 6,
};
const unrankedProviderRank = Number.MAX_SAFE_INTEGER;

/** @description Whether OpenCode's own `auth login` features the provider (its short list, ahead of the rest). */
export function checkIsFeaturedOpenCodeProvider(providerId: string): boolean {
  return openCodeProviderRanks[providerId] !== undefined;
}

/** @description Sorts providers the way OpenCode lists them: its featured ones first in its order, then the rest by name. */
export function compareOpenCodeProviders(a: { id: string; name: string }, b: { id: string; name: string }): number {
  const rankDifference = (openCodeProviderRanks[a.id] ?? unrankedProviderRank) - (openCodeProviderRanks[b.id] ?? unrankedProviderRank);
  if (rankDifference !== 0) return rankDifference;
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/** @description A provider's display name in the catalog; its id when the catalog does not list it (or is not known). */
export function getOpenCodeProviderName(catalog: OpenCodeProviderCatalog | null, providerId: string): string {
  return catalog?.providers.find((provider) => provider.id === providerId)?.name ?? providerId;
}
