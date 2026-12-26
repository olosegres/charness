/**
 * @description Signing an OpenCode 2 account in and out over its own server: the ways a provider offers, one sign-in attempt
 * (start, read, code, cancel), an API key, every login of a provider deleted, and the providers the account screens list.
 *
 * Every call names the same folder, the store's own config folder (`directory`; `undefined` for an external server): an attempt
 * is found only under the folder it was started in. A login made there works in every project. An attempt lives 10 minutes and
 * dies with the server.
 */

import { sleep } from '../utils';
import { apiKeyMethodLabel, type OpenCodeAuthMethod, type ProviderSignInAttempt, type ProviderSignInState } from '../utils/openCodeAuthLogin';
import { checkIsValidProviderId, type OpenCodeProviderCatalog, type OpenCodeProviderSource } from '../utils/openCodeProviderCatalog';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { checkIsOpenCodeV2Error, checkIsOpenCodeV2Refusal, type OpenCodeV2Client } from './client';

/** A question a way asks before it can start. */
interface OpenCodeV2SignInField {
  key: string;
  required?: boolean;
  default?: string;
  options?: ReadonlyArray<{ value: string }>;
  when?: ReadonlyArray<{ key: string; op: string; value: unknown }>;
}

interface OpenCodeV2SignInMethod {
  type: string;
  id?: string;
  label?: string;
  names?: readonly string[];
  form?: readonly OpenCodeV2SignInField[];
}

interface OpenCodeV2Integration {
  id: string;
  name?: string;
  methods?: readonly OpenCodeV2SignInMethod[];
  connections?: ReadonlyArray<{ type: string; status?: { status: string; message?: string } }>;
}

interface OpenCodeV2Attempt {
  attemptID: string;
  url?: string;
  instructions?: string;
  mode?: string;
  time?: { expires?: number };
}

/** A folder just loaded lists no way yet: measured whole after 0.2 s. */
const waysWaitMs = 3_000;
const waysPollMs = 200;
/** The one way of Claude Agent: OpenCode is allowed to use the Claude Code login of the machine. */
const claudeAgentMethodId = 'claude-login';
/** How long Claude Agent is waited for: a new server loads its plugins first, then starts Claude Code once to ask it for its models. */
const claudeAgentWaits: ClaudeAgentWaits = { wayMs: 30_000, modelsMs: 60_000 };
/** What the server says of a device sign-in: «Enter code: X», «Open … and enter code: X». */
const deviceCodeRe = /enter code:\s*([A-Za-z0-9][A-Za-z0-9-]{3,})/i;

/**
 * @description The answers the bot gives to a way's questions: each one's default, else its first choice (GitHub Copilot:
 * GitHub.com). `null`: a required one has neither, so the bot cannot use the way.
 */
export function getOpenCodeV2SignInAnswer(form: readonly OpenCodeV2SignInField[] = []): Record<string, string> | null {
  const answer: Record<string, string> = {};
  for (const field of form) {
    const isAsked = (field.when ?? []).every((condition) => (condition.op === 'eq') === (answer[condition.key] === condition.value));
    if (!isAsked) continue;
    const value = field.default ?? field.options?.[0]?.value;
    if (value !== undefined) answer[field.key] = value;
    else if (field.required) return null;
  }
  return answer;
}

function getIntegrationPath(providerId: string): string {
  return `/api/integration/${encodeURIComponent(providerId)}`;
}

/** `null`: the server knows no such provider. */
async function readIntegration(client: OpenCodeV2Client, directory: string | undefined, providerId: string): Promise<OpenCodeV2Integration | null> {
  try {
    return await client.request<OpenCodeV2Integration | null>('GET', getIntegrationPath(providerId), { locationDirectory: directory });
  } catch (error) {
    if (checkIsOpenCodeV2Error(error, 404)) return null;
    throw error;
  }
}

/**
 * The provider with its ways. A folder's ways come from its plugins, so its models are asked for first; an empty list is read
 * again until the folder has had its time.
 */
async function readProviderWithWays(client: OpenCodeV2Client, directory: string | undefined, providerId: string, waitMs: number): Promise<OpenCodeV2Integration | null> {
  await client.listModels(directory);
  const deadline = Date.now() + waitMs;
  let integration = await readIntegration(client, directory, providerId);
  while (!integration?.methods?.length && Date.now() < deadline) {
    await sleep(waysPollMs);
    integration = await readIntegration(client, directory, providerId);
  }
  return integration;
}

