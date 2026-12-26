/**
 * @description The files and voice notes of a person that are on their way to the agent: being downloaded, recognised, or waiting for a
 * sleeping conversation to wake. They are in this process only, and Telegram hands each message over once: an automatic update waits
 * while there are any, and a stop of the bot tells the person which to send again (`bot.ts` `tellInputsLostByStop`). The items of an album
 * have a list of their own (`mediaGroupCollector.ts`).
 *
 * Pure and without dependencies.
 */

export type ArrivingInputKind = 'file' | 'voice';

export interface ArrivingInput<K> {
  key: K;
  kind: ArrivingInputKind;
  /** The person's message that brought it. */
  messageId: number;
}

export interface ArrivingInputTicket {
  /** The bot stops and the person is told to send it again: handed over all the same, it would reach the agent twice. */
  checkIsLost(): boolean;
  /** It is on its way no more: the agent has it, or the person was told why not. Safe to call twice. */
  settle(): void;
}

export interface ArrivingInputs<K> {
  add(input: ArrivingInput<K>): ArrivingInputTicket;
  /** The bot stops: what is on its way is lost, in the order it came, for the caller to tell. So is what is added later, which nobody is told of. */
  close(): ArrivingInput<K>[];
  readonly size: number;
}

export function createArrivingInputs<K>(): ArrivingInputs<K> {
  const arriving = new Set<ArrivingInput<K>>();
  let isClosed = false;
  return {
    add: (input) => {
      let isSettled = false;
      if (!isClosed) arriving.add(input);
      return {
        checkIsLost: () => isClosed && !isSettled,
        settle: () => {
          isSettled = true;
          arriving.delete(input);
        },
      };
    },
    close: () => {
      isClosed = true;
      const lost = [...arriving];
      arriving.clear();
      return lost;
    },
    get size() {
      return arriving.size;
    },
  };
}
