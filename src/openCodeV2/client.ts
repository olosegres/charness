/**
 * @description The bot's client of the OpenCode 2 server API (`/api/*` of the pinned release, `pin.ts`): every call the adapter,
 * the model pickers and `/workers` make goes through ONE {@link OpenCodeV2Client}, which owns
 *
 *   • the credential: HTTP Basic `opencode:<password>` (the server's `OPENCODE_PASSWORD`);
 *   • the location shapes: a body `location: { directory }` where a call creates (a session), a deep-object
 *     query `location[directory]=` where it reads a folder's view (models, providers, config, MCP, skills, RPC);
 *   • the `{ data }` envelope of every answer and cursor paging (`cursor.next` / `cursor.previous`);
 *   • errors as {@link OpenCodeV2HttpError}: the HTTP status, the server's `_tag` (`SessionNotFoundError`, `ConflictError`, …),
 *     message and body — a caller tells «id taken» (409) or «gone» (404) apart without parsing text;
 *   • the retry of a connection error that came before any answer ({@link fetchWithConnectionRetry}): a GET, a POST that
 *     carries the bot's own id (the server answers a repeat with the first item), and a form's answer or cancel (a repeat meets
 *     the form closed). Nothing else is sent twice.
 *
 * Types are hand-written from the pin's OpenAPI and proven on the real binary (`openCodeV2ClientLive.test.ts`), not taken from
 * `@opencode/client` (its types bring Effect 4 schemas into the build). Only the fields the bot reads are typed; the rest stays.
 */

import { isDeepStrictEqual } from 'node:util';
import { sleep } from '../utils';
import type { FormValue } from '../utils/openCodeFormFlow';
import type { OpenCodeV2TurnClearance } from './turnGuard';

/** A folder a session lives in, as the server returns it. */
export interface OpenCodeV2Location {
  directory: string;
}

/** A model choice: provider, model and optional variant (the effort). */
export interface OpenCodeV2ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface OpenCodeV2ServerInfo {
  version: string;
  pid: number;
  urls: string[];
}

export interface OpenCodeV2SessionInfo {
  id: string;
  parentID?: string | null;
  projectID: string;
  title?: string | null;
  agent?: string | null;
  model?: OpenCodeV2ModelRef | null;
  location: OpenCodeV2Location;
  /** `archived`: since when the conversation is put away; it takes prompts all the same (measured). `busy`, `idle`: when its last turn began and ended. */
  time: { created: number; updated: number; archived?: number; busy?: number; idle?: number };
  tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
}

/** A whole session as one server hands it to another: its record and its history. */
export interface OpenCodeV2SessionTransfer {
  info: OpenCodeV2SessionInfo;
  messages: OpenCodeV2Message[];
}

/** One stored message of a session (`type` tells user / assistant / compaction / idle / …); fields beyond these stay as sent. */
export interface OpenCodeV2Message {
  id: string;
  type: string;
  time: { created: number; [key: string]: number };
  [key: string]: unknown;
}

/** An agent of a folder; `model`: the one it runs in a conversation that has none of its own. */
export interface OpenCodeV2Agent {
  id: string;
  mode: 'subagent' | 'primary' | 'all';
  hidden: boolean;
  model?: OpenCodeV2ModelRef | null;
}

export interface OpenCodeV2ModelVariant {
  id: string;
  [key: string]: unknown;
}

export interface OpenCodeV2ModelInfo {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  family?: string;
  /** `chat`, `embedding`, …; a model from a config file has none. */
  type?: string;
  status: 'alpha' | 'beta' | 'deprecated' | 'active';
  enabled: boolean;
  variants: OpenCodeV2ModelVariant[];
  limit: { context?: number; input?: number; output?: number };
}

/** One source of the config the server runs a folder with (`GET /api/config`). */
interface OpenCodeV2ConfigDocument {
  info?: { model?: { providerID: string; model: string } };
}

/** A user item the server admitted into a session's inbox (the answer of a prompt). */
export interface OpenCodeV2InboxUser {
  id: string;
  sessionID: string;
  /** `user`, or `synthetic`: a sub-agent's report. */
  type: string;
  delivery: string;
  /** A report names its sub-agent's session in `metadata.childID`. */
  payload?: { text?: string; metadata?: unknown };
  time: { created: number };
}

