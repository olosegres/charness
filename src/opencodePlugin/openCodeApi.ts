/**
 * @description The part of OpenCode 2's plugin API the Charness plugin uses, as the pinned build (2.5.1) offers it to a
 * promise plugin. Written here because `@opencode/plugin` would bring the whole Effect runtime in as a dependency. Types only:
 * nothing of this file exists at run time.
 */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** A JSON schema, as OpenCode takes one for an RPC method or a tool. */
export type JsonSchema = { [key: string]: JsonValue };

export interface RpcMethodDefinition {
  input: JsonSchema;
  output: JsonSchema;
  /** The errors a method may answer with: name → schema of its data. An error that is not declared reaches the caller bare. */
  errors?: { [name: string]: JsonSchema };
}

export interface RpcDefinition {
  id: string;
  events: { [name: string]: never };
  methods: { [name: string]: RpcMethodDefinition };
}

export interface RpcCallContext {
  /** Builds a declared error; the handler RETURNS it. */
  error(name: string, message: string, data: object): object;
}

/** The input is what the method's schema let through. */
export type RpcHandler<Input> = (input: Input, context: RpcCallContext) => Promise<object>;

export interface SessionInfo {
  id: string;
  parentID?: string;
  /** Absent until one was set: the server then chooses one for each turn. */
  model?: ModelRef;
  /** The session it was forked from. */
  fork?: { sessionID: string };
  location: { directory: string };
}

/** A content part of a request message, as far as the plugin reads it. */
export interface RequestContentPart {
  type: string;
  text?: string;
  /** A tool result's: the text itself (`text`, `error`), content parts (`content`), or data (`json`). */
  result?: { type: string; value: JsonValue };
  /** What the provider keeps with its part of an answer, by provider: ids of its items, a thought encrypted for the login. */
  providerMetadata?: { [provider: string]: { [field: string]: JsonValue } };
}

export interface RequestMessage {
  /** The stored message the request message came from, when it came from one. */
  id?: string;
  role: string;
  content: string | RequestContentPart[];
}

/** A skill the user attached to a message of theirs. */
export interface AttachedSkill {
  id: string;
  name: string;
}

/** A part of an assistant's message, as far as the plugin reads it: its tool calls. */
export interface AssistantContentPart {
  type: string;
  /** A tool call's: the tool. */
  name?: string;
  state?: {
    status: string;
    input?: { id?: string };
    metadata?: { name?: string };
  };
}

/** A message of the session as stored, from its last compaction on (`session.context`). */
export interface SessionMessage {
  id: string;
  type: string;
  /** A compaction's. */
  status?: 'running' | 'completed' | 'failed';
  reason?: 'auto' | 'manual';
  /** A `skill` message's: the skill's id and name. */
  skill?: string;
  name?: string;
  /** A user's message. */
  skills?: AttachedSkill[];
  /** An assistant's message. */
  content?: AssistantContentPart[];
  /** An assistant's message: the model that writes it. */
  model?: ModelRef;
}

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/** A model of the catalog, as far as the plugin reads it. */
export interface ModelInfo {
  id: string;
  providerID: string;
  family?: string;
  status: 'alpha' | 'beta' | 'deprecated' | 'active';
  enabled: boolean;
  time: { released: number };
  variants: { id: string }[];
}

/** What a tool call is made in. Its `signal` is left unread on purpose: reading it changes how a stop by the user ends the call. */
export interface ToolContext {
  sessionID: string;
  /** The assistant's message that makes the call. */
  messageID: string;
  /** The call comes from a script of code mode, which reads the output and not the content. */
  codemode?: boolean;
}

export interface ToolResult<Output> {
  /** The tool's structured answer. */
  output?: Output;
  /** What the model reads. */
  content?: string | { type: string }[];
  metadata?: { [key: string]: JsonValue };
}

export interface ToolDefinition<Input, Output> {
  /** The built-in's is a schema of its own kind; a replaced one is a JSON schema. */
  input: JsonSchema;
  execute: (input: Input, context: ToolContext) => Promise<ToolResult<Output>>;
}

export interface ReadInput {
  path: string;
  offset?: number;
  limit?: number;
  /** The two the plugin adds; the built-in never sees them. */
  intent?: string;
  force_original?: boolean;
}

export interface ReadOutput {
  type: 'text' | 'directory' | 'media';
  /** A text page's: its lines, the number of the first one, and where the next page starts. */
  content?: string;
  offset?: number;
  next?: number;
}

export interface WebfetchInput {
  url: string;
  format?: 'text' | 'markdown' | 'html';
  timeout?: number;
  /** Added by the plugin; the built-in never sees it. */
  intent?: string;
}

export interface WebfetchOutput {
  contentType: string;
  output: string;
}

