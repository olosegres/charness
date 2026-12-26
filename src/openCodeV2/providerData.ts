/**
 * @description The history of an OpenCode 2 conversation without what its provider keeps for one login. The server stores the
 * provider's own data (`native`) with every part of an answer and sends it back with the next turn: a thought encrypted for the login
 * that asked, the ids of the provider's items. Under another login they are worth nothing, and a provider that refuses the encrypted
 * thought refuses every further message and compaction of the conversation (`invalid_encrypted_content`).
 *
 * What a person or the agent can read stays. A thought keeps only the name of the field it is sent in: with the ids left the server would
 * still send the encrypted form, incomplete; without them a model that needs that form gets no thought at all.
 *
 * Another login of the same account is the plugin's to notice, which does the same to each request: `../opencodePlugin/formerLoginData.ts`.
 */

import { checkIsRecord } from '../utils/checkIsRecord';
import { getLastingFields } from '../opencodePlugin/formerLoginData';
import type { OpenCodeV2Message } from './client';

function getPartWithoutProviderData(part: unknown): unknown {
  if (!checkIsRecord(part)) return part;
  const { native, ...rest } = part;
  const lasting = checkIsRecord(native) ? getLastingFields(part.type, native) : null;
  return lasting === null ? rest : { ...rest, native: lasting };
}

/** A compaction the provider made: its summary is empty, and what stands for the history before it is encrypted. */
const checkIsProviderCompaction = ({ type, native }: OpenCodeV2Message): boolean => type === 'compaction' && checkIsRecord(native) && native.messages !== undefined;

/** @description The messages as another login can go on with them. Left out is a compaction only the provider can read: the history it stood for is there. */
export function getMessagesWithoutProviderData(messages: readonly OpenCodeV2Message[]): OpenCodeV2Message[] {
  return messages.filter((message) => !checkIsProviderCompaction(message)).map((message) => {
    const { native: _native, ...rest } = message;
    return Array.isArray(rest.content) ? { ...rest, content: rest.content.map(getPartWithoutProviderData) } : rest;
  });
}
