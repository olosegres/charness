/**
 * @description The moves of one topic that run at the same time: the bot takes seconds to decide where a topic goes on after a usage
 * limit, a used-up credit or a refused sign-in, and to take it there; a person can pick another account, backend or model meanwhile.
 * ONE of them carries the interrupted work on — its notice, its prompt —, and the others give way to it (TGC-143).
 *
 * Which one: a person's pick outranks every move of the bot, whichever began first; of two picks, and of two moves of the bot, the
 * newer one outranks the older.
 *
 * Every move begins here ahead of its first await — the bot's before it DECIDES, or a pick made meanwhile would be written over. A move
 * asks {@link TopicMove.checkIsLeading} before each step the topic would see: it waits for the moves that outrank it to end, and goes on
 * only when none of them took the work over ({@link TopicMove.takeOver}) — a pick that was refused, or that only changed the model,
 * leaves the work to it. So a move of the bot waits for the picks, and a pick waits only for a newer pick. Neither may ask from inside
 * {@link TopicMove.runSwitch}: past that point the topic is on the other backend, and every other move waits the switch out
 * ({@link TopicMove.waitForSwitch}) and reads where the topic is after it.
 *
 * The price of the order: ONE step without a time limit holds every move it outranks, with whatever that one holds — a switch across
 * backends refuses the topic's messages until it ends. So a move lets go of that as soon as it is overtaken
 * ({@link TopicMove.onOvertaken}), and a step that may hang gets a time limit of its own. One that hangs all the same is given up after
 * {@link outrankingMoveWaitCapMs}, or no later move of the topic would go on until a restart.
 *
 * Pure bookkeeping, in memory: a restart ends every move.
 */

/**
 * The longest a move waits for ONE that outranks it. The slow steps of a pick have limits of their own — half a minute for a request to
 * an agent's server, two minutes for an agent that is still to be installed —, so one still running after this hangs.
 */
export const outrankingMoveWaitCapMs = 5 * 60 * 1000;

interface MoveRecord {
  isPick: boolean;
  isEnded: boolean;
  isOvertaken: boolean;
  /** It did not end in time: nothing waits for it any more. */
  isGivenUp: boolean;
  isModelPicked: boolean;
  isPlacePicked: boolean;
  handleOvertaken: Array<() => void>;
  /** The switch the move is making now, settled when it is over. */
  switchUnderWay: Promise<void> | null;
  end: () => void;
  ended: Promise<void>;
}

export interface TopicMoveOptions {
  /** A person's pick; false: a move the bot makes by itself. */
  isPick: boolean;
}

/** One move or pick of a topic ({@link TopicMoves.begin}). */
export interface TopicMove<TShared extends object> {
  /** What the moves under way at once tell each other; it lives from the first one's begin to the last one's end. */
  readonly shared: TShared;
  /** Whether a person picked a model since this move began: the model the move brings gives way to it. */
  readonly isModelPicked: boolean;
  /** Whether a pick that outranks this one brought the topic to another place of the same backend ({@link notePlacePicked}). */
  readonly isPlacePicked: boolean;
  /** Whether nothing that outranks this move is under way and none took the work over; read again after every await. */
  checkIsAlone(): boolean;
  /**
   * Resolves once every move that outranks this one ended — at once with none —: whether the work is still this move's to carry on. One that
   * does not end within {@link outrankingMoveWaitCapMs} is given up, for every move of the topic, and overtaken: come back to life, it
   * carries nothing on.
   */
  checkIsLeading(): Promise<boolean>;
  /** From here on the work is this move's: every one it outranks gives way. */
  takeOver(): void;
  /** Run `callback` once the move is overtaken, at once when it is already: it lets go of what would hold up the move that took over. */
  onOvertaken(callback: () => void): void;
  /** Make the step that ends the conversation the topic leaves; every other move waits it out ({@link waitForSwitch}). */
  runSwitch<TResult>(step: () => Promise<TResult>): Promise<TResult>;
  /** Wait out a switch another move is making; whether there was one, so what was read of the topic before it is out of date. */
  waitForSwitch(): Promise<boolean>;
  /** A person picked a model in this pick: every move it outranks keeps it. */
  noteModelPicked(): void;
  /**
   * This pick brought the topic to another place without taking the work over: with no wait armed there may be work the bot still has to
   * carry on, there. A move of the bot reads the new place itself; an older pick must not take the topic away from it.
   */
  notePlacePicked(): void;
  /** The move is over, whatever became of it. Idempotent. */
  end(): void;
}

function overtake(record: MoveRecord): void {
  record.isOvertaken = true;
  for (const callback of record.handleOvertaken.splice(0)) callback();
}

