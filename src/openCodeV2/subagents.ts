/**
 * @description The sub-agents of one OpenCode 2 conversation. Each is a session of its own that runs on after its parent's turn
 * ended and, when it goes idle, puts its report into the parent's inbox, which starts a turn of the parent. So they are kept
 * apart from the parent's turn: which run, which report is on its way, and which were lost with their server. Stopping a
 * conversation stops them first, or a report would start the parent again.
 */

import type { ClaudeBackgroundTask } from '../utils/claudeStreamJson';
import { checkIsRecord } from '../utils/checkIsRecord';
import type { LostWork } from '../utils/lostWork';
import { sleep } from '../utils';
import type { OpenCodeV2Client } from './client';

/** How long after a sub-agent ended its parent's turn on the report may still be to come (measured: 30–51 ms). */
const reportTurnGraceMs = 5_000;
/** How long a stop waits for the reports of the sub-agents it interrupted (measured: 15–50 ms). */
const reportWaitMs = 3_000;
const reportPollMs = 50;
/** Of the parent's newest messages, among which a report that already started a turn is. */
const reportHistorySize = 20;

export class OpenCodeV2Subagents {
  /** Those that run now, by session id. */
  private readonly running = new Set<string>();
  private readonly titles = new Map<string, string>();
  private lastEndedAt: number | null = null;
  private lost: ClaudeBackgroundTask[] = [];
  /** Some of the lost were found since the bot was last told to read them. */
  private hasUnannouncedLoss = false;

  constructor(private readonly onChange: () => void) {}

  noteTitle(childId: string, title: string | null | undefined): void {
    if (title) this.titles.set(childId, title);
  }

  start(childId: string): void {
    if (this.running.has(childId)) return;
    this.running.add(childId);
    this.onChange();
  }

  /** @description A sub-agent went idle: its report is on its way to its parent. */
  end(childId: string): void {
    if (!this.running.delete(childId)) return;
    this.lastEndedAt = Date.now();
    this.onChange();
  }

  /** @description It died with its server: its parent never hears of it. */
  lose(childId: string): void {
    if (!this.running.delete(childId)) return;
    this.addLost([{ taskId: childId, description: this.titles.get(childId) ?? childId }]);
    this.onChange();
  }

  /** @description Told together with the sub-agents: the background commands that died with the same server. */
  addLost(tasks: readonly ClaudeBackgroundTask[]): void {
    if (tasks.length === 0) return;
    this.lost.push(...tasks);
    this.hasUnannouncedLoss = true;
  }

  /** @description Whether there is a loss to tell the bot of; asked, it counts as told. */
  takeUnannouncedLoss(): boolean {
    const hasLoss = this.hasUnannouncedLoss;
    this.hasUnannouncedLoss = false;
    return hasLoss;
  }

  get count(): number {
    return this.running.size;
  }

  getRunningIds(): string[] {
    return [...this.running];
  }

  /** The title of the longest running one. */
  getTitle(): string | null {
    const [first] = this.running;
    return first === undefined ? null : this.titles.get(first) ?? null;
  }

  noteParentTurnStarted(): void {
    this.lastEndedAt = null;
  }

  checkIsReportOnItsWay(): boolean {
    return this.lastEndedAt !== null && Date.now() - this.lastEndedAt < reportTurnGraceMs;
  }

  /** @description Those lost with their server, handed over once. */
  takeLost(): LostWork | null {
    if (this.lost.length === 0) return null;
    const backgroundTasks = this.lost;
    this.lost = [];
    return { backgroundTasks, scheduledJobCount: 0, hasUnreadTaskResult: false, wasTurnInFlight: false };
  }

  /** @description Those that would be lost if the conversation were left now. */
  getPendingWork(): LostWork | null {
    if (this.running.size === 0) return null;
    const backgroundTasks = this.getRunningIds().map((taskId) => ({ taskId, description: this.titles.get(taskId) ?? taskId }));
    return { backgroundTasks, scheduledJobCount: 0, hasUnreadTaskResult: false, wasTurnInFlight: false };
  }
}

/** The child a report of a sub-agent is of, from an inbox item's or a message's metadata. */
function getReportChildId(metadata: unknown): string | null {
  return checkIsRecord(metadata) && typeof metadata.childID === 'string' ? metadata.childID : null;
}

/** The reports the parent has, waiting or taken into a turn, by their ids. */
async function readReports(client: OpenCodeV2Client, parentId: string): Promise<Map<string, string>> {
  const inbox = await client.listInbox(parentId);
  const messages = await client.listMessages(parentId, { limit: reportHistorySize }, reportHistorySize);
  const reports = new Map<string, string>();
  for (const item of inbox) {
    const childId = getReportChildId(item.payload?.metadata);
    if (childId !== null) reports.set(item.id, childId);
  }
  for (const message of messages) {
    const childId = message.type === 'synthetic' ? getReportChildId(message.metadata) : null;
    if (childId !== null) reports.set(message.id, childId);
  }
  return reports;
}

/**
 * @description Interrupt the sub-agents `childIds` (deepest first), then wait until the reports of the parent's own ones are
 * with it, so the parent's interrupt that follows also ends the turn they start. Best-effort: what fails is logged and the
 * stop goes on.
 */
export async function stopOpenCodeV2Subagents(client: OpenCodeV2Client, parentId: string, childIds: readonly string[], ownChildIds: ReadonlySet<string>): Promise<void> {
  const logFailure = (error: unknown) => console.warn('[OpenCode 2] a sub-agent could not be stopped:', error instanceof Error ? error.message : error);
  const reportsBefore = await readReports(client, parentId).catch(() => new Map<string, string>());
  const awaited = new Set<string>();
  for (const childId of childIds) {
    const { interrupted } = await client.interrupt(childId).catch((error: unknown) => {
      logFailure(error);
      return { interrupted: false };
    });
    if (interrupted && ownChildIds.has(childId)) awaited.add(childId);
  }
  const deadline = Date.now() + reportWaitMs;
  while (awaited.size > 0 && Date.now() < deadline) {
    await sleep(reportPollMs);
    const reports = await readReports(client, parentId).catch((error: unknown) => {
      logFailure(error);
      return new Map<string, string>();
    });
    for (const [reportId, childId] of reports) {
      if (!reportsBefore.has(reportId)) awaited.delete(childId);
    }
  }
}
