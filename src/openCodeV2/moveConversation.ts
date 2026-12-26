/**
 * @description Where an OpenCode 2 conversation lives, and the way it goes from one account's store to another's.
 *
 * The STORES say where it lives; a topic's record says only which account it shall run on, and every resume brings the
 * conversation there. So a move that broke off anywhere needs no repair: {@link OpenCodeV2Conversations.locate} names the whole
 * copy, and the next resume brings it again.
 *
 *   on `from`   what runs is stopped, background commands too → the topic that has it awake lets go → what waits in the inbox is
 *               kept with the bot and deleted there → archived → exported, with its sub-agents' and without what its provider
 *               keeps for that login (`providerData.ts`)
 *   on `to`     the older copy is deleted → imported, the parent first and archived with the stamp 1 → brought back, and from
 *               here on `to` holds the conversation
 *   on `from`   the copy is deleted; one that could not be stays archived, and the next move there replaces it
 *
 * The stamp 1 keeps a copy that has not arrived whole from being the one archived last. Its update time could not tell: an import
 * renews it (measured).
 *
 * Only the hold protects a conversation, not the archive mark: an archived one takes a prompt and answers it (measured), and that
 * turn would be deleted with the old copy. So everything that takes a conversation up runs in {@link OpenCodeV2Conversations.hold}.
 */

import { keyToString, type SessionKey } from '../sessionKey';
import { KeyedTransitionQueue } from '../utils/keyedTransitionQueue';
import { checkIsOpenCodeV2Error, type OpenCodeV2Client, type OpenCodeV2SessionInfo, type OpenCodeV2SessionTransfer } from './client';
import type { OpenCodeV2PromptStore } from './promptStore';
import { getMessagesWithoutProviderData } from './providerData';
import { stopOpenCodeV2Conversations } from './stopRunning';
import {
  getOpenCodeV2UsedAt,
  readOpenCodeV2ConversationCopy,
  readOpenCodeV2Conversations,
  type OpenCodeV2ConversationCopy,
  type OpenCodeV2ConversationEntry,
  type OpenCodeV2DatabaseRead,
} from './storeDatabase';
import { getOpenCodeV2Store } from './storePaths';

/** The archive time of a copy that is arriving: older than any the server writes. */
const arrivingCopyStamp = 1;
const sessionPageSize = 200;

/** An account's store, as the adapter that runs its server offers it to a move. */
export interface OpenCodeV2ConversationHome {
  readonly storeName: string;
  /** Its server, started when it is down. */
  connectClient(): Promise<OpenCodeV2Client>;
  /** Its server when it runs; `null`: it does not, and none is started. */
  findRunningClient(): Promise<OpenCodeV2Client | null>;
  /** Run `call` behind the calls of the conversation that are under way; those asked meanwhile wait. */
  runSessionCall<TResult>(sessionId: string, call: (client: OpenCodeV2Client) => Promise<TResult>): Promise<TResult>;
  /** The topic that has the conversation awake here lets go of it, for `topic` to take it up. */
  letGoOfConversation(topic: SessionKey, sessionId: string): void;
  /** The topics that have the conversation awake here. */
  listAwakeTopics(sessionId: string): SessionKey[];
  /** The conversation's work was stopped for a move that failed: `topics` take it up again, unless it still runs. */
  resumeStoppedWork(sessionId: string, topics: SessionKey[]): Promise<void>;
}

export interface OpenCodeV2ConversationsPorts {
  dataDirectory: string;
  /** Every store of this instance; the files of an account in `unreadNames` cannot be read, so its server cannot be reached either. */
  listStores(): { storeNames: string[]; unreadNames: string[] };
  getHome(storeName: string): OpenCodeV2ConversationHome;
  promptStore: OpenCodeV2PromptStore;
}

export interface OpenCodeV2ConversationPlace {
  home: OpenCodeV2ConversationHome;
  /** All copies are: a move broke off. */
  isArchived: boolean;
}

/** A conversation of a list, once: the copy that goes on. */
export interface OpenCodeV2ListedConversation extends OpenCodeV2ConversationEntry {
  storeName: string;
}

export interface OpenCodeV2ConversationList {
  /** The one used last first. */
  conversations: OpenCodeV2ListedConversation[];
  /** The stores that could not be read: what lives there is not in the list. */
  unreadStoreNames: string[];
}