/** Whether `record` ended within {@link outrankingMoveWaitCapMs} from now. */
async function checkIsEndedInTime(record: MoveRecord): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const capped = new Promise<boolean>((resolve) => { timeout = setTimeout(() => resolve(false), outrankingMoveWaitCapMs); });
  try {
    return await Promise.race([record.ended.then(() => true), capped]);
  } finally {
    clearTimeout(timeout);
  }
}

export class TopicMoves<TShared extends object> {
  /** Each topic's moves under way, in the order they began. */
  private readonly movesByTopic = new Map<string, { records: MoveRecord[]; shared: TShared }>();

  constructor(private readonly createShared: () => TShared) {}

  /** Begin a move or a pick of the topic, ahead of anything it awaits. The caller ends it in a `finally`. */
  begin(topicKey: string, { isPick }: TopicMoveOptions): TopicMove<TShared> {
    const topic = this.movesByTopic.get(topicKey) ?? { records: [], shared: this.createShared() };
    this.movesByTopic.set(topicKey, topic);
    let handleEnd = (): void => {};
    const ended = new Promise<void>((resolve) => { handleEnd = resolve; });
    const record: MoveRecord = {
      isPick, isEnded: false, isOvertaken: false, isGivenUp: false, isModelPicked: false, isPlacePicked: false, handleOvertaken: [], switchUnderWay: null, end: handleEnd, ended,
    };
    topic.records.push(record);

    const checkOutranks = (one: MoveRecord, other: MoveRecord): boolean =>
      one.isPick === other.isPick ? topic.records.indexOf(one) > topic.records.indexOf(other) : one.isPick;
    const findOutranking = (): MoveRecord | undefined => topic.records.find((other) => other !== record && !other.isGivenUp && checkOutranks(other, record));
    const listOutranked = (): MoveRecord[] => (record.isEnded ? [] : topic.records.filter((other) => other !== record && checkOutranks(record, other)));

    return {
      shared: topic.shared,
      get isModelPicked() { return record.isModelPicked; },
      get isPlacePicked() { return record.isPlacePicked; },
      checkIsAlone: () => !record.isOvertaken && findOutranking() === undefined,
      checkIsLeading: async () => {
        for (let outranking = findOutranking(); outranking !== undefined; outranking = findOutranking()) {
          if (await checkIsEndedInTime(outranking)) continue;
          console.warn(`[topicMoves] ${topicKey}: a ${outranking.isPick ? "person's pick" : 'move'} still runs after ${outrankingMoveWaitCapMs} ms — going on without it`);
          outranking.isGivenUp = true;
          overtake(outranking);
        }
        return !record.isOvertaken;
      },
      takeOver: () => {
        for (const other of listOutranked()) overtake(other);
      },
      onOvertaken: (callback) => {
        if (record.isOvertaken) callback();
        else record.handleOvertaken.push(callback);
      },
      runSwitch: async (step) => {
        const running = step();
        record.switchUnderWay = running.then(() => {}, () => {});
        try {
          return await running;
        } finally {
          record.switchUnderWay = null;
        }
      },
      waitForSwitch: async () => {
        const switching = topic.records.flatMap((other) => (other === record ? [] : other.switchUnderWay ?? []));
        await Promise.all(switching);
        return switching.length > 0;
      },
      noteModelPicked: () => {
        for (const other of listOutranked()) other.isModelPicked = true;
      },
      notePlacePicked: () => {
        for (const other of listOutranked()) other.isPlacePicked = true;
      },
      end: () => {
        if (record.isEnded) return;
        record.isEnded = true;
        topic.records.splice(topic.records.indexOf(record), 1);
        if (topic.records.length === 0) this.movesByTopic.delete(topicKey);
        record.end();
      },
    };
  }

  /** A person picked a model for every topic `checkIsMeant` says it is for (General's): the moves under way there keep it. */
  noteModelPickedForAll(checkIsMeant: (topicKey: string) => boolean): void {
    for (const [topicKey, { records }] of this.movesByTopic) {
      if (!checkIsMeant(topicKey)) continue;
      for (const record of records) record.isModelPicked = true;
    }
  }
}

/**
 * @description A pick's last look before it ends the conversation the topic leaves (`ending`, its hold on it): a newer pick made while this
 * one was prepared is over first, and nothing holds the conversation meanwhile, as that pick may stay in it. The hold to make the switch
 * under; `null` when the newer pick took the topic — also only to another account of the backend it runs — and this one is off.
 */
export async function holdForLastPick<TEnding extends { release(): void }>(
  move: Pick<TopicMove<object>, 'checkIsAlone' | 'checkIsLeading' | 'isPlacePicked'>,
  ending: TEnding,
  holdAgain: () => TEnding,
): Promise<TEnding | null> {
  let held = ending;
  while (!move.checkIsAlone()) {
    held.release();
    if (!await move.checkIsLeading()) return null;
    held = holdAgain();
  }
  if (!move.isPlacePicked) return held;
  held.release();
  return null;
}
