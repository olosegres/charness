/**
 * @description What each topic's agent is told of the conversation it cannot see any more, once the bot runs OpenCode 2. The person
 * writes on as before: the agent knows what was said, and one line in the topic says that its conversation is a new one.
 *
 * Main scenarios:
 *  - Before the bot restarts on OpenCode 2, every topic's conversation is read ({@link OpenCodeHandovers.collect}); for one that cannot
 *    be read, twice, the person is asked first, and its topic is told so after the restart.
 *  - After the restart one save of `state.json` takes all topics over ({@link OpenCodeHandovers.carryOver}, `utils/openCodeCarryOver.ts`).
 *  - The first message that starts a turn afterwards — a person's, a scheduled run, a reminder of an open request — carries what was
 *    read ahead of its own words ({@link OpenCodeHandovers.take}), once.
 *  - A topic that moves to Claude before that takes it along; only the model stays, for the OpenCode conversation it may begin later.
 *    One that ran Claude all the time keeps everything until OpenCode is back.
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
import { getErrorText } from './utils/errorText';
import { buildUpgradeHandover, fallbackBridgeTurnLimit } from './utils/fallbackBridge';
import type { CollectedOpenCodeConversation, OpenCodeHandoverRecord, OpenCodeSwitchRecord } from './utils/openCodeCarryOver';

/** Of the first look, at all of them side by side. */
export const conversationReadTimeoutMs = 10_000;
/** Of the second one, at one after another: a server asked for all of them at once may only have been slow. */
const conversationRereadTimeoutMs = 60_000;
/** The second look as a whole. The topics are held meanwhile. */
const conversationRereadLimitMs = 3 * 60_000;

const handoverDirectoryParts = ['opencode2', 'handovers'];
const ownerOnlyDirectoryMode = 0o700;
/** A switch's id names a folder. */
const switchIdPattern = /^[\w-]+$/;

export interface OpenCodeHandoverPorts {
  /** Asked at each call: the bot's store is created at its start. */
  getState: () => Pick<
    StateStore,
    | 'listOpenCodeConversations' | 'carryOpenCodeConversationsOver' | 'getOpenCodeSwitch' | 'getOpenCodeHandover' | 'listOpenCodeUntoldFiles'
    | 'markOpenCodeHandoverTold' | 'settleOpenCodeHandover' | 'flush'
  >;
  getDataDirectory: () => string;
  /** The adapter of the version that runs now, for the default login or a named account; `undefined`: there is no such account. */
  getOpenCodeAdapter: (account: string | undefined) => Pick<AgentAdapter, 'readConversationForHandover'> | undefined;
  /** The topic's project folder; `undefined`: it has none. */
  getWorkDir: (key: SessionKey) => string | undefined;
  /** Post the topic's line about the change. */
  tellTopic: (key: SessionKey, getText: () => string) => void;
  /** Test seams; production: the constants above. */
  readTimeoutMs?: number;
  rereadTimeoutMs?: number;
  rereadLimitMs?: number;
}

type OpenCodeConversationRef = ReturnType<StateStore['listOpenCodeConversations']>[number];

/** A conversation nobody could read, and the account whose server has it (`null`: the login that is no account). */
export interface UnreadOpenCodeConversation {
  key: SessionKey;
  account: string | null;
}

