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
  location: { directory: string };
}

/** A content part of a request message, as far as the plugin reads it. */
export interface RequestContentPart {
  type: string;
  text?: string;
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
  messages: RequestMessage[];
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
    /** Admit a compaction under `id`; the answer's `id` is another one when a compaction is pending already. */
    compact(input: { sessionID: string; id: string }): Promise<{ id: string }>;
    hook(name: 'context' | 'compaction', callback: (event: ModelRequestEvent) => Promise<void>): Promise<object>;
    hook(name: 'http.request', callback: (event: HttpRequestEvent) => Promise<void>): Promise<object>;
  };
  skill: {
    list(): Promise<{ data: SkillInfo[] }>;
  };
  aisdk: {
    hook(name: 'language', callback: (event: LanguageEvent) => void, options: { providerID: string }): Promise<object>;
  };
  event: {
    subscribe(): AsyncIterable<{ type: string; data: { sessionID?: string } }>;
  };
}

export interface Plugin {
  id: string;
  setup(context: PluginContext): Promise<void>;
}
