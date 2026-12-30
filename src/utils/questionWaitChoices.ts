/**
 * @description The choices of the «question wait» setting and which one applies to a topic — kept apart, importing nothing, because the
 * instance settings and the state store need them and load before any env file is read.
 */

/** The question wait, in the order a picker lists it. */
export const questionWaitChoices = ['dontWait', 'tenMinutes', 'thirtyMinutes', 'oneHour', 'untilAnswered'] as const;

/** @name QuestionWaitChoice @description One value of the «question wait» setting. */
export type QuestionWaitChoice = (typeof questionWaitChoices)[number];

/** @description Whether `value` is one of the wait choices (a hand-edited state or settings file may hold anything). */
export function checkIsQuestionWaitChoice(value: string | undefined): value is QuestionWaitChoice {
  return questionWaitChoices.some((choice) => choice === value);
}

/** What applies until the operator chooses: the owner's figure. */
export const defaultQuestionWaitChoice: QuestionWaitChoice = 'thirtyMinutes';

/** @description The wait that applies to a topic: its own choice, else General's (the instance default), else {@link defaultQuestionWaitChoice}. */
export function resolveQuestionWait(topicChoice: QuestionWaitChoice | undefined, generalChoice: QuestionWaitChoice | undefined): QuestionWaitChoice {
  return topicChoice ?? generalChoice ?? defaultQuestionWaitChoice;
}
