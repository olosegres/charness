/**
 * @description How far a topic has been shown its agent's answer, so that a bot that comes back — after a stop, a hot reload or a crash —
 * goes on exactly there: the words that never reached the topic are told, and none twice.
 *
 * One exception no bot can rule out: it is killed, or stops waiting, after Telegram took a NEW message and before Telegram's reply is here.
 * Nothing can be asked about that message later, so the next bot tells its words again: shown twice rather than perhaps never. A stop makes
 * it rare: it begins no message late, and waits for the ones on their way (`rateLimiter.ts` `shutdownOutputStartMaxMs`). An edit in that
 * moment repeats nothing where a history tells the text, the next bot makes it again; text of no history comes again as a message.
 *
 * An adapter names where each piece of its text ends in the conversation's own history ({@link AgentTextPosition}). On its way to the
 * topic a piece is joined with others, split into messages, put back after a 429 or dropped, so what is QUEUED says nothing about what
 * is SHOWN. This module keeps the queued pieces of a topic in their order and counts them off as messages land: by letters, everything but
 * white space and backticks — the only things joining and splitting add or drop. The position reached is saved at once.
 *
 * Text of no history (all of Claude's, whose log is read on from where the bot stopped reading; an error line) can be told by nobody but
 * the bot that holds it, so what a topic still waits for of it is saved, up to date with every message that lands, and the next bot shows
 * it before anything else. It leaves the file only as it lands: that bot may be killed before it could send it.
 * - Text read from a log is saved in ONE write with the place the log is read up to ({@link SavedShownAnswer.logTail}): the next bot tells
 *   the waiting text and reads on behind it. Saved apart, a kill between the two told a text twice or never.
 * - Any other is saved from the moment the bot goes away, and with it the texts of the history that wait ahead of it: told in their order.
 *
 * Only the conversation the topic is on ({@link ShownAnswersPorts.getConversationId}) is opened by the next bot, and only its history is
 * read. Text that still waits when the topic is on another one — another backend, a fork, `/quit` — is text of no history, saved as such.
 * That is looked up with every save and once more when the bot is gone, so no way out of a conversation has to be told here (TGC-148).
 *
 * A text it is left with is whole by itself: cut inside of a code block it begins with the block opened again, also when the block was
 * opened in a text that landed long before, and a block it ends inside of is closed.
 *
 * Pure apart from its ports; the file is `shownAnswerMarks.ts`.
 */

import type { JsonStreamTailOffset } from '../types';
import { closeCodeBlock, getCodeBlockState, getOpenCodeBlockField, openCodeBlockAgain, outsideCodeBlocks, type CodeBlockState } from './codeBlocks';

/** @description A place in a conversation's history: behind the first `length` characters of a text part. */
export interface AgentTextPosition {
  sessionId: string;
  messageId: string;
  /** `null`: the message as a whole is behind (a prompt, which has nothing to show). */
  partId: string | null;
  length: number;
}

export interface ShownAnswerMessage {
  id: number;
  /** Its text before rendering: what a continuation is appended to. */
  text: string;
}

/** @description What is saved of a topic. */
export interface ShownAnswerMark {
  position: AgentTextPosition;
  /** The message that ends at `position` and that more of the same text may still go into; `null`: more text opens a message of its own. */
  message: ShownAnswerMessage | null;
}

/** @description All that is kept of a topic from one bot to the next. */
export interface SavedShownAnswer {
  mark: ShownAnswerMark | null;
  /** What the bot before could not send any more and no history tells, oldest first, each a message of its own. */
  unsentTexts: string[];
  /** The place Claude's log is read up to: all of the answer before it was shown, or is in `unsentTexts`. Absent where no log is read. */
  logTail?: JsonStreamTailOffset;
}

/** @description A message (or an edit that grew one) that reached the topic, measured by {@link countLandedText}. */
export interface LandedText {
  letterCount: number;
  /** The backticks the message ends with. */
  endingTickCount: number;
}

/** A text and how much of it has been counted off. */
interface CountedText {
  text: string;
  offset: number;
}

