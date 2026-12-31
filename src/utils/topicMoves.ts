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
 * ({@link TopicMove.onOvertaken}), and a step that may hang gets a time limit of its own.
 *
 * A pick that took the work over and then finds that its agent does not start hands the work back ({@link TopicMove.handBack}): the move of the
 * bot it overtook takes it again ({@link TopicMove.takeBack}) and decides anew, once the pick is over (TGC-149).
 *
 * A command can end the conversation meanwhile ({@link TopicMoves.endConversation}): nothing of it goes on then, whoever makes the move.
 * The bot's own moves are off for good; a person's pick still brings the topic to its new place, with no prompt.
 *
 * Two mechanisms stop work that a command ended, and they do not know of each other. A wait for a sign-in is a record in `state.json`, and
 * going on takes that record first: gone, nothing goes on (TGC-96). A move under way has no record left to take, only the mark in memory that
 * {@link TopicMoves.endConversation} sets here (TGC-178): a new command that ends a conversation must call it, nothing else tells the moves.
 *
 * Pure bookkeeping, in memory: a restart ends every move, so an update of the bot waits for them ({@link TopicMoves.checkIsAnyExpected}).
 */

/** How a command ended the topic's conversation: `quit` leaves no agent in the topic, `replaced` puts another conversation in its place. */
export type ConversationEnd = 'quit' | 'replaced';

interface MoveRecord {
  isPick: boolean;
  /** When it began, on the clock of {@link TopicMovesOptions.getNowMs}. */
  sinceMs: number;
  isEnded: boolean;
  isOvertaken: boolean;
  /** The move that took the work over last; `null`: none did, or a command ended the conversation. */
  overtakenBy: MoveRecord | null;
  isWorkCarried: boolean;
  isHandedBack: boolean;
  isModelPicked: boolean;
  isPlacePicked: boolean;
  conversationEnd: ConversationEnd | null;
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
  /**
   * Whether the move that took the work from this one carries it on ({@link noteWorkCarried}). Not yet while that one, which has the work
   * already, only starts its agent: it may not come up, and a wait this move ended is then all that resumes the work.
   */
  readonly isWorkCarriedElsewhere: boolean;
  /** How a command ended the conversation since this move began ({@link TopicMoves.endConversation}): the move sends no prompt then. */
  readonly conversationEnd: ConversationEnd | null;
  /** Whether nothing that outranks this move is under way and none took the work over; read again after every await. */
  checkIsAlone(): boolean;
  /** Resolves once every move that outranks this one ended — at once with none —: whether the work is still this move's to carry on. */
  checkIsLeading(): Promise<boolean>;
  /** From here on the work is this move's: every one it outranks gives way. */
  takeOver(): void;
  /**
   * Whether the work this move took over needs no wait any more: its agent is up, or the conversation was left for another one. False again
   * when the first prompt reached no agent.
   */
  noteWorkCarried(isCarried: boolean): void;
  /**
   * The agent of this move did not start, so it cannot carry the work on: the move of the bot it took the work from takes it again. Whether
   * a move of the bot goes on with the work once this one ended, also one that nothing was taken from yet. An older pick stays replaced.
   */
  handBack(): boolean;
  /** Whether the move that took the work from this one handed it back: it is this one's again, to be decided anew. Once per hand-back. */
  takeBack(): boolean;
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

export interface TopicMovesOptions {
  /** The most an update waits for one of the moves. */
  updateWaitLimitMs: number;
  /** The clock; a test sets its own. */
  getNowMs?: () => number;
}

/** `by`: the move that has the work now; `null`: nobody, a command ended the conversation. */
function overtake(record: MoveRecord, by: MoveRecord | null): void {
  record.isOvertaken = true;
  record.overtakenBy = by;
  record.isHandedBack = false;
  for (const callback of record.handleOvertaken.splice(0)) callback();
}

export class TopicMoves<TShared extends object> {
  /** Each topic's moves under way, in the order they began. */
  private readonly movesByTopic = new Map<string, { records: MoveRecord[]; shared: TShared }>();

