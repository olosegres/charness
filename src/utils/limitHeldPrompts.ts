/**
 * @description Prompts that arrived during an armed usage-limit wait (Jira plan
 * R23): posting them would only run into the limit again, so they are HELD and
 * delivered once nothing holds them any more. They are never dropped: they ride
 * the first prompt forwarded after the wait — its resume, the operator's next
 * message, a later post — or, when a new session starts with nothing to
 * forward, go to it on their own; except a start made while a command ends or
 * replaces the conversation (`/new`, a move, a start onto another agent): they
 * wait for the first prompt that command hands over, or the next one; and a
 * shell, which takes none of them: they wait for the topic's next agent
 * (`requests/README.md` § Turn starts, review 26 #5). The scheduler's fire
 * and a tracker's request share the hold through `postToSession`.
 */

import type { PromptsNotTakenIn } from '../requests/requestHeader';

/** Held per conversation at most; a scheduler firing all through a long wait must not flood the resume. */
export const limitHeldPromptsMax = 10;
/** Between two prompts delivered as one: each carries its own header. */
const heldPromptSeparator = '\n\n';
/**
 * The line that opens the held prompts after a message's own text. The message may be a forwarded one, whose mark has no end: without a
 * line of their own the scheduled runs below would read as the rest of the forwarded words.
 */
export const heldPromptsHeader = '[Held over the usage-limit wait — not part of the message above]';
/** The line that opens what was held while a tracker issue was PAUSED (`trackers/taskPause.ts`), after the message's own text. */
export const pauseHeldPromptsHeader = '[Held while this issue was paused — not part of the message above]';

/**
 * @name PauseHeldKind
 * @description What a prompt held over a pause is, so a pause that ends without a resume releases it to its own path: `scheduler` — a
 * scheduled run's text; `lostWork` — the lost-work note's post; `note` — the pause note the resume adds when a limit or account wait
 * carries it; `update` — a requester's comment (an issue update); `request` — a request's own prompt; `prompt` — a prompt the startup
 * buffer replayed while the pause stood (released as a bot post).
 */
export type PauseHeldKind = 'scheduler' | 'lostWork' | 'note' | 'update' | 'request' | 'prompt';

/**
 * @name LimitHeldPrompt
 * @description A prompt held over a usage-limit wait. `text` is the prompt as it
 * is posted at once — two holds of the same `text` are the same run; `heldText`,
 * when it differs, is what the prompt says once it arrives late (R27: a scheduled
 * run names when it was due).
 */
export interface LimitHeldPrompt {
  text: string;
  heldText?: string;
  /**
   * Held while a tracker issue was PAUSED (or its resume's continue prompt was pending), a limit wait beside it or not: no cap drops it,
   * and it leaves the hold only with a write that lands (the resume's prompt, a newer request's, or its own path when the pause ends
   * without a resume). Absent: a usage-limit wait's item, held and released as before S4b.
   */
  heldFor?: 'pause';
  /** A pause item's kind ({@link PauseHeldKind}). */
  kind?: PauseHeldKind;
  /** The request a pause item belongs to (a comment's target, a request's own prompt). */
  requestId?: string;
}

/** @description Whether `prompt` was held over a pause (see {@link LimitHeldPrompt.heldFor}). */
export function checkIsPauseHeldPrompt(prompt: Pick<LimitHeldPrompt, 'heldFor'>): boolean {
  return prompt.heldFor === 'pause';
}

/** What a held prompt says when it is finally delivered. */
function getDeliveredText(prompt: LimitHeldPrompt): string {
  return prompt.heldText ?? prompt.text;
}

/**
 * @description `held` with `prompt` added, the oldest dropped past {@link limitHeldPromptsMax}.
 * A prompt whose `text` is already held is not added again — a recurring job
 * firing all through a long wait runs once after it, like the scheduler's one
 * catch-up for missed runs, and says when it was FIRST due, as the catch-up does.
 */
export function getHeldPromptsWith(
  held: readonly LimitHeldPrompt[],
  prompt: LimitHeldPrompt,
): { held: LimitHeldPrompt[]; droppedCount: number } {
  if (held.some((heldPrompt) => heldPrompt.text === prompt.text)) return { held: [...held], droppedCount: 0 };
  const next = [...held, prompt];
  // Only the limit wait's items count against the cap, and only they are dropped: a pause item leaves only with a write that lands.
  const droppedCount = Math.max(0, next.filter((heldPrompt) => !checkIsPauseHeldPrompt(heldPrompt)).length - limitHeldPromptsMax);
  let toDrop = droppedCount;
  const kept = next.filter((heldPrompt) => {
    if (toDrop === 0 || checkIsPauseHeldPrompt(heldPrompt)) return true;
    toDrop -= 1;
    return false;
  });
  return { held: kept, droppedCount };
}

/**
 * @description The forwarded `text` with the held prompts after it, in arrival
 * order — one message, so nothing can slip between them — under a line of their
 * own ({@link heldPromptsHeader}), so they never read as part of `text`. A held
 * copy of `text` itself is not repeated: it is being delivered right now.
 */
export function getTextWithHeldPrompts(text: string, held: readonly LimitHeldPrompt[]): string {
  const others = held.filter((prompt) => prompt.text !== text);
  const limitTexts = others.filter((prompt) => !checkIsPauseHeldPrompt(prompt)).map(getDeliveredText);
  const pauseTexts = others.filter(checkIsPauseHeldPrompt).map(getDeliveredText);
  return [
    text,
    ...(limitTexts.length > 0 ? [heldPromptsHeader, ...limitTexts] : []),
    ...(pauseTexts.length > 0 ? [pauseHeldPromptsHeader, ...pauseTexts] : []),
  ].join(heldPromptSeparator);
}

/**
 * @description The held prompts as one message, for a session that starts with
 * nothing else to forward; `null` when nothing is held.
 */
export function getHeldPromptsText(held: readonly LimitHeldPrompt[]): string | null {
  return held.length > 0 ? held.map(getDeliveredText).join(heldPromptSeparator) : null;
}

/**
 * @name LimitResumeMessage
 * @description What a resume forwards, and the requests whose own prompts it carries (`carriedRequestIds`, named as it is built:
 * empty for the plain «continue» nudge and for a context bridge).
 */
export interface LimitResumeMessage {
  text: string;
  carriedRequestIds: readonly string[];
}

/**
 * @description What the resume of a usage-limit wait forwards: the open
 * requests' prompts when the agent never took them in (R21 — they arrived during
 * the wait, or their post failed), else the "continue" nudge, which resumes the
 * turn the limit interrupted. Held prompts are not part of it: they ride whichever
 * is forwarded.
 */
export function getLimitResumeMessage(input: {
  continueNudge: string;
  untakenRequestPrompts: PromptsNotTakenIn | undefined;
}): LimitResumeMessage {
  return input.untakenRequestPrompts === undefined
    ? { text: input.continueNudge, carriedRequestIds: [] }
    : { text: input.untakenRequestPrompts.text, carriedRequestIds: input.untakenRequestPrompts.requestIds };
}