/** What a session's agent left running in the background: a command, a sub-agent, … */
export interface OpenCodeV2Job {
  id: string;
  /** The session that started it, whose turn its report starts. */
  sessionID: string;
  kind: string;
  /** `lost`: it died with an earlier server of the store, though this one goes on listing it as running. */
  status: 'running' | 'completed' | 'error' | 'cancelled' | 'lost';
  time: { started: number };
  title?: string;
  /** Of a command. */
  command?: string;
}

/** A permission the session waits for (a tool that asks before it acts). */
export interface OpenCodeV2PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
}

/** A tool (MCP) server of a folder and how it stands: `connected`, `pending`, `failed`, … */
export interface OpenCodeV2ToolServer {
  name: string;
  status: { status: string; error?: string };
}

/** A tool server reached over HTTP, as the runtime call takes it. */
export interface OpenCodeV2RemoteToolServerConfig {
  type: 'remote';
  url: string;
  headers: Record<string, string>;
  oauth: false;
  /** `false`: its tools are offered to the model by name, not behind `execute`. */
  codemode: boolean;
  timeout: { startup: number; execution: number };
}

/** How full a session's context is; `limit` is the model's window. */
export interface OpenCodeV2ContextUsage {
  window: { measured: number; limit: number };
}

/** One page of a paged list and the cursors around it. */
export interface OpenCodeV2Page<T> {
  data: T[];
  cursor: { previous?: string | null; next?: string | null };
}

/** A failed call: the HTTP status and what the server said. */
export class OpenCodeV2HttpError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    /** The server's error tag (`SessionNotFoundError`, `ConflictError`, …); `null` when the body was not a tagged error. */
    readonly tag: string | null,
    readonly serverMessage: string,
    /** The whole error body, `{}` when it was none: a plugin's refusal carries its `type` and `data` there. */
    readonly body: Readonly<Record<string, unknown>> = {},
  ) {
    super(`OpenCode ${method} ${path} → ${status}${tag ? ` ${tag}` : ''}: ${serverMessage}`);
    this.name = 'OpenCodeV2HttpError';
  }
}

/** How a form stands: it waits, or how it ended. */
interface OpenCodeV2FormState {
  status: 'pending' | 'answered' | 'cancelled';
  answer?: Record<string, unknown>;
}

/** @description Is `error` the server's answer `status` (and `tag`, when given)? */
export function checkIsOpenCodeV2Error(error: unknown, status: number, tag?: string): error is OpenCodeV2HttpError {
  return error instanceof OpenCodeV2HttpError && error.status === status && (tag === undefined || error.tag === tag);
}

/** @description Has the form been answered or cancelled already, or gone with its session? */
export function checkIsSettledForm(error: unknown): boolean {
  return checkIsOpenCodeV2Error(error, 409, 'FormAlreadySettledError') || checkIsOpenCodeV2Error(error, 404, 'FormNotFoundError') || checkIsOpenCodeV2Error(error, 404, 'SessionNotFoundError');
}

/** Refusals that are not about what was sent: the credential, a right, the server's own deadline, its pace. */
const unrelatedRefusalStatuses: readonly number[] = [401, 403, 408, 429];

/**
 * @description Has the server refused what was sent, for good? Any other failure (no answer, an error of the server's own) leaves
 * open whether it took it in.
 */
export function checkIsOpenCodeV2Refusal(error: unknown): error is OpenCodeV2HttpError {
  return error instanceof OpenCodeV2HttpError && error.status >= 400 && error.status < 500 && !unrelatedRefusalStatuses.includes(error.status);
}

export interface OpenCodeV2ClientOptions {
  baseUrl: string;
  password: string;
  /** When the server's process was started; absent: not known. */
  serverStartedAt?: number;
  /** Deadline of one call (default 30 s); a stream is not subject to it. */
  timeoutMs?: number;
  /** How long {@link OpenCodeV2Client.listModels} waits for the server to load a folder (default 30 s). */
  catalogWaitMs?: number;
  fetch?: typeof fetch;
}

