/**
 * @description What each topic's agent is told of the conversation it cannot see any more, once the bot runs the other OpenCode
 * version. The person writes on as before: the agent knows what was said, and one line in the topic says that its conversation is a
 * new one, or its earlier one again.
 *
 * Main scenarios:
 *  - Before the bot restarts on the other version, every topic's conversation is read ({@link OpenCodeHandovers.collect}); one that
 *    cannot be read holds nobody up, its topic is told so.
 *  - After the restart one save of `state.json` takes all topics over ({@link OpenCodeHandovers.carryOver},
 *    `utils/openCodeCarryOver.ts` has the rules, in both directions).
 *  - The first message that starts a turn afterwards — a person's, a scheduled run, a reminder of an open request — carries what was
 *    read ahead of its own words ({@link OpenCodeHandovers.take}), once.
 *  - A topic that moves to Claude before that takes it along. One that ran Claude all the time keeps it until OpenCode is back.
 *
 * What was read are people's words: `DATA_DIR/opencode2/handovers/<switch id>/`, one owner-only file per conversation.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkIsClaudeBackend, openCodeAdapterName } from './adapters/adapterNames';
import { dataDirFs } from './dataDirFs';
import { t } from './i18n';
import { keyToString, type SessionKey } from './sessionKey';
import { writeFileAtomic, type StateStore } from './state';
import type { AgentAdapter, ConversationForHandover, RecentTurn } from './types';
import { checkIsRecord } from './utils/checkIsRecord';
import { buildUpgradeHandover, fallbackBridgeTurnLimit } from './utils/fallbackBridge';
import type { CollectedOpenCodeConversation, OpenCodeHandoverRecord, OpenCodePicks, OpenCodeSwitchRecord } from './utils/openCodeCarryOver';

/** A server that does not answer costs its topics the summary, not the bot its restart. */
export const conversationReadTimeoutMs = 10_000;

const handoverDirectoryParts = ['opencode2', 'handovers'];
const ownerOnlyDirectoryMode = 0o700;
/** In a switch's folder once {@link OpenCodeHandovers.carryOver} is saved: until then nothing names its files, and they are still needed. */
const takenOverMarkName = 'taken-over';
/** A switch's id names a folder. */
const switchIdPattern = /^[\w-]+$/;

export interface OpenCodeHandoverPorts {
  /** Asked at each call: the bot's store is created at its start. */
  getState: () => Pick<
    StateStore,
    | 'listOpenCodeConversations' | 'carryOpenCodeConversationsOver' | 'getOpenCodeSwitch' | 'getOpenCodeHandover' | 'getOpenCodeOrigin'
    | 'checkHasOpenCodeConversation' | 'listOpenCodeUntoldFiles' | 'markOpenCodeHandoverTold' | 'noteOpenCodeConversationLost'
    | 'deleteOpenCodeHandover' | 'clearOpenCodePast' | 'flush'
  >;
  getDataDirectory: () => string;
  /** The adapter of the version that runs now, for the default login or a named account; `undefined`: there is no such account. */
  getOpenCodeAdapter: (account: string | undefined) => Pick<AgentAdapter, 'readConversationForHandover'> | undefined;
  /** The topic's project folder; `undefined`: it has none. */
  getWorkDir: (key: SessionKey) => string | undefined;
  getPicks: (keyString: string) => OpenCodePicks;
  /** Write the `/model` and `/effort` picks of a topic that is back on OpenCode 1; the choice is in `state.json` already. */
  restorePicks: (keyString: string, picks: OpenCodePicks) => void;
  /** Post the topic's line about the change. */
  tellTopic: (key: SessionKey, getText: () => string) => void;
  readTimeoutMs?: number;
}

/** What a prompt carries ahead of its words. */
export interface TakenOpenCodeHandover {
  /** `null`: there is nothing to tell, but the conversation has begun once the prompt landed. */
  block: string | null;
  record: OpenCodeHandoverRecord;
  /** The prompt is being written: no other one carries it, until one of the two below. */
  markInFlight: () => void;
  /** The prompt reached the agent: it is told, and that is saved with whatever else changed in the same tick. */
  markDelivered: () => void;
  /** It did not: the next prompt carries it. */
  release: () => void;
}

