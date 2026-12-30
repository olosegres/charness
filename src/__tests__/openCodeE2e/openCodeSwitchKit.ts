/**
 * @description The state a bot has right after its OpenCode version changed, planted between two runs of a flow's instance: what was
 * read of each topic's conversation lies in its file, and `state.json` is taken over by the production function. The change itself
 * (download, restart, accounts) is not in it. Matches neither runner glob.
 */

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ConversationForHandover } from '../../types';
import { carryOpenCodeConversationsOver, listOpenCodePlaces, type CollectedOpenCodeConversation, type OpenCodeSwitchRecord } from '../../utils/openCodeCarryOver';
import type { PersistedState } from '../e2e/fallbackFlowKit';
import type { IsolatedInstanceLayout } from '../e2e/isolatedCharness';

/** What each topic's conversation said, by the topic's key. One that has a conversation and is not in it could not be read. */
export type PlantedConversations = Readonly<Record<string, ConversationForHandover>>;

/** @description Take every topic of `state` over to `openCodeSwitch.runs`, as the start after the switch does. */
export function plantOpenCodeSwitch(layout: IsolatedInstanceLayout, state: PersistedState, openCodeSwitch: OpenCodeSwitchRecord, conversations: PlantedConversations): void {
  const directory = path.join(layout.dataDir, 'opencode2', 'handovers', openCodeSwitch.id);
  fs.mkdirSync(directory, { recursive: true });
  const { agents } = state;
  assert.ok(agents, 'the topics have agents');
  const carried = Object.assign(state, { agents });
  const collected: Record<string, CollectedOpenCodeConversation> = {};
  for (const [index, { keyString, sessionId }] of listOpenCodePlaces(carried).entries()) {
    const conversation = conversations[keyString];
    if (conversation === undefined) continue;
    const fileName = `${index}.json`;
    fs.writeFileSync(path.join(directory, fileName), JSON.stringify({ keyString, sessionId, ...conversation }));
    collected[keyString] = { sessionId, file: path.join(openCodeSwitch.id, fileName), model: conversation.model };
  }
  assert.deepEqual(Object.keys(collected).sort(), Object.keys(conversations).sort(), 'every topic with a planted conversation had one');
  carryOpenCodeConversationsOver(carried, { openCodeSwitch, collected, getPicks: () => ({}) });
}