interface QueuedText extends CountedText {
  /** Where `text` ends; `null` for a text that is not in the history (an error line). */
  position: AgentTextPosition | null;
  /** What stands between it and the text queued before it; `null`: it opens a message of its own. */
  joint: string | null;
  /** Where `text` begins, inside of a code block or not. */
  codeBlockBefore: CodeBlockState;
  /** Saved until it lands, whether the bot goes away or not: the bot before left it, or the log is read on behind it. */
  isKept: boolean;
  /** Of a conversation released since: still on its way to the topic, but told by no other bot, and no part of what is saved. */
  isReleased?: boolean;
}

interface TopicState<K> {
  key: K;
  mark: ShownAnswerMark | null;
  /** From the bot before, until {@link ShownAnswers.tellUnsentTexts}. */
  unsentTexts: string[];
  isTellingUnsentTexts: boolean;
  logTail: JsonStreamTailOffset | undefined;
  /** The log is read up to `logTail`, past a text that is still held on its way here: saved once `heldText` is queued. */
  heldLogTail: { logTail: JsonStreamTailOffset; heldText: string } | null;
  /** Without a limit: a piece let go of would be lost, and its letters counted off the ones behind it. The output holds the same texts. */
  queued: QueuedText[];
  /** Where the text queued last ends, also once it has landed. */
  codeBlock: CodeBlockState;
  /** The next text queued opens a message of its own. */
  isMessageClosed: boolean;
  /** The bot goes away and could not send a text of the topic: the mark stays before it, and the next bot tells it and all behind it. */
  isCutOff: boolean;
  /** What was saved last, serialised. */
  saved: string;
}

export interface ShownAnswersPorts<K> {
  getKeyId: (key: K) => string;
  load: (key: K) => SavedShownAnswer;
  /** Never throws. */
  save: (key: K, saved: SavedShownAnswer) => void;
  /** The text the adapter gave out that is held back before it is queued (`answeredPhraseFilter.ts`), if any. */
  getHeldText: (key: K) => string | null;
  /** The conversation on record for the topic whose history the next bot reads on in; `null`: it runs none that has such a history. */
  getConversationId: (key: K) => string | null;
}

/** @description What a bot that is gone could not send of a topic. */
export interface TextLeftToNextBot<K> {
  key: K;
  /** In characters. */
  length: number;
}

export interface ShownAnswers<K> {
  /** What the topic was shown last; `null` when that is not known. */
  getMark: (key: K) => ShownAnswerMark | null;
  /** What the bot before this one could not send any more, if anything: `tell` queues it now, ahead of anything else. Handed over only once. */
  tellUnsentTexts: (key: K, tell: (texts: readonly string[]) => void) => void;
  /** The agent's text goes to the topic's output, which sends it later; `joint` stands between it and what is queued before it. */
  noteQueued: (key: K, text: string, position: AgentTextPosition | undefined, joint?: string) => void;
  /** The text up to `position` is not to be shown (a view hides it), or there is none: counted once everything queued before it is out. */
  notePassedOver: (key: K, position: AgentTextPosition) => void;
  /** Queued text reached the topic; `message` — where it stands, `null` when more text cannot go into that message. */
  noteLanded: (key: K, landed: LandedText, message: ShownAnswerMessage | null) => void;
  /** Queued text was given up. `isOver`: for good, it is not to be told after a restart either. */
  noteDropped: (key: K, text: string, isOver: boolean) => void;
  /** The bot is about to go away: from here on a text given up, but not for good, cuts its topic off, and what is not sent is saved. */
  noteGoingAway: () => void;
  /** Nothing more is to be sent to the topic: it would stand before the text that was given up. The next bot tells both. */
  checkIsCutOff: (key: K) => boolean;
  /** The text that is to be sent next is left to the next bot when this one does not send it: not one of a released conversation. */
  checkIsKept: (key: K) => boolean;
  /** Nothing queued is left to send: whatever was miscounted ends here. */
  noteAllSettled: (key: K) => void;
  /** The next text opens a message of its own. */
  closeMessage: (key: K) => void;
  /** The code block the text that is to be sent next goes on in, if any. */
  getOpenCodeBlock: (key: K) => { openCodeBlock?: CodeBlockState };
  /** The agent's log is read up to `logTail`, and all of its answer before that place has been given out. */
  noteLogRead: (key: K, logTail: JsonStreamTailOffset) => void;
  /** The place the log is read on from, as saved with the texts that wait; `null` when none is known. */
  getLogTail: (key: K) => JsonStreamTailOffset | null;
  /** The topic is on another conversation, or on none: what waits of the one before is saved as text, also for a bot that is killed. */
  noteConversationChanged: (key: K) => void;
  /** The conversation is released: nothing of it is told after a restart. What is queued is still counted off as it lands. */
  forget: (key: K) => void;
  /** {@link forget} for a person's `/new` or `/quit`: when the bot goes away already, what waits is not sent any more, and is kept. */
  release: (key: K) => void;
  /** Nothing is sent any more: saved a last time, by the conversation each topic is on now. What the next bot has to tell. */
  noteGone: () => TextLeftToNextBot<K>[];
}