/** @description The ways `providerId` can be signed in that the bot can carry through: its OAuth ways and its API key. */
export async function listOpenCodeV2SignInWays(client: OpenCodeV2Client, directory: string | undefined, providerId: string, waitMs = waysWaitMs): Promise<OpenCodeAuthMethod[]> {
  const integration = await readProviderWithWays(client, directory, providerId, waitMs);
  return (integration?.methods ?? []).flatMap((method): OpenCodeAuthMethod[] => {
    if (getOpenCodeV2SignInAnswer(method.form) === null) return [];
    if (method.type === 'key') return [{ type: 'api', label: apiKeyMethodLabel, hasPrompts: false }];
    if (method.type !== 'oauth' || method.id === undefined) return [];
    return [{ type: 'oauth', id: method.id, label: method.label ?? method.id, hasPrompts: false }];
  });
}

/** @description Start one sign-in attempt by the way `methodId`; nothing stored is touched until it completes. */
export async function startOpenCodeV2SignIn(client: OpenCodeV2Client, directory: string | undefined, providerId: string, methodId: string): Promise<ProviderSignInAttempt> {
  const integration = await readProviderWithWays(client, directory, providerId, waysWaitMs);
  const way = integration?.methods?.find((method) => method.type === 'oauth' && method.id === methodId);
  const answer = getOpenCodeV2SignInAnswer(way?.form) ?? {};
  const attempt = await client.request<OpenCodeV2Attempt>('POST', `${getIntegrationPath(providerId)}/connect/oauth`, {
    locationDirectory: directory,
    body: { methodID: methodId, ...(Object.keys(answer).length > 0 ? { answer } : {}) },
  });
  const attemptPath = `${getIntegrationPath(providerId)}/connect/oauth/${encodeURIComponent(attempt.attemptID)}`;
  return {
    url: attempt.url ?? '',
    deviceCode: deviceCodeRe.exec(attempt.instructions ?? '')?.[1] ?? null,
    isCodePasted: attempt.mode === 'code',
    expiresAt: attempt.time?.expires ?? Number.POSITIVE_INFINITY,
    async readState(): Promise<ProviderSignInState> {
      let state: { status?: string; message?: string };
      try {
        state = await client.request('GET', attemptPath, { locationDirectory: directory });
      } catch (error) {
        // A restarted server has no such attempt any more; with no answer the attempt may go on.
        if (!checkIsOpenCodeV2Refusal(error)) throw error;
        return { status: 'failed', reason: error.message };
      }
      if (state.status === 'pending' || state.status === 'complete') return { status: state.status };
      return { status: 'failed', reason: state.message ?? null };
    },
    async submitCode(code: string): Promise<void> {
      await client.request<undefined>('POST', `${attemptPath}/complete`, { locationDirectory: directory, body: { code }, isUnwrapped: true });
    },
    async cancel(): Promise<void> {
      await client.request<undefined>('DELETE', attemptPath, { locationDirectory: directory, isUnwrapped: true, isRepeatSafe: true });
    },
  };
}

/**
 * @description Store an API key as the provider's login, the one in use from now on; the logins before it stay. `false`: the
 * provider takes no key (the server would answer 500).
 */
export async function saveOpenCodeV2ApiKey(client: OpenCodeV2Client, directory: string | undefined, providerId: string, apiKey: string, label: string): Promise<boolean> {
  const integration = await readProviderWithWays(client, directory, providerId, waysWaitMs);
  const way = integration?.methods?.find((method) => method.type === 'key');
  const answer = way ? getOpenCodeV2SignInAnswer(way.form) : null;
  if (answer === null) return false;
  await client.request<undefined>('POST', `${getIntegrationPath(providerId)}/connect/key`, {
    locationDirectory: directory,
    body: { key: apiKey, label, ...(Object.keys(answer).length > 0 ? { answer } : {}) },
    isUnwrapped: true,
  });
  return true;
}

export interface ClaudeAgentWaits {
  wayMs: number;
  modelsMs: number;
}

