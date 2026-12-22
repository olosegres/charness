/**
 * @description Is the server at a URL the pinned OpenCode 2? Asked on every connect, before any session is touched: a server
 * that is not (OpenCode 1, another OpenCode 2 version, a page that is no OpenCode API at all) gets no turn — the topic is told
 * so in one line («OpenCode server is not version 2.5.1 (found: …)»), never a silent failure.
 *
 *   `GET /api/info` → JSON `version` equal to the pin  → `ok`
 *                  → JSON `version` of another release → `otherVersion`
 *                  → 401                                → `unauthorized` (the bot's password is not this server's)
 *                  → anything else (an HTML page, 404)  → `GET /global/health`: OpenCode 1's `{ healthy, version }` → `openCodeV1`,
 *                                                         else `notOpenCode`
 *   no answer                                           → `unreachable`
 */

import { pinnedOpenCodeV2Version } from './pin';

export type OpenCodeServerCheck =
  | { kind: 'ok'; version: string }
  | { kind: 'otherVersion'; version: string }
  | { kind: 'openCodeV1'; version: string | null }
  | { kind: 'notOpenCode' }
  | { kind: 'unauthorized' }
  | { kind: 'unreachable'; reason: string };

const checkTimeoutMs = 10_000;

/** @description Classify the server at `baseUrl` (see the file's header). */
export async function checkOpenCodeServer(baseUrl: string, authorization: string, fetchImpl: typeof fetch = fetch): Promise<OpenCodeServerCheck> {
  const root = baseUrl.replace(/\/$/, '');
  const get = (path: string) => fetchImpl(`${root}${path}`, { headers: { authorization }, signal: AbortSignal.timeout(checkTimeoutMs) });
  let info: Response;
  try {
    info = await get('/api/info');
  } catch (error) {
    return { kind: 'unreachable', reason: error instanceof Error ? error.message : String(error) };
  }
  if (info.status === 401) return { kind: 'unauthorized' };
  const infoBody = await readJsonObject(info);
  if (info.ok && infoBody && typeof infoBody.version === 'string') {
    return infoBody.version === pinnedOpenCodeV2Version ? { kind: 'ok', version: infoBody.version } : { kind: 'otherVersion', version: infoBody.version };
  }
  try {
    const health = await readJsonObject(await get('/global/health'));
    if (health && typeof health.healthy === 'boolean') return { kind: 'openCodeV1', version: typeof health.version === 'string' ? health.version : null };
  } catch {
    // No second answer: not an OpenCode API either way.
  }
  return { kind: 'notOpenCode' };
}

/** @description The «found: …» part of the wrong-server line, `null` for a server that is right (or only unreachable). */
export function getWrongServerFinding(check: OpenCodeServerCheck): { kind: 'otherVersion'; version: string } | { kind: 'openCodeV1' } | { kind: 'notOpenCode' } | null {
  if (check.kind === 'otherVersion') return { kind: 'otherVersion', version: check.version };
  if (check.kind === 'openCodeV1') return { kind: 'openCodeV1' };
  if (check.kind === 'notOpenCode') return { kind: 'notOpenCode' };
  return null;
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
