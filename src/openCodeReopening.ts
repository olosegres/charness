/**
 * @description The conversations of OpenCode 2 after a start of the bot. The start waits for no server of OpenCode: it only notes the
 * conversations it left unopened, and each account's are opened in the background, one after another, as soon as its server answers.
 *
 * Main scenarios:
 *  - All is well: the conversations are back a moment after the start, with what was missed, their open question and their requests.
 *    Whatever a person does in such a topic meanwhile waits that moment ({@link OpenCodeReopening.waitBriefly}).
 *  - A server is silent, or its program file is being downloaded: its topics wait (`openCodeHold.ts` keeps what comes and asks for
 *    {@link OpenCodeReopening.reopenAccount} again), those of other accounts and of Claude do not.
 *  - The topic goes another way meanwhile, by a command: its former conversation is not opened over that.
 */

import { keyToString, type SessionKey } from './sessionKey';
import { getErrorText } from './utils/errorText';

export interface OpenCodeReopeningPorts {
  /** The account whose server has the topic's conversation; `null`: the login that is no account. */
  getAccountOf: (key: SessionKey) => string | null;
  /** Whether the topic still has this conversation, and nobody has opened it. */
  checkIsStillDue: (key: SessionKey, sessionId: string) => boolean;
  /** Resolves once the account's server answers; rejects when it stays down. */
  bringServerUp: (account: string | null) => Promise<void>;
  /** Conversations still to come: what the account's server says of an unknown one meanwhile waits for them. */
  setAwaitedSessions: (account: string | null, sessionIds: readonly string[]) => void;
  /** One change of a topic's session at a time. */
  runInLine: (key: SessionKey, run: () => Promise<void>) => Promise<void>;
  reopen: (key: SessionKey, sessionId: string) => Promise<void>;
  /** The conversation is open, or it is clear that it will not be: what the start put off for the topic follows, in this tick. */
  onSettled: (key: SessionKey, sessionId: string) => void;
  /** All conversations of the account are settled. */
  onAccountDone: (account: string | null) => void;
  /** How long a person's update waits for its conversation, from the first try on. */
  waitLimitMs?: number;
}

export interface OpenCodeReopening {
  /** The start leaves the topic's conversation to {@link reopenAccount}. */
  leave: (key: SessionKey, sessionId: string) => void;
  checkIsLeft: (key: SessionKey) => boolean;
  listLeft: () => SessionKey[];
  /** Bring the account's server up and open what was left of it. Rejects when the server stays down; the conversations stay left then. */
  reopenAccount: (account: string | null) => Promise<void>;
  /** The topic's agent or conversation is another one now, or was started by somebody else: what waited for the opening waits no longer. */
  settleIfGone: (key: SessionKey) => void;
  /** Resolves once the topic's conversation is settled, a few seconds after the first try at the latest. */
  waitBriefly: (key: SessionKey) => Promise<void>;
}

const defaultWaitLimitMs = 5_000;

interface LeftConversation {
  key: SessionKey;
  sessionId: string;
  isBeingOpened: boolean;
  settled: Promise<void>;
  resolveSettled: () => void;
}

export function createOpenCodeReopening(ports: OpenCodeReopeningPorts): OpenCodeReopening {
  const left = new Map<string, LeftConversation>();
  /** One round at a time for an account. */
  const rounds = new Map<string | null, Promise<void>>();
  let waitDeadline: number | null = null;

  const checkIsDue = ({ key, sessionId, isBeingOpened }: LeftConversation): boolean => isBeingOpened || ports.checkIsStillDue(key, sessionId);
  const listLeftConversations = (): LeftConversation[] => [...left.values()].filter(checkIsDue);

  function settle(conversation: LeftConversation): void {
    const { key, sessionId, resolveSettled } = conversation;
    if (!left.delete(keyToString(key))) return;
    try {
      ports.onSettled(key, sessionId);
    } catch (error) {
      console.error(`[reopening] ${keyToString(key)}: what follows the opening broke off:`, error);
    }
    resolveSettled();
  }

  async function openConversation(account: string | null, conversation: LeftConversation): Promise<void> {
    const { key, sessionId } = conversation;
    await ports.runInLine(key, async () => {
      if (!left.has(keyToString(key))) return;
      if (ports.checkIsStillDue(key, sessionId)) {
        conversation.isBeingOpened = true;
        try {
          await ports.reopen(key, sessionId);
        } catch (error) {
          // A server that went away again has said nothing of the conversation.
          await ports.bringServerUp(account);
          console.warn(`[reopening] ${keyToString(key)}: its conversation could not be opened, its next message tries again:`, getErrorText(error));
        } finally {
          conversation.isBeingOpened = false;
        }
      }
      settle(conversation);
    });
  }

  async function runRound(account: string | null): Promise<void> {
    await ports.bringServerUp(account);
    const conversations = listLeftConversations().filter(({ key }) => ports.getAccountOf(key) === account);
    if (conversations.length === 0) return;
    ports.setAwaitedSessions(account, conversations.map(({ sessionId }) => sessionId));
    try {
      for (const conversation of conversations) await openConversation(account, conversation);
    } finally {
      ports.setAwaitedSessions(account, []);
    }
    console.log(`[reopening] ${conversations.length} OpenCode conversations of ${account ?? 'the default login'} are settled`);
    ports.onAccountDone(account);
  }

  function getWaitDeadline(): number {
    waitDeadline ??= Date.now() + (ports.waitLimitMs ?? defaultWaitLimitMs);
    return waitDeadline;
  }

  return {
    leave: (key, sessionId) => {
      let resolveSettled = (): void => {};
      const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
      left.set(keyToString(key), { key, sessionId, isBeingOpened: false, settled, resolveSettled });
    },
    checkIsLeft: (key) => {
      const conversation = left.get(keyToString(key));
      return conversation !== undefined && checkIsDue(conversation);
    },
    listLeft: () => listLeftConversations().map(({ key }) => key),
    reopenAccount: (account) => {
      getWaitDeadline();
      const underWay = rounds.get(account);
      if (underWay !== undefined) return underWay;
      const round = runRound(account).finally(() => { rounds.delete(account); });
      rounds.set(account, round);
      return round;
    },
    settleIfGone: (key) => {
      const conversation = left.get(keyToString(key));
      if (conversation !== undefined && !checkIsDue(conversation)) settle(conversation);
    },
    waitBriefly: async (key) => {
      const conversation = left.get(keyToString(key));
      const waitMs = getWaitDeadline() - Date.now();
      if (conversation === undefined || !checkIsDue(conversation) || waitMs <= 0) return;
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); });
      await Promise.race([conversation.settled, limit]);
      clearTimeout(timer);
    },
  };
}
