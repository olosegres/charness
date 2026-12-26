/**
 * @description Removing a named OpenCode 2 account without losing a conversation: each account has a store of its own, so whatever lives
 * there is brought to the default login's store before anything of the account is deleted.
 *
 *   1  the account is marked: picks and sign-ins of it are refused, a start or a wake of a topic on it waits ({@link
 *      OpenCodeAccountRemovals.waitForEnd}), and what the topics on it do is stopped
 *   2  every conversation of its store is brought over, those no topic holds too
 *   3  nothing names the account any more, in one saved step; each topic is on the setting left for it (its own choice, General's), else
 *      on the default login
 *   4  the waiting starts go on, and so do the topics whose work was cut or waited for a usage limit, each told so in one line; one
 *      elsewhere whose wait would have ended on the account waits for its own; the store, its logins and its server are deleted
 *
 * Up to the save of 3 a failure removes nothing: the topics go on on the account, and what was brought over comes back with their next
 * wake. After it nothing fails any more, what cannot be deleted goes at the next start. A bot killed in the middle leaves the same two
 * states: the account with everything, or an empty one that «Remove» finishes. The work it had cut is saved as a retry that is due, so it
 * goes on after the restart.
 *
 * A waiting start holds its topic's queue, so the steps 1 to 3 ask the adapter and the state only, never a topic's queue. One that was
 * under way at the tap is let through by the adapter and stopped right after: it starts again behind the move
 * ({@link OpenCodeAccountRemovals.startUncut}).
 */

import type { OpenCodeV2AccountStore } from './adapters/createAdapter';
import { t } from './i18n';
import { getOpenCodeV2FailureReason } from './openCodeV2/failureReason';
import { OpenCodeV2ConversationStuckError, OpenCodeV2StoreUnreadError } from './openCodeV2/moveConversation';
import { keyToString, type SessionKey } from './sessionKey';
import type { StateStore } from './state';
import type { OpenCodeProfile } from './utils/openCodeProfiles';

/** How the removal of a named OpenCode login ended. */
export type OpenCodeLoginRemoval =
  /** `movedTo`: the accounts its topics went to, by name; `stayed`: the topics that could not go (OpenCode 1). */
  | { kind: 'removed'; movedTo: Array<{ name: string; count: number }>; stayed: number }
  /** The account is as it was; `text` says why. */
  | { kind: 'failed'; text: string };

export interface OpenCodeAccountRemovalPorts {
  state: Pick<StateStore, 'removeOpenCodeAccountRecords' | 'flush' | 'deleteOpenCodeAccountUsage' | 'checkIsOpenCodeOwed' | 'getTopicDefaults' | 'getApiRetries' | 'setApiRetry'>;
  /** Every conversation that may run OpenCode. */
  listConversationKeys: () => SessionKey[];
  checkRunsOpenCode: (key: SessionKey) => boolean;
  /** The named account the topic uses, `undefined` for the default login (`openCodeForAllTopics.ts`). */
  getAccountId: (key: SessionKey) => string | undefined;
  /** The name every screen shows for the account a topic of the removed one is on now. */
  getAccountName: (accountId: string | undefined, providerId: string) => string;
  cancelSignIns: (accountId: string) => Promise<void>;
  /** Drop the picks of the account that wait for the end of a turn, and say so. */
  dropWaitingPicks: (accountId: string) => Promise<void>;
  /** Whether a stop now cuts something: a turn, work of its own, a message kept for the sign-in. */
  checkIsCutByStop: (key: SessionKey, profile: OpenCodeProfile) => boolean;
  checkIsWaitingForLimit: (key: SessionKey) => boolean;
  /** The topics whose wait for a usage limit ends with a move onto the account. */
  listWaitsAimedAt: (accountId: string) => SessionKey[];
  /** Let the topic's wait end on the account it is on, and say so. */
  waitForOwnReset: (key: SessionKey) => Promise<void>;
  /** Stop what the topic runs on the account; the conversation, what waits in it and an armed retry stay. */
  stopForMove: (key: SessionKey, profile: OpenCodeProfile) => Promise<void>;
  clearRecordedModel: (key: SessionKey) => void;
  /** Retire the notice that asks the topic to sign in to the account. */
  clearSignInNotice: (key: SessionKey) => void;
  /** Tell the topic that the account `name` was removed and its work goes on on `destination`. */
  tellWorkGoesOn: (key: SessionKey, names: { name: string; destination: string }) => Promise<void>;
  /** Wake the topic and let its interrupted work go on; its saved retry is over with it. */
  carryWorkOn: (key: SessionKey) => Promise<void>;
  /** Drop the saved retry that kept the cut work of a topic which left OpenCode meanwhile; one its new agent has armed stays. */
  dropSavedWork: (key: SessionKey) => void;
  /** Delete the account's logins, server and store ({@link removeOpenCodeAccount}). */
  deleteAccount: (profile: OpenCodeProfile) => Promise<void>;
}