/** @description What an adapter asks and tells of it: where to go on after a restart, and what will never be shown. */
export interface ShownAnswersOfTopic<K> {
  /** `null`: not known, or a surface where the agent's text is not shown. */
  getPosition: (key: K) => AgentTextPosition | null;
  passOver: (key: K, position: AgentTextPosition) => void;
  forget: (key: K) => void;
}

/** Texts written while the bot was away that are told in full; of more, the recap tells. */
export const missedTextsMax = 20;

/**
 * @description Where a topic's answer stood in `sessionId` when the bot went away; `null` when this is no restart of the bot, or that is
 * not known of this conversation. One a person picked is not gone on in: they are shown its last turns, and what comes from now on.
 */
export function getShownPositionAtRestart<K>(
  shownAnswers: ShownAnswersOfTopic<K> | null,
  key: K,
  sessionId: string,
  options: { isWithRecentContext?: boolean; isBotRestart?: boolean } | undefined,
): AgentTextPosition | null {
  if (options?.isWithRecentContext) shownAnswers?.forget(key);
  if (!options?.isBotRestart) return null;
  const position = shownAnswers?.getPosition(key) ?? null;
  return position?.sessionId === sessionId ? position : null;
}

/**
 * @description A prompt goes into `sessionId`: from here on the topic follows the conversation, and what is written after `messageId` is
 * new to it — also when the bot goes away before any of it is shown.
 */
export function noteConversationFollowed<K>(shownAnswers: ShownAnswersOfTopic<K> | null, key: K, sessionId: string, messageId: string): void {
  if (shownAnswers === null || shownAnswers.getPosition(key)?.sessionId === sessionId) return;
  shownAnswers.passOver(key, { sessionId, messageId, partId: null, length: 0 });
}

