/**
 * @description What a task pause says to the agent (`taskPause.ts`): agent-facing, English, tracker-neutral (the agent of a tracker
 * issue reads «issue»). The issue's own comment is the connector's (Jira: `buildJiraPausedText`).
 */

/** What the in-turn notice of a pause opens with (the fake agent of the flows reacts to it). */
export const taskPauseInTurnNoticeMarker = '[Task paused — from the bot, not a person]';

/**
 * @description The notice read inside the running turn of a conversation that was just paused: reach a safe point, keep the work, answer
 * nothing, end the turn — it may be compacted and stopped, and it resumes in this conversation.
 */
export function buildTaskPauseInTurnNotice(maxConcurrent: number): string {
  return `${taskPauseInTurnNoticeMarker} This issue is being paused so another task can take your place: the bot works on ${maxConcurrent} ` +
    `${maxConcurrent === 1 ? 'task' : 'tasks'} at once. Reach a safe point now: keep your work in progress as it is (nothing is lost), do not answer the ` +
    'request and do not hand the issue back, and end your turn. The conversation may be compacted and stopped; it resumes in this same ' +
    'conversation by itself when a slot frees up.';
}

/** The line that names a resume and the requests open then: the agent answers them as before the pause. */
export function buildTaskPauseResumeHeader(openRequestIds: readonly string[]): string {
  if (openRequestIds.length === 0) return '[Issue resumed]';
  return `[Issue resumed · ${openRequestIds.length === 1 ? 'request' : 'requests'} ${openRequestIds.join(', ')} ${openRequestIds.length === 1 ? 'is' : 'are'} open]`;
}

/**
 * @description The pause note: why the conversation was quiet and what to check. It opens the resume's continue prompt, or rides a limit
 * or account wait's own resume when the resume landed in one.
 */
export function buildTaskPauseNote(): string {
  return 'This issue was paused for a while so another task could take your place, and it has just resumed. A turn that was cut short ' +
    'by the pause may have left a command half done: check what state it left before you go on. Then continue the work where you left it.';
}