export interface ToolEditor {
  update(id: 'read', update: (tool: ToolDefinition<ReadInput, ReadOutput>) => void): void;
  update(id: 'webfetch', update: (tool: ToolDefinition<WebfetchInput, WebfetchOutput>) => void): void;
}

/** The default web search provider as a transform sees it: an id, `random`, `false` (none), or nothing set yet. */
export interface WebSearchEditor {
  default: {
    get(): string | false | undefined;
    set(selection: string | false): void;
  };
}

/** A skill the server offers, with the text it has now. */
export interface SkillInfo {
  id: string;
  name: string;
  /** Its `SKILL.md`. */
  path?: string;
  content: string;
}

/** The request of one model call, as the `context` and `compaction` hooks see it and may change it. */
export interface ModelRequestEvent {
  sessionID: string;
  model: ModelRef;
  messages: RequestMessage[];
}

/** The model a call is about to be made on (`experimental.model.resolve`); the hook may put another one in its place. */
export interface ModelResolveEvent {
  sessionID: string;
  kind: HttpRequestEvent['kind'];
  model: ModelRef;
}

/** The request as it goes over the wire (`http.request`). */
export interface HttpRequestEvent {
  sessionID: string;
  kind: 'primary' | 'compaction' | 'title' | 'generate';
  request: Request;
}

/** A call of an AI SDK language model, as far as the plugin reads it. */
export interface LanguageModelCall {
  /** The messages of the call, in the AI SDK's shape; the plugin only passes them through. */
  prompt: object;
  headers?: { [name: string]: string | undefined };
}

export interface LanguageModel {
  doStream(call: LanguageModelCall): Promise<object>;
}

export interface LanguageEvent {
  model: { id: string; modelID?: string };
  sdk: { languageModel(id: string): LanguageModel };
  /** Set to use this model instead of the SDK's own. */
  language?: LanguageModel;
}

/** What pays for a provider's calls: a login of the store by its id, or a variable of the environment by its name. */
export interface ActiveConnection {
  type: 'credential' | 'env';
  id?: string;
  name?: string;
}

export interface StorageEntry {
  key: string;
  value: JsonValue;
}

export interface PluginContext {
  /** The folder this instance of the plugin serves; OpenCode sets the plugin up once per folder. */
  location: { directory: string };
  rpc: {
    register(definition: RpcDefinition, handlers: { [method: string]: RpcHandler<never> }): Promise<object>;
  };
  /** Server-wide and kept over restarts. */
  storage: {
    get(key: string): Promise<JsonValue | undefined>;
    set(key: string, value: JsonValue): Promise<void>;
    remove(key: string): Promise<void>;
    scan(options: { prefix: string; after?: string }): Promise<{ entries: StorageEntry[]; next?: string }>;
  };
  session: {
    get(input: { sessionID: string }): Promise<SessionInfo>;
    context(input: { sessionID: string }): Promise<SessionMessage[]>;
    switchModel(input: { sessionID: string; model: ModelRef }): Promise<void>;
    /** Admit a compaction under `id`; the answer's `id` is another one when a compaction is pending already. */
    compact(input: { sessionID: string; id: string }): Promise<{ id: string }>;
    hook(name: 'context' | 'compaction', callback: (event: ModelRequestEvent) => Promise<void>): Promise<object>;
    hook(name: 'http.request', callback: (event: HttpRequestEvent) => Promise<void>): Promise<object>;
    hook(name: 'experimental.model.resolve', callback: (event: ModelResolveEvent) => Promise<void>): Promise<object>;
  };
  integration: {
    connection: {
      /** By the provider's id; `undefined`: nothing of the store or the environment pays. */
      active(integrationId: string): Promise<ActiveConnection | undefined>;
    };
  };
  skill: {
    list(): Promise<{ data: SkillInfo[] }>;
  };
  aisdk: {
    hook(name: 'language', callback: (event: LanguageEvent) => void, options: { providerID: string }): Promise<object>;
  };
  tool: {
    transform(callback: (editor: ToolEditor) => void): Promise<object>;
  };
  websearch: {
    /** Run again, in registration order, at each read after `reload`. */
    transform(callback: (editor: WebSearchEditor) => void): Promise<object>;
    reload(): Promise<void>;
  };
  model: {
    list(): Promise<{ data: ModelInfo[] }>;
  };
  experimental: {
    generate: {
      /** One call of a model with this prompt alone: no tools, no history, no plugin hooks. */
      text(input: { model: ModelRef; prompt: string }, options?: { signal?: AbortSignal }): Promise<{ text: string }>;
    };
  };
  event: {
    /** `inputID`: the manual compaction a compaction event is about. `inboxID`: the waiting item an inbox event is about. */
    subscribe(): AsyncIterable<{ type: string; data: { sessionID?: string; inputID?: string; inboxID?: string } }>;
  };
}

export interface Plugin {
  id: string;
  setup(context: PluginContext): Promise<void>;
}
