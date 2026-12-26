/**
 * @description General's OpenCode account and model (`/limits` in General) reaching the topics that chose none of their own. A topic
 * on OpenCode with a conversation keeps what it runs until its next message (`openCodeOwed` in `state.json`), so no turn is cut and
 * the conversation goes on where it was; every other topic without a choice just loses what was recorded for it and takes General's
 * when it next runs OpenCode. A topic waiting for a usage limit the new account is not under goes on there at once. After a restart
 * only the owed topics are worked off: comparing every topic with General again would undo the bot's own limit moves.
 *
 * A person's pick in an owed topic is made on the account the topic runs on, the one its screens show, and ends the pending move. A
 * topic General's account could not take (`openCodeRefused`) is told once, stays where it is and tries again after that account's next
 * sign-in through the bot.
 */

import { openCodeAdapterName } from './adapters/adapterNames';
import { keyToString, type SessionKey } from './sessionKey';
import type { StateStore } from './state';
import type { OpenCodeChoice } from './topicChoices';
import { parseOpenCodeModelLabel } from './utils/fallbackChain';
import { checkIsTelegramKey } from './connectors/telegram/sessionKeyCodec';

/** How a topic's move onto General's choice ended; `busy`: its agent works again, so nothing was moved. */
export type OpenCodeSessionMove = { status: 'moved' | 'busy' } | { status: 'refused'; reason: string };

/** How the limit move of a waiting topic onto General's choice ended; no `reason`: the topic was already told. */
export type OpenCodeWaitingMove = { status: 'moved' } | { status: 'refused'; reason: string | null };

export interface OpenCodeForAllTopicsPorts {
  state: Pick<
    StateStore,
    | 'getAgent'
    | 'setAgent'
    | 'getTopicChoices'
    | 'getTopicDefaults'
    | 'getTopicSetting'
    | 'setOpenCodeChoice'
    | 'setOpenCodeForAllTopics'
    | 'addOpenCodeOwed'
    | 'checkIsOpenCodeOwed'
    | 'deleteOpenCodeOwed'
    | 'addOpenCodeRefused'
    | 'checkIsOpenCodeRefused'
    | 'takeOpenCodeRefused'
    | 'deleteOpenCodeAccountRecord'
  >;
  /** The model recorded for the topic itself (`utils/openCodePrefs.ts`). */
  loadRecordedModel: (key: SessionKey) => string | null;
  saveRecordedModel: (key: SessionKey, label: string) => void;
  clearRecordedModel: (key: SessionKey) => void;
  /** Every conversation that may hold an OpenCode record: the bound topics and the ones with a saved model. */
  listConversationKeys: () => SessionKey[];
  /** Whether the topic runs OpenCode now and has a conversation there to keep, one just starting included. */
  checkHasOpenCodeConversation: (key: SessionKey) => boolean;
  /** Whether the topic runs OpenCode now. */
  checkRunsOpenCode: (key: SessionKey) => boolean;
  /** Whether its agent is in a turn or has work of its own under way. */
  checkIsWorking: (key: SessionKey) => boolean;
  /** The `provider/model` the topic runs, asked of its agent; `null` when it cannot say. */
  readRunningModel: (key: SessionKey) => Promise<string | null>;
  /** Whether the topic waits for a usage limit's reset. */
  checkIsWaitingForLimit: (key: SessionKey) => boolean;
  /** Whether the topic waits for a usage limit that `choice` is not under. */
  checkIsWaitingClearOf: (key: SessionKey, choice: OpenCodeChoice) => Promise<boolean>;
  /** The limit move of a waiting topic onto `choice`: its work goes on there at once. */
  moveWaiting: (key: SessionKey, choice: OpenCodeChoice) => Promise<OpenCodeWaitingMove>;
  /** Whether a person's pick of another account waits for the end of the topic's turn. */
  checkIsPickWaiting: (key: SessionKey) => boolean;
  /** Move a conversation that is not working onto `choice`, live or asleep. */
  moveSession: (key: SessionKey, choice: OpenCodeChoice) => Promise<OpenCodeSessionMove>;
  /** Run `move` as the conversation's own step, holding the messages sent meanwhile until it is over. */
  runInTransition: (key: SessionKey, move: () => Promise<void>) => Promise<void>;
  /** Say in the topic why it stays where it is. */
  tellNotMoved: (key: SessionKey, choice: OpenCodeChoice, reason: string) => Promise<void>;
}