export type OpenCodeAccountRemovals = ReturnType<typeof createOpenCodeAccountRemovals>;

/** A removal from the tap to its end. */
interface RemovalUnderWay {
  sinceMs: number;
  /** The topics whose work it cut, until that work goes on. */
  cut: Map<string, SessionKey>;
}

/** A start or a wake of a topic that is on its way ({@link OpenCodeAccountRemovals.startUncut}). */
interface StartUnderWay {
  key: SessionKey;
  /** A removal began meanwhile: it stops what the start brings up. */
  isCut: boolean;
}

export function createOpenCodeAccountRemovals(ports: OpenCodeAccountRemovalPorts) {
  /** The accounts being removed, to the end. */
  const removedIds = new Set<string>();
  /** Those whose conversations are still on their way: settles once the topics are on another account, or the removal has failed. */
  const conversationMoves = new Map<string, Promise<void>>();
  const startsUnderWay = new Set<StartUnderWay>();
  const removalsUnderWay = new Set<RemovalUnderWay>();

  function checkIsBeingRemoved(accountId: string | undefined): boolean {
    return accountId !== undefined && removedIds.has(accountId);
  }

  /** The move a start of the topic has to wait for: of the account it is on, or of General's, which it is about to go to. */
  function getMoveInTheWay(key: SessionKey): Promise<void> | undefined {
    if (!ports.checkRunsOpenCode(key)) return undefined;
    const accountIds = [ports.getAccountId(key), ...(ports.state.checkIsOpenCodeOwed(key) ? [ports.state.getTopicDefaults().openCode?.account] : [])];
    return accountIds.map((id) => (id === undefined ? undefined : conversationMoves.get(id))).find((move) => move !== undefined);
  }

  /** @description Ahead of anything that wakes or starts the topic's OpenCode: wait until its account's conversations have moved. */
  async function waitForEnd(key: SessionKey): Promise<void> {
    for (let move = getMoveInTheWay(key); move !== undefined; move = getMoveInTheWay(key)) await move;
  }

  /**
   * @description Bring a topic's agent up with `start`, which throws or leaves it asleep (`checkIsAwake`) when it does not come up. One
   * that a removal of its account stopped the moment it was up is not a failed one: it starts again once the conversations have moved.
   */
  async function startUncut(key: SessionKey, start: () => Promise<void>, checkIsAwake: () => boolean): Promise<void> {
    let isStartedAgain = false;
    do {
      await waitForEnd(key);
      const underWay: StartUnderWay = { key, isCut: false };
      startsUnderWay.add(underWay);
      let failure: { error: unknown } | null = null;
      try {
        await start();
      } catch (error) {
        failure = { error };
      } finally {
        startsUnderWay.delete(underWay);
      }
      // Its stop may still be on the way: whether the topic is awake is told by the end of the removal.
      if (underWay.isCut) await waitForEnd(key);
      isStartedAgain = underWay.isCut && (failure !== null || !checkIsAwake());
      if (failure !== null && !isStartedAgain) throw failure.error;
    } while (isStartedAgain);
  }

  /** A bot killed before the work goes on finds a retry that is due at its next start, which carries it on wherever the topic is then. */
  async function saveInterruptedWork(topics: readonly SessionKey[]): Promise<void> {
    const saved = ports.state.getApiRetries();
    const unsaved = topics.filter((key) => saved[keyToString(key)] === undefined);
    if (unsaved.length === 0) return;
    await Promise.all(unsaved.map((key) => ports.state.setApiRetry(key, { kind: 'transient', attempt: 1, fireAt: Date.now() })));
    await ports.state.flush();
  }

  /** Stop every topic on the account; `cut` gets those whose work is cut, as it goes. A start under way ends first and is stopped then. */
  async function stopTopics(profile: OpenCodeProfile, store: OpenCodeV2AccountStore, topics: readonly SessionKey[], cut: Map<string, SessionKey>): Promise<void> {
    const noteCut = (key: SessionKey): void => {
      if (ports.checkIsCutByStop(key, profile)) cut.set(keyToString(key), key);
    };
    const stopAll = async (keys: readonly SessionKey[]): Promise<void> => {
      keys.forEach(noteCut);
      await saveInterruptedWork(keys.filter((key) => cut.has(keyToString(key)))).catch((error: unknown) => {
        console.warn('[accounts] the work a removal cuts could not be saved:', error instanceof Error ? error.message : error);
      });
      // To the end of all of them: what was cut goes on after a failure.
      const stops = await Promise.allSettled(keys.map(async (key) => {
        noteCut(key);
        await ports.stopForMove(key, profile);
      }));
      const failed = stops.find((stop) => stop.status === 'rejected');
      if (failed) throw failed.reason;
    };
    await stopAll(topics);
    // Whoever came up meanwhile asked before the mark; after it nobody can.
    for (let awake = store.listTopicsAwake(); awake.length > 0; awake = store.listTopicsAwake()) await stopAll(awake);
  }

  /**
   * @description Whether a removal cut the topic's work and has not let it go on yet: the saved retry that keeps it for a killed bot stays
   * then, also when a person's message ends every other retry of the topic.
   */
  function checkIsCutWorkKept(key: SessionKey): boolean {
    return [...removalsUnderWay].some(({ cut }) => cut.has(keyToString(key)));
  }

  /** @description A person ended the topic's work (`/quit`, `/new`, `/sleep`): the end of a removal does not bring it back. */
  function forgetCutWork(key: SessionKey): void {
    for (const { cut } of removalsUnderWay) cut.delete(keyToString(key));
  }

  /** @description Whether an update of the bot has a removal to wait for; not for one longer than `waitLimitMs`, which may never end. */
  function checkIsAnyExpected(waitLimitMs: number): boolean {
    const nowMs = Date.now();
    return [...removalsUnderWay].some(({ sinceMs }) => nowMs - sinceMs < waitLimitMs);
  }

  /** Step 3; rejects with everything put back. A topic that takes the setting left for it loses its recorded model once that is saved. */
  async function forgetAccount(accountId: string): Promise<void> {
    const records = ports.state.removeOpenCodeAccountRecords(accountId);
    try {
      await ports.state.flush();
    } catch (error) {
      records.undo();
      throw error;
    }
    for (const key of records.takingSetting) ports.clearRecordedModel(key);
  }

  function getFailureText(name: string, error: unknown): string {
    if (error instanceof OpenCodeV2StoreUnreadError) return t('accounts.openCodeNotRemovedUnread', { name });
    if (error instanceof OpenCodeV2ConversationStuckError) return t('accounts.openCodeNotRemovedConversation', { name, title: error.title, reason: getOpenCodeV2FailureReason(error.cause) });
    return t('accounts.openCodeNotRemoved', { name, reason: getOpenCodeV2FailureReason(error) });
  }

  /** Not waited for: the removal is over, and a wake may take long. */
  function carryWorkOn(topics: readonly SessionKey[]): void {
    for (const key of topics) {
      ports.carryWorkOn(key).catch((error: unknown) => {
        console.error(`[accounts] ${keyToString(key)}: its work did not go on after the removal of its account:`, error instanceof Error ? error.message : error);
      });
    }
  }

  /** The one line in a topic that goes on by itself, whose owner may pay for another account now. A sleeping one says it nowhere. */
  function tellWorkGoesOn(key: SessionKey, name: string, providerId: string): void {
    ports.tellWorkGoesOn(key, { name, destination: ports.getAccountName(ports.getAccountId(key), providerId) }).catch((error: unknown) => {
      console.error(`[accounts] ${keyToString(key)}: it was not told that its work goes on on another account:`, error instanceof Error ? error.message : error);
    });
  }

  /** @description Remove the account whose store is `store`; at most one removal of an account runs at a time. */
  async function remove(profile: OpenCodeProfile, store: OpenCodeV2AccountStore): Promise<OpenCodeLoginRemoval> {
    const name = profile.label || profile.id;
    if (removedIds.has(profile.id)) return { kind: 'failed', text: t('accounts.openCodeBeingRemoved', { name }) };
    let openGate = (): void => undefined;
    conversationMoves.set(profile.id, new Promise((resolve) => {
      openGate = resolve;
    }));
    removedIds.add(profile.id);
    store.setBeingRemoved(true);
    for (const start of startsUnderWay) if (getMoveInTheWay(start.key) !== undefined) start.isCut = true;
    const letTopicsGoOn = (): void => {
      conversationMoves.delete(profile.id);
      openGate();
    };
    const removal: RemovalUnderWay = { sinceMs: Date.now(), cut: new Map() };
    const { cut } = removal;
    removalsUnderWay.add(removal);
    /**
     * What was cut goes on now: from here on its saved record is the topic's own again. A topic that is a terminal or another agent's by
     * now left the work behind: nothing goes on there, not after a restart either.
     */
    const takeCutTopics = (): SessionKey[] => {
      const cutTopics = [...cut.values()];
      cut.clear();
      return cutTopics.filter((key) => {
        const isStillThere = ports.checkRunsOpenCode(key);
        if (!isStillThere) ports.dropSavedWork(key);
        return isStillThere;
      });
    };
    try {
      const topics = ports.listConversationKeys().filter((key) => ports.checkRunsOpenCode(key) && ports.getAccountId(key) === profile.id);
      try {
        await ports.cancelSignIns(profile.id);
        await ports.dropWaitingPicks(profile.id);
        await stopTopics(profile, store, topics, cut);
        await store.bringAllToDefault();
        await forgetAccount(profile.id);
      } catch (error) {
        // Not the error itself: it holds the title of the conversation that could not be moved, a person's words.
        console.warn(`[accounts] the OpenCode account ${profile.id} was not removed:`, error instanceof Error ? error.message : error);
        store.setBeingRemoved(false);
        removedIds.delete(profile.id);
        letTopicsGoOn();
        carryWorkOn(takeCutTopics());
        return { kind: 'failed', text: getFailureText(name, error) };
      }
      const counts = new Map<string, number>();
      for (const key of topics) {
        const destination = ports.getAccountName(ports.getAccountId(key), profile.provider);
        counts.set(destination, (counts.get(destination) ?? 0) + 1);
        ports.clearSignInNotice(key);
      }
      letTopicsGoOn();
      const topicKeys = new Set(topics.map(keyToString));
      const aimedElsewhere = ports.listWaitsAimedAt(profile.id).filter((key) => !topicKeys.has(keyToString(key)));
      const limitedTopics = topics.filter((key) => !cut.has(keyToString(key)) && ports.checkRunsOpenCode(key) && ports.checkIsWaitingForLimit(key));
      const goingOn = [...takeCutTopics(), ...limitedTopics];
      for (const key of goingOn) tellWorkGoesOn(key, name, profile.provider);
      carryWorkOn(goingOn);
      for (const key of aimedElsewhere) {
        ports.waitForOwnReset(key).catch((error: unknown) => {
          console.error(`[accounts] ${keyToString(key)}: the new end of its wait was not told:`, error instanceof Error ? error.message : error);
        });
      }
      await ports.deleteAccount(profile);
      ports.state.deleteOpenCodeAccountUsage(profile.id);
      return { kind: 'removed', movedTo: [...counts].map(([destination, count]) => ({ name: destination, count })), stayed: 0 };
    } finally {
      removedIds.delete(profile.id);
      removalsUnderWay.delete(removal);
    }
  }

  return { checkIsAnyExpected, checkIsBeingRemoved, checkIsCutWorkKept, forgetCutWork, remove, startUncut, waitForEnd };
}
