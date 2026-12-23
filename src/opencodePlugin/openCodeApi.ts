/**
 * @description The part of OpenCode 2's plugin API the Charness plugin uses, as the pinned build (2.5.1) offers it to a
 * promise plugin. Written here because `@opencode/plugin` would bring the whole Effect runtime in as a dependency. Types only:
 * nothing of this file exists at run time.
 */

/** A JSON schema, as OpenCode takes one for an RPC method or a tool. */
export type JsonSchema = { [key: string]: unknown };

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

export type RpcHandler = (input: unknown, context: RpcCallContext) => Promise<object>;

export interface PluginContext {
  /** The folder this instance of the plugin serves; OpenCode sets the plugin up once per folder. */
  location: { directory: string };
  rpc: {
    register(definition: RpcDefinition, handlers: { [method: string]: RpcHandler }): Promise<unknown>;
  };
}

export interface Plugin {
  id: string;
  setup(context: PluginContext): Promise<void>;
}
