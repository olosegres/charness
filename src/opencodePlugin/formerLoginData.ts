/**
 * @description Another person may sign in to an account whose conversations go on. OpenCode sends the provider's own data back with
 * every answer of the history, a thought encrypted for the login that asked among it, and a provider that refuses it refuses every
 * further message and compaction of the conversation. So the answers a former login paid for go out without that data; what a person
 * or the agent can read stays.
 *
 * The plugin remembers which login each conversation last asked its provider with, and at the first request on another one the answers
 * written till then. A renewed token is the same login; a new sign-in of the same person is another one: it costs the thoughts so far.
 *
 * Not mended: a compaction the provider itself made (only with `compaction: native` in the operator's own config), whose encrypted
 * item stands for the history before it.
 */

import { logPluginError } from './logPluginError';
import type { JsonValue, ModelRequestEvent, PluginContext, RequestContentPart, RequestMessage } from './openCodeApi';
import { getLoginKey } from './sessionState';

/**
 * What of the provider's data the next request needs under any login: whether a text was the answer or said on the way, how a tool
 * call was written, and the result of a search the provider ran, whose request is refused without it.
 */
const lastingFields: ReadonlySet<string> = new Set(['phase', 'custom', 'header', 'blockType', 'result']);
/**
 * Of a thought only the name of the field its provider sends it in: without it the next request sends the thought in another one. With
 * more of its data left the server would still send the encrypted form, incomplete.
 */
const lastingThoughtFields: ReadonlySet<string> = new Set(['reasoningField']);

/** @description Of the provider's data of one part of an answer what the next request needs under any login; `null`: nothing of it. */
export function getLastingFields<TValue>(partType: unknown, fields: { [field: string]: TValue }): { [field: string]: TValue } | null {
  const lasting = partType === 'reasoning' ? lastingThoughtFields : lastingFields;
  const kept = Object.entries(fields).filter(([field]) => lasting.has(field));
  return kept.length === 0 ? null : Object.fromEntries(kept);
}

/** How far back the forks a conversation came from are asked for their login. */
const maxForkSources = 8;

interface LoginRecord {
  /** The login the conversation last asked each provider with. */
  logins: { [providerId: string]: string };
  /** The answers in its history that former logins paid for. */
  formerIds: string[];
}

const checkIsText = (value: JsonValue): value is string => typeof value === 'string';

function readRecord(value: JsonValue | undefined): LoginRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { logins, formerIds } = value;
  if (typeof logins !== 'object' || logins === null || Array.isArray(logins) || !Array.isArray(formerIds)) return null;
  const known = Object.entries(logins).flatMap(([providerId, login]) => (checkIsText(login) ? [[providerId, login] as const] : []));
  return { logins: Object.fromEntries(known), formerIds: formerIds.filter(checkIsText) };
}

const listAnswerIds = (messages: readonly RequestMessage[]): string[] => messages.flatMap(({ role, id }) => (role === 'assistant' && id !== undefined ? [id] : []));

/** The record of the conversation this one was forked from, or of an earlier one: a fork's answers have new ids, so all or none of them count. */
async function findSourceRecord(context: PluginContext, sessionId: string, answerIds: string[]): Promise<LoginRecord> {
  let session = await context.session.get({ sessionID: sessionId });
  for (let depth = 0; session.fork !== undefined && depth < maxForkSources; depth += 1) {
    const stored = await context.storage.get(getLoginKey(session.fork.sessionID));
    const record = readRecord(stored);
    if (record) return { logins: record.logins, formerIds: record.formerIds.length > 0 ? answerIds : [] };
    session = await context.session.get({ sessionID: session.fork.sessionID });
  }
  return { logins: {}, formerIds: [] };
}

/** The answers of the request that a former login paid for; what the conversation asks with now is noted. */
async function updateFormerIds(context: PluginContext, { sessionID, model, messages }: ModelRequestEvent): Promise<ReadonlySet<string>> {
  const connection = await context.integration.connection.active(model.providerID);
  const login = connection?.id ?? connection?.name ?? '';
  const answerIds = listAnswerIds(messages);
  const stored = await context.storage.get(getLoginKey(sessionID));
  const own = readRecord(stored);
  const record = own ?? await findSourceRecord(context, sessionID, answerIds);
  const lastLogin = record.logins[model.providerID];
  const isAnother = lastLogin !== undefined && lastLogin !== login;
  const formerIds = isAnother ? answerIds : record.formerIds;
  if (own === null || lastLogin !== login) await context.storage.set(getLoginKey(sessionID), { logins: { ...record.logins, [model.providerID]: login }, formerIds });
  return new Set(formerIds);
}

function getLastingData({ type, providerMetadata }: RequestContentPart): RequestContentPart['providerMetadata'] {
  const lasting = Object.entries(providerMetadata ?? {}).flatMap(([provider, fields]) => {
    const kept = getLastingFields(type, fields);
    return kept === null ? [] : [[provider, kept] as const];
  });
  return lasting.length === 0 ? undefined : Object.fromEntries(lasting);
}

function getWithoutLoginData(message: RequestMessage): RequestMessage {
  if (typeof message.content === 'string') return message;
  return {
    ...message,
    content: message.content.map((part) => {
      const { providerMetadata: _providerMetadata, ...rest } = part;
      const lasting = getLastingData(part);
      return lasting === undefined ? rest : { ...rest, providerMetadata: lasting };
    }),
  };
}

/** @description Take the data of former logins out of the request. Never fails it: what cannot be told goes out as the server built it. */
export async function removeFormerLoginData(context: PluginContext, event: ModelRequestEvent): Promise<void> {
  try {
    const formerIds = await updateFormerIds(context, event);
    if (formerIds.size === 0) return;
    let isFormer = false;
    event.messages = event.messages.map((message) => {
      // The results of an answer's tool calls follow it, with no id of their own.
      if (message.role !== 'tool') isFormer = message.role === 'assistant' && message.id !== undefined && formerIds.has(message.id);
      return isFormer ? getWithoutLoginData(message) : message;
    });
  } catch (error) {
    logPluginError(`whether a former login wrote parts of ${event.sessionID} could not be told`, error);
  }
}
