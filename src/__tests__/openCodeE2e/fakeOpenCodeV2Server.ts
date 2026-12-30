/**
 * @description A stand-in for the OpenCode 2 server in the flows and unit tests, beside V1's `fakeOpenCodeServer.ts`. Its
 * answers have the shapes recorded from the pinned binary through the live harness (`openCodeV2Harness/`). It serves the base
 * the bot calls so far:
 *
 *   • `GET /api/info` — the version (the pin unless a test says otherwise);
 *   • `POST /api/session`, `GET /api/session?directory=&parentID=`, `GET /api/session/:id`, `GET /api/session/active`;
 *   • `POST /api/session/:id/prompt` (the item waits in the inbox until a test delivers it: `session.inbox.delivered`
 *     puts it into the session's history; an id posted again keeps its first item, one of another session is a 409),
 *     `GET …/inbox`, `DELETE …/inbox/:id`,
 *     `POST …/interrupt`, `GET …/permission`, `POST …/permission/:r/reply`, `PUT …/environment`;
 *   • `PATCH /api/session/:id` (the title, `archived`: an archived conversation is listed and takes prompts all the same),
 *     `DELETE /api/session/:id` (with its sub-agents'), `GET /api/experimental/session/:id/export` and
 *     `POST /api/experimental/session/import` (an id or a message id that is taken: 409; a missing parent: 404; without a
 *     `location` it lands in the server's own folder; the update time is renewed, the archive time kept), `POST …/fork`, `POST …/model`, `GET …/message`, `GET …/message/:id`, `GET …/context/usage`;
 *   • `GET /api/experimental/job` (`sessionID`, `descendants`, `status`) and `POST …/job/:id/cancel`: a cancelled job is listed until its
 *     report has arrived, which then starts a turn; a deleted session takes its jobs along;
 *   • `GET /api/mcp`, `PUT /api/experimental/mcp/:server` — the tool servers added to a folder at runtime;
 *   • `GET /api/form` — the forms of a folder that wait; `POST /api/session/:id/form/:f/reply`, `DELETE …/form/:f` (`:id` is
 *     `global` for a tool server's own), each answered once, with the event the server sends for it; `GET …/form/:f` — how it ended;
 *   • `GET /api/websearch/provider` — the web search providers;
 *   • `GET /api/model` and `…/default` — the catalog, for the folder of `location[directory]` or the server's own;
 *   • `GET /api/agent` — the agent a conversation without its own runs, with no model of its own;
 *   • `GET /api/config` — one document of the person's config, with the model a test gives it;
 *   • `GET /api/plugin` — the plugins of a folder, none while a test says the folder is still being loaded; while it is loaded or
 *     reloaded ({@link FakeOpenCodeV2Server.setReloading}), a new prompt gets its answer only once that is over;
 *   • `/api/integration*`, `/api/credential*` — with `isSigningIn`, the accounts of `fakeOpenCodeV2SignIns.ts`: a provider
 *     that needs a login lists no model in a store that has none. Without it `GET` of the two lists says that every provider of
 *     the catalog is signed in;
 *   • `GET /api/event` — the stream, its `server.connected` frame and whatever a test emits;
 *   • `POST /api/rpc/charness/:method` — the Charness plugin ({@link FakeCharnessPlugin}): `ping`, `compact` (the item waits
 *     in the inbox until a test starts it), `setSessionFlags`, `takeSkillsGivenTwiceNote`, `setWebSearchDefault`.
 *
 * One fake stands for the servers of every store (`x-fake-data-home` tells them apart, `fakeOpenCodeV2SignIns.ts`): each has its
 * own conversations and event streams ({@link FakeOpenCodeV2StoreData}), so one started on an account is unknown to the others, and
 * a database that lists them (`fakeOpenCodeV2StoreDatabase.ts`).
 * The catalog, the plugins and the tool servers are the same for all of them.
 *
 * It refuses what the real server would silently ignore: a folder given any other way than the API's (`location` in the body,
 * `location[directory]` in the query) is answered `400`. An `/api/*` route that is not modelled is `404` AND listed in
 * `unhandled`, so a test can assert the bot asked for nothing the fake does not know. Any other path answers a web page, as
 * the real server does. Loopback only.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { pinnedOpenCodeV2Version } from '../../openCodeV2/pin';
import { writeFakeStoreDatabase } from './fakeOpenCodeV2StoreDatabase';
import { createFakeOpenCodeV2SignIns, fakeStoreHeaderName, type FakeOpenCodeV2SignIns } from './fakeOpenCodeV2SignIns';

export interface FakeOpenCodeV2Model {
  providerID: string;
  id: string;
  name?: string;
  type?: string;
  enabled?: boolean;
  variants?: string[];
}

export interface FakeOpenCodeV2Session {
  id: string;
  directory: string;
  parentID?: string;
  title?: string;
  created: number;
  /** As the creation time unless named. */
  updated?: number;
  /** When its last turn began and ended; an import keeps them, while it renews the update time. */
  busy?: number;
  idle?: number;
  /** Since when it is put away. */
  archived?: number;
  /** The model it was created on or switched to. */
  model?: FakeOpenCodeV2ModelRef;
}

export interface FakeOpenCodeV2InboxItem {
  id: string;
  sessionID: string;
  text: string;
  resume: boolean;
  /** Of a sub-agent's report, which a test puts into its parent's inbox, or of a compaction the plugin was asked for. */
  type?: 'synthetic' | 'compaction';
  payload?: { text?: string; metadata?: Record<string, unknown> };
}

/** A background job, by default a command of the session's agent. */
export interface FakeOpenCodeV2Job {
  id: string;
  sessionID: string;
  kind: 'shell' | 'subagent' | 'image' | 'video' | 'codemode';
  status: 'running' | 'completed' | 'error' | 'cancelled';
  command?: string;
  /** When it began; default: now. */
  startedAt?: number;
}

export interface FakeOpenCodeV2ToolServer {
  config: Record<string, unknown>;
  status: string;
}

/** The Charness plugin of the server's folders, as a test sets it up and reads it. */
export interface FakeCharnessPlugin {
  /** `false`: every call answers `rpc.unavailable`, as before the folder's plugins loaded. */
  isLoaded: boolean;
  readonly calls: Array<{ method: string; directory: string; input: Record<string, unknown> }>;
  /** What the next calls of `compact` answer instead of taking the compaction in, in order. */
  readonly compactRefusals: Array<{ type: string; message?: string; data?: Record<string, unknown> }>;
  /** By session id; a note is given once. */
  readonly skillsNotes: Map<string, unknown>;
}