/** What a store holds; `serverNeeded`: only its server can tell, and it does not run. */
type StoreAnswer<TValue> = { kind: 'known'; value: TValue } | { kind: 'unknown' } | { kind: 'serverNeeded' };

/** The conversations of all accounts of the instance. */
export class OpenCodeV2Conversations {
  private readonly holds = new KeyedTransitionQueue();

  constructor(private readonly ports: OpenCodeV2ConversationsPorts) {}

  /** @description One at a time per conversation, whatever accounts are involved: taking it up, from the move until a topic has it. */
  hold<TResult>(sessionId: string, action: () => Promise<TResult>): Promise<TResult> {
    return this.holds.run(sessionId, action);
  }

  /**
   * @description The store the conversation lives in: the one whose copy is not archived, else the one archived last; `null` when no
   * store has it. Throws while that cannot be told. A store whose tables the bot does not know is asked through its server, started
   * for it only when no other store has the live copy.
   */
  async locate(sessionId: string): Promise<OpenCodeV2ConversationPlace | null> {
    const { storeNames, unreadNames } = this.ports.listStores();
    let isUnknown = unreadNames.length > 0;
    let last: { storeName: string; archivedAt: number } | null = null;
    const searches: Array<{ storeName: string; isStarting: boolean }> = storeNames.map((storeName) => ({ storeName, isStarting: false }));
    // Goes on over the stores put at its end meanwhile.
    for (const { storeName, isStarting } of searches) {
      const answer = await this.readCopy(storeName, sessionId, isStarting);
      if (answer.kind === 'unknown') isUnknown = true;
      else if (answer.kind === 'serverNeeded') searches.push({ storeName, isStarting: true });
      else if (answer.value?.archivedAt === null) return { home: this.ports.getHome(storeName), isArchived: false };
      else if (answer.value && (last === null || answer.value.archivedAt > last.archivedAt)) last = { storeName, archivedAt: answer.value.archivedAt };
    }
    if (isUnknown) throw new Error('the conversations of an account cannot be read now');
    return last === null ? null : { home: this.ports.getHome(last.storeName), isArchived: true };
  }

  /**
   * @description The conversations of all accounts, of one folder or of all, each once and in the store {@link locate} names. A store
   * whose tables the bot does not know is read through its server, started for it. While a store cannot be read, one that is archived
   * everywhere else is left out: it may go on there.
   */
  async list(directory?: string): Promise<OpenCodeV2ConversationList> {
    const { storeNames, unreadNames } = this.ports.listStores();
    const unreadStoreNames = [...unreadNames];
    const listed = new Map<string, OpenCodeV2ListedConversation>();
    for (const storeName of storeNames) {
      const answer = await this.readStore(storeName, {
        isStarting: true,
        readDatabase: (databasePath) => readOpenCodeV2Conversations(databasePath, directory),
        whenMissing: [],
        askServer: (client) => listOpenCodeV2ServerConversations(client, directory),
      });
      if (answer.kind !== 'known') {
        unreadStoreNames.push(storeName);
        continue;
      }
      for (const entry of answer.value) {
        const known = listed.get(entry.id);
        if (known === undefined || checkIsNewerCopy(entry, known)) listed.set(entry.id, { ...entry, storeName });
      }
    }
    const conversations = [...listed.values()]
      .filter((entry) => entry.archivedAt === null || unreadStoreNames.length === 0)
      .sort((one, other) => other.usedAt - one.usedAt);
    return { conversations, unreadStoreNames };
  }

  private readCopy(storeName: string, sessionId: string, isStarting: boolean): Promise<StoreAnswer<OpenCodeV2ConversationCopy | null>> {
    return this.readStore(storeName, {
      isStarting,
      readDatabase: (databasePath) => readOpenCodeV2ConversationCopy(databasePath, sessionId),
      whenMissing: null,
      askServer: async (client) => {
        try {
          const { time } = await client.getSession(sessionId);
          return { archivedAt: time.archived ?? null };
        } catch (error) {
          if (checkIsOpenCodeV2Error(error, 404, 'SessionNotFoundError')) return null;
          throw error;
        }
      },
    });
  }