type QueryValue = string | number | boolean | undefined | null;

export interface OpenCodeV2RequestOptions {
  query?: Record<string, QueryValue>;
  /** Sent as `location[directory]=` (deep object). */
  locationDirectory?: string;
  body?: unknown;
  /** Answers with no `data` envelope (204, or a body that is not wrapped) are returned as `undefined` / as sent. */
  isUnwrapped?: boolean;
  /** Deadline of this call, where the client's own is too short. */
  timeoutMs?: number;
  /** A repeat cannot do the work twice, so a connection error before the answer is retried. A GET always is. */
  isRepeatSafe?: boolean;
}

const serverUsername = 'opencode';
const defaultTimeoutMs = 30_000;
/** Of a whole session at once. Measured on 2.5.1: 81 MB take 0.5 s each way; a small machine is many times slower. */
const transferTimeoutMs = 5 * 60_000;
/** Tries of a call a connection error may repeat: after a server restart the first one can meet the old process's socket. */
const connectionTries = 3;
/** Measured on 2.5.1: a folder is loaded in 0.1-0.4 s, the first one of a server on two busy cores in 3.3 s. */
const defaultCatalogWaitMs = 30_000;
const catalogPollMs = 200;

/**
 * @description `fetchImpl(url, …)`, tried again while it fails before any answer: `fetch` rejects with a `TypeError` for a
 * connection that was refused or reset. A deadline (`TimeoutError`) is not one, and an answer of any status is an answer.
 * `createInit` is called per try, so each try has its own deadline.
 */
export async function fetchWithConnectionRetry(fetchImpl: typeof fetch, url: string, createInit: () => RequestInit, tries = connectionTries): Promise<Response> {
  try {
    return await fetchImpl(url, createInit());
  } catch (error) {
    if (tries <= 1 || !(error instanceof TypeError)) throw error;
    return fetchWithConnectionRetry(fetchImpl, url, createInit, tries - 1);
  }
}