const lettersRe = /[^\s`]/g;

/** @description How many letters the count goes by `text` holds. */
export function countLetters(text: string): number {
  return text.match(lettersRe)?.length ?? 0;
}

/** @description Measure a message for {@link ShownAnswers.noteLanded}. `alreadyShown`: how many of its letters the topic had before. */
export function countLandedText(message: string, alreadyShownLetterCount = 0): LandedText {
  const ending = /[\s`]*$/.exec(message)?.[0] ?? '';
  return {
    letterCount: Math.max(0, countLetters(message) - alreadyShownLetterCount),
    endingTickCount: ending.replace(/[^`]/g, '').length,
  };
}

function checkIsWhiteSpace(character: string): boolean {
  return character.trim() === '';
}

function checkIsLetter(character: string): boolean {
  return character !== '`' && !checkIsWhiteSpace(character);
}

/** Where `queued` stands in the history, `null` while the letters counted off belong to a text part before the one it names. */
function getReachedPosition(queued: QueuedText): AgentTextPosition | null {
  if (queued.position === null) return null;
  const length = queued.position.length - (queued.text.length - queued.offset);
  if (queued.offset === queued.text.length) return queued.position;
  return length > 0 ? { ...queued.position, length } : null;
}

/** Where the part of a queued text that has not landed begins in the history. */
function getStartPosition(queued: QueuedText, end: AgentTextPosition): AgentTextPosition {
  return { ...end, length: Math.max(0, end.length - (queued.text.length - queued.offset)) };
}

/** Move `queued` over up to `letterCount` letters; the letters left over. */
function skipLetters(queued: CountedText, letterCount: number): number {
  let left = letterCount;
  for (let index = queued.offset; index < queued.text.length && left > 0; index += 1) {
    if (checkIsLetter(queued.text[index])) left -= 1;
    queued.offset = index + 1;
  }
  return left;
}

/**
 * Move `queued` over what may follow the last letter: white space at its end, and backticks as far as the message ends with some — a
 * block closed there is not closed again. The backticks left over.
 */
function skipEnding(queued: CountedText, tickCount: number): number {
  let left = tickCount;
  let index = queued.offset;
  while (index < queued.text.length && (checkIsWhiteSpace(queued.text[index]) || (queued.text[index] === '`' && left > 0))) {
    if (queued.text[index] === '`') {
      left -= 1;
      queued.offset = index + 1;
    }
    index += 1;
  }
  if (index === queued.text.length) queued.offset = index;
  return left;
}

/** @description What is left of `text` once `landedMessages`, cut from it, are in the topic: a text of its own, a code block it was cut in opened again. */
export function getTextBehindLanded(text: string, landedMessages: readonly string[]): string {
  const counted: CountedText = { text, offset: 0 };
  skipLetters(counted, countLetters(landedMessages.join('')));
  skipEnding(counted, countLandedText(landedMessages.at(-1) ?? '').endingTickCount);
  return openCodeBlockAgain(text.slice(counted.offset), getCodeBlockState(text.slice(0, counted.offset)));
}

interface TakenText {
  /** Where the counted text ends; `null` when none of it is in the history. */
  position: AgentTextPosition | null;
  /** More text may go on right behind it, in the same message: it ended where a queued text ends, and nothing hidden or apart follows. */
  isOpenEnded: boolean;
}

/** Count `landed` off the queue. */
function takeLanded(queue: QueuedText[], landed: LandedText): TakenText {
  let position: AgentTextPosition | null = null;
  let isPassedOver = false;
  let letters = landed.letterCount;
  let ticks = landed.endingTickCount;
  while (queue.length > 0) {
    const [next] = queue;
    const offsetBefore = next.offset;
    letters = skipLetters(next, letters);
    if (letters === 0) ticks = skipEnding(next, ticks);
    const isWhole = next.offset === next.text.length;
    if (isWhole || next.offset > offsetBefore) position = getReachedPosition(next) ?? position;
    if (!isWhole) return { position, isOpenEnded: next.offset === 0 && next.joint !== null && !isPassedOver };
    isPassedOver = next.text === '';
    queue.shift();
  }
  return { position, isOpenEnded: !isPassedOver };
}

/** Where the part of a queued text that has not landed begins. */
function getCodeBlockBehindOffset({ text, offset, codeBlockBefore }: QueuedText): CodeBlockState {
  return getCodeBlockState(text.slice(0, offset), codeBlockBefore);
}

/** The queued texts `checkIsTold` picks, as the messages they would have made, each whole by itself. */
function getUnsentTexts(queue: readonly QueuedText[], checkIsTold: (queued: QueuedText) => boolean): string[] {
  const messages: { text: string; codeBlockBefore: CodeBlockState }[] = [];
  let isPreviousUnsent = false;
  for (const queued of queue) {
    const { text, offset, joint } = queued;
    const messageGoingOn = isPreviousUnsent && joint !== null ? messages.at(-1) : undefined;
    isPreviousUnsent = checkIsTold(queued);
    if (!isPreviousUnsent) continue;
    if (messageGoingOn) messageGoingOn.text += `${joint}${text}`;
    else messages.push({ text: text.slice(offset), codeBlockBefore: getCodeBlockBehindOffset(queued) });
  }
  return messages
    .map(({ text, codeBlockBefore }) => closeCodeBlock(openCodeBlockAgain(text, codeBlockBefore)))
    .filter((text) => text.trim() !== '');
}

export function createShownAnswers<K>(ports: ShownAnswersPorts<K>): ShownAnswers<K> {
  const topics = new Map<string, TopicState<K>>();
  let isGoingAway = false;

  function getTopic(key: K): TopicState<K> {
    const keyId = ports.getKeyId(key);
    const known = topics.get(keyId);
    if (known) return known;
    const loaded = ports.load(key);
    const topic: TopicState<K> = {
      key, mark: loaded.mark, unsentTexts: loaded.unsentTexts, logTail: loaded.logTail, heldLogTail: null,
      queued: [], codeBlock: outsideCodeBlocks, isTellingUnsentTexts: false, isMessageClosed: false, isCutOff: false, saved: JSON.stringify(loaded),
    };
    topics.set(keyId, topic);
    return topic;
  }

  /** What the next bot goes by: the texts it tells itself, and the place behind them in the history it reads on. */
  function getWhatIsLeft(topic: TopicState<K>): Pick<SavedShownAnswer, 'mark' | 'unsentTexts'> {
    const conversationId = ports.getConversationId(topic.key);
    const checkIsInHistory = (position: AgentTextPosition | null | undefined): boolean => position?.sessionId === conversationId;
    const waiting = topic.queued.filter(({ isReleased }) => !isReleased);
    const checkIsToldByNobody = ({ text, position, isKept }: QueuedText): boolean =>
      text !== '' && (position === null ? isGoingAway || isKept : !checkIsInHistory(position));
    const savedCount = waiting.map(checkIsToldByNobody).lastIndexOf(true) + 1;
    const saved = waiting.slice(0, savedCount);
    const lastPosition = saved.filter(({ position }) => position !== null).at(-1)?.position;
    const mark = lastPosition ? { position: lastPosition, message: null } : topic.mark;
    const next = checkIsInHistory(mark?.position) ? undefined : waiting.slice(savedCount).find(({ position }) => checkIsInHistory(position));
    return {
      mark: next?.position ? { position: getStartPosition(next, next.position), message: null } : mark,
      // Text of the history too, where it waits ahead of one that is not: told from there, it would come after it.
      unsentTexts: getUnsentTexts(saved, (queued) => queued.position !== null || checkIsToldByNobody(queued)),
    };
  }

  function save(topic: TopicState<K>): void {
    // Half of them queued, half not: what is saved holds them all.
    if (topic.isTellingUnsentTexts) return;
    const { mark, unsentTexts } = getWhatIsLeft(topic);
    const next: SavedShownAnswer = {
      mark,
      unsentTexts: [...topic.unsentTexts, ...unsentTexts],
      ...(topic.logTail ? { logTail: topic.logTail } : {}),
    };
    const serialised = JSON.stringify(next);
    if (serialised === topic.saved) return;
    topic.saved = serialised;
    ports.save(topic.key, next);
  }

  function checkIsKept(topic: TopicState<K>): boolean {
    return !topic.queued[0]?.isReleased;
  }

  function setMark(topic: TopicState<K>, mark: ShownAnswerMark | null): void {
    if (!topic.isCutOff) topic.mark = mark;
  }

  function queue(topic: TopicState<K>, text: string, position: AgentTextPosition | null, joint: string | null): void {
    const codeBlockBefore = joint === null ? outsideCodeBlocks : getCodeBlockState(joint, topic.codeBlock);
    topic.codeBlock = getCodeBlockState(text, codeBlockBefore);
    topic.queued.push({ text, offset: 0, position, joint, codeBlockBefore, isKept: topic.isTellingUnsentTexts });
  }

  function noteLanded(key: K, landed: LandedText, message: ShownAnswerMessage | null): void {
    const topic = getTopic(key);
    const { position, isOpenEnded } = takeLanded(topic.queued, landed);
    if (position !== null) setMark(topic, { position, message: isOpenEnded ? message : null });
    // A text outside the history stands below the answer now.
    else closeMarkMessage(topic);
    save(topic);
  }

  function closeMarkMessage(topic: TopicState<K>): void {
    if (topic.mark?.message) setMark(topic, { ...topic.mark, message: null });
  }

  function setLogTail(topic: TopicState<K>, logTail: JsonStreamTailOffset): void {
    // The same place is told again when only the agent's working state changed: a text queued since lies behind it, and is read again.
    const isReadFurther = topic.logTail?.sessionId !== logTail.sessionId || topic.logTail.offsetBytes !== logTail.offsetBytes;
    if (isReadFurther) for (const queued of topic.queued) queued.isKept = true;
    topic.logTail = logTail;
    save(topic);
  }

  function forget(key: K): void {
    const topic = getTopic(key);
    const queued = topic.queued.filter(({ text }) => text !== '').map((waiting) => ({ ...waiting, position: null, isKept: false, isReleased: true }));
    Object.assign(topic, { mark: null, unsentTexts: [], logTail: undefined, heldLogTail: null, queued, codeBlock: outsideCodeBlocks, isCutOff: false });
    save(topic);
  }

  return {
    getMark: (key) => getTopic(key).mark,
    tellUnsentTexts: (key, tell) => {
      const topic = getTopic(key);
      if (topic.unsentTexts.length === 0) return;
      topic.isTellingUnsentTexts = true;
      try {
        tell(topic.unsentTexts);
        topic.unsentTexts = [];
      } finally {
        topic.isTellingUnsentTexts = false;
      }
      save(topic);
    },
    noteQueued: (key, text, position, joint = '') => {
      const topic = getTopic(key);
      queue(topic, text, position ?? null, topic.isMessageClosed ? null : joint);
      topic.isMessageClosed = false;
      if (isGoingAway) save(topic);
      const { heldLogTail } = topic;
      topic.heldLogTail = null;
      // With more words joined to it, it ends behind that place: the one behind those is told next.
      if (heldLogTail?.heldText === text) setLogTail(topic, heldLogTail.logTail);
    },
    notePassedOver: (key, position) => {
      const topic = getTopic(key);
      queue(topic, '', position, null);
      if (topic.queued.length === 1) noteLanded(key, countLandedText(''), null);
      // The place a new conversation begins at does not wait for what the topic still gets of the old one.
      else save(topic);
    },
    noteLanded,
    noteDropped: (key, text, isOver) => {
      const topic = getTopic(key);
      if (!isOver && isGoingAway && checkIsKept(topic)) {
        // It stays queued: that is what the next bot is left with.
        topic.isCutOff = true;
        return;
      }
      const { position } = takeLanded(topic.queued, countLandedText(text));
      if (isOver && position !== null) setMark(topic, { position, message: null });
      save(topic);
    },
    noteGoingAway: () => {
      isGoingAway = true;
      for (const topic of topics.values()) save(topic);
    },
    checkIsCutOff: (key) => getTopic(key).isCutOff,
    checkIsKept: (key) => checkIsKept(getTopic(key)),
    noteAllSettled: (key) => {
      const topic = getTopic(key);
      if (topic.isCutOff) return;
      const last = topic.queued.filter(({ position }) => position !== null).at(-1);
      topic.queued = [];
      if (last?.position) setMark(topic, { position: last.position, message: null });
      save(topic);
    },
    closeMessage: (key) => {
      const topic = getTopic(key);
      topic.isMessageClosed = true;
      closeMarkMessage(topic);
      save(topic);
    },
    getOpenCodeBlock: (key) => {
      const { queued: [next] } = getTopic(key);
      return next ? getOpenCodeBlockField(getCodeBlockBehindOffset(next)) : {};
    },
    noteLogRead: (key, logTail) => {
      const topic = getTopic(key);
      const heldText = ports.getHeldText(key);
      topic.heldLogTail = heldText === null ? null : { logTail, heldText };
      if (heldText === null) setLogTail(topic, logTail);
    },
    getLogTail: (key) => getTopic(key).logTail ?? null,
    noteConversationChanged: (key) => save(getTopic(key)),
    forget,
    release: (key) => {
      if (isGoingAway) save(getTopic(key));
      else forget(key);
    },
    noteGone: () => [...topics.values()].flatMap((topic) => {
      save(topic);
      const length = topic.queued.reduce((sum, { text, offset, isReleased }) => isReleased ? sum : sum + text.length - offset, 0);
      return length === 0 ? [] : [{ key: topic.key, length }];
    }),
  };
}