export interface OpenCodeHandovers {
  /** Read every conversation the running version holds, all side by side. `unread`: those nobody could read in time. */
  collect: (switchId: string) => Promise<{ readCount: number; unread: SessionKey[] }>;
  /** The switch does not happen: what {@link collect} read goes. */
  discardCollected: (switchId: string) => void;
  /** Take all topics over to `openCodeSwitch.runs` with what was collected under its id, in one save. Rejects with nothing changed. */
  carryOver: (openCodeSwitch: OpenCodeSwitchRecord) => Promise<void>;
  /**
   * Delete what was read and is told by now. At a start, ahead of the first prompt: until the bot ends, `/sleep` may take a prompt back
   * and have it told again. What was collected for a change that is not made yet stays.
   */
  removeToldFiles: () => void;
  /** Whether the agent `adapterName` in `key`'s topic goes on, in a new conversation, from one it cannot see. */
  checkIsPending: (key: SessionKey, adapterName: string | null | undefined) => boolean;
  /** {@link checkIsPending}, and there is something to tell. */
  checkHasNews: (key: SessionKey, adapterName: string) => boolean;
  /** What the prompt on its way to `adapterName` has to carry; `null`: nothing, or another prompt carries it right now. */
  take: (key: SessionKey, adapterName: string) => TakenOpenCodeHandover | null;
  /** Post the topic's line about its conversation, once. Whether the topic has one now. */
  tellTopic: (key: SessionKey, adapterName: string) => boolean;
  /** {@link tellTopic} of a conversation that has just begun: one the way back brought could not be taken up. */
  tellTopicOfNewConversation: (key: SessionKey, adapterName: string) => boolean;
  /** Another conversation was picked for the topic: nothing of the one before is told there, nor brought back later. */
  forgetAtPick: (key: SessionKey, adapterName: string) => Promise<void>;
  /** The model the topic's conversation last ran, while the one that takes its place has not begun. */
  getFormerModel: (key: SessionKey) => string | null;
}

function checkIsTurn(value: unknown): value is RecentTurn {
  return checkIsRecord(value) && (value.role === 'user' || value.role === 'assistant') && typeof value.text === 'string';
}

/** What {@link OpenCodeHandovers.collect} wrote of one conversation; `null` for a file that is gone or damaged. */
function readCollectedFile(filePath: string): (ConversationForHandover & { keyString: string; sessionId: string }) | null {
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (!checkIsRecord(saved) || typeof saved.keyString !== 'string' || typeof saved.sessionId !== 'string' || !Array.isArray(saved.turns)) return null;
    return {
      keyString: saved.keyString,
      sessionId: saved.sessionId,
      turns: saved.turns.filter(checkIsTurn),
      compactionSummary: typeof saved.compactionSummary === 'string' ? saved.compactionSummary : null,
      model: typeof saved.model === 'string' ? saved.model : null,
    };
  } catch (error) {
    // The message of a parse error quotes the text around it: people's words.
    const reason = error instanceof SyntaxError ? 'its file is damaged' : error;
    console.warn('[openCodeHandover] what was read of a conversation cannot be read back:', reason instanceof Error ? reason.message : reason);
    return null;
  }
}