/** A form as the server lists it: a built-in question, or a tool server's request. */
export interface FakeOpenCodeV2Form {
  id: string;
  sessionID: string;
  title?: string;
  metadata?: Record<string, unknown>;
  fields: Array<Record<string, unknown>>;
}

/** How a form ended: answered, or cancelled with what the asker is told. */
export interface FakeOpenCodeV2FormEnd {
  answer?: Record<string, unknown>;
  cancelMessage?: string | null;
}

export interface FakeOpenCodeV2Request {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  /** The data home of the store whose server was asked; `''`: an operator's own server. */
  store: string;
}

export interface FakeOpenCodeV2ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface FakeOpenCodeV2Options {
  password: string;
  version?: string;
  models?: FakeOpenCodeV2Model[];
  /** The stores have logins of their own and the providers of `fakeOpenCodeV2SignIns.ts` need one. */
  isSigningIn?: boolean;
  /**
   * An interrupted session no longer runs, and a sub-agent's report then starts its parent's turn, as on the real server (measured:
   * 15–51 ms later). Without it a test alone says what runs.
   */
  isEndingInterrupted?: boolean;
  /** The data home of the store that the fields of the fake itself are of; `''`, an operator's own server, unless named. */
  defaultStore?: string;
}

/** The conversations of one store, which its server alone knows. */
export interface FakeOpenCodeV2StoreData {
  readonly sessions: FakeOpenCodeV2Session[];
  /** What was prompted and no test has delivered yet; `resume`: whether any of its posts starts a turn. */
  readonly inbox: FakeOpenCodeV2InboxItem[];
  /** The sessions `GET /api/session/active` reports. */
  readonly activeSessionIds: Set<string>;
  /** The permissions a session waits for, by session id. */
  readonly permissions: Map<string, Array<{ id: string; action: string }>>;
  /** The shell environment each session was given, by session id. */
  readonly environments: Map<string, Record<string, unknown>>;
  /** A session's stored messages, oldest first, by session id. */
  readonly messages: Map<string, Array<Record<string, unknown>>>;
  /** The jobs that run in the background, and those that ended and have not reported yet. */
  readonly jobs: FakeOpenCodeV2Job[];
  /** Send one event to every open stream of the store's server. */
  emit(type: string, data: Record<string, unknown>, directory?: string): void;
}

/** What the server keeps besides, for its own answers. */
interface FakeStoreState extends FakeOpenCodeV2StoreData {
  readonly streams: Set<http.ServerResponse>;
  /** Every prompt taken in, by its id: what a repeated post and a delivery are answered from. */
  readonly admitted: Map<string, FakeOpenCodeV2InboxItem>;
  /** The conversations its database lists, as they were written last. */
  writtenRows: string;
}

/** How a call fails ({@link FakeOpenCodeV2Server.failCalls}). */
export type FakeCallFailure = number | 'noAnswer' | 'unreachable';

/** Its own conversations are those of the default store. */
export interface FakeOpenCodeV2Server extends FakeOpenCodeV2StoreData {
  readonly url: string;
  readonly requests: FakeOpenCodeV2Request[];
  /** `METHOD /path` of every `/api/*` call the fake does not model. */
  readonly unhandled: string[];
  /** The conversations of the store with this data home. */
  getStoreData(dataHome: string): FakeOpenCodeV2StoreData;
  /** Those of the store that has the session (of two copies the one not archived), the default one first and when none has it. */
  findStoreOf(sessionId: string): FakeOpenCodeV2StoreData;
  /** Bring the stores' databases up to what a test put into `sessions` itself; the server's own changes and every call do it anyway. */
  syncStores(): void;
  /** The tool servers added at runtime: folder → name → server. */
  readonly toolServers: Map<string, Map<string, FakeOpenCodeV2ToolServer>>;
  /** What a tool server added from now on reports (`connected` unless a test says otherwise). */
  setToolServerStatus(status: string): void;
  /** Hold the prompts from now on, before anything is done with them; the returned function lets them go on. */
  holdPrompts(): () => void;
  /** The same for the forks. */
  holdForks(): () => void;
  /** The same for the calls whose `METHOD /path` matches; with `store`, on that store's server only. */
  holdCalls(route: RegExp, store?: string): () => void;
  /** Keep the answers of the inbox reads from now on, taken when asked; the returned function sends them. */
  holdInboxReads(): () => void;
  /** The same for the model switches, each done when asked. */
  holdModelAnswers(): () => void;
  /** End every open event stream, of every store, as a dropped connection does. */
  dropStreams(): void;
  /** How many event streams are open. */
  countStreams(): number;
  /** What `/api/info` answers from now on: the server behind the URL was swapped. */
  setVersion(version: string): void;
  /**
   * What `/api/model` lists from now on, in this order: the real server puts its built-in models ahead of the config's. With a folder,
   * in that folder only (its own config names more).
   */
  setModels(models: FakeOpenCodeV2Model[], directory?: string): void;
  /** Folders are being loaded from now on (no plugin is listed yet), or are loaded, as at the start. */
  setLoading(isLoading: boolean): void;
  /**
   * Loaded folders are being reloaded from now on, as after a change of `plugins` or of the Charness plugin's files: the plugins stay
   * listed, only `builtInModels` are, the first of them as the default, and no plugin answers a call. `null`: it is over.
   */
  setReloading(builtInModels: FakeOpenCodeV2Model[] | null): void;
  /** What `/api/model/default` answers (`null`: none); until then, and with `undefined`, the first enabled model. */
  setDefaultModel(model: FakeOpenCodeV2ModelRef | null | undefined): void;
  /** The model the person's config names (`null`: none, as at the start). It changes no default: {@link setDefaultModel} does. */
  setConfigModel(model: FakeOpenCodeV2ModelRef | null): void;
  /**
   * Fail every call whose `METHOD /path` matches from now on: answered with the HTTP status and not done, or the connection
   * closed without an answer, the call done (`noAnswer`) or not (`unreachable`); with `body`, only a call whose body matches it, with `count` only the first so many, and with `after` only those behind the first so many. The returned function ends it.
   */
  failCalls(route: RegExp, failure: FakeCallFailure, options?: { body?: RegExp; count?: number; after?: number }): () => void;
  readonly plugin: FakeCharnessPlugin;
  readonly signIns: FakeOpenCodeV2SignIns;
  /** A form starts to wait in the folder, and the server says so; resolves its id. */
  askForm(form: Omit<FakeOpenCodeV2Form, 'id'> & { id?: string }, directory: string): string;
  /** A form ends as another client would end it: the event goes out, nothing is asked of the bot. */
  settleForm(formId: string, end: FakeOpenCodeV2FormEnd): void;
  /** The server forgot its forms, as a restarted one has: nothing is said about it. */
  dropForms(): void;
  /** How each settled form ended, by its id. */
  readonly formEnds: Map<string, FakeOpenCodeV2FormEnd>;
  /** Send one event: about a session to its store's streams ({@link findStoreOf}), any other to all of them. */
  emit(type: string, data: Record<string, unknown>, directory?: string): void;
  close(): Promise<void>;
}

