/**
 * @description Why the user needs it: an OpenCode 2 account lost its sign-in in the middle of work, and after signing in again the
 * topic goes on by itself instead of waiting to be told what it was doing. Scenarios: a turn is refused → one pinned notice with a
 * sign-in button, and after the sign-in the agent is told to continue; a message is held back before anything was sent → after the
 * sign-in that message alone goes; only a compaction is refused → the notice promises nothing, for nothing goes on; the topic is moved
 * elsewhere or put to sleep, also right after the sign-in → the notice loses its button and its promise, and nothing is sent; a restart
 * meanwhile changes nothing.
 *
 * The wait itself is in `state.json`; it ends in one function, {@link createOpenCodeSignInWaits}' `end`. A sign-in does not end it: it
 * stands until the tick in which the prompt goes out ({@link OpenCodeSignInWaitPorts.carryOn}), so whatever ends it until then — a
 * command, a pick, the agent's own words — is also what keeps the bot from sending anything.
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
  /** The notice's second line while the topic has work to go on with; gone once the wait ends without going on. */
  promiseLine: string;
  /** Its second line while there is none, as after a refused compaction; `null`: none. */
  idleLine: string | null;
}

/**
 * Whether a topic whose account is signed in can go on now. `free`: yes, also with work the agent left running in the background;
 * `turnRuns`: a turn that may be about something else already; `held`: for a moment, by a start, a compaction or a command that ends the
 * conversation; `left`: the topic is not where the wait left it.
 */
export type OpenCodeSignInStanding = 'free' | 'turnRuns' | 'held' | 'left';

export interface OpenCodeSignInWaitPorts {
  state: Pick<StateStore, 'getOpenCodeSignInWait' | 'listOpenCodeSignInWaits' | 'setOpenCodeSignInWait'>;
  /** The slots of the topics' sign-in notices, shared with the other logged-out notices: a topic has one at a time. */
  slots: PinnedNoticeSlots;
  /** Post the notice, with its sign-in button. */
  send: (key: SessionKey, text: string) => Promise<ThreadSendOutcome>;
  /** Pin it so that the muted topic notifies. */
  pin: (key: SessionKey, messageId: number) => Promise<void>;
  unpin: (key: SessionKey, messageId: number) => Promise<void>;
  /** Give the notice another text; its button stays. */
  rewriteNotice: (key: SessionKey, messageId: number, text: string) => Promise<void>;
  /** Take the button off the notice and, with `text`, rewrite it. */
  retireNotice: (key: SessionKey, messageId: number, text: string | null) => Promise<void>;
  /** The bot's own reminders write nothing into a topic that waits. */
  stopReminders: (key: SessionKey) => void;
  refreshIndicator: (key: SessionKey) => void;
  readStanding: (key: SessionKey, wait: OpenCodeSignInWaitRecord) => OpenCodeSignInStanding;
  /** Whether a person's message is held back for the sign-in. */
  checkHasHeldMessage: (key: SessionKey) => boolean;
  /** Whether a person has written in the topic since then: what tells a turn of theirs from one of the bot's own, as a scheduled run. */
  checkHasPersonWritten: (key: SessionKey, sinceMs: number) => boolean;
  /**
   * Bring the topic's session up and carry its work on: the agent told to continue a refused turn, or the held messages alone. `claim` is
   * called in the tick the prompt goes out, and ends the wait; `null`: the topic may not go on any more, or not yet, and nothing is sent.
   * Resolves `false` when the topic was told why it cannot go on.
   */
  carryOn: (key: SessionKey, claim: () => OpenCodeSignInWaitRecord | null) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
}

/** A wait whose account is signed in. */
type SignedInWait = OpenCodeSignInWaitRecord & { signedInAtMs: number };

/** How often a topic that cannot go on yet is looked at again. */
const goOnPollMs = 500;

