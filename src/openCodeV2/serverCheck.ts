/**
 * @description Is the server at a URL the pinned OpenCode 2? Asked on every connect, before any session is touched: a server
 * that is not (OpenCode 1, another OpenCode 2 version, a page that is no OpenCode API at all) or refuses the password gets no
 * turn — the topic is told so in one line ({@link getOpenCodeServerCheckLine}), never a silent failure.
 *
 *   `GET /api/info` → JSON `version` equal to the pin  → `ok`
 *                  → JSON `version` of another release → `otherVersion`
 *                  → 401                                → `unauthorized` (the bot's password is not this server's)
 *                  → anything else (an HTML page, 404)  → `GET /global/health`: OpenCode 1's `{ healthy, version }` → `openCodeV1`,
 *                                                         else `notOpenCode`
 *   no answer, a server error (5xx), one cut off half-way → `unreachable`: a busy server is not a wrong one
 */

import { t } from '../i18n';
import { getValidatedOpenCodeUrl } from '../utils/getValidatedOpenCodeUrl';
import { fetchWithConnectionRetry, getOpenCodeV2Authorization } from './client';
import { pinnedOpenCodeV2Version } from './pin';

export type OpenCodeServerCheck =
  | { kind: 'ok'; version: string }
  | { kind: 'otherVersion'; version: string }
  | { kind: 'openCodeV1'; version: string | null }
  | { kind: 'notOpenCode' }
  | { kind: 'unauthorized' }
  | { kind: 'unreachable'; reason: string };

const checkTimeoutMs = 10_000;
const firstServerErrorStatus = 500;
/** A product name, the same in every language. */
const openCodeV1Name = 'OpenCode 1';

/** @description Classify the server at `baseUrl` (see the file's header). */
export async function checkOpenCodeServer(baseUrl: string, authorization: string, fetchImpl: typeof fetch = fetch): Promise<OpenCodeServerCheck> {
  const root = baseUrl.replace(/\/$/, '');
  const get = (path: string) => fetchWithConnectionRetry(fetchImpl, `${root}${path}`, () => ({ headers: { authorization }, signal: AbortSignal.timeout(checkTimeoutMs) }));
  let info: Response;
  let infoBody: Record<string, unknown> | null;
  try {
    info = await get('/api/info');
    infoBody = await readJsonObject(info);
  } catch (error) {
    return { kind: 'unreachable', reason: error instanceof Error ? error.message : String(error) };
  }
  if (info.status === 401) return { kind: 'unauthorized' };
  if (info.status >= firstServerErrorStatus) return { kind: 'unreachable', reason: `HTTP ${info.status}` };
  if (info.ok && infoBody && typeof infoBody.version === 'string') {
    return infoBody.version === pinnedOpenCodeV2Version ? { kind: 'ok', version: infoBody.version } : { kind: 'otherVersion', version: infoBody.version };
  }
  try {
    const healthResponse = await get('/global/health');
    const health = await readJsonObject(healthResponse);
    if (health && typeof health.healthy === 'boolean') return { kind: 'openCodeV1', version: typeof health.version === 'string' ? health.version : null };
  } catch {
    // No second answer: not an OpenCode API either way.
  }
  return { kind: 'notOpenCode' };
}

/**
 * @description The one line a topic is told for a check that stops its turn, in the current locale; `null` for a right server,
 * and for one that gave no answer (that is the bot's «server unavailable» notice).
 */
export function getOpenCodeServerCheckLine(check: OpenCodeServerCheck): string | null {
  const getWrongVersionLine = (found: string) => t('openCodeServer.wrongVersionNotice', { version: pinnedOpenCodeV2Version, found });
  switch (check.kind) {
    case 'otherVersion':
      return getWrongVersionLine(check.version);
    case 'openCodeV1':
      return getWrongVersionLine(openCodeV1Name);
    case 'notOpenCode':
      return getWrongVersionLine(t('openCodeServer.notOpenCodeApiFinding'));
    case 'unauthorized':
      return t('openCodeServer.passwordRefusedNotice');
    case 'ok':
    case 'unreachable':
      return null;
  }
}

/**
 * @description An operator's own server (`externalUrl` of `ACTIVE.json`), asked with nothing started, for `/doctor` and `/version`.
 * `address`: the URL without a password it may hold; for one the bot refuses to call, the name of the setting.
 */
export async function checkExternalOpenCodeServer(externalUrl: string, env: NodeJS.ProcessEnv = process.env): Promise<{ address: string; check: OpenCodeServerCheck }> {
  const settingName = 'externalUrl';
  let address: string;
  try {
    address = getValidatedOpenCodeUrl(externalUrl, settingName, env);
  } catch {
    return { address: settingName, check: { kind: 'unreachable', reason: 'the bot may not call this address' } };
  }
  return { address, check: await checkOpenCodeServer(address, getOpenCodeV2Authorization(env.OPENCODE_PASSWORD ?? '')) };
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  if (!contentType.includes('json')) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