export interface CollectOpenCodeConversationsOptions {
  /** Their servers do not start, and that is known: they are not asked a second time. */
  deadAccounts?: ReadonlyArray<string | null>;
  /** Ends the second look. */
  signal?: AbortSignal;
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
  /**
   * Read every conversation the running version holds: all side by side, then once more what could not be read. `unread`: those nobody
   * could read, the log says why. Rejects when what was read cannot be written.
   */
  collect: (switchId: string, options?: CollectOpenCodeConversationsOptions) => Promise<{ readCount: number; unread: UnreadOpenCodeConversation[] }>;
  /** The switch does not happen: what {@link collect} read goes. */
  discardCollected: (switchId: string) => void;
  /** Take all topics over to OpenCode 2 with what was collected under the switch's id, in one save. Rejects with nothing changed. */
  carryOver: (openCodeSwitch: OpenCodeSwitchRecord) => Promise<void>;
  /**
   * Delete what was read and is told by now. At a start, ahead of the first prompt: until the bot ends, `/sleep` may take a prompt back
   * and have it told again. Nothing goes before the topics were taken over: what was collected is still needed then.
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
  /** Another conversation was picked for the topic's agent `adapterName`: nothing of the one before is told there. */
  forgetAtPick: (key: SessionKey, adapterName: string) => void;
  /** The model the topic's conversation last ran, until its OpenCode 2 conversation has begun, whatever other agent it ran meanwhile. */
  getFormerModel: (key: SessionKey) => string | null;
  /** There is such a conversation, and its model could not be read or it never ran one. */
  checkIsFormerModelUnknown: (key: SessionKey) => boolean;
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
  const {
    getState,
    readTimeoutMs = conversationReadTimeoutMs,
    rereadTimeoutMs = conversationRereadTimeoutMs,
    rereadLimitMs = conversationRereadLimitMs,
  } = ports;
  /** The handovers a prompt carries that is on its way to the agent. */
  const inFlight = new Set<OpenCodeHandoverRecord>();

  const getRootDirectory = (): string => path.join(ports.getDataDirectory(), ...handoverDirectoryParts);

  function getSwitchDirectory(switchId: string): string {
    if (!switchIdPattern.test(switchId)) throw new Error('the id of an OpenCode switch names a folder');
    return path.join(getRootDirectory(), switchId);
  }

  async function readConversation({ key, sessionId, account }: OpenCodeConversationRef, timeoutMs: number): Promise<ConversationForHandover> {
    const adapter = ports.getOpenCodeAdapter(account);
    const workDir = ports.getWorkDir(key);
    if (adapter?.readConversationForHandover === undefined) throw new Error('its OpenCode account is gone');
    if (workDir === undefined) throw new Error('the topic has no folder');
    return withDeadline(adapter.readConversationForHandover(key, workDir, sessionId, fallbackBridgeTurnLimit), timeoutMs);
  }

  /** `false`: it could not be read. */
  async function readAndSave(conversation: OpenCodeConversationRef, directory: string, timeoutMs: number): Promise<boolean> {
    const keyString = keyToString(conversation.key);
    let read: ConversationForHandover;
    try {
      read = await readConversation(conversation, timeoutMs);
    } catch (error) {
      console.warn(`[openCodeHandover] ${keyString}: the conversation could not be read:`, getErrorText(error));
      return false;
    }
    const fileName = `${createHash('sha256').update(keyString).digest('hex')}.json`;
    await writeFileAtomic(path.join(directory, fileName), JSON.stringify({ keyString, sessionId: conversation.sessionId, ...read }));
    return true;
  }