/** @description `?a=1&location[directory]=…` — the query string of a call. */
export function buildOpenCodeV2Query(query: Record<string, QueryValue> = {}, locationDirectory?: string): string {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`);
  }
  if (locationDirectory !== undefined) parts.push(`location%5Bdirectory%5D=${encodeURIComponent(locationDirectory)}`);
  return parts.length === 0 ? '' : `?${parts.join('&')}`;
}

/** @description The `authorization` header value for a server password. */
export function getOpenCodeV2Authorization(password: string): string {
  return `Basic ${Buffer.from(`${serverUsername}:${password}`).toString('base64')}`;
}

export class OpenCodeV2Client {
  readonly baseUrl: string;
  readonly authorization: string;
  private readonly serverStartedAt: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly catalogWaitMs: number;

  constructor(options: OpenCodeV2ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.authorization = getOpenCodeV2Authorization(options.password);
    this.serverStartedAt = options.serverStartedAt ?? 0;
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.fetchImpl = options.fetch ?? fetch;
    this.catalogWaitMs = options.catalogWaitMs ?? defaultCatalogWaitMs;
  }

  /** @description One call; resolves with `data` of the envelope (or the body as sent with `isUnwrapped`). */
  async request<T>(method: string, path: string, options: OpenCodeV2RequestOptions = {}): Promise<T> {
    const url = `${this.baseUrl}${path}${buildOpenCodeV2Query(options.query, options.locationDirectory)}`;
    const createInit = (): RequestInit => ({
      method,
      headers: { authorization: this.authorization, ...(options.body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs),
    });
    const response = await fetchWithConnectionRetry(this.fetchImpl, url, createInit, method === 'GET' || options.isRepeatSafe ? connectionTries : 1);
    const text = await response.text();
    const parsed = parseJson(text, response.headers.get('content-type'));
    if (!response.ok) {
      const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
      const tag = typeof record._tag === 'string' ? record._tag : null;
      const message = typeof record.message === 'string' ? record.message : text.slice(0, 200);
      throw new OpenCodeV2HttpError(method, path, response.status, tag, message, record);
    }
    if (options.isUnwrapped) return parsed as T;
    if (typeof parsed !== 'object' || parsed === null || !('data' in parsed)) {
      throw new OpenCodeV2HttpError(method, path, response.status, null, `the answer has no data envelope: ${text.slice(0, 200)}`);
    }
    return (parsed as { data: T }).data;
  }

  /** @description One page of a paged list (the whole envelope: `data` + `cursor`). */
  async requestPage<T>(path: string, options: OpenCodeV2RequestOptions = {}): Promise<OpenCodeV2Page<T>> {
    const page = await this.request<OpenCodeV2Page<T>>('GET', path, { ...options, isUnwrapped: true });
    if (!Array.isArray(page?.data)) throw new OpenCodeV2HttpError('GET', path, 200, null, 'the page has no data list');
    return { data: page.data, cursor: page.cursor ?? {} };
  }

  /**
   * @description Every item of a paged list, following `cursor.next` from the first page (its `query`); stops at `maxItems`.
   * A later page carries the first page's filters in its cursor, so only `cursor` (and `limit`) go with it.
   */
  async listAll<T>(path: string, query: Record<string, QueryValue>, maxItems = 1000): Promise<T[]> {
    const items: T[] = [];
    let page = await this.requestPage<T>(path, { query });
    items.push(...page.data);
    while (page.cursor.next && page.data.length > 0 && items.length < maxItems) {
      page = await this.requestPage<T>(path, { query: { cursor: page.cursor.next, limit: query.limit } });
      items.push(...page.data);
    }
    return items.slice(0, maxItems);
  }

  /** @description One method of a plugin's RPC, as registered for `directory`; resolves with its output. */
  async callRpc<TOutput>(rpcId: string, method: string, directory: string, input: object, options: { isRepeatSafe?: boolean } = {}): Promise<TOutput> {
    const answer = await this.request<{ output: TOutput }>('POST', `/api/rpc/${rpcId}/${method}`, {
      locationDirectory: directory,
      body: { input },
      isUnwrapped: true,
      isRepeatSafe: options.isRepeatSafe,
    });
    return answer.output;
  }

  getInfo(): Promise<OpenCodeV2ServerInfo> {
    return this.request<OpenCodeV2ServerInfo>('GET', '/api/info', { isUnwrapped: true });
  }

  /** @description Create a session at `directory` (the body location); `id` makes a retry return the same session. */
  createSession(input: { directory: string; id?: string; parentID?: string; title?: string; model?: OpenCodeV2ModelRef }): Promise<OpenCodeV2SessionInfo> {
    const { directory, ...rest } = input;
    return this.request<OpenCodeV2SessionInfo>('POST', '/api/session', { body: { ...rest, location: { directory } }, isRepeatSafe: input.id !== undefined });
  }

  getSession(sessionId: string): Promise<OpenCodeV2SessionInfo> {
    return this.request<OpenCodeV2SessionInfo>('GET', `/api/session/${encodeURIComponent(sessionId)}`);
  }

  /** @description Name a session. */
  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.request<undefined>('PATCH', `/api/session/${encodeURIComponent(sessionId)}`, { body: { title }, isUnwrapped: true });
  }

  /** @description Put a session away, or bring it back; doing it twice changes nothing. */
  async setSessionArchived(sessionId: string, archived: boolean): Promise<void> {
    await this.request<undefined>('PATCH', `/api/session/${encodeURIComponent(sessionId)}`, { body: { archived }, isUnwrapped: true, isRepeatSafe: true });
  }

  /** @description Delete a session with its sub-agents'; one that is not there is no failure. */
  async deleteSession(sessionId: string): Promise<void> {
    try {
      await this.request<undefined>('DELETE', `/api/session/${encodeURIComponent(sessionId)}`, { isUnwrapped: true, isRepeatSafe: true });
    } catch (error) {
      if (!checkIsOpenCodeV2Error(error, 404, 'SessionNotFoundError')) throw error;
    }
  }

  /** @description The session with its whole history, without its sub-agents' and without what waits in its inbox. */
  exportSession(sessionId: string): Promise<OpenCodeV2SessionTransfer> {
    return this.request<OpenCodeV2SessionTransfer>('GET', `/api/experimental/session/${encodeURIComponent(sessionId)}/export`, { timeoutMs: transferTimeoutMs });
  }

  /**
   * @description Take in a session another server exported, under its own ids and in its own folder (without the location it would
   * land in the server's). Refused where the id is taken (409) or its parent is missing (404).
   */
  async importSession(transfer: OpenCodeV2SessionTransfer): Promise<void> {
    await this.request<OpenCodeV2SessionInfo>('POST', '/api/experimental/session/import', {
      body: { ...transfer, location: { directory: transfer.info.location.directory } },
      timeoutMs: transferTimeoutMs,
    });
  }

  /** @description A new session that carries the whole conversation of this one. */
  forkSession(sessionId: string): Promise<OpenCodeV2SessionInfo> {
    return this.request<OpenCodeV2SessionInfo>('POST', `/api/session/${encodeURIComponent(sessionId)}/fork`, { body: {} });
  }

  /** @description The sessions of one folder (or the children of `parentID`), newest first, every page. */
  listSessions(filter: { directory?: string; parentID?: string; limit?: number }, maxItems?: number): Promise<OpenCodeV2SessionInfo[]> {
    return this.listAll<OpenCodeV2SessionInfo>('/api/session', { directory: filter.directory, parentID: filter.parentID, limit: filter.limit, order: 'desc' }, maxItems);
  }

  /** @description A session's messages, newest first, every page up to `maxItems`. */
  listMessages(sessionId: string, options: { limit?: number; type?: string } = {}, maxItems?: number): Promise<OpenCodeV2Message[]> {
    return this.listAll<OpenCodeV2Message>(`/api/session/${encodeURIComponent(sessionId)}/message`, { limit: options.limit, type: options.type, order: 'desc' }, maxItems);
  }

  /** @description The sessions that run an execution now, by id. */
  getActiveSessions(): Promise<Record<string, { type: string }>> {
    return this.request<Record<string, { type: string }>>('GET', '/api/session/active');
  }

  /**
   * @description The background jobs of the session and of its sub-agents, or of the whole server: those that run, and those that
   * ended and whose report has not arrived yet.
   */
  async listJobs(sessionId?: string): Promise<OpenCodeV2Job[]> {
    const jobs = await this.request<OpenCodeV2Job[]>('GET', '/api/experimental/job', { query: { sessionID: sessionId, descendants: sessionId === undefined ? undefined : true } });
    return jobs.map((job) => (job.status === 'running' && job.time.started < this.serverStartedAt ? { ...job, status: 'lost' } : job));
  }

  /** @description End a background job; its session hears of it as of any other end. One that is over is no failure. */
  async cancelJob(jobId: string): Promise<void> {
    await this.request<undefined>('POST', `/api/experimental/job/${encodeURIComponent(jobId)}/cancel`, { isUnwrapped: true, isRepeatSafe: true });
  }

  /** @description One message of the session's history; `null` when the history does not hold it. */
  async getMessage(sessionId: string, messageId: string): Promise<OpenCodeV2Message | null> {
    try {
      return await this.request<OpenCodeV2Message>('GET', `/api/session/${encodeURIComponent(sessionId)}/message/${encodeURIComponent(messageId)}`);
    } catch (error) {
      if (checkIsOpenCodeV2Error(error, 404, 'MessageNotFoundError')) return null;
      throw error;
    }
  }

  /** @description The items admitted into the session that no execution has taken yet. */
  listInbox(sessionId: string): Promise<OpenCodeV2InboxUser[]> {
    return this.request<OpenCodeV2InboxUser[]>('GET', `/api/session/${encodeURIComponent(sessionId)}/inbox`);
  }

  /** @description Take a waiting item out of the inbox; the server answers 204 also for one it no longer holds. */
  async deleteInboxItem(sessionId: string, inboxId: string): Promise<void> {
    await this.request<undefined>('DELETE', `/api/session/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(inboxId)}`, { isUnwrapped: true });
  }

  /**
   * @description Admit a prompt with the bot's own message id (a retry with the same id returns the same item). It starts a turn only
   * with a `clearance`; without one it waits in the inbox.
   */
  prompt(sessionId: string, input: { id: string; text: string; delivery?: 'steer' | 'queue'; clearance: OpenCodeV2TurnClearance | null }): Promise<OpenCodeV2InboxUser> {
    return this.request<OpenCodeV2InboxUser>('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      body: { id: input.id, text: input.text, delivery: input.delivery ?? 'steer', resume: input.clearance === null ? false : undefined },
      isRepeatSafe: true,
    });
  }

  /** @description Stop the running execution; queued steering input waits (`resume=false`). */
  interrupt(sessionId: string): Promise<{ interrupted: boolean }> {
    return this.request<{ interrupted: boolean }>('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, { query: { resume: 'false' }, isUnwrapped: true });
  }

  /** @description The permissions the session waits for. */
  listPermissions(sessionId: string): Promise<OpenCodeV2PermissionRequest[]> {
    return this.request<OpenCodeV2PermissionRequest[]>('GET', `/api/session/${encodeURIComponent(sessionId)}/permission`);
  }

  /** @description Allow the one call that asks (`once`: nothing is remembered for later calls). */
  async allowPermission(sessionId: string, requestId: string): Promise<void> {
    await this.request<undefined>('POST', `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`, {
      body: { decision: 'once' },
      isUnwrapped: true,
    });
  }

  /** @description The web search providers of a folder. */
  listWebSearchProviders(directory: string): Promise<Array<{ id: string; name: string }>> {
    return this.request<Array<{ id: string; name: string }>>('GET', '/api/websearch/provider', { locationDirectory: directory });
  }

  /** @description The forms of a folder that wait, as the server sends them: of its sessions, and of `global`. */
  listForms(directory: string): Promise<unknown[]> {
    return this.request<unknown[]>('GET', '/api/form', { locationDirectory: directory });
  }

  /** @description How a form stands; the server keeps a closed one for 10 minutes. */
  private async getFormState(sessionId: string, formId: string, locationDirectory?: string): Promise<OpenCodeV2FormState> {
    const form = await this.request<{ state: OpenCodeV2FormState }>('GET', `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}`, { locationDirectory });
    return form.state;
  }

  /**
   * @description Answer a form: each field's value by its key. A repeat that finds this very answer taken already is no failure.
   * A form of `global` is found by its folder.
   */
  async replyForm(sessionId: string, formId: string, answer: Record<string, FormValue>, options: { locationDirectory?: string } = {}): Promise<void> {
    try {
      await this.request<undefined>('POST', `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`, {
        body: { answer },
        locationDirectory: options.locationDirectory,
        isUnwrapped: true,
        isRepeatSafe: true,
      });
    } catch (error) {
      if (!checkIsOpenCodeV2Error(error, 409, 'FormAlreadySettledError')) throw error;
      const state = await this.getFormState(sessionId, formId, options.locationDirectory);
      if (state.status !== 'answered' || !isDeepStrictEqual(state.answer, answer)) throw error;
    }
  }

  /**
   * @description Cancel a form. With a `message` the asker reads it and goes on; without one a built-in question ends the turn.
   * A form of `global` is found by its folder.
   */
  async cancelForm(sessionId: string, formId: string, options: { message?: string; locationDirectory?: string } = {}): Promise<void> {
    await this.request<undefined>('DELETE', `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}`, {
      query: { message: options.message },
      locationDirectory: options.locationDirectory,
      isUnwrapped: true,
      isRepeatSafe: true,
    });
  }

  /** @description The environment the session's shell commands run in, replaced whole. */
  async setSessionEnvironment(sessionId: string, variables: Record<string, string>): Promise<void> {
    await this.request<undefined>('PUT', `/api/session/${encodeURIComponent(sessionId)}/environment`, { body: { variables }, isUnwrapped: true });
  }

  /** @description The tool servers of a folder's loaded instance. */
  listToolServers(directory: string): Promise<OpenCodeV2ToolServer[]> {
    return this.request<OpenCodeV2ToolServer[]>('GET', '/api/mcp', { locationDirectory: directory });
  }

  /** @description Add a tool server to a folder's loaded instance, or replace the one of that name. */
  async putToolServer(directory: string, name: string, config: OpenCodeV2RemoteToolServerConfig): Promise<void> {
    await this.request<undefined>('PUT', `/api/experimental/mcp/${encodeURIComponent(name)}`, { locationDirectory: directory, body: { config }, isUnwrapped: true });
  }

  /** @description Set the session's model (and variant = effort) for its next steps. */
  async setModel(sessionId: string, model: OpenCodeV2ModelRef): Promise<void> {
    await this.request<undefined>('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, { body: { model }, isUnwrapped: true });
  }

  /**
   * @description The chat models a folder may use (the catalog of the topic model picker and `/workers`); no folder = the
   * server's own. The server loads a folder on its first request, and until that is done it answers no models, then its built-in ones
   * alone: how long it does depends on the machine, so the list is read only once the folder's plugins are listed, which the config's
   * models come with. Not loaded within `catalogWaitMs` → an error: with a part of the list a caller would take a built-in model for
   * the one the person configured.
   *
   * That holds for a folder's FIRST load. While the server loads one anew (a plugin or the list of plugins changed), the plugins stay
   * listed and the config's models are missing, some 100 ms or as long as a plugin takes to start, and no read tells: a model missing
   * here may be there a moment later. So the adapter reads the list once more where something is missing (`listEnabledChatModels`), and
   * gives a conversation's model up only after a prompt: that alone waits for the end of it (`postInput`).
   */
  async listModels(directory?: string): Promise<OpenCodeV2ModelInfo[]> {
    const deadline = Date.now() + this.catalogWaitMs;
    let isLoaded = await this.checkIsFolderLoaded(directory);
    while (!isLoaded && Date.now() < deadline) {
      await sleep(catalogPollMs);
      isLoaded = await this.checkIsFolderLoaded(directory);
    }
    if (!isLoaded) throw new Error(`OpenCode has not finished loading ${directory ?? 'its own folder'} after ${this.catalogWaitMs / 1000} s`);
    return this.request<OpenCodeV2ModelInfo[]>('GET', '/api/model', { locationDirectory: directory });
  }

  /**
   * @description The model a session of the folder runs when none was chosen; `null` when the server has none. Of a folder still being
   * loaded it is a built-in one, so ask after {@link listModels}; of one being loaded anew too, so it is for showing, not for setting.
   */
  getDefaultModel(directory: string | undefined): Promise<OpenCodeV2ModelInfo | null> {
    return this.request<OpenCodeV2ModelInfo | null>('GET', '/api/model/default', { locationDirectory: directory });
  }

  /** @description The agents of a loaded folder, first the one a session without its own runs. */
  listAgents(directory: string): Promise<OpenCodeV2Agent[]> {
    return this.request<OpenCodeV2Agent[]>('GET', '/api/agent', { locationDirectory: directory });
  }

  /** @description The provider's models that the person's config, of the folder or for all of them, names as the one to run. */
  async listConfigModelIds(providerId: string, directory: string | undefined): Promise<string[]> {
    const documents = await this.request<OpenCodeV2ConfigDocument[]>('GET', '/api/config', { locationDirectory: directory, isUnwrapped: true });
    return documents.flatMap(({ info }) => (info?.model?.providerID === providerId ? [info.model.model] : []));
  }

  getContextUsage(sessionId: string): Promise<OpenCodeV2ContextUsage> {
    return this.request<OpenCodeV2ContextUsage>('GET', `/api/experimental/session/${encodeURIComponent(sessionId)}/context/usage`);
  }

  /** On a folder's first load the server lists its plugins, the built-in ones among them, only after it has started them all. */
  private async checkIsFolderLoaded(directory: string | undefined): Promise<boolean> {
    const plugins = await this.request<readonly unknown[]>('GET', '/api/plugin', { locationDirectory: directory });
    return plugins.length > 0;
  }
}

function parseJson(text: string, contentType: string | null): unknown {
  if (!text) return undefined;
  if (contentType !== null && !contentType.includes('json')) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