  /** The database first, then the server when it runs; `isStarting` starts it for tables only a server can read. */
  private async readStore<TValue>(storeName: string, read: {
    isStarting: boolean;
    readDatabase: (databasePath: string) => OpenCodeV2DatabaseRead<TValue>;
    whenMissing: TValue;
    askServer: (client: OpenCodeV2Client) => Promise<TValue>;
  }): Promise<StoreAnswer<TValue>> {
    const { databasePath } = getOpenCodeV2Store(this.ports.dataDirectory, storeName);
    const stored = read.readDatabase(databasePath);
    if (stored.kind === 'missing') return { kind: 'known', value: read.whenMissing };
    if (stored.kind === 'read') return { kind: 'known', value: stored.value };
    console.warn(`[OpenCode 2] the conversations in ${databasePath} cannot be read:`, stored.error instanceof Error ? stored.error.message : stored.error);
    try {
      const home = this.ports.getHome(storeName);
      const client = read.isStarting && stored.isUnknownFormat ? await home.connectClient() : await home.findRunningClient();
      if (client === null) return { kind: stored.isUnknownFormat ? 'serverNeeded' : 'unknown' };
      const value = await read.askServer(client);
      return { kind: 'known', value };
    } catch (error) {
      console.warn(`[OpenCode 2] the server of ${storeName} could not be asked for its conversations:`, error instanceof Error ? error.message : error);
      return { kind: 'unknown' };
    }
  }

  /**
   * @description Bring the conversation to `to`, for `topic` to take it up; within {@link hold}. One no store has is left to the
   * caller, whose server refuses it. Throws when it could not be brought: it goes on where it was, and so does the work of another
   * topic that was stopped for it; `topic` hears of the failure from the caller. `onMoving` is called once it is on its way.
   */
  async bring(sessionId: string, to: OpenCodeV2ConversationHome, topic: SessionKey, onMoving?: () => void): Promise<void> {
    const place = await this.locate(sessionId);
    if (place === null) return;
    const { home: from, isArchived } = place;
    if (from.storeName === to.storeName) {
      if (!isArchived) return;
      const client = await to.connectClient();
      await client.setSessionArchived(sessionId, false);
      return;
    }
    console.log(`[OpenCode 2] bringing ${sessionId} from the store ${from.storeName} to ${to.storeName}`);
    onMoving?.();
    const destination = await to.connectClient();
    let isArchiveAsked = false;
    let isImportAsked = false;
    const stoppedIds = new Set<string>();
    let otherTopics: SessionKey[] = [];
    try {
      const transfers = await from.runSessionCall(sessionId, async (source) => {
        otherTopics = from.listAwakeTopics(sessionId).filter((key) => keyToString(key) !== keyToString(topic));
        await stopOpenCodeV2Conversations(source, ({ rootId }) => rootId === sessionId, { stoppedIds }).catch((error: unknown) => {
          throw new Error('its work could not be stopped', { cause: error });
        });
        from.letGoOfConversation(topic, sessionId);
        await this.emptyInbox(source, sessionId, topic);
        isArchiveAsked = true;
        await source.setSessionArchived(sessionId, true);
        return exportConversation(source, sessionId);
      });
      isImportAsked = true;
      await destination.deleteSession(sessionId);
      for (const transfer of transfers) await destination.importSession(transfer);
      await destination.setSessionArchived(sessionId, false);
    } catch (error) {
      if (isArchiveAsked) await this.takeBack(sessionId, from, isImportAsked ? destination : null);
      if (stoppedIds.has(sessionId) && otherTopics.length > 0) await from.resumeStoppedWork(sessionId, otherTopics);
      throw error;
    }
    // An archived conversation still runs a turn when something of it wakes it, on the account it has left.
    await from.runSessionCall(sessionId, (source) => source.deleteSession(sessionId))
      .catch((error: unknown) => console.warn(`[OpenCode 2] the copy of ${sessionId} left in ${from.storeName} could not be deleted:`, error instanceof Error ? error.message : error));
  }