  async function collect(
    switchId: string,
    { deadAccounts = [], signal }: CollectOpenCodeConversationsOptions = {},
  ): Promise<{ readCount: number; unread: UnreadOpenCodeConversation[] }> {
    const directory = getSwitchDirectory(switchId);
    // An earlier try of the same switch may have left what is no longer true.
    dataDirFs.rmSync(directory, { recursive: true, force: true });
    dataDirFs.mkdirSync(directory, { recursive: true, mode: ownerOnlyDirectoryMode });
    const conversations = getState().listOpenCodeConversations();
    // Settled, not only failed: nothing is written any more once the caller removes the folder.
    const looks = await Promise.allSettled(conversations.map((conversation) => readAndSave(conversation, directory, readTimeoutMs)));
    const refused = looks.find((look) => look.status === 'rejected');
    if (refused !== undefined) throw refused.reason;
    const missed = conversations.filter((_conversation, index) => {
      const look = looks[index];
      return look.status === 'fulfilled' && !look.value;
    });

    const unread: UnreadOpenCodeConversation[] = [];
    const rereadUntil = Date.now() + rereadLimitMs;
    for (const conversation of missed) {
      const account = conversation.account ?? null;
      const timeoutMs = Math.min(rereadTimeoutMs, rereadUntil - Date.now());
      const isAskedAgain = timeoutMs > 0 && signal?.aborted !== true && !deadAccounts.includes(account);
      if (!isAskedAgain || !(await readAndSave(conversation, directory, timeoutMs))) unread.push({ key: conversation.key, account });
    }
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

  function removeToldFiles(): void {
    const root = getRootDirectory();
    if (getState().getOpenCodeSwitch() === null || !fs.existsSync(root)) return;
    try {
      const untold = new Set(getState().listOpenCodeUntoldFiles());
      for (const switchId of fs.readdirSync(root)) {
        const files = fs.readdirSync(path.join(root, switchId)).map((fileName) => path.join(switchId, fileName));
        const toldFiles = files.filter((file) => !untold.has(file));
        for (const file of toldFiles) dataDirFs.rmSync(path.join(root, file), { force: true });
        if (toldFiles.length === files.length) dataDirFs.rmSync(path.join(root, switchId), { recursive: true, force: true });
      }
    } catch (error) {
      console.warn('[openCodeHandover] what was told already could not be removed:', getErrorText(error));
    }
  }

  async function carryOver(openCodeSwitch: OpenCodeSwitchRecord): Promise<void> {
    const state = getState();
    const undo = state.carryOpenCodeConversationsOver({ openCodeSwitch, collected: listCollected(openCodeSwitch.id) });
    try {
      await state.flush();
    } catch (error) {
      undo();
      throw error;
    }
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
    return record !== null && (record.file !== undefined || record.isUnread === true);
  }

  function buildBlock({ file, isUnread }: OpenCodeHandoverRecord): string | null {
    if (file === undefined && !isUnread) return null;
    return buildUpgradeHandover(file === undefined ? null : readCollectedFile(path.join(getRootDirectory(), file)));
  }

  /**
   * `adapterName`'s agent has the handover, or is to have none. Told to another agent, it leaves OpenCode the model to begin with, or
   * that nobody knows it.
   */
  function settle(key: SessionKey, record: OpenCodeHandoverRecord, adapterName: string): void {
    const model = record.model === undefined ? {} : { model: record.model };
    getState().settleOpenCodeHandover(key, record, adapterName === openCodeAdapterName ? null : { ...model, isParked: true });
  }

  function take(key: SessionKey, adapterName: string): TakenOpenCodeHandover | null {
    const record = getDue(key, adapterName);
    if (record === null || inFlight.has(record)) return null;
    return {
      block: buildBlock(record),
      record,
      markInFlight: () => { inFlight.add(record); },
      markDelivered: () => {
        settle(key, record, adapterName);
        inFlight.delete(record);
        // At once: a bot that dies now must not tell it again. The files stay until the next start, should the prompt be taken back.
        getState().flush().catch((error) => console.error(`[openCodeHandover] ${keyToString(key)}: saving that the agent was told failed:`, getErrorText(error)));
      },
      release: () => { inFlight.delete(record); },
    };
  }

  function tellTopic(key: SessionKey, adapterName: string): boolean {
    // Claude greets for itself, and what OpenCode's version is does not matter there.
    if (adapterName !== openCodeAdapterName || !checkHasNews(key, adapterName)) return false;
    const state = getState();
    const record = state.getOpenCodeHandover(key);
    if (!record?.isTold) {
      state.markOpenCodeHandoverTold(key);
      ports.tellTopic(key, () => t(record?.isUnread ? 'openCodeSwitch.newConversationUnread' : 'openCodeSwitch.newConversationWithSummary'));
    }
    return true;
  }

  function forgetAtPick(key: SessionKey, adapterName: string): void {
    const record = getDue(key, adapterName);
    if (record !== null) settle(key, record, adapterName);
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
    forgetAtPick,
    getFormerModel: (key) => getState().getOpenCodeHandover(key)?.model ?? null,
    checkIsFormerModelUnknown: (key) => {
      const record = getState().getOpenCodeHandover(key);
      return record !== null && record.model === undefined;
    },
  };
}
