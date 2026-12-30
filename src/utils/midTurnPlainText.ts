/**
 * @description Which wording the reminder of a mid-turn message gets (`utils/midTurnAnswerWatch.ts`), by whether the topic shows plain text
 * the agent wrote since that message.
 *
 * An agent often answers such a message in the turn's closing text. The reminder asked it to send the answer «now», and it did: the same
 * words again. The bot cannot tell by itself whether a text answered the message or spoke of the earlier task — Claude Code ends nearly
 * every turn with some text, so «a closing text counts as the answer» would switch the watch off and lose the messages it is there for.
 * So the agent still decides, but knows what the person has:
 * - text was shown → the reminder says so and asks to send only what is not answered there ({@link midTurnAnswerCheckPrompt});
 * - none was, or some of it was lost on its way (hidden by the topic's view, refused by Telegram) → it asks for the answer as before
 *   ({@link midTurnAnswerReminderPrompt}).
 *
 * Whether the agent then repeats itself is up to the agent: every text it sends is posted.
 *
 * Telegram usually refuses a text only after the reminder is written. If the reminder told the agent that the person has that text, the
 * answer is asked for after all. The number of the turn's last text in the topic's backlog tells it from later texts: those ask for nothing.
 *
 * In memory: a restart of the bot forgets it. Pure.
 */

import { midTurnAnswerCheckPrompt, midTurnAnswerReminderPrompt } from './midTurnAnswerWatch';

/** What is handed to the agent, as far as this cares. */
export interface AgentInput {
  /** Its answer is watched when a running turn takes it in (`checkIsMidTurnAnswerWatched`). */
  isMidTurnAnswerWatched: boolean;
  isAgentBusy: boolean;
}

/** The agent's plain text in the running turn, since the first watched message that went into it. */
interface TurnPlainText {
  isShown: boolean;
  /** Some of it never reached the topic: what is there may lack the answer. */
  isLost: boolean;
}

export interface MidTurnPlainText<K> {
  noteInput: (key: K, input: AgentInput) => void;
  /** The agent's own text goes to the topic. */
  noteShown: (key: K) => void;
  /** The topic's view hides text of the agent's. */
  noteHidden: (key: K) => void;
  /**
   * Telegram refused the text numbered `textNumber` for good. Returns whether a reminder counted on it, so that the answer must be asked for
   * after all: at most once per reminder.
   */
  noteRefused: (key: K, textNumber: number) => boolean;
  /** The turn is over; the next one may take a message in too. */
  noteTurnEnded: (key: K) => void;
  /** The reminder to write now, one per turn. `lastTextNumber`: the turn's last text in the topic's backlog. */
  takeReminderPrompt: (key: K, lastTextNumber: number) => string;
  forget: (key: K) => void;
}

export function createMidTurnPlainText<K>(getKeyId: (key: K) => string): MidTurnPlainText<K> {
  const turns = new Map<string, TurnPlainText>();
  /** The last text each topic's reminder counted on. */
  const countedOnTextNumbers = new Map<string, number>();

  function noteInput(key: K, input: AgentInput): void {
    const keyId = getKeyId(key);
    if (!input.isAgentBusy) turns.delete(keyId);
    // One reminder stands for all the messages the turn took in: the text since the first of them counts.
    else if (input.isMidTurnAnswerWatched && !turns.has(keyId)) turns.set(keyId, { isShown: false, isLost: false });
  }

  function noteShown(key: K): void {
    const turn = turns.get(getKeyId(key));
    if (turn) turn.isShown = true;
  }

  function noteHidden(key: K): void {
    const turn = turns.get(getKeyId(key));
    if (turn) turn.isLost = true;
  }

  function noteRefused(key: K, textNumber: number): boolean {
    const keyId = getKeyId(key);
    const countedOnTextNumber = countedOnTextNumbers.get(keyId);
    if (countedOnTextNumber !== undefined && textNumber <= countedOnTextNumber) {
      countedOnTextNumbers.delete(keyId);
      return true;
    }
    noteHidden(key);
    return false;
  }

  function takeReminderPrompt(key: K, lastTextNumber: number): string {
    const keyId = getKeyId(key);
    const turn = turns.get(keyId);
    turns.delete(keyId);
    if (turn === undefined || !turn.isShown || turn.isLost) return midTurnAnswerReminderPrompt;
    countedOnTextNumbers.set(keyId, lastTextNumber);
    return midTurnAnswerCheckPrompt;
  }

  return {
    noteInput,
    noteShown,
    noteHidden,
    noteRefused,
    noteTurnEnded: (key) => { turns.delete(getKeyId(key)); },
    takeReminderPrompt,
    forget: (key) => {
      turns.delete(getKeyId(key));
      countedOnTextNumbers.delete(getKeyId(key));
    },
  };
}
