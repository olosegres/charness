import type { SessionKey } from '../sessionKey';

/**
 * @description Which working tracker conversation a pause takes its slot from (`taskAgentSlots.ts`, `taskPause.ts`): pure. A
 * top-priority issue that finds every task-agent slot in use pauses one working issue at once; nothing else stops a working issue
 * (owner, 15 Dec 2026). The victim is never protected by its own start — the newest start is the issue that has worked least —, only
 * by a person's word that reached it AFTER its start, or by a resume, for {@link taskPauseProtectionMs}.
 */

/** How long a person's word that came after an issue's start, and a resume from a pause, protect it from a pause. */
export const taskPauseProtectionMs = 30 * 60 * 1000;

/**
 * @name PauseHolder
 * @description One conversation that holds a task-agent slot, as the pick sees it: its serialized key, its tracker project
 * ({@link getTrackerProject}), its priority (`rank`: lower = higher priority; `isTop` the tracker's first level), the earliest start of
 * its open slot-holding requests, the newest person's word and resume stamped on them (`null`: none), and `isHandOverHeld` — its slot
 * comes from a hand-over of an issue a poll still finds handed (a slot held only by an acting mention is not: the search stops
 * returning it after the mention window).
 */
export interface PauseHolder {
  conversationKey: string;
  project: string;
  rank: number;
  isTop: boolean;
  startedAt: number;
  lastPersonWordAt: number | null;
  resumedAt: number | null;
  isHandOverHeld: boolean;
}

/** @description A tracker conversation's project: its platform and space (Jira: the project key of `jira:ABC:ABC-12` → `jira:ABC`). */
export function getTrackerProject(key: Pick<SessionKey, 'platform' | 'space'>): string {
  return `${key.platform}:${key.space}`;
}

/** @description A project's space alone, as screens and agents name it (`jira:ABC` → `ABC`). */
export function getTrackerProjectSpace(project: string): string {
  return project.slice(project.indexOf(':') + 1);
}

/** @description How many of `holders` each project runs. */
export function countRunningByProject(holders: ReadonlyArray<Pick<PauseHolder, 'project'>>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { project } of holders) counts.set(project, (counts.get(project) ?? 0) + 1);
  return counts;
}

/** A project that runs two or more issues: pausing one of them still leaves it running. */
const crowdedProjectMinRunning = 2;

/** @description Whether `holder` runs in a project that runs two or more issues. */
export function checkIsCrowdedProject(holder: Pick<PauseHolder, 'project'>, runningByProject: ReadonlyMap<string, number>): boolean {
  return (runningByProject.get(holder.project) ?? 0) >= crowdedProjectMinRunning;
}

/**
 * @description Whether `holder` may not be paused now: a person's word reached it after its start, less than `protectionMs` ago, or it
 * resumed from a pause less than `protectionMs` ago. Its own start never protects it.
 */
export function checkIsPauseProtected(holder: Pick<PauseHolder, 'startedAt' | 'lastPersonWordAt' | 'resumedAt'>, nowMs: number, protectionMs: number): boolean {
  const { lastPersonWordAt, resumedAt, startedAt } = holder;
  if (lastPersonWordAt !== null && lastPersonWordAt > startedAt && nowMs - lastPersonWordAt < protectionMs) return true;
  return resumedAt !== null && nowMs - resumedAt < protectionMs;
}

/**
 * @name PauseVictimInput
 * @description `takerRank` — the rank of the issue the pause makes room for: a victim ranks strictly below it.
 */
export interface PauseVictimInput {
  holders: readonly PauseHolder[];
  takerRank: number;
  nowMs: number;
  protectionMs: number;
}

/**
 * @description The conversation a top-priority issue pauses, or `null` when none may be: a holder whose slot is a hand-over's
 * (`isHandOverHeld`), not of the top level, ranked strictly below the taker, not protected. Among those FIRST one of a crowded project
 * (its project keeps running), then the LOWEST priority, then the LATEST start; a project's only running issue is paused only when no
 * crowded project has an eligible one.
 */
export function pickPauseVictim(input: PauseVictimInput): string | null {
  const { holders, takerRank, nowMs, protectionMs } = input;
  const runningByProject = countRunningByProject(holders);
  const eligible = holders.filter((holder) =>
    holder.isHandOverHeld && !holder.isTop && holder.rank > takerRank && !checkIsPauseProtected(holder, nowMs, protectionMs));
  const ordered = [...eligible].sort((left, right) =>
    Number(checkIsCrowdedProject(right, runningByProject)) - Number(checkIsCrowdedProject(left, runningByProject))
    || right.rank - left.rank
    || right.startedAt - left.startedAt
    || left.conversationKey.localeCompare(right.conversationKey));
  return ordered[0]?.conversationKey ?? null;
}
