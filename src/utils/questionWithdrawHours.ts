/**
 * @description The values of the setting «after how long an unanswered question is withdrawn» (`/question_wait`) and which one applies
 * to a topic — kept apart, importing nothing, because the instance settings and the state store need them and load before any env
 * file is read.
 */

/** The value that means «never withdraw». */
export const neverWithdrawHours = 0;

/** What applies until the operator chooses: the owner's figure. */
export const defaultQuestionWithdrawHours = 24;

export const minQuestionWithdrawHours = 1;

/** 30 days. */
export const maxQuestionWithdrawHours = 720;

/** The hours the screen offers as buttons. */
export const questionWithdrawButtonHours: readonly number[] = [1, 3, 6, 12, 24];

/** @description Whether `value` is one the setting can hold: whole hours within the limits, or «never» (a hand-edited file may hold anything). */
export function checkIsQuestionWithdrawHours(value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return false;
  return value === neverWithdrawHours || (value >= minQuestionWithdrawHours && value <= maxQuestionWithdrawHours);
}

/**
 * @description The hours after which a topic's unanswered question is withdrawn: its own value, else General's (the instance value),
 * else {@link defaultQuestionWithdrawHours}. {@link neverWithdrawHours} is a value like any other.
 */
export function resolveQuestionWithdrawHours(topicHours: number | undefined, generalHours: number | undefined): number {
  return topicHours ?? generalHours ?? defaultQuestionWithdrawHours;
}
