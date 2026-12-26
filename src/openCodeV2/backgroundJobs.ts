/**
 * @description The commands (and other jobs) the agent of an OpenCode 2 conversation, or one of its sub-agents, left running in the
 * background. The server puts the result of an ended one into its session as a report, which starts a turn; so a running one is
 * work of the conversation, and one that just ended means a turn on its way. Sub-agents are jobs of the server too, and are
 * followed as sessions instead (`subagents.ts`).
 */

import type { ClaudeBackgroundTask } from '../utils/claudeStreamJson';
import { getPendingWorkHoldRemainingMs, pendingWorkHoldDefaultMs } from '../utils/jsonStreamPendingWork';
import type { OpenCodeV2Job } from './client';

/** How long after a job ended the turn its report starts may still be to come (measured with sub-agents: under 60 ms). */
const reportTurnGraceMs = 5_000;

/** @description Whether the job is followed here: any but a sub-agent, and none that died with its server. */
export function checkIsOpenCodeV2Command(job: Pick<OpenCodeV2Job, 'kind' | 'status'>): boolean {
  return job.kind !== 'subagent' && job.status !== 'lost';
}

export class OpenCodeV2BackgroundJobs {
  /** Those that run, by id, with what the person or the agent knows them by. */
  private readonly running = new Map<string, string>();
  private lastEndedAt: number | null = null;
  /** The last sign of the conversation: a server left running for good is no work a day later. */
  private lastSignAt = Date.now();

  note(job: OpenCodeV2Job): void {
    if (!checkIsOpenCodeV2Command(job)) return;
    if (job.status === 'running') {
      if (!this.running.has(job.id)) this.lastSignAt = Date.now();
      this.running.set(job.id, job.title ?? job.command ?? job.id);
    } else if (this.running.delete(job.id)) this.lastEndedAt = Date.now();
  }

  /**
   * @description After a gap in the events: `jobs` are those the server has; `changed` were spoken of meanwhile and are left. Returns
   * those that died with their server: no report of them ever comes.
   */
  resync(jobs: readonly OpenCodeV2Job[], changed: ReadonlySet<string>): ClaudeBackgroundTask[] {
    const runningIds = new Set(jobs.filter((job) => job.status === 'running').map((job) => job.id));
    const lostIds = new Set(jobs.filter((job) => job.status === 'lost').map((job) => job.id));
    const lost = this.list().filter(({ taskId }) => lostIds.has(taskId));
    for (const jobId of [...this.running.keys()]) if (!runningIds.has(jobId) && !changed.has(jobId)) this.running.delete(jobId);
    for (const job of jobs) if (!changed.has(job.id)) this.note(job);
    return lost;
  }

  noteTurnStarted(): void {
    this.lastEndedAt = null;
  }

  noteTurnEnded(): void {
    this.lastSignAt = Date.now();
  }

  /** How many count as work: none once the conversation was quiet for as long as the bot holds any agent's background work. */
  get count(): number {
    const holdRemainingMs = getPendingWorkHoldRemainingMs({
      now: Date.now(),
      backgroundTaskCount: this.running.size,
      scheduledJobCount: 0,
      lastTurnEndedAt: this.lastSignAt,
      holdMs: pendingWorkHoldDefaultMs,
      notificationTurnPendingSince: null,
    });
    return holdRemainingMs === null || holdRemainingMs === 0 ? 0 : this.running.size;
  }

  checkIsReportOnItsWay(): boolean {
    return this.lastEndedAt !== null && Date.now() - this.lastEndedAt < reportTurnGraceMs;
  }

  list(): ClaudeBackgroundTask[] {
    return [...this.running].map(([taskId, description]) => ({ taskId, description }));
  }
}
