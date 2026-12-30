/**
 * @description Why the user needs it: an OpenCode 2 account lost its sign-in in the middle of work, and after signing in again the
 * topic goes on by itself instead of waiting to be told what it was doing. Scenarios: a turn is refused → one pinned notice with a
 * sign-in button, and after the sign-in the agent is told to continue; a message is held back before anything was sent → after the
 * sign-in that message alone goes; the topic is moved elsewhere or put to sleep → the notice loses its button and its promise; a
 * restart meanwhile changes nothing.
 *
 * The wait itself is in `state.json`; it ends in one function, {@link createOpenCodeSignInWaits}' `end`.
 */

import type { OpenCodeSignInWaitRecord, StateStore } from './state';
import { keyToString, type SessionKey } from './sessionKey';
import { releasePinnedNoticeSlot, surfacePinnedNotice, type PinnedNoticeSlots } from './connectors/telegram/pinnedNoticeSlot';
import type { ThreadSendOutcome } from './connectors/telegram/sendOutcome';

/** How a wait ends: the topic goes on after the sign-in, or it was ended some other way and nothing is continued. */
export type OpenCodeSignInWaitEnd = 'goingOn' | 'ended';

/** What a topic needs signed in, and how its notice reads. */
export interface OpenCodeSignInNeed {
  /** The model's provider. */
  provider: string;
  /** The account's id; `undefined`: OpenCode's own store login. */
  account: string | undefined;
  /** A turn that ran was refused; `false`: nothing was sent, the message is still with the bot. */
  isTurnRefused: boolean;
  /** Word why the sign-in is needed: the notice's first line. Asked once the topic waits, as it may take a while. */
  getNoticeLine: () => Promise<string>;
  /** The notice's second line, gone once the wait ends without going on. */
  promiseLine: string;
}

export interface OpenCodeSignInWaitPorts {
  state: Pick<StateStore, 'getOpenCodeSignInWait' | 'listOpenCodeSignInWaits' | 'setOpenCodeSignInWait'>;
  /** The slots of the topics' sign-in notices, shared with the other logged-out notices: a topic has one at a time. */
  slots: PinnedNoticeSlots;
  /** Post the notice, with its sign-in button. */
  send: (key: SessionKey, text: string) => Promise<ThreadSendOutcome>;
  /** Pin it so that the muted topic notifies. */
  pin: (key: SessionKey, messageId: number) => Promise<void>;
  unpin: (key: SessionKey, messageId: number) => Promise<void>;
  /** Take the button off the notice and, with `text`, rewrite it. */
  retireNotice: (key: SessionKey, messageId: number, text: string | null) => Promise<void>;
  /** The bot's own reminders write nothing into a topic that waits. */
  stopReminders: (key: SessionKey) => void;
  refreshIndicator: (key: SessionKey) => void;
  /** Whether the topic is still where the wait left it, on that account, with no work running. */
  checkCanGoOn: (key: SessionKey, wait: OpenCodeSignInWaitRecord) => boolean;
  /** Whether a person's message is held back for the sign-in. */
  checkHasHeldMessage: (key: SessionKey) => boolean;
  /** Tell the agent to continue the refused turn; held messages go with it. */
  resumeRefusedTurn: (key: SessionKey) => Promise<void>;
  /** Send the held messages, with nothing of the bot's own. */
  sendHeldMessages: (key: SessionKey) => Promise<void>;
}