  /**
   * Nothing goes along with an export that no turn has read. What the bot sent is saved already and waits, under its ids, for the next
   * prompt of its topic; a sub-agent's report, and whatever else nobody gave up, becomes a note of `topic`. Kept first, then deleted.
   */
  private async emptyInbox(client: OpenCodeV2Client, sessionId: string, topic: SessionKey): Promise<void> {
    const { promptStore } = this.ports;
    const items = await client.listInbox(sessionId);
    const waitingIds = new Set(items.map((item) => item.id));
    // Given up: these are taken off and kept by nobody.
    const knownIds = new Set(promptStore.loadLeftBehind(sessionId));
    for (const key of promptStore.listTopicsWith(sessionId)) {
      const work = promptStore.load(key);
      const isOfInbox = (record: { sessionId: string; messageId: string }) => record.sessionId === sessionId && waitingIds.has(record.messageId);
      for (const record of work.records.filter(isOfInbox)) knownIds.add(record.messageId);
      promptStore.save(key, { ...work, records: work.records.map((record) => (isOfInbox(record) ? { ...record, isParked: true } : record)) });
    }
    const notes = items.flatMap(({ id, type, payload }) => (type === 'compaction' || knownIds.has(id) || !payload?.text
      ? []
      : [{ sessionId, messageId: id, text: payload.text, isParked: true, isNote: true, isFromPerson: false }]));
    if (notes.length > 0) {
      const work = promptStore.load(topic);
      promptStore.save(topic, { ...work, records: [...work.records, ...notes] });
      const savedIds = new Set(promptStore.load(topic).records.map((record) => record.messageId));
      if (notes.some((note) => !savedIds.has(note.messageId))) throw new Error('what its sub-agents reported could not be saved');
    }
    for (const { id } of items) await client.deleteInboxItem(sessionId, id);
  }

  /** The move failed: `from` has the conversation again. Never two live copies: with the new one still there it stays archived, and {@link locate} decides. */
  private async takeBack(sessionId: string, from: OpenCodeV2ConversationHome, destination: OpenCodeV2Client | null): Promise<void> {
    try {
      await destination?.deleteSession(sessionId);
      const source = await from.connectClient();
      await source.setSessionArchived(sessionId, false);
    } catch (error) {
      console.warn(`[OpenCode 2] ${sessionId} stays archived until it is taken up again:`, error instanceof Error ? error.message : error);
    }
  }
}

/** The rule of {@link OpenCodeV2Conversations.locate}: the copy that is not archived, else the one archived last. */
function checkIsNewerCopy(copy: OpenCodeV2ConversationCopy, known: OpenCodeV2ConversationCopy): boolean {
  if (known.archivedAt === null) return false;
  return copy.archivedAt === null || copy.archivedAt > known.archivedAt;
}

/** @description The conversations a server holds, of one folder or of all; a sub-agent's session is part of its parent's. */
export async function listOpenCodeV2ServerConversations(client: OpenCodeV2Client, directory: string | undefined): Promise<OpenCodeV2ConversationEntry[]> {
  const sessions = await client.listSessions({ directory, limit: sessionPageSize }, Number.POSITIVE_INFINITY);
  return sessions.filter((session) => !session.parentID).map(getConversationEntry);
}

function getConversationEntry({ id, title, time }: OpenCodeV2SessionInfo): OpenCodeV2ConversationEntry {
  return {
    id,
    title: title ?? null,
    createdAt: time.created,
    usedAt: getOpenCodeV2UsedAt({ updated: time.updated, idle: time.idle ?? null, busy: time.busy ?? null }),
    archivedAt: time.archived ?? null,
  };
}

async function exportSession(client: OpenCodeV2Client, sessionId: string): Promise<OpenCodeV2SessionTransfer> {
  const { info, messages } = await client.exportSession(sessionId);
  return { info, messages: getMessagesWithoutProviderData(messages) };
}

/** The conversation and its sub-agents' sessions, each behind its parent, as another store takes them in. */
async function exportConversation(client: OpenCodeV2Client, sessionId: string): Promise<OpenCodeV2SessionTransfer[]> {
  const root = await exportSession(client, sessionId);
  const transfers: OpenCodeV2SessionTransfer[] = [{ ...root, info: { ...root.info, time: { ...root.info.time, archived: arrivingCopyStamp } } }];
  let parentIds = [sessionId];
  while (parentIds.length > 0) {
    const children: OpenCodeV2SessionInfo[] = [];
    for (const parentID of parentIds) {
      const ofParent = await client.listSessions({ parentID, limit: sessionPageSize }, Number.POSITIVE_INFINITY);
      children.push(...ofParent);
    }
    for (const child of children) {
      const transfer = await exportSession(client, child.id);
      transfers.push(transfer);
    }
    parentIds = children.map((child) => child.id);
  }
  return transfers;
}