export function createOpenCodeSignInWaits(ports: OpenCodeSignInWaitPorts) {
  const { state, slots } = ports;
  /** The topics {@link goOn} runs for. */
  const goingOn = new Set<string>();
  /** How many times each topic was refused, or had a message held back, since the bot started: whether a turn that ended was. */
  const needCounts = new Map<string, number>();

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

  /** {@link end}, unless the topic's wait is not `wait` any more. */
  function endSame(key: SessionKey, wait: OpenCodeSignInWaitRecord, how: OpenCodeSignInWaitEnd): boolean {
    return checkIsSame(key, wait) && end(key, how) !== null;
  }

  /** Whether the topic still waits, and for the same as when `wait` was read. */
  function checkIsSame(key: SessionKey, wait: OpenCodeSignInWaitRecord): boolean {
    return getSameWait(key, wait) !== null;
  }

  /** Whether a sign-in gives the topic something to go on with. */
  function checkHasWork(key: SessionKey, wait: OpenCodeSignInWaitRecord): boolean {
    return wait.isTurnRefused || ports.checkHasHeldMessage(key);
  }

  /** The wait of a topic that needs `need` now, begun when it had none. */
  function takeWait(key: SessionKey, need: OpenCodeSignInNeed): OpenCodeSignInWaitRecord {
    const k = keyToString(key);
    needCounts.set(k, (needCounts.get(k) ?? 0) + 1);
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
    const otherNoticeId = releasePinnedNoticeSlot(slots, k);
    if (otherNoticeId !== null) void ports.unpin(key, otherNoticeId);
    const wait = { key: k, provider, account, sinceMs: Date.now(), noticeLine: '', isTurnRefused, isGoingOnPromised: false };
    save(key, wait);
    return wait;
  }

  /** The notice is up without the promise, and there is work now: it gets the promise. */
  async function addPromiseWhenDue(key: SessionKey, wait: OpenCodeSignInWaitRecord, promiseLine: string): Promise<void> {
    const { noticeMessageId, noticeLine } = wait;
    if (wait.isGoingOnPromised || noticeMessageId === undefined || !checkHasWork(key, wait)) return;
    save(key, { ...wait, isGoingOnPromised: true });
    await ports.rewriteNotice(key, noticeMessageId, `${noticeLine}\n${promiseLine}`);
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
    if (current === null) return { isPosted: false, noticeLine };
    const { promiseLine, idleLine } = need;
    if (slots.has(k)) {
      await addPromiseWhenDue(key, current, promiseLine);
      return { isPosted: false, noticeLine };
    }
    const isGoingOnPromised = checkHasWork(key, current);
    const secondLine = isGoingOnPromised ? promiseLine : idleLine;
    save(key, { ...current, noticeLine, isGoingOnPromised });
    const isPosted = await surfacePinnedNotice(slots, k, {
      send: async () => {
        const outcome = await ports.send(key, secondLine === null ? noticeLine : `${noticeLine}\n${secondLine}`);
        if (outcome.kind !== 'sent') return outcome;
        const posted = getSameWait(key, wait);
        if (posted === null) {
          void ports.retireNotice(key, outcome.messageId, noticeLine);
          return outcome;
        }
        const noticed = { ...posted, noticeMessageId: outcome.messageId };
        save(key, noticed);
        // A message held back while the notice was on its way.
        void addPromiseWhenDue(key, noticed, promiseLine).catch((error: unknown) => logFailure(key, 'adding the promise to the notice', error));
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

  /** `wait` once its account is signed in; a second sign-in does not make what was written since the first any older. */
  function getSignedIn(wait: OpenCodeSignInWaitRecord): SignedInWait {
    return { ...wait, signedInAtMs: wait.signedInAtMs ?? Date.now() };
  }

  /** The topic's wait once its account is signed in; `null`: it waits for no sign-in, or still for one. */
  function getSignedInWait(key: SessionKey): SignedInWait | null {
    const wait = state.getOpenCodeSignInWait(key);
    return wait?.signedInAtMs === undefined ? null : getSignedIn(wait);
  }

  /** The last look, in the tick the prompt goes out. */
  function claim(key: SessionKey): OpenCodeSignInWaitRecord | null {
    const wait = getSignedInWait(key);
    if (wait === null || ports.readStanding(key, wait) !== 'free' || !checkHasWork(key, wait)) return null;
    return end(key, 'goingOn');
  }

  /**
   * Take the topic on from a wait whose account is signed in, as soon as it can go on; what ends the wait first ends this too. A person's
   * turn that ran meanwhile and was not refused is the topic at work already, so nothing is added to it; behind a turn of the bot's own,
   * as a scheduled run, the topic goes on.
   */
  async function goOn(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    if (goingOn.has(k)) return;
    goingOn.add(k);
    /** {@link needCounts} as a turn that runs was first seen. */
    let needCountAtTurn: number | null = null;
    try {
      let wait = getSignedInWait(key);
      while (wait !== null) {
        const standing = ports.readStanding(key, wait);
        if (standing === 'left') end(key);
        else if (standing === 'turnRuns') needCountAtTurn ??= needCounts.get(k) ?? 0;
        else if (standing === 'free') {
          const isAtWork = needCountAtTurn !== null && needCountAtTurn === (needCounts.get(k) ?? 0) && ports.checkHasPersonWritten(key, wait.signedInAtMs);
          needCountAtTurn = null;
          if (isAtWork || !checkHasWork(key, wait)) end(key, 'goingOn');
          else {
            const isUp = await ports.carryOn(key, () => claim(key));
            if (!isUp) endSame(key, wait, 'ended');
          }
        }
        wait = getSignedInWait(key);
        if (wait === null) return;
        await ports.sleep(goOnPollMs);
        wait = getSignedInWait(key);
      }
    } catch (error) {
      if (getSignedInWait(key) !== null) end(key);
      throw error;
    } finally {
      goingOn.delete(k);
    }
  }

  function goOnInEach(keys: readonly SessionKey[]): Promise<void[]> {
    return Promise.all(keys.map((key) => goOn(key).catch((error: unknown) => logFailure(key, 'going on after the sign-in', error))));
  }

  /** `provider` was signed in on `account`: every topic that waited for it goes on, once. */
  async function goOnAfterSignIn(provider: string, account: string | undefined): Promise<void> {
    const signedIn = state.listOpenCodeSignInWaits().filter(({ wait }) => wait.provider === provider && wait.account === account);
    // Saved, so that a restart of the bot before a topic has gone on does not forget the sign-in.
    for (const { key, wait } of signedIn) save(key, getSignedIn(wait));
    await goOnInEach(signedIn.map(({ key }) => key));
  }

  /** At boot, once the sessions are back: the topics whose account was signed in before the restart, and that had not gone on yet. */
  async function goOnAfterRestart(): Promise<void> {
    await goOnInEach(state.listOpenCodeSignInWaits().flatMap(({ key, wait }) => (wait.signedInAtMs === undefined ? [] : [key])));
  }

  /**
   * The bot took a waiting topic to `now` and carries its work on there itself: the wait stands until then, for that place. The wait, for
   * {@link endSame} in the tick the prompt goes out; `null` when the topic waits for no sign-in.
   */
  function moveAlong(key: SessionKey, now: { provider: string; account: string | undefined }): OpenCodeSignInWaitRecord | null {
    const wait = state.getOpenCodeSignInWait(key);
    if (wait === null) return null;
    const moved = { ...getSignedIn(wait), ...now };
    save(key, moved);
    return moved;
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

  /** The topic followed General's choice: a wait it left behind is over, but one about to go on goes on at the new place. */
  function followGeneral(key: SessionKey, now: { provider: string; account: string | undefined }): void {
    if (!checkIsLeftBehind(key, now)) return;
    if (getSignedInWait(key) === null) end(key);
    else moveAlong(key, now);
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

  return {
    surface, end, endSame, checkIsSame, restore, goOnAfterSignIn, goOnAfterRestart, moveAlong, followGeneral, checkIsLeftBehind, endIfMovedAway, checkIsWaiting, getNoticedWait,
  };
}

export type OpenCodeSignInWaits = ReturnType<typeof createOpenCodeSignInWaits>;

function logFailure(key: SessionKey, what: string, error: unknown): void {
  console.error(`[OpenCode sign-in] ${keyToString(key)}: ${what} failed:`, error instanceof Error ? error.message : error);
}