/** Whether two choices name the same account and model; no choice is the same as no choice. */
export function checkIsSameOpenCodeChoice(left: OpenCodeChoice | null | undefined, right: OpenCodeChoice | null | undefined): boolean {
  return left?.account === right?.account && left?.model === right?.model;
}

export function createOpenCodeForAllTopics(ports: OpenCodeForAllTopicsPorts) {
  const { state } = ports;
  /** The topics a person is picking an account, a model or an effort in right now, with how many such picks. */
  const personPicks = new Map<string, number>();
  /** The topics whose owed move is being made. */
  const movingTopics = new Set<string>();
  /** How often General's account was signed in: a refusal asked for before the last sign-in says nothing about the account now. */
  let generalSignInCount = 0;

  function checkHasRecord(key: SessionKey): boolean {
    return state.getAgent(key)?.openCodeProfileId !== undefined || ports.loadRecordedModel(key) !== null;
  }

  async function deleteRecord(key: SessionKey): Promise<void> {
    ports.clearRecordedModel(key);
    await state.deleteOpenCodeAccountRecord(key);
  }

  /**
   * Whether the topic's records alone say what it runs on: an owed topic is not on General's account yet, and a refused one never got
   * there, also when nothing could be recorded for it.
   */
  function checkIsRunByRecord(key: SessionKey): boolean {
    return checkHasRecord(key) || state.checkIsOpenCodeOwed(key) || state.checkIsOpenCodeRefused(key);
  }

  /** The named login a topic uses: the recorded one; with nothing recorded, its choice's or General's. */
  function getAccountId(key: SessionKey): string | undefined {
    return checkIsRunByRecord(key) ? state.getAgent(key)?.openCodeProfileId : state.getTopicSetting(key, 'openCode')?.account;
  }

  /** The model a topic with nothing recorded takes; `null` leaves the server's default. */
  function getInheritedModel(key: SessionKey): string | null {
    const isOnOwnAccount = state.getAgent(key)?.openCodeProfileId !== undefined || state.checkIsOpenCodeOwed(key) || state.checkIsOpenCodeRefused(key);
    return isOnOwnAccount ? null : state.getTopicSetting(key, 'openCode')?.model ?? null;
  }

  /** Record, for a topic about to run OpenCode with nothing of its own, what it takes from its choice or General. */
  async function adoptInherited(key: SessionKey): Promise<void> {
    if (checkIsRunByRecord(key)) return;
    const choice = state.getTopicSetting(key, 'openCode');
    if (choice === undefined) return;
    if (choice.model !== undefined) ports.saveRecordedModel(key, choice.model);
    if (choice.account !== undefined) await state.setAgent(key, { name: openCodeAdapterName, openCodeProfileId: choice.account });
  }

  /**
   * @description General's pick (`null`: «Not set») for every topic without an OpenCode choice of its own, General's own agent
   * included. With «Not set» nothing moves: an owed topic's record goes when its next conversation starts.
   *
   * The value and the topics it has to reach are stored in one step, ahead of everything that takes time: a conversation that starts
   * meanwhile takes the new value, and one already on the old value is among the owed.
   */
  async function pickForAllTopics(generalKey: SessionKey, choice: OpenCodeChoice | null): Promise<void> {
    const keys = new Map<string, SessionKey>();
    for (const key of [...ports.listConversationKeys(), generalKey]) keys.set(keyToString(key), key);
    const following = [...keys.values()].filter((key) => {
      // General has no choice of its own: what an older state read there gives way to this pick.
      const isChosen = keyToString(key) !== keyToString(generalKey) && state.getTopicChoices(key).openCode !== undefined;
      return checkIsTelegramKey(key) && !isChosen;
    });
    await state.setOpenCodeForAllTopics(generalKey, choice, following);
    for (const key of following) {
      if (!ports.checkHasOpenCodeConversation(key)) await releaseOwedTopic(key);
    }
    const waiting: SessionKey[] = [];
    for (const key of following) {
      if (!state.checkIsOpenCodeOwed(key)) continue;
      if (!checkHasRecord(key)) {
        const model = await ports.readRunningModel(key);
        // It may have moved or ended while its agent was asked.
        if (model !== null && state.checkIsOpenCodeOwed(key) && !checkHasRecord(key)) ports.saveRecordedModel(key, model);
      }
      // The limit move goes without the mark: only a record tells it the login the topic runs on. Without one the topic stays owed.
      if (choice !== null && checkHasRecord(key) && await ports.checkIsWaitingClearOf(key, choice)) waiting.push(key);
    }
    if (choice === null) return;
    for (const key of waiting) {
      // A later pick in General works these topics off itself.
      if (!checkIsSameOpenCodeChoice(state.getTopicDefaults().openCode, choice)) return;
      // Its wait ended meanwhile by a message, which moved it, or by a command.
      if (!state.checkIsOpenCodeOwed(key)) continue;
      state.deleteOpenCodeOwed(key);
      await moveWaitingTopic(key, choice);
    }
  }

  /**
   * The limit move of a waiting topic; one that `choice` cannot take keeps waiting where it is and is told why. A refusal that a new
   * pick in General or a sign-in has overtaken is not one: the pick owes the topic its move itself, after the sign-in it is owed again.
   * A topic a person picked in meanwhile stays on that pick.
   */
  async function moveWaitingTopic(key: SessionKey, choice: OpenCodeChoice): Promise<void> {
    const signInCount = generalSignInCount;
    const move = await ports.moveWaiting(key, choice);
    if (move.status === 'moved' || !checkIsSameOpenCodeChoice(state.getTopicDefaults().openCode, choice)) return;
    if (state.getTopicChoices(key).openCode !== undefined) return;
    if (signInCount !== generalSignInCount) {
      state.addOpenCodeOwed(key);
      return;
    }
    state.addOpenCodeRefused(key);
    if (move.reason !== null) await ports.tellNotMoved(key, choice, move.reason);
  }

  /**
   * Whether General's change has to move the topic before anything more is written into its session. Not while a person picks there or
   * their pick waits for the turn's end: what they pick is on the account the topic runs on now, and it ends the owed move.
   */
  function checkIsMoveDue(key: SessionKey): boolean {
    return state.checkIsOpenCodeOwed(key) && state.getTopicDefaults().openCode !== undefined
      && !personPicks.has(keyToString(key)) && !ports.checkIsPickWaiting(key)
      && ports.checkRunsOpenCode(key) && !ports.checkIsWorking(key);
  }

  /**
   * @description Make a person's pick in the topic, its waking of the conversation included, with General's move held back. A pick that
   * became the topic's own choice ended that move (`setOpenCodeChoice`); after any other the topic is owed as before.
   */
  async function runPersonPick<TResult>(key: SessionKey, pick: () => Promise<TResult>): Promise<TResult> {
    const keyString = keyToString(key);
    personPicks.set(keyString, (personPicks.get(keyString) ?? 0) + 1);
    try {
      return await pick();
    } finally {
      const left = (personPicks.get(keyString) ?? 1) - 1;
      if (left === 0) personPicks.delete(keyString);
      else personPicks.set(keyString, left);
    }
  }

  /**
   * @description The owed move of a topic, made quietly. The topic stays owed until the move is made or refused: a message that comes
   * meanwhile waits behind it, and one whose agent works again is moved after that turn. A topic that cannot move is told once and tried
   * again only after a sign-in ({@link retryAfterSignIn}), at once when that sign-in ended during the move. When General changes during
   * the move, the topic goes on to the last pick.
   */
  async function moveOwedTopic(key: SessionKey): Promise<void> {
    movingTopics.add(keyToString(key));
    try {
      for (let choice = state.getTopicDefaults().openCode; choice !== undefined && checkIsMoveDue(key); choice = state.getTopicDefaults().openCode) {
        const signInCount = generalSignInCount;
        const move = await ports.moveSession(key, choice);
        if (move.status === 'busy') return;
        if (!checkIsSameOpenCodeChoice(state.getTopicDefaults().openCode, choice)) continue;
        if (move.status === 'refused' && signInCount !== generalSignInCount) continue;
        state.deleteOpenCodeOwed(key);
        if (move.status === 'refused') {
          state.addOpenCodeRefused(key);
          await ports.tellNotMoved(key, choice, move.reason);
        }
      }
    } finally {
      movingTopics.delete(keyToString(key));
    }
  }

  /**
   * Whether the topic's owed move is being made now. The message that brought the move about is sent after it, so another one written
   * meanwhile has to wait behind both, not in the window of the start the move makes: that is emptied as the move ends.
   */
  function checkIsMoving(key: SessionKey): boolean {
    return movingTopics.has(keyToString(key));
  }

  /**
   * @description An OpenCode account was signed in through the bot (`accountId` absent: OpenCode's own login of `providerId`). When it
   * is General's, the topics it could not take are owed again and go there with their next message. All are owed before anything takes
   * time, so a stop of the bot loses none. A topic with a choice of its own is none of them: an older version leaves its mark there.
   */
  async function retryAfterSignIn(providerId: string, accountId: string | undefined): Promise<void> {
    const choice = state.getTopicDefaults().openCode;
    if (choice === undefined || choice.account !== accountId) return;
    const choiceProviderId = choice.model === undefined ? undefined : parseOpenCodeModelLabel(choice.model)?.providerId;
    if (accountId === undefined && choiceProviderId !== undefined && choiceProviderId !== providerId) return;
    generalSignInCount += 1;
    const refused = state.takeOpenCodeRefused().filter((key) => state.getTopicChoices(key).openCode === undefined);
    for (const key of refused) state.addOpenCodeOwed(key);
    for (const key of refused) {
      if (!ports.checkHasOpenCodeConversation(key)) await releaseOwedTopic(key);
    }
  }

  /** An owed topic's conversation ends, or the topic leaves OpenCode: nothing of the old account is kept for it. */
  async function releaseOwedTopic(key: SessionKey): Promise<void> {
    if (!state.checkIsOpenCodeOwed(key)) return;
    state.deleteOpenCodeOwed(key);
    await deleteRecord(key);
  }

  /**
   * @description «As in General» (`/model`, `/accounts`): the topic drops its choice and takes General's as it takes any pick
   * made in it — now, on a limit wait by going on there, and a working one with its next message. With nothing chosen in General
   * it keeps what it runs until its next conversation.
   */
  async function followGeneral(key: SessionKey): Promise<void> {
    await state.setOpenCodeChoice(key, null);
    if (!ports.checkHasOpenCodeConversation(key)) {
      await deleteRecord(key);
      return;
    }
    const choice = state.getTopicDefaults().openCode;
    if (choice !== undefined && ports.checkIsWaitingForLimit(key)) {
      await moveWaitingTopic(key, choice);
      return;
    }
    await takeGeneral(key);
  }

  /** Take the topic, which is on OpenCode, to General's choice: now, or a working one with its next message. */
  async function takeGeneral(key: SessionKey): Promise<void> {
    state.addOpenCodeOwed(key);
    await ports.runInTransition(key, () => moveOwedTopic(key));
  }

  return { adoptInherited, checkIsMoveDue, checkIsMoving, followGeneral, getAccountId, getInheritedModel, moveOwedTopic, pickForAllTopics, releaseOwedTopic, retryAfterSignIn, runPersonPick, takeGeneral };
}
