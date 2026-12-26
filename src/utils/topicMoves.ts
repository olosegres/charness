/**
 * @description The moves and picks of one topic that run at the same time: the bot's own move after a usage limit or a refused account
 * takes seconds, and a person can pick another account, backend or model meanwhile. The NEWEST one that carries the interrupted work on
 * does it alone — its notice, its prompt —, and every older one gives way to it (TGC-143).
 *
 * Every move begins here ahead of its first await. An older one asks {@link TopicMove.checkIsLeading} before each step the topic would
 * see: it waits for the newer ones to end, and goes on only when none of them took the work over ({@link TopicMove.takeOver}) — a pick that
 * was refused, or that only changed the model, leaves the work to it. A newer one never waits for an older one, except while that one is
 * inside {@link TopicMove.runSwitch}: past that point the topic is on the other backend, and the newer move reads where the topic is after it.
 *
 * Pure bookkeeping, in memory: a restart ends every move.
 */

interface MoveRecord {
  isEnded: boolean;
  isOvertaken: boolean;
  isModelPicked: boolean;
  /** The switch the move is making now, settled when it is over. */
  switchUnderWay: Promise<void> | null;
  end: () => void;
  ended: Promise<void>;
}

/** One move or pick of a topic ({@link TopicMoves.begin}). */
export interface TopicMove<TShared extends object> {
  /** What the moves under way at once tell each other; it lives from the first one's begin to the last one's end. */
  readonly shared: TShared;
  /** Whether a person picked a model since this move began: the model the move brings gives way to it. */
  readonly isModelPicked: boolean;
  /** Whether nothing newer is under way and none took the work over; read again after every await. */
  checkIsAlone(): boolean;
  /** Resolves once every newer move ended — at once with none —: whether the work is still this move's to carry on. */
  checkIsLeading(): Promise<boolean>;
  /** From here on the work is this move's: every older one gives way. */
  takeOver(): void;
  /** Make the step that ends the conversation the topic leaves; a newer move waits it out ({@link waitForSwitch}). */
  runSwitch<TResult>(step: () => Promise<TResult>): Promise<TResult>;
  /** Wait out a switch an older move is making; whether there was one, so what was read of the topic before it is out of date. */
  waitForSwitch(): Promise<boolean>;
  /** A person picked a model in this pick: every older move keeps it. */
  noteModelPicked(): void;
  /** The move is over, whatever became of it. Idempotent. */
  end(): void;
}

export class TopicMoves<TShared extends object> {
  private readonly movesByTopic = new Map<string, { records: MoveRecord[]; shared: TShared }>();

  constructor(private readonly createShared: () => TShared) {}

  /** Begin a move or a pick of the topic, ahead of anything it awaits. The caller ends it in a `finally`. */
  begin(topicKey: string): TopicMove<TShared> {
    const topic = this.movesByTopic.get(topicKey) ?? { records: [], shared: this.createShared() };
    this.movesByTopic.set(topicKey, topic);
    let handleEnd = (): void => {};
    const ended = new Promise<void>((resolve) => { handleEnd = resolve; });
    const record: MoveRecord = { isEnded: false, isOvertaken: false, isModelPicked: false, switchUnderWay: null, end: handleEnd, ended };
    const older = [...topic.records];
    topic.records.push(record);

    const findNewer = (): MoveRecord | undefined => topic.records.find((other) => other !== record && !older.includes(other));
    const checkIsAlone = (): boolean => !record.isOvertaken && findNewer() === undefined;

    return {
      shared: topic.shared,
      get isModelPicked() { return record.isModelPicked; },
      checkIsAlone,
      checkIsLeading: async () => {
        for (let newer = findNewer(); newer !== undefined; newer = findNewer()) await newer.ended;
        return !record.isOvertaken;
      },
      takeOver: () => {
        for (const other of older) other.isOvertaken = true;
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
        const switching = older.flatMap(({ switchUnderWay }) => switchUnderWay ?? []);
        await Promise.all(switching);
        return switching.length > 0;
      },
      noteModelPicked: () => {
        for (const other of older) other.isModelPicked = true;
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