  private readonly updateWaitLimitMs: number;
  private readonly getNowMs: () => number;

  constructor(private readonly createShared: () => TShared, { updateWaitLimitMs, getNowMs = Date.now }: TopicMovesOptions) {
    this.updateWaitLimitMs = updateWaitLimitMs;
    this.getNowMs = getNowMs;
  }

  /** Begin a move or a pick of the topic, ahead of anything it awaits. The caller ends it in a `finally`. */
  begin(topicKey: string, { isPick }: TopicMoveOptions): TopicMove<TShared> {
    const topic = this.movesByTopic.get(topicKey) ?? { records: [], shared: this.createShared() };
    this.movesByTopic.set(topicKey, topic);
    let handleEnd = (): void => {};
    const ended = new Promise<void>((resolve) => { handleEnd = resolve; });
    const record: MoveRecord = {
      isPick, sinceMs: this.getNowMs(), isEnded: false, isOvertaken: false, overtakenBy: null, isWorkCarried: false, isHandedBack: false, isModelPicked: false, isPlacePicked: false, conversationEnd: null, handleOvertaken: [], switchUnderWay: null, end: handleEnd, ended,
    };
    topic.records.push(record);

    const checkOutranks = (one: MoveRecord, other: MoveRecord): boolean =>
      one.isPick === other.isPick ? topic.records.indexOf(one) > topic.records.indexOf(other) : one.isPick;
    const findOutranking = (): MoveRecord | undefined => topic.records.find((other) => other !== record && checkOutranks(other, record));
    const listOutranked = (): MoveRecord[] => (record.isEnded ? [] : topic.records.filter((other) => other !== record && checkOutranks(record, other)));

    return {
      shared: topic.shared,
      get isModelPicked() { return record.isModelPicked; },
      get isPlacePicked() { return record.isPlacePicked; },
      get isWorkCarriedElsewhere() { return record.overtakenBy?.isWorkCarried === true; },
      get conversationEnd() { return record.conversationEnd; },
      checkIsAlone: () => !record.isOvertaken && findOutranking() === undefined,
      checkIsLeading: async () => {
        for (let outranking = findOutranking(); outranking !== undefined; outranking = findOutranking()) await outranking.ended;
        return !record.isOvertaken;
      },
      takeOver: () => {
        for (const other of listOutranked()) overtake(other, record);
      },
      noteWorkCarried: (isCarried) => { record.isWorkCarried = isCarried; },
      handBack: () => {
        const ofBot = listOutranked().filter((other) => !other.isPick && other.conversationEnd === null);
        for (const other of ofBot) if (other.overtakenBy === record) other.isHandedBack = true;
        return ofBot.some((other) => !other.isOvertaken || other.isHandedBack);
      },
      takeBack: () => {
        if (!record.isHandedBack) return false;
        record.isHandedBack = false;
        record.isOvertaken = false;
        record.overtakenBy = null;
        return true;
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

  /**
   * A command ends the topic's conversation; call it ahead of the command's first await. The bot's own moves under way are off, and every
   * pick under way knows it ({@link TopicMove.conversationEnd}). One that begins later finds nothing of what they told each other.
   */
  endConversation(topicKey: string, end: ConversationEnd): void {
    const topic = this.movesByTopic.get(topicKey);
    if (topic === undefined) return;
    topic.shared = this.createShared();
    for (const record of topic.records) {
      record.conversationEnd = end;
      if (!record.isPick) overtake(record, null);
    }
  }

  /**
   * Whether an update of the bot has a move to wait for: a restart ends it, and nothing takes it up again. Not for one under way longer than
   * {@link TopicMovesOptions.updateWaitLimitMs}, which may never end; for the other moves of its topic it goes on as before.
   */
  checkIsAnyExpected(): boolean {
    const nowMs = this.getNowMs();
    return [...this.movesByTopic.values()].some(({ records }) => records.some(({ sinceMs }) => nowMs - sinceMs < this.updateWaitLimitMs));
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