/** What is held, by the route it is held for; with a `store`, on that store's server only. */
type FakeHolds = Map<RegExp, { store: string | undefined; waiting: Array<() => void> }>;

/** The context window `/context/usage` reports. */
const contextWindowLimit = 200_000;
/** How long the report of an interrupted sub-agent takes to its parent. */
const reportDelayMs = 30;

const defaultModels: FakeOpenCodeV2Model[] = [{ providerID: 'openai', id: 'gpt-5.4', name: 'GPT-5.4', variants: ['low', 'high'] }];

function createId(prefix: string): string {
  return `${prefix}_${randomBytes(13).toString('hex')}`;
}

function readBody(request: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/** @description Start the fake on a free loopback port. */
export async function startFakeOpenCodeV2Server(options: FakeOpenCodeV2Options): Promise<FakeOpenCodeV2Server> {
  let version = options.version ?? pinnedOpenCodeV2Version;
  const authorization = `Basic ${Buffer.from(`opencode:${options.password}`).toString('base64')}`;
  let models = options.models ?? defaultModels;
  const folderModels = new Map<string, FakeOpenCodeV2Model[]>();
  let isLoading = false;
  /** While folders are being reloaded: the only models listed. */
  let builtInModels: FakeOpenCodeV2Model[] | null = null;
  /** The prompts that wait until the folders are loaded. */
  const waitingForLoad: Array<() => void> = [];
  const requests: FakeOpenCodeV2Request[] = [];
  const unhandled: string[] = [];
  const stores = new Map<string, FakeStoreState>();
  /** The calls held from now on, by the route they are held for. */
  const holds: FakeHolds = new Map();
  /** The answers kept from now on, by the route they are kept for. */
  const answerHolds: FakeHolds = new Map();
  const toolServers = new Map<string, Map<string, FakeOpenCodeV2ToolServer>>();
  let toolServerStatus = 'connected';
  /** The forms that wait, with their folder and the store of their session. */
  const forms = new Map<string, { form: FakeOpenCodeV2Form; directory: string; store: FakeOpenCodeV2StoreData }>();
  const formEnds = new Map<string, FakeOpenCodeV2FormEnd>();
  let url = '';
  /** `undefined`: the first enabled model. */
  let defaultModel: FakeOpenCodeV2ModelRef | null | undefined;
  let configModel: FakeOpenCodeV2ModelRef | null = null;
  const signIns = createFakeOpenCodeV2SignIns(() => url);
  const getStore = (request: http.IncomingMessage) => [request.headers[fakeStoreHeaderName] ?? ''].flat()[0];
  const plugin: FakeCharnessPlugin = { isLoaded: true, calls: [], compactRefusals: [], skillsNotes: new Map() };
  const failures = new Set<{ route: RegExp; failure: FakeCallFailure; body?: RegExp; count: number; after: number }>();
  /** The calls that are done and get no answer. */
  const unanswered = new WeakSet<http.ServerResponse>();

  const answerJson = (response: http.ServerResponse, status: number, body: unknown) => {
    if (unanswered.has(response)) {
      response.destroy();
      return;
    }
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  const answerError = (response: http.ServerResponse, status: number, tag: string, message: string) => answerJson(response, status, { _tag: tag, message });
  function getStoreData(dataHome: string): FakeStoreState {
    let data = stores.get(dataHome);
    if (!data) {
      data = { sessions: [], inbox: [], activeSessionIds: new Set(), permissions: new Map(), environments: new Map(), messages: new Map(), jobs: [], streams: new Set(), admitted: new Map(), writtenRows: '[]', emit: (...event) => emitTo(getStoreData(dataHome), ...event) };
      stores.set(dataHome, data);
    }
    return data;
  }
  const defaultData = getStoreData(options.defaultStore ?? '');
  const findStoreOf = (sessionId: string): FakeStoreState => {
    const holders = [...stores.values()].filter((data) => data.sessions.some((session) => session.id === sessionId));
    const live = holders.find((data) => data.sessions.some((session) => session.id === sessionId && session.archived === undefined));
    return live ?? holders[0] ?? defaultData;
  };

  function syncStores(): void {
    for (const [dataHome, data] of stores) {
      const rows = data.sessions.map((session) => [session.id, session.directory, session.parentID ?? null, session.title ?? null, session.created, session.updated ?? session.created, session.busy ?? null, session.idle ?? null, session.archived ?? null]);
      const written = JSON.stringify(rows);
      if (written === data.writtenRows) continue;
      writeFakeStoreDatabase(dataHome, (database) => {
        database.exec('DELETE FROM session_v2');
        const insert = database.prepare('INSERT INTO session_v2 (id, directory, parent_id, title, time_created, time_updated, time_busy, time_idle, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
        for (const row of rows) insert.run(...row);
      });
      data.writtenRows = written;
    }
  }

  const sendFrame = (response: http.ServerResponse, event: Record<string, unknown>) => response.write(`data: ${JSON.stringify(event)}\n\n`);
  const getSessionInfo = (session: FakeOpenCodeV2Session) => ({
    id: session.id,
    projectID: 'fake-project',
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: session.created, updated: session.updated ?? session.created, ...(session.busy === undefined ? {} : { busy: session.busy }), ...(session.idle === undefined ? {} : { idle: session.idle }), ...(session.archived === undefined ? {} : { archived: session.archived }) },
    ...(session.title === undefined ? {} : { title: session.title }),
    ...(session.parentID === undefined ? {} : { parentID: session.parentID }),
    ...(session.model === undefined ? {} : { model: session.model }),
    location: { directory: session.directory },
  });
  const checkIsFolder = (directory: string) => fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory() === true;
  const answerUnknownLocation = (response: http.ServerResponse, directory: string) => answerError(response, 404, 'LocationNotFoundError', `Location not found: ${directory}`);

  const getModelInfo = (model: FakeOpenCodeV2Model) => ({
    id: model.id,
    modelID: model.id,
    providerID: model.providerID,
    ...(model.type === undefined ? {} : { type: model.type }),
    name: model.name ?? model.id,
    variants: (model.variants ?? []).map((id) => ({ id })),
    status: 'active',
    enabled: model.enabled ?? true,
    limit: { context: contextWindowLimit, output: 32_000 },
  });

  /** `GET /api/credential` and `GET /api/integration` of a fake with no accounts of its own: a login for each provider of the catalog. */
  function handleSignedInLists(response: http.ServerResponse, route: string): boolean {
    const providers = [...new Set(models.map((model) => model.providerID))];
    if (route === 'GET /api/credential') answerJson(response, 200, { data: providers.map((id) => ({ id: `cred_${id}`, integrationID: id, label: id, active: true })) });
    else if (route === 'GET /api/integration') {
      const listed = providers.map((id) => ({ id, name: id, methods: [], connections: [{ type: 'credential', id: `cred_${id}`, label: id }] }));
      answerJson(response, 200, { location: {}, data: listed });
    } else return false;
    return true;
  }

  /** `GET /api/model` and `GET /api/model/default`. */
  function handleModels(response: http.ServerResponse, query: Record<string, string>, isDefault: boolean, store: string): void {
    if (query.directory !== undefined) return answerError(response, 400, 'InvalidRequestError', 'a folder view takes location[directory]');
    const directory = query['location[directory]'] ?? process.cwd();
    if (!checkIsFolder(directory)) return answerUnknownLocation(response, directory);
    const known = builtInModels ?? folderModels.get(directory) ?? models;
    const listed = known.filter((model) => !options.isSigningIn || signIns.checkIsUsable(store, model.providerID)).map(getModelInfo);
    const chosen = defaultModel === undefined || builtInModels !== null
      ? listed.find((model) => model.enabled)
      : listed.find((model) => model.providerID === defaultModel?.providerID && model.id === defaultModel.id);
    answerJson(response, 200, { location: { directory }, data: isDefault ? chosen ?? null : listed });
  }

  /** `GET /api/plugin`. */
  function handlePlugins(response: http.ServerResponse, query: Record<string, string>): void {
    if (query.directory !== undefined) return answerError(response, 400, 'InvalidRequestError', 'a folder view takes location[directory]');
    const directory = query['location[directory]'] ?? process.cwd();
    if (!checkIsFolder(directory)) return answerUnknownLocation(response, directory);
    const listed = isLoading ? [] : [{ id: 'opencode.config.policy', source: { type: 'builtin' }, features: { server: true }, state: { status: 'active' } }];
    answerJson(response, 200, { location: { directory }, data: listed });
  }

  /** The model of a body, as a session stores it. */
  function readModelRef(body: unknown): FakeOpenCodeV2ModelRef | undefined {
    const model: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'model') : undefined;
    if (typeof model !== 'object' || model === null) return undefined;
    const providerID: unknown = Reflect.get(model, 'providerID');
    const id: unknown = Reflect.get(model, 'id');
    const variant: unknown = Reflect.get(model, 'variant');
    if (typeof providerID !== 'string' || typeof id !== 'string') return undefined;
    return { providerID, id, ...(typeof variant === 'string' ? { variant } : {}) };
  }

  function handleCreateSession(response: http.ServerResponse, { sessions }: FakeStoreState, body: unknown): void {
    const record = typeof body === 'object' && body !== null ? body : {};
    const location: unknown = Reflect.get(record, 'location');
    const directory: unknown = typeof location === 'object' && location !== null ? Reflect.get(location, 'directory') : undefined;
    if (typeof directory !== 'string') return answerError(response, 400, 'InvalidRequestError', 'a session is created with location.directory');
    if (!checkIsFolder(directory)) return answerUnknownLocation(response, directory);
    const id: unknown = Reflect.get(record, 'id');
    const title: unknown = Reflect.get(record, 'title');
    let session = sessions.find((entry) => entry.id === id);
    if (!session) {
      const model = readModelRef(body);
      session = { id: typeof id === 'string' ? id : createId('ses'), directory, created: Date.now(), ...(typeof title === 'string' ? { title } : {}), ...(model ? { model } : {}) };
      sessions.push(session);
      syncStores();
    }
    answerJson(response, 200, { data: getSessionInfo(session) });
  }

  /** A copy of the session with its history under new ids, as the server forks one. */
  function handleFork(response: http.ServerResponse, { sessions, messages }: FakeStoreState, source: FakeOpenCodeV2Session): void {
    const fork: FakeOpenCodeV2Session = { ...source, id: createId('ses'), created: Date.now(), title: `${source.title ?? 'Session'} (fork #1)` };
    sessions.push(fork);
    messages.set(fork.id, (messages.get(source.id) ?? []).map((message) => ({ ...message, id: createId('msg') })));
    syncStores();
    answerJson(response, 200, { data: getSessionInfo(fork) });
  }

  /** The session goes with its sub-agents', and with all that was theirs. */
  function deleteSession(data: FakeStoreState, sessionId: string): void {
    const children = data.sessions.filter((session) => session.parentID === sessionId);
    for (const child of children) deleteSession(data, child.id);
    data.sessions.splice(data.sessions.findIndex((session) => session.id === sessionId), 1);
    data.inbox.splice(0, Infinity, ...data.inbox.filter((item) => item.sessionID !== sessionId));
    for (const [id, item] of data.admitted) if (item.sessionID === sessionId) data.admitted.delete(id);
    data.messages.delete(sessionId);
    data.activeSessionIds.delete(sessionId);
    data.jobs.splice(0, Infinity, ...data.jobs.filter((job) => job.sessionID !== sessionId));
  }

  const getJobInfo = (job: FakeOpenCodeV2Job) => ({ ...job, time: { started: job.startedAt ?? Date.now() } });

  function handleJobs(response: http.ServerResponse, { jobs, sessions }: FakeStoreState, { sessionID, descendants, status }: Record<string, string>): void {
    if (sessionID !== undefined && !sessions.some((session) => session.id === sessionID)) return answerError(response, 404, 'SessionNotFoundError', `Session not found: ${sessionID}`);
    const checkIsOf = (id: string | undefined): boolean => id === sessionID || (descendants === 'true' && id !== undefined && checkIsOf(sessions.find((session) => session.id === id)?.parentID));
    const data = jobs.filter((job) => (sessionID === undefined || checkIsOf(job.sessionID)) && (status === undefined || job.status === status));
    answerJson(response, 200, { data: data.map(getJobInfo) });
  }

  /** The job ends at once and its session hears of it a moment later, which starts a turn. */
  function handleJobCancel(response: http.ServerResponse, data: FakeStoreState, jobId: string): void {
    const job = data.jobs.find((entry) => entry.id === jobId);
    if (job?.status === 'running') {
      job.status = 'cancelled';
      data.emit('experimental.job.updated', { info: getJobInfo(job) });
      setTimeout(() => {
        const index = data.jobs.indexOf(job);
        if (index < 0) return;
        data.jobs.splice(index, 1);
        const report = { id: createId('msg'), type: 'synthetic', text: '<background-result state="cancelled">', metadata: { source: job.kind, jobID: job.id, state: 'cancelled' }, time: { created: Date.now() } };
        data.messages.set(job.sessionID, [...(data.messages.get(job.sessionID) ?? []), report]);
        data.activeSessionIds.add(job.sessionID);
      }, reportDelayMs);
    }
    if (unanswered.has(response)) return void response.destroy();
    response.writeHead(204);
    response.end();
  }

  function handleImport(response: http.ServerResponse, { sessions, messages }: FakeStoreState, body: unknown): void {
    const { info, messages: history, location } = body as {
      info: { id: string; parentID?: string; title?: string; model?: FakeOpenCodeV2ModelRef; time: { created: number; archived?: number; busy?: number; idle?: number } };
      messages: Array<Record<string, unknown>>;
      location?: { directory: string };
    };
    if (sessions.some((session) => session.id === info.id)) return answerError(response, 409, 'ConflictError', `Session already exists: ${info.id}`);
    if (info.parentID !== undefined && !sessions.some((session) => session.id === info.parentID)) {
      return answerError(response, 404, 'SessionNotFoundError', `Session not found: ${info.parentID}`);
    }
    const takenIds = new Set([...messages.values()].flat().map((message) => message.id));
    if (history.some((message) => takenIds.has(message.id))) return answerError(response, 409, 'ConflictError', 'Session messages already exist');
    const { id, parentID, title, model, time } = info;
    const session: FakeOpenCodeV2Session = {
      id,
      directory: location?.directory ?? process.cwd(),
      created: time.created,
      updated: Date.now(),
      ...(parentID === undefined ? {} : { parentID }),
      ...(title === undefined ? {} : { title }),
      ...(model === undefined ? {} : { model }),
      ...(time.busy === undefined ? {} : { busy: time.busy }),
      ...(time.idle === undefined ? {} : { idle: time.idle }),
      ...(time.archived === undefined ? {} : { archived: time.archived }),
    };
    sessions.push(session);
    messages.set(id, history);
    syncStores();
    answerJson(response, 200, { data: getSessionInfo(session) });
  }

  function emitTo(store: FakeStoreState, type: string, data: Record<string, unknown>, directory?: string): void {
    const event = { id: createId('evt'), created: Date.now(), type, ...(directory === undefined ? {} : { location: { directory } }), data };
    if (type === 'session.inbox.delivered') keepDelivered(store, data);
    for (const stream of store.streams) sendFrame(stream, event);
  }

  const emit = (type: string, data: Record<string, unknown>, directory?: string): void => {
    if (typeof data.sessionID === 'string') emitTo(findStoreOf(data.sessionID), type, data, directory);
    else for (const store of stores.values()) emitTo(store, type, data, directory);
  };

  function settleForm(formId: string, end: FakeOpenCodeV2FormEnd): void {
    const waiting = forms.get(formId);
    if (!waiting) return;
    forms.delete(formId);
    formEnds.set(formId, end);
    const ids = { id: formId, sessionID: waiting.form.sessionID };
    if (end.answer) waiting.store.emit('form.replied', { ...ids, answer: end.answer }, waiting.directory);
    else waiting.store.emit('form.cancelled', ids, waiting.directory);
  }

  /** `POST …/form/:f/reply`, `GET` and `DELETE …/form/:f`, of a session or of `global` (a folder's own). */
  function handleForm(response: http.ServerResponse, method: string, sessionId: string, formId: string, isReply: boolean, query: Record<string, string>, body: unknown): boolean {
    if (method !== (isReply ? 'POST' : 'DELETE') && (isReply || method !== 'GET')) return false;
    const waiting = forms.get(formId);
    const end = formEnds.get(formId);
    if (sessionId === 'global' && query['location[directory]'] === undefined) {
      answerError(response, 400, 'InvalidRequestError', 'a form of `global` takes location[directory]');
    } else if (method === 'GET' && end) {
      const cancelled = { status: 'cancelled', ...(typeof end.cancelMessage !== 'string' ? {} : { message: end.cancelMessage }) };
      answerJson(response, 200, { data: { id: formId, sessionID: sessionId, state: end.answer ? { status: 'answered', answer: end.answer } : cancelled } });
    } else if (end) answerError(response, 409, 'FormAlreadySettledError', `Form already settled: ${formId}`);
    else if (!waiting || waiting.form.sessionID !== sessionId) answerError(response, 404, 'FormNotFoundError', `Form not found: ${formId}`);
    else if (method === 'GET') answerJson(response, 200, { data: { ...waiting.form, state: { status: 'pending' } } });
    else {
      const answer: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'answer') : undefined;
      if (isReply && (typeof answer !== 'object' || answer === null)) answerError(response, 400, 'FormInvalidAnswerError', 'answer is required');
      else {
        if (unanswered.has(response)) response.destroy();
        else response.writeHead(204).end();
        settleForm(formId, isReply ? { answer: { ...(answer as object) } } : { cancelMessage: query.message ?? null });
      }
    }
    return true;
  }

  /** A delivered prompt leaves the inbox and stays in its session's history. */
  function keepDelivered({ admitted, inbox, messages }: FakeStoreState, data: Record<string, unknown>): void {
    const item = typeof data.inboxID === 'string' ? admitted.get(data.inboxID) : undefined;
    if (!item) return;
    const index = inbox.indexOf(item);
    if (index >= 0) inbox.splice(index, 1);
    const history = messages.get(item.sessionID) ?? [];
    if (!history.some((message) => message.id === item.id)) messages.set(item.sessionID, [...history, { id: item.id, type: 'user', text: item.text, time: { created: Date.now() } }]);
  }

  /** Let the waiting prompts go on once no folder is being loaded any more. */
  function releaseLoaded(): void {
    if (isLoading || builtInModels !== null) return;
    for (const goOn of waitingForLoad.splice(0)) goOn();
  }

  async function handlePrompt(response: http.ServerResponse, { admitted, inbox }: FakeStoreState, sessionId: string, body: unknown): Promise<void> {
    const record = typeof body === 'object' && body !== null ? body : {};
    const id: unknown = Reflect.get(record, 'id');
    const text: unknown = Reflect.get(record, 'text');
    if (typeof id !== 'string' || !id.startsWith('msg_') || typeof text !== 'string') return answerError(response, 400, 'InvalidRequestError', 'a prompt has a msg_ id and a text');
    const item: FakeOpenCodeV2InboxItem = { id, sessionID: sessionId, text, resume: Reflect.get(record, 'resume') !== false };
    if (!admitted.has(id) && (isLoading || builtInModels !== null)) await new Promise<void>((resolve) => waitingForLoad.push(resolve));
    const first = admitted.get(id);
    if (first && first.sessionID !== sessionId) return answerError(response, 409, 'ConflictError', 'Prompt message ID conflicts with an existing durable record');
    if (!first) {
      admitted.set(id, item);
      inbox.push(item);
    } else if (item.resume) first.resume = true;
    answerJson(response, 200, { data: { id, sessionID: sessionId, type: 'user', delivery: 'steer', payload: { text }, time: { created: Date.now() } } });
  }

  /** `POST /api/rpc/charness/:method`, with the plugin's answers and refusals. */
  function handlePluginCall(response: http.ServerResponse, { sessions, messages, inbox }: FakeStoreState, method: string, directory: string, body: unknown): void {
    const refuse = (type: string, message: string, data?: Record<string, unknown>) => answerJson(response, 400, { _tag: 'RpcError', type, message, ...(data ? { data } : {}) });
    if (!checkIsFolder(directory)) return answerUnknownLocation(response, directory);
    if (!plugin.isLoaded || builtInModels !== null) return refuse('rpc.unavailable', 'RPC charness is not available');
    const given: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'input') : undefined;
    const input: Record<string, unknown> = typeof given === 'object' && given !== null ? { ...given } : {};
    plugin.calls.push({ method, directory, input });
    if (method === 'ping') return answerJson(response, 200, { output: { version: 'fake', build: 'fake' } });
    if (method === 'setWebSearchDefault') return answerJson(response, 200, { output: {} });
    const sessionId = typeof input.sessionID === 'string' ? input.sessionID : '';
    if (!sessions.some((session) => session.id === sessionId)) return refuse('sessionNotFound', `Session not found: ${sessionId}`);
    if (method === 'compact') {
      const refusal = plugin.compactRefusals.shift();
      if (refusal) return refuse(refusal.type, refusal.message ?? refusal.type, refusal.data);
      const { id } = input;
      if (typeof id !== 'string') return refuse('rpc.invalid_input', 'id is required');
      if (messages.get(sessionId)?.some((message) => message.id === id)) return refuse('alreadyStarted', `Compaction already started: ${id}`);
      if (!inbox.some((item) => item.id === id)) inbox.push({ id, sessionID: sessionId, text: '', resume: true, type: 'compaction' });
      return answerJson(response, 200, { output: {} });
    }
    if (method === 'setSessionFlags') return answerJson(response, 200, { output: {} });
    if (method === 'takeSkillsGivenTwiceNote') {
      const note = plugin.skillsNotes.get(sessionId) ?? null;
      plugin.skillsNotes.delete(sessionId);
      return answerJson(response, 200, { output: { note } });
    }
    refuse('rpc.method_not_found', `RPC method not found: ${method}`);
  }

  /** The routes of one session (`/api/session/<id>/…`); `false` for one the fake does not model. */
  async function handleSessionCall(response: http.ServerResponse, data: FakeStoreState, method: string, sessionId: string, rest: string, body: unknown): Promise<boolean> {
    const { sessions, inbox, admitted, activeSessionIds, permissions, environments, messages } = data;
    const session = sessions.find((entry) => entry.id === sessionId);
    const answerUnlessHeld = (answer: () => void) => {
      const held = findHeld(answerHolds, `${method} /api/session/${sessionId}/${rest}`);
      if (held) held.push(answer);
      else answer();
    };
    if (!session) {
      answerError(response, 404, 'SessionNotFoundError', `Session not found: ${sessionId}`);
    } else if (method === 'POST' && rest === 'prompt') await handlePrompt(response, data, sessionId, body);
    else if (method === 'PUT' && rest === 'environment') {
      const variables: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'variables') : undefined;
      if (typeof variables !== 'object' || variables === null) answerError(response, 400, 'InvalidRequestError', 'variables are required');
      else {
        environments.set(sessionId, { ...variables });
        response.writeHead(204);
        response.end();
      }
    }
    else if (method === 'POST' && rest === 'fork') handleFork(response, data, session);
    else if (method === 'POST' && rest === 'model') {
      const model = readModelRef(body);
      if (!model) answerError(response, 400, 'InvalidRequestError', 'model is required');
      else {
        // Any name is taken, as the server does.
        session.model = model;
        answerUnlessHeld(() => {
          response.writeHead(204);
          response.end();
        });
      }
    }
    else if (method === 'GET' && rest === 'message') answerJson(response, 200, { data: [...(messages.get(sessionId) ?? [])].reverse(), cursor: {} });
    else if (method === 'GET' && /^message\/[^/]+$/.test(rest)) {
      const messageId = rest.split('/')[1];
      const message = messages.get(sessionId)?.find((entry) => entry.id === messageId);
      if (message) answerJson(response, 200, { data: message });
      else answerError(response, 404, 'MessageNotFoundError', `Message not found: ${messageId}`);
    }
    else if (method === 'GET' && rest === 'inbox') {
      const waiting = inbox.filter((item) => item.sessionID === sessionId);
      answerUnlessHeld(() => answerJson(response, 200, { data: waiting }));
    }
    else if (method === 'DELETE' && /^inbox\/[^/]+$/.test(rest)) {
      const index = inbox.findIndex((item) => item.sessionID === sessionId && item.id === rest.split('/')[1]);
      // Taken back, the id is free: posted again it is a new item (measured on 2.5.1).
      if (index >= 0) admitted.delete(inbox.splice(index, 1)[0].id);
      response.writeHead(204);
      response.end();
    }
    else if (method === 'POST' && rest === 'interrupt') {
      const interrupted = activeSessionIds.has(sessionId);
      const { parentID } = session;
      if (options.isEndingInterrupted) activeSessionIds.delete(sessionId);
      if (interrupted && options.isEndingInterrupted && parentID !== undefined) {
        setTimeout(() => {
          const report = { id: createId('msg'), type: 'synthetic', metadata: { childID: sessionId }, time: { created: Date.now() } };
          messages.set(parentID, [...(messages.get(parentID) ?? []), report]);
          activeSessionIds.add(parentID);
        }, reportDelayMs);
      }
      answerJson(response, 200, { interrupted });
    }
    else if (method === 'GET' && rest === 'permission') {
      answerJson(response, 200, { data: (permissions.get(sessionId) ?? []).map((entry) => ({ ...entry, sessionID: sessionId })) });
    } else if (method === 'POST' && /^permission\/[^/]+\/reply$/.test(rest)) {
      permissions.set(sessionId, (permissions.get(sessionId) ?? []).filter((entry) => entry.id !== rest.split('/')[1]));
      response.writeHead(204);
      response.end();
    } else return false;
    return true;
  }

  async function handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const target = new URL(request.url ?? '/', 'http://fake');
    const method = request.method ?? 'GET';
    const query = Object.fromEntries(target.searchParams);
    const text = await readBody(request);
    const body: unknown = text ? JSON.parse(text) : undefined;
    const store = getStore(request);
    const { sessions, streams, activeSessionIds } = getStoreData(store);
    requests.push({ method, path: target.pathname, query, body, store });
    syncStores();
    if (options.isSigningIn && signIns.handleCallback(response, target)) return;
    if (request.headers.authorization !== authorization) return answerError(response, 401, 'UnauthorizedError', 'Authentication required');
    if (!target.pathname.startsWith('/api/')) {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><html><body>OpenCode</body></html>');
      return;
    }
    const route = `${method} ${target.pathname}`;
    const held = findHeld(holds, route, store);
    if (held) await new Promise<void>((resolve) => held.push(resolve));
    const matching = [...failures].find((entry) => entry.route.test(route) && (entry.body?.test(text) ?? true));
    const isLetThrough = matching !== undefined && matching.after > 0;
    if (matching && isLetThrough) matching.after -= 1;
    const failing = isLetThrough ? undefined : matching;
    if (failing) {
      failing.count -= 1;
      if (failing.count <= 0) failures.delete(failing);
    }
    const failure = failing?.failure;
    if (typeof failure === 'number') return answerError(response, failure, failure < 500 ? 'InvalidRequestError' : 'UnknownError', 'a test fails this call');
    if (failure === 'unreachable') {
      response.destroy();
      return;
    }
    if (failure === 'noAnswer') unanswered.add(response);
    if (route === 'GET /api/info') return answerJson(response, 200, { version, pid: process.pid, hostname: 'localhost', urls: [url] });
    if (route === 'GET /api/event') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      streams.add(response);
      response.on('close', () => streams.delete(response));
      sendFrame(response, { id: createId('evt'), type: 'server.connected', data: {} });
      return;
    }
    const pluginCall = /^POST \/api\/rpc\/charness\/([^/]+)$/.exec(route);
    if (pluginCall) return handlePluginCall(response, getStoreData(store), pluginCall[1], query['location[directory]'] ?? '', body);
    if (route === 'GET /api/model') return handleModels(response, query, false, store);
    if (route === 'GET /api/model/default') return handleModels(response, query, true, store);
    if (options.isSigningIn ? signIns.handle(response, method, target.pathname, store, body) : handleSignedInLists(response, route)) return;
    if (route === 'GET /api/config') {
      const model = configModel === null ? {} : { model: { providerID: configModel.providerID, model: configModel.id } };
      return answerJson(response, 200, [{ type: 'document', path: '/fake/opencode.json', info: model }]);
    }
    if (route === 'GET /api/agent') {
      return answerJson(response, 200, { location: { directory: query['location[directory]'] }, data: [{ id: 'build', mode: 'primary', hidden: false }] });
    }
    if (route === 'GET /api/plugin') return handlePlugins(response, query);
    if (route === 'GET /api/mcp') {
      const listed = [...(toolServers.get(query['location[directory]'] ?? '') ?? [])].map(([name, server]) => ({ name, status: { status: server.status } }));
      return answerJson(response, 200, { location: { directory: query['location[directory]'] }, data: listed });
    }
    const toolServerRoute = /^PUT \/api\/experimental\/mcp\/([^/]+)$/.exec(route);
    if (toolServerRoute) {
      const config: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'config') : undefined;
      if (typeof config !== 'object' || config === null) return answerError(response, 400, 'InvalidRequestError', 'config is required');
      const directory = query['location[directory]'] ?? '';
      const servers = toolServers.get(directory) ?? new Map<string, FakeOpenCodeV2ToolServer>();
      servers.set(toolServerRoute[1], { config: { ...config }, status: toolServerStatus });
      toolServers.set(directory, servers);
      response.writeHead(204);
      response.end();
      return;
    }
    if (route === 'GET /api/websearch/provider') {
      const data = [{ id: 'exa', name: 'Exa' }, { id: 'parallel', name: 'Parallel' }];
      return answerJson(response, 200, { location: { directory: query['location[directory]'] ?? '' }, data });
    }
    if (route === 'GET /api/form') {
      const directory = query['location[directory]'] ?? '';
      const data = [...forms.values()].filter((entry) => entry.directory === directory && entry.store === getStoreData(store)).map((entry) => entry.form);
      return answerJson(response, 200, { location: { directory }, data });
    }
    const formCall = /^\/api\/session\/([^/]+)\/form\/([^/]+?)(\/reply)?$/.exec(target.pathname);
    if (formCall && handleForm(response, method, formCall[1], formCall[2], formCall[3] !== undefined, query, body)) return;
    if (route === 'POST /api/session') return handleCreateSession(response, getStoreData(store), body);
    if (route === 'GET /api/session/active') {
      return answerJson(response, 200, { data: Object.fromEntries([...activeSessionIds].map((id) => [id, { type: 'running' }])) });
    }
    if (route === 'GET /api/session') {
      const listed = sessions.filter((session) => (query.directory === undefined || session.directory === query.directory) && (query.parentID === undefined || session.parentID === query.parentID));
      // Newest first, one page: the flows hold far fewer sessions than the bot's page size.
      return answerJson(response, 200, { data: [...listed].reverse().map(getSessionInfo), cursor: {} });
    }
    const sessionRoute = /^GET \/api\/session\/(ses_[^/]+)$/.exec(route);
    if (sessionRoute) {
      const session = sessions.find((entry) => entry.id === sessionRoute[1]);
      return session ? answerJson(response, 200, { data: getSessionInfo(session) }) : answerError(response, 404, 'SessionNotFoundError', `Session not found: ${sessionRoute[1]}`);
    }
    if (route === 'POST /api/experimental/session/import') return handleImport(response, getStoreData(store), body);
    const exportRoute = /^GET \/api\/experimental\/session\/(ses_[^/]+)\/export$/.exec(route);
    if (exportRoute) {
      const session = sessions.find((entry) => entry.id === exportRoute[1]);
      if (!session) return answerError(response, 404, 'SessionNotFoundError', `Session not found: ${exportRoute[1]}`);
      return answerJson(response, 200, { data: { info: getSessionInfo(session), messages: getStoreData(store).messages.get(session.id) ?? [] } });
    }
    if (route === 'GET /api/experimental/job') return handleJobs(response, getStoreData(store), query);
    const jobCancel = /^POST \/api\/experimental\/job\/([^/]+)\/cancel$/.exec(route);
    if (jobCancel) return handleJobCancel(response, getStoreData(store), jobCancel[1]);
    const changeRoute = /^(PATCH|DELETE) \/api\/session\/(ses_[^/]+)$/.exec(route);
    if (changeRoute) {
      const session = sessions.find((entry) => entry.id === changeRoute[2]);
      if (!session) return answerError(response, 404, 'SessionNotFoundError', `Session not found: ${changeRoute[2]}`);
      if (changeRoute[1] === 'DELETE') deleteSession(getStoreData(store), session.id);
      const archived: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'archived') : undefined;
      if (archived === true) session.archived = Date.now();
      if (archived === false) delete session.archived;
      const title: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'title') : undefined;
      if (typeof title === 'string') session.title = title;
      syncStores();
      if (unanswered.has(response)) return void response.destroy();
      response.writeHead(204);
      response.end();
      return;
    }
    const usageRoute = /^GET \/api\/experimental\/session\/(ses_[^/]+)\/context\/usage$/.exec(route);
    if (usageRoute) return answerJson(response, 200, { data: { sessionID: usageRoute[1], window: { measured: 0, limit: contextWindowLimit } } });
    const sessionCall = /^\/api\/session\/(ses_[^/]+)\/(.+)$/.exec(target.pathname);
    const isSessionCallHandled = sessionCall !== null && await handleSessionCall(response, getStoreData(store), method, sessionCall[1], sessionCall[2], body);
    if (isSessionCallHandled) return;
    unhandled.push(route);
    response.writeHead(404);
    response.end();
  }

  /** Hold what matches `route` from now on, in `kept`; with `store`, on that store's server only. The returned function lets it go on. */
  function hold(kept: FakeHolds, route: RegExp, store?: string): () => void {
    const held: Array<() => void> = [];
    kept.set(route, { store, waiting: held });
    return () => {
      kept.delete(route);
      for (const goOn of held.splice(0)) goOn();
    };
  }

  const findHeld = (kept: FakeHolds, route: string, store?: string) =>
    [...kept].find(([heldRoute, { store: heldStore }]) => heldRoute.test(route) && (heldStore === undefined || heldStore === store))?.[1].waiting;

  const server = http.createServer((request, response) => {
    handle(request, response).catch((error: unknown) => answerError(response, 500, 'UnknownError', String(error)));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('the fake OpenCode 2 server has no port');
  url = `http://127.0.0.1:${address.port}`;

  return {
    ...defaultData,
    getStoreData,
    findStoreOf,
    syncStores,
    url,
    requests,
    unhandled,
    toolServers,
    setToolServerStatus: (status) => {
      toolServerStatus = status;
    },
    holdPrompts: () => hold(holds, /^POST \/api\/session\/[^/]+\/prompt$/),
    holdForks: () => hold(holds, /^POST \/api\/session\/[^/]+\/fork$/),
    holdCalls: (route, store) => hold(holds, route, store),
    holdInboxReads: () => hold(answerHolds, /^GET \/api\/session\/[^/]+\/inbox$/),
    holdModelAnswers: () => hold(answerHolds, /^POST \/api\/session\/[^/]+\/model$/),
    dropStreams: () => {
      for (const { streams } of stores.values()) {
        for (const stream of streams) stream.end();
        streams.clear();
      }
    },
    countStreams: () => [...stores.values()].reduce((count, { streams }) => count + streams.size, 0),
    setVersion: (next) => {
      version = next;
    },
    setModels: (next, directory) => {
      if (directory === undefined) models = next;
      else folderModels.set(directory, next);
    },
    failCalls: (route, failure, { body, count = Infinity, after = 0 } = {}) => {
      const entry = { route, failure, body, count, after };
      failures.add(entry);
      return () => failures.delete(entry);
    },
    setLoading: (next) => {
      isLoading = next;
      releaseLoaded();
    },
    setReloading: (next) => {
      builtInModels = next;
      releaseLoaded();
    },
    setDefaultModel: (next) => {
      defaultModel = next;
    },
    setConfigModel: (next) => {
      configModel = next;
    },
    plugin,
    signIns,
    emit,
    askForm: (asked, directory) => {
      const form: FakeOpenCodeV2Form = { ...asked, id: asked.id ?? createId('frm') };
      const store = findStoreOf(form.sessionID);
      forms.set(form.id, { form, directory, store });
      store.emit('form.created', { form }, directory);
      return form.id;
    },
    settleForm,
    dropForms: () => forms.clear(),
    formEnds,
    close: () => new Promise((resolve) => {
      for (const { streams } of stores.values()) for (const stream of streams) stream.end();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