export function createOpenCodeSignInWaits(ports: OpenCodeSignInWaitPorts) {
  const { state, slots } = ports;

  function save(key: SessionKey, wait: OpenCodeSignInWaitRecord | null): void {
    state.setOpenCodeSignInWait(key, wait).catch((error: unknown) => logFailure(key, 'saving the sign-in wait', error));
  }

  /** The topic's wait, when it is still the one `wait` was read as. */
  function getSameWait(key: SessionKey, wait: OpenCodeSignInWaitRecord): OpenCodeSignInWaitRecord | null {
    const current = state.getOpenCodeSignInWait(key);
    if (current === null || current.sinceMs !== wait.sinceMs) return null;
    return current.provider === wait.provider && current.account === wait.account ? current : null;
  }

  /**
   * End the topic's wait and give it back: unpin the notice and take its button; unless the topic goes on, its promise too.
   * `null` when the topic waits for no sign-in.
   */
  function end(key: SessionKey, how: OpenCodeSignInWaitEnd = 'ended'): OpenCodeSignInWaitRecord | null {
    const wait = state.getOpenCodeSignInWait(key);
    if (wait === null) return null;
    save(key, null);
    const slotMessageId = releasePinnedNoticeSlot(slots, keyToString(key));
    const messageId = wait.noticeMessageId ?? slotMessageId;
    if (messageId !== null) {
      void ports.unpin(key, messageId);
      void ports.retireNotice(key, messageId, how === 'goingOn' ? null : wait.noticeLine);
    }
    ports.refreshIndicator(key);
    return wait;
  }

  /** The wait of a topic that needs `need` now, begun when it had none. */
  function takeWait(key: SessionKey, need: OpenCodeSignInNeed): OpenCodeSignInWaitRecord {
    const { provider, account, isTurnRefused } = need;
    const held = state.getOpenCodeSignInWait(key);
    if (held !== null && held.provider === provider && held.account === account) {
      if (!isTurnRefused || held.isTurnRefused) return held;
      const refused = { ...held, isTurnRefused };
      save(key, refused);
      return refused;
    }
    if (held !== null) end(key);
    // The notice of something else gives way: the topic has one at a time.
    const otherNoticeId = releasePinnedNoticeSlot(slots, keyToString(key));
    if (otherNoticeId !== null) void ports.unpin(key, otherNoticeId);
    const wait = { key: keyToString(key), provider, account, sinceMs: Date.now(), noticeLine: '', isTurnRefused };
    save(key, wait);
    return wait;
  }

  /**
   * Wait for the sign-in `need` names, with one pinned notice per stop. The topic waits from the call on, so that a sign-in or a
   * command that comes while the notice is being worded finds the wait. Resolves with the notice's first line and whether this
   * call posted the notice.
   */
  async function surface(key: SessionKey, need: OpenCodeSignInNeed): Promise<{ isPosted: boolean; noticeLine: string }> {
    const wait = takeWait(key, need);
    ports.stopReminders(key);
    const k = keyToString(key);
    const noticeLine = await need.getNoticeLine();
    // Read again: the wait may have ended, or learnt of a refused turn, meanwhile.
    const current = getSameWait(key, wait);
    if (current === null || slots.has(k)) return { isPosted: false, noticeLine };
    const { promiseLine } = need;
    save(key, { ...current, noticeLine });
    const isPosted = await surfacePinnedNotice(slots, k, {
      send: async () => {
        const outcome = await ports.send(key, `${noticeLine}\n${promiseLine}`);
        if (outcome.kind !== 'sent') return outcome;
        const posted = getSameWait(key, wait);
        if (posted === null) void ports.retireNotice(key, outcome.messageId, noticeLine);
        else save(key, { ...posted, noticeMessageId: outcome.messageId });
        return outcome;
      },
      pin: (messageId) => ports.pin(key, messageId),
    });
    ports.refreshIndicator(key);
    return { isPosted, noticeLine };
  }

  /** At boot: the notices of the stored waits are up, so no second one is posted over them. */
  function restore(): void {
    for (const { wait } of state.listOpenCodeSignInWaits()) {
      if (wait.noticeMessageId !== undefined) slots.set(wait.key, wait.noticeMessageId);
    }
  }

  async function goOn(key: SessionKey, wait: OpenCodeSignInWaitRecord): Promise<void> {
    if (!ports.checkCanGoOn(key, wait)) return;
    if (wait.isTurnRefused) await ports.resumeRefusedTurn(key);
    else if (ports.checkHasHeldMessage(key)) await ports.sendHeldMessages(key);
  }

  /** `provider` was signed in on `account`: every topic that waited for it goes on, once. */
  async function goOnAfterSignIn(provider: string, account: string | undefined): Promise<void> {
    const signedIn = state.listOpenCodeSignInWaits().filter(({ wait }) => wait.provider === provider && wait.account === account);
    // Ended ahead of anything that takes time: a second sign-in meanwhile finds none of them.
    const ended = signedIn.flatMap(({ key }) => {
      const wait = end(key, 'goingOn');
      return wait === null ? [] : [{ key, wait }];
    });
    await Promise.all(ended.map(({ key, wait }) => goOn(key, wait).catch((error: unknown) => logFailure(key, 'going on after the sign-in', error))));
  }

  /**
   * Whether `target` leaves what the topic waits for: another account, or another provider of the same one. Another model of them is
   * still behind the lost sign-in. `provider` `undefined`: not told, so only the account decides.
   */
  function checkIsLeftBehind(key: SessionKey, target: { provider: string | undefined; account: string | undefined }): boolean {
    const wait = state.getOpenCodeSignInWait(key);
    return wait !== null && (wait.account !== target.account || (target.provider !== undefined && wait.provider !== target.provider));
  }

  /** The topic was moved by hand: a wait it left behind is over. */
  function endIfMovedAway(key: SessionKey, now: { provider: string | undefined; account: string | undefined }): void {
    if (checkIsLeftBehind(key, now)) end(key);
  }

  function checkIsWaiting(key: SessionKey): boolean {
    return state.getOpenCodeSignInWait(key) !== null;
  }

  /** The wait whose notice is `messageId`: what its button is about. `null`: the button is out of date. */
  function getNoticedWait(key: SessionKey, messageId: number): OpenCodeSignInWaitRecord | null {
    const wait = state.getOpenCodeSignInWait(key);
    if (wait === null || (wait.noticeMessageId !== undefined && wait.noticeMessageId !== messageId)) return null;
    return wait;
  }

  return { surface, end, restore, goOnAfterSignIn, checkIsLeftBehind, endIfMovedAway, checkIsWaiting, getNoticedWait };
}

export type OpenCodeSignInWaits = ReturnType<typeof createOpenCodeSignInWaits>;

function logFailure(key: SessionKey, what: string, error: unknown): void {
  console.error(`[OpenCode sign-in] ${keyToString(key)}: ${what} failed:`, error instanceof Error ? error.message : error);
}