/** What OpenCode found wrong when it asked Claude Code; `undefined` while it has found nothing. */
async function readClaudeAgentProblem(client: OpenCodeV2Client, directory: string | undefined): Promise<string | undefined> {
  const integration = await readIntegration(client, directory, claudeAgentProviderId);
  return integration?.connections?.find((connection) => connection.status?.status === 'needs_auth')?.status?.message;
}

/**
 * @description Let OpenCode use Claude Code (its Claude Agent provider) and wait until it lists Claude Code's models: before that no
 * message can be sent. Done anew on every call, since OpenCode asks Claude Code who is signed in only then. Resolves why it does not
 * work, `''` when nothing was said about it; `null` = it works.
 */
export async function connectOpenCodeV2ClaudeAgent(client: OpenCodeV2Client, directory: string | undefined, label: string, waits = claudeAgentWaits): Promise<string | null> {
  const integration = await readProviderWithWays(client, directory, claudeAgentProviderId, waits.wayMs);
  if (!integration?.methods?.some((method) => method.id === claudeAgentMethodId)) return '';
  const formerLoginIds = await listOpenCodeV2LoginIds(client, claudeAgentProviderId);
  await client.request<undefined>('POST', `${getIntegrationPath(claudeAgentProviderId)}/connect/external`, {
    locationDirectory: directory,
    body: { methodID: claudeAgentMethodId, label, answer: {} },
    isUnwrapped: true,
  });
  await deleteLoginsById(client, formerLoginIds);
  const deadline = Date.now() + waits.modelsMs;
  let isListed = false;
  let problem: string | undefined;
  while (!isListed && problem === undefined && Date.now() < deadline) {
    await sleep(waysPollMs);
    const models = await client.listModels(directory);
    isListed = models.some((model) => model.providerID === claudeAgentProviderId);
    // Claude Code names its models to a person who is not signed in too.
    problem = await readClaudeAgentProblem(client, directory);
  }
  if (problem !== undefined) return problem;
  return isListed ? null : '';
}

/** @description The ids of the provider's logins in the store, the one in use and those before it. */
export async function listOpenCodeV2LoginIds(client: OpenCodeV2Client, providerId: string): Promise<string[]> {
  const logins = await client.request<Array<{ id: string; integrationID: string }>>('GET', '/api/credential');
  return logins.filter((login) => login.integrationID === providerId).map((login) => login.id);
}

/**
 * @description Delete every login of the provider: deleting the one in use alone would bring the one before it back. The
 * provider's own sign-out runs only once the store's folder is loaded.
 */
export async function deleteOpenCodeV2Logins(client: OpenCodeV2Client, directory: string | undefined, providerId: string): Promise<void> {
  await client.listModels(directory);
  const loginIds = await listOpenCodeV2LoginIds(client, providerId);
  await deleteLoginsById(client, loginIds);
}

async function deleteLoginsById(client: OpenCodeV2Client, loginIds: readonly string[]): Promise<void> {
  for (const loginId of loginIds) {
    await client.request<undefined>('DELETE', `/api/credential/${encodeURIComponent(loginId)}`, { isUnwrapped: true, isRepeatSafe: true });
  }
}

function getProviderSource(integration: OpenCodeV2Integration): OpenCodeProviderSource {
  if (integration.connections?.some((connection) => connection.type === 'env')) return 'env';
  return integration.connections?.length ? 'api' : 'custom';
}

/**
 * @description The providers the account screens name and offer: every one the server knows; `connected` those it can use now,
 * by a login, a key variable, the config or with none.
 */
export async function readOpenCodeV2ProviderCatalog(client: OpenCodeV2Client, directory: string | undefined): Promise<OpenCodeProviderCatalog> {
  const models = await client.listModels(directory);
  const integrations = await client.request<OpenCodeV2Integration[]>('GET', '/api/integration', { locationDirectory: directory });
  const usable = new Set(models.map((model) => model.providerID));
  const providers = integrations.filter((integration) => checkIsValidProviderId(integration.id)).map((integration) => ({
    id: integration.id,
    name: integration.name ?? integration.id,
    source: getProviderSource(integration),
    env: integration.methods?.flatMap((method) => (method.type === 'env' ? method.names ?? [] : [])) ?? [],
  }));
  const signedIn = integrations.filter((integration) => integration.connections?.length).map((integration) => integration.id);
  return { providers, connected: [...new Set([...signedIn, ...usable])].filter(checkIsValidProviderId) };
}