async function withDeadline<TResult>(work: Promise<TResult>, timeoutMs: number): Promise<TResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createOpenCodeHandovers(ports: OpenCodeHandoverPorts): OpenCodeHandovers {
  const { getState, readTimeoutMs = conversationReadTimeoutMs } = ports;
  /** The handovers a prompt carries that is on its way to the agent. */
  const inFlight = new Set<OpenCodeHandoverRecord>();

  const getRootDirectory = (): string => path.join(ports.getDataDirectory(), ...handoverDirectoryParts);

  function getSwitchDirectory(switchId: string): string {
    if (!switchIdPattern.test(switchId)) throw new Error('the id of an OpenCode switch names a folder');
    return path.join(getRootDirectory(), switchId);
  }

  async function readConversation(key: SessionKey, sessionId: string, account: string | undefined): Promise<ConversationForHandover> {
    const adapter = ports.getOpenCodeAdapter(account);
    const workDir = ports.getWorkDir(key);
    if (adapter?.readConversationForHandover === undefined) throw new Error('its OpenCode account is gone');
    if (workDir === undefined) throw new Error('the topic has no folder');
    return withDeadline(adapter.readConversationForHandover(key, workDir, sessionId, fallbackBridgeTurnLimit), readTimeoutMs);
  }

  async function collect(switchId: string): Promise<{ readCount: number; unread: SessionKey[] }> {
    const directory = getSwitchDirectory(switchId);
    // An earlier try of the same switch may have left what is no longer true.
    dataDirFs.rmSync(directory, { recursive: true, force: true });
    dataDirFs.mkdirSync(directory, { recursive: true, mode: ownerOnlyDirectoryMode });
    const conversations = getState().listOpenCodeConversations();
    const unread: SessionKey[] = [];
    await Promise.all(conversations.map(async ({ key, sessionId, account }) => {
      const keyString = keyToString(key);
      try {
        const conversation = await readConversation(key, sessionId, account);
        const fileName = `${createHash('sha256').update(keyString).digest('hex')}.json`;
        await writeFileAtomic(path.join(directory, fileName), JSON.stringify({ keyString, sessionId, ...conversation }));
      } catch (error) {
        console.warn(`[openCodeHandover] ${keyString}: the conversation could not be read, its topic will be told:`, error instanceof Error ? error.message : error);
        unread.push(key);
      }
    }));
    return { readCount: conversations.length - unread.length, unread };
  }

  function discardCollected(switchId: string): void {
    dataDirFs.rmSync(getSwitchDirectory(switchId), { recursive: true, force: true });
  }

  function listCollected(switchId: string): Record<string, CollectedOpenCodeConversation> {
    const directory = getSwitchDirectory(switchId);
    if (!fs.existsSync(directory)) return {};
    return Object.fromEntries(fs.readdirSync(directory).filter((fileName) => fileName.endsWith('.json') && !fileName.startsWith('.')).flatMap((fileName) => {
      const saved = readCollectedFile(path.join(directory, fileName));
      if (saved === null) return [];
      const isAnythingSaid = saved.turns.length > 0 || saved.compactionSummary !== null;
      return [[saved.keyString, { sessionId: saved.sessionId, file: isAnythingSaid ? path.join(switchId, fileName) : null, model: saved.model }]];
    }));
  }

  /** The folder of a change that was saved, by its mark, or by the state when the bot ended ahead of the mark. */
  function checkIsTakenOver(switchId: string): boolean {
    return getState().getOpenCodeSwitch()?.id === switchId || fs.existsSync(path.join(getRootDirectory(), switchId, takenOverMarkName));
  }

  /** The files nobody is to be told of any more: told, dropped, or of a topic with nothing said. */
  function removeToldFiles(): void {
    const root = getRootDirectory();
    if (!fs.existsSync(root)) return;
    try {
      const used = new Set(getState().listOpenCodeUntoldFiles());
      for (const switchId of fs.readdirSync(root).filter(checkIsTakenOver)) {
        const directory = path.join(root, switchId);
        const fileNames = fs.readdirSync(directory).filter((fileName) => fileName !== takenOverMarkName);
        const unused = fileNames.filter((fileName) => !used.has(path.join(switchId, fileName)));
        if (unused.length === fileNames.length) dataDirFs.rmSync(directory, { recursive: true, force: true });
        else for (const fileName of unused) dataDirFs.rmSync(path.join(directory, fileName), { force: true });
      }
    } catch (error) {
      console.warn('[openCodeHandover] what was told already could not be removed:', error instanceof Error ? error.message : error);
    }
  }

  /** Without the mark the files of this change would only stay longer than needed. */
  function markTakenOver(switchId: string): void {
    const directory = getSwitchDirectory(switchId);
    if (!fs.existsSync(directory)) return;
    try {
      dataDirFs.writeFileSync(path.join(directory, takenOverMarkName), '');
    } catch (error) {
      console.warn('[openCodeHandover] the files of a change could not be marked as taken over:', error instanceof Error ? error.message : error);
    }
  }

  async function carryOver(openCodeSwitch: OpenCodeSwitchRecord): Promise<void> {
    const state = getState();
    const { restoredPicks, undo } = state.carryOpenCodeConversationsOver({ openCodeSwitch, collected: listCollected(openCodeSwitch.id), getPicks: ports.getPicks });
    try {
      // Ahead of the save: a start that is cut off in between does all of it again, and the picks come out the same.
      for (const { keyString, picks } of restoredPicks) ports.restorePicks(keyString, picks);
      await state.flush();
    } catch (error) {
      undo();
      throw error;
    }
    markTakenOver(openCodeSwitch.id);
    removeToldFiles();
  }

  function getDue(key: SessionKey, adapterName: string | null | undefined): OpenCodeHandoverRecord | null {
    if (!adapterName) return null;
    const record = getState().getOpenCodeHandover(key);
    if (record === null) return null;
    return adapterName === openCodeAdapterName || (checkIsClaudeBackend(adapterName) && !record.isParked) ? record : null;
  }

  function checkHasNews(key: SessionKey, adapterName: string): boolean {
    const record = getDue(key, adapterName);
    return record !== null && (record.files.length > 0 || record.isPartMissing === true);
  }

  function buildBlock(record: OpenCodeHandoverRecord): string | null {
    const read = record.files.map((file) => readCollectedFile(path.join(getRootDirectory(), file)));
    const conversations = read.filter((conversation) => conversation !== null);
    const isPartMissing = record.isPartMissing === true || conversations.length < read.length;
    if (conversations.length === 0 && !isPartMissing) return null;
    return buildUpgradeHandover({ conversations, isPartMissing, isConversationKept: record.isConversationKept === true });
  }

  function take(key: SessionKey, adapterName: string): TakenOpenCodeHandover | null {
    const record = getDue(key, adapterName);
    if (record === null || inFlight.has(record)) return null;
    return {
      block: buildBlock(record),
      record,
      markInFlight: () => { inFlight.add(record); },
      markDelivered: () => {
        const state = getState();
        state.deleteOpenCodeHandover(key, record);
        inFlight.delete(record);
        // At once: a bot that dies now must not tell it again. The files stay until the next start, should the prompt be taken back.
        state.flush().catch((error) => console.error(`[openCodeHandover] ${keyToString(key)}: saving that the agent was told failed:`, error instanceof Error ? error.message : error));
      },
      release: () => { inFlight.delete(record); },
    };
  }

  function getTopicLine(record: OpenCodeHandoverRecord): (() => string) | null {
    const isSomethingRead = record.files.length > 0;
    if (!isSomethingRead && !record.isPartMissing) return null;
    if (record.isConversationKept) return () => t(isSomethingRead ? 'openCodeSwitch.earlierConversationWithSummary' : 'openCodeSwitch.earlierConversationUnread');
    const version = getState().getOpenCodeSwitch()?.runs.toString() ?? '';
    return () => t(isSomethingRead ? 'openCodeSwitch.newConversationWithSummary' : 'openCodeSwitch.newConversationUnread', { version });
  }

  function tellTopic(key: SessionKey, adapterName: string): boolean {
    // Claude greets for itself, and what OpenCode's version is does not matter there.
    const record = adapterName === openCodeAdapterName ? getDue(key, adapterName) : null;
    const getText = record && getTopicLine(record);
    if (record === null || getText === null) return false;
    if (!record.isTold) {
      getState().markOpenCodeHandoverTold(key);
      ports.tellTopic(key, getText);
    }
    return true;
  }

  function tellTopicOfNewConversation(key: SessionKey, adapterName: string): boolean {
    // A new conversation of Claude does not take the place of the one that waits for OpenCode.
    if (adapterName === openCodeAdapterName && getDue(key, adapterName)?.isConversationKept) getState().noteOpenCodeConversationLost(key);
    return tellTopic(key, adapterName);
  }

  async function forgetAtPick(key: SessionKey, adapterName: string): Promise<void> {
    if (adapterName === openCodeAdapterName) {
      await getState().clearOpenCodePast(key);
      return;
    }
    // Its OpenCode conversation is only set aside: what the way back brings stays.
    const record = getDue(key, adapterName);
    if (record !== null) getState().deleteOpenCodeHandover(key, record);
  }

  function getFormerModel(key: SessionKey): string | null {
    const state = getState();
    const untoldModel = state.getOpenCodeHandover(key)?.model;
    if (untoldModel !== undefined) return untoldModel;
    // Claude was told of the conversation meanwhile, or another one was picked there.
    return state.checkHasOpenCodeConversation(key) ? null : state.getOpenCodeOrigin(key)?.model ?? null;
  }

  return {
    collect,
    discardCollected,
    carryOver,
    removeToldFiles,
    checkIsPending: (key, adapterName) => getDue(key, adapterName) !== null,
    checkHasNews,
    take,
    tellTopic,
    tellTopicOfNewConversation,
    forgetAtPick,
    getFormerModel,
  };
}
