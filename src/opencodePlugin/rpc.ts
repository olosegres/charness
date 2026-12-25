/**
 * @description The RPC of the Charness plugin: what the bot calls on an OpenCode server, one registration per folder
 * (`POST /api/rpc/charness/<method>?location[directory]=…`). Only a holder of the server's password can call it, and no
 * answer carries conversation text.
 */

import type { JsonSchema, RpcDefinition } from './openCodeApi';

export const charnessRpcId = 'charness';

/** `ping`: is the plugin there, and which build answers. */
export interface PingResult {
  /** The package version of the files in the folder: with `loadError`, already the newer build's. */
  version: string;
  build: string;
  /** Why the newest build in the folder did not load; the build that answers is then the one before it. */
  loadError?: string;
}

/** `compact`: a compaction of the session under `id` (ascending, like the server's own message ids). */
export interface CompactInput {
  sessionID: string;
  id: string;
  /** What this one compaction is asked for, on top of what every compaction carries. */
  instruction?: string;
}

/**
 * `takeSkillsGivenTwiceNote`: a skill that reached the session twice after a compaction, noted once. A model request after the
 * compaction writes the note: take it at the end of a turn, not at the compaction's end.
 */
export interface SessionInput {
  sessionID: string;
}

/** `setSessionFlags`: the topic's settings for the session, all of them each time. */
export interface SetSessionFlagsInput {
  sessionID: string;
  /** What every compaction of the session (and of its sub-agents) goes by. */
  selfReviewOff: boolean;
  /** For a session with no model of its own: keep the one the server chooses, with the first of these efforts it offers. */
  effortLevels?: string[];
}

/** `setWebSearchDefault`: the provider's id, `random`, or `false` for no web search. */
export interface SetWebSearchDefaultInput {
  selection: string | false;
}

function createObjectSchema(properties: JsonSchema, required: string[]): JsonSchema {
  return { type: 'object', properties, required, additionalProperties: false };
}

const stringSchema: JsonSchema = { type: 'string' };
const nonEmptyStringSchema: JsonSchema = { type: 'string', minLength: 1 };
/** What every method that names a session may answer: it is unknown or deleted, or it is in another folder. */
const sessionErrors = {
  sessionNotFound: createObjectSchema({}, []),
  sessionNotHere: createObjectSchema({ directory: stringSchema }, ['directory']),
};

export const charnessRpc: RpcDefinition = {
  id: charnessRpcId,
  events: {},
  methods: {
    ping: { input: { type: 'object' }, output: { type: 'object' } },
    /** Answers the admitted item of the session's inbox. */
    compact: {
      input: createObjectSchema({ sessionID: nonEmptyStringSchema, id: nonEmptyStringSchema, instruction: stringSchema }, ['sessionID', 'id']),
      output: { type: 'object' },
      errors: {
        anotherCompactionPending: createObjectSchema({ id: stringSchema }, ['id']),
        alreadyStarted: createObjectSchema({}, []),
        compactionRefused: createObjectSchema({ message: stringSchema }, ['message']),
        ...sessionErrors,
      },
    },
    setSessionFlags: {
      input: createObjectSchema(
        { sessionID: nonEmptyStringSchema, selfReviewOff: { type: 'boolean' }, effortLevels: { type: 'array', items: nonEmptyStringSchema } },
        ['sessionID', 'selfReviewOff'],
      ),
      output: { type: 'object' },
      errors: sessionErrors,
    },
    setWebSearchDefault: {
      input: createObjectSchema({ selection: { anyOf: [nonEmptyStringSchema, { const: false }] } }, ['selection']),
      output: { type: 'object' },
    },
    /** `note` is `{summaryId, skills: [{name, chars}]}` or `null`. */
    takeSkillsGivenTwiceNote: {
      input: createObjectSchema({ sessionID: nonEmptyStringSchema }, ['sessionID']),
      output: { type: 'object' },
      errors: sessionErrors,
    },
  },
};
