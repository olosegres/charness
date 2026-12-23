import { z } from 'zod';
import { RotatingJsonlFile } from '../../utils/rotatingJsonlFile';
import { commentTriggerIdPrefix, compareJiraCommentIds, heldMentionTriggerIdPrefix, mentionTriggerIdPrefix, updatesPausedTriggerIdPrefix } from './trigger';

/**
 * @description The Jira connector's trigger log (plan J5, D12):
 * `DATA_DIR/jira-triggers.jsonl`, one line per trigger the poller decided on,
 * indexed in memory at boot. It is what keeps a trigger from becoming a second
 * request — after a restart too — and what the run budget counts. Connector-
 * owned, so the core request ledger stays platform-agnostic.
 */

export const jiraTriggerLogFileName = 'jira-triggers.jsonl';
/** Ample for years of triggers; the one `.1` backup is read too. */
const jiraTriggerLogMaxBytes = 10 * 1024 * 1024;
const msPerDay = 24 * 60 * 60 * 1000;
/**
 * How long a mention held back from its issue update stays in the mention scan after it was first held: past the longest
 * pause of the cap on updates (24 h), with a day to spare for a bot that was down when the pause ended.
 */
export const jiraHeldMentionKeepMs = 2 * msPerDay;

/**
 * @name JiraTriggerOutcome
 * @description `request` — a request was opened; `parked` — the issue was over its run budget (and, under an
 * `updates-paused:` or `held-mention:` trigger id, a pause of the issue's updates and a
 * mention that pause or a failed post held back: neither decides a comment);
 * `untrusted` — the hand-over (or the mention, or the comment) was made by someone the trusted
 * group does not back; `covered` — the issue's own open request already has the agent on it: with
 * `wakeOnComment` off, a mention by the requester of an open hand-over request of the issue, and
 * always a change the AI account made itself while a request of the issue ran (open still, or
 * closed since) — recorded and not delivered (it opens no request and counts for nothing); `update` — a comment that reached the agent inside an open hand-over
 * request (an issue update), or alongside a newer comment's request of the same poll (it opens
 * no request and counts for nothing); `queue` — the balancer's offer on a waiting issue, or a person's reply to it (S4c): a request of
 * the queue that counts against no run budget; `selfAuthored` — no longer written: older versions recorded
 * with it a change the AI account made itself and opened no request for it (now such a hand-over is
 * a request), and a log still holds those lines — the trigger they name stays decided.
 */
export type JiraTriggerOutcome = 'request' | 'selfAuthored' | 'parked' | 'untrusted' | 'covered' | 'update' | 'queue';

const triggerRecordSchema = z.object({
  issueKey: z.string().min(1),
  triggerId: z.string().min(1),
  outcome: z.enum(['request', 'selfAuthored', 'parked', 'untrusted', 'covered', 'update', 'queue']),
  /** Epoch ms. */
  at: z.number(),
  requestId: z.string().optional(),
  /**
   * The newest comment of the issue (by id) the prompt that went with this decision was built from: the conversation
   * was shown every comment up to it, so only a later one is new to it — whatever a compaction or a fresh session
   * made it forget. Absent on a decision that sent no prompt, and on every line written before it was recorded.
   */
  newestCommentId: z.string().optional(),
  /**
   * A `parked` mention, or a pause of the issue's updates: whether its notice was posted (at most one of each kind per issue
   * per rolling 24 h, the others are recorded silently). Absent → posted, as every older line was.
   */
  isNoticePosted: z.boolean().optional(),
  /**
   * A pause of the issue's updates: the window whose cap it hit — its notice is counted per window. Absent → `day`: every older
   * pause line was one of the 24 h cap.
   */
  capWindow: z.enum(['hour', 'day']).optional(),
});

export type JiraTriggerRecord = z.infer<typeof triggerRecordSchema>;
/** The window whose cap a pause of an issue's updates hit (`capWindow`): the rolling hour, or the rolling 24 h. */
export type JiraUpdateCapWindow = NonNullable<JiraTriggerRecord['capWindow']>;

function getTriggerIdentity(issueKey: string, triggerId: string): string {
  return `${issueKey}\u0000${triggerId}`;
}

export class JiraTriggerLog {
  private readonly seen = new Set<string>();
  private readonly requestTimesByIssue = new Map<string, number[]>();
  private readonly mentionParkNoticeTimesByIssue = new Map<string, number[]>();
  /** Per cap window, per issue, the "updates paused" notices of a pause past that window's cap. */
  private readonly pausedNoticeTimesByWindow: Record<JiraUpdateCapWindow, Map<string, number[]>> = { hour: new Map(), day: new Map() };
  /** Per issue, the mentions held back from their issue update and not decided since: comment id → when first held. */
  private readonly heldMentionsByIssue = new Map<string, Map<string, number>>();
  private readonly newestCommentIdByIssue = new Map<string, string>();
  /** Per issue, when each issue update was posted (its comments share the time). */
  private readonly updateTimesByIssue = new Map<string, Set<number>>();
  private readonly lastDecidedAtByIssue = new Map<string, number>();

  constructor(private readonly file: RotatingJsonlFile<JiraTriggerRecord>) {}

  static createForDataDir(filePath: string): JiraTriggerLog {
    return new JiraTriggerLog(new RotatingJsonlFile<JiraTriggerRecord>(filePath, jiraTriggerLogMaxBytes));
  }

  /** @description Index the file. A line that does not parse is skipped with a warning (never fatal). */
  async load(): Promise<void> {
    const { records, skippedCount } = await this.file.readRecords(triggerRecordSchema);
    for (const record of records) this.index(record);
    if (skippedCount > 0) console.warn(`[jira] trigger log: ${skippedCount} unreadable line(s) skipped`);
  }

  private index(record: JiraTriggerRecord): void {
    this.seen.add(getTriggerIdentity(record.issueKey, record.triggerId));
    this.lastDecidedAtByIssue.set(record.issueKey, Math.max(record.at, this.lastDecidedAtByIssue.get(record.issueKey) ?? record.at));
    const shownBefore = this.newestCommentIdByIssue.get(record.issueKey);
    if (record.newestCommentId !== undefined && (shownBefore === undefined || compareJiraCommentIds(record.newestCommentId, shownBefore) > 0)) {
      this.newestCommentIdByIssue.set(record.issueKey, record.newestCommentId);
    }
    const noticeTimesByIssue = this.getNoticeTimesByIssue(record);
    if (noticeTimesByIssue) {
      const noticeTimes = noticeTimesByIssue.get(record.issueKey) ?? [];
      noticeTimes.push(record.at);
      noticeTimesByIssue.set(record.issueKey, noticeTimes);
    }
    this.indexHeldMention(record);
    if (record.outcome === 'update') {
      const updateTimes = this.updateTimesByIssue.get(record.issueKey) ?? new Set<number>();
      updateTimes.add(record.at);
      this.updateTimesByIssue.set(record.issueKey, updateTimes);
    }
    if (record.outcome !== 'request') return;
    const times = this.requestTimesByIssue.get(record.issueKey) ?? [];
    times.push(record.at);
    this.requestTimesByIssue.set(record.issueKey, times);
  }

  /** Where a posted notice of `record` is counted: a mention's park notice, or a pause's "updates paused" one; else nowhere. */
  private getNoticeTimesByIssue(record: JiraTriggerRecord): Map<string, number[]> | null {
    if (record.outcome !== 'parked' || record.isNoticePosted === false) return null;
    if (record.triggerId.startsWith(mentionTriggerIdPrefix)) return this.mentionParkNoticeTimesByIssue;
    if (!record.triggerId.startsWith(updatesPausedTriggerIdPrefix)) return null;
    return this.pausedNoticeTimesByWindow[record.capWindow ?? 'day'];
  }

  /** A held mention joins the issue's list unless its comment was decided already; a comment's or a mention's decision ends it. */
  private indexHeldMention(record: JiraTriggerRecord): void {
    const { issueKey, triggerId } = record;
    if (triggerId.startsWith(heldMentionTriggerIdPrefix)) {
      const commentId = triggerId.slice(heldMentionTriggerIdPrefix.length);
      if (this.checkIsSeen(issueKey, `${mentionTriggerIdPrefix}${commentId}`) || this.checkIsSeen(issueKey, `${commentTriggerIdPrefix}${commentId}`)) return;
      const held = this.heldMentionsByIssue.get(issueKey) ?? new Map<string, number>();
      if (!held.has(commentId)) held.set(commentId, record.at);
      this.heldMentionsByIssue.set(issueKey, held);
      return;
    }
    const decidedPrefix = [mentionTriggerIdPrefix, commentTriggerIdPrefix].find((prefix) => triggerId.startsWith(prefix));
    if (decidedPrefix !== undefined) this.forgetHeldMention(issueKey, triggerId.slice(decidedPrefix.length));
  }

  checkIsSeen(issueKey: string, triggerId: string): boolean {
    return this.seen.has(getTriggerIdentity(issueKey, triggerId));
  }

  /** @description Requests opened for the issue in the rolling 24 h before `nowMs`: hand-overs and mentions together. */
  getRequestCountLastDay(issueKey: string, nowMs: number): number {
    return (this.requestTimesByIssue.get(issueKey) ?? []).filter((at) => at > nowMs - msPerDay).length;
  }

  /**
   * @description The newest comment id any recorded prompt of the issue was built from (see `newestCommentId`), or
   * `null` when no decision of the issue recorded one.
   */
  getNewestShownCommentId(issueKey: string): string | null {
    return this.newestCommentIdByIssue.get(issueKey) ?? null;
  }

  /** @description When the newest decision on the issue was made (epoch ms), or `null` when none is recorded. */
  getLastDecidedAt(issueKey: string): number | null {
    return this.lastDecidedAtByIssue.get(issueKey) ?? null;
  }

  /**
   * @description For the caps on updates: when the count of issue updates in the rolling window of `windowMs` — one per post,
   * however many comments it carried (they are recorded with its time) — drops below `maxUpdates`: the moment an
   * issue capped by that window may get an update again (with more counted than the cap allows, a lowered cap, not the oldest
   * one's leaving but the one that brings the count under it) — or `null` when the window has room at `nowMs`.
   */
  getUpdateWindowEnd(issueKey: string, nowMs: number, windowMs: number, maxUpdates: number): number | null {
    const inWindow = [...(this.updateTimesByIssue.get(issueKey) ?? [])].filter((at) => at > nowMs - windowMs).sort((left, right) => left - right);
    return inWindow.length < maxUpdates ? null : inWindow[inWindow.length - maxUpdates] + windowMs;
  }

  /** @description Was a mention park notice posted on the issue in the rolling 24 h before `nowMs`? */
  checkIsMentionParkNoticePostedLastDay(issueKey: string, nowMs: number): boolean {
    return (this.mentionParkNoticeTimesByIssue.get(issueKey) ?? []).some((at) => at > nowMs - msPerDay);
  }

  /**
   * @description Was an "updates are paused" notice of a pause past the cap of `window` (the hourly one, the 24 h one) posted on
   * the issue in the rolling 24 h before `nowMs`? Each window's notice is counted apart: a 24 h pause after an hourly one is told.
   */
  checkIsUpdatesPausedNoticePostedLastDay(issueKey: string, nowMs: number, window: JiraUpdateCapWindow): boolean {
    return (this.pausedNoticeTimesByWindow[window].get(issueKey) ?? []).some((at) => at > nowMs - msPerDay);
  }

  /**
   * @description The comment ids of the issue's mentions held back from their issue update (see `held-mention:`), first
   * held within {@link jiraHeldMentionKeepMs} before `nowMs`, and not decided since.
   */
  listHeldMentionIds(issueKey: string, nowMs: number): string[] {
    return [...(this.heldMentionsByIssue.get(issueKey) ?? [])].filter(([, at]) => at > nowMs - jiraHeldMentionKeepMs).map(([commentId]) => commentId);
  }

  /** @description The issues with a held mention (see {@link listHeldMentionIds}). */
  listHeldMentionIssueKeys(nowMs: number): string[] {
    return [...this.heldMentionsByIssue.keys()].filter((issueKey) => this.listHeldMentionIds(issueKey, nowMs).length > 0);
  }

  /**
   * @description Stop keeping a held mention: its comment was decided, a prompt carried it since, or it can never be
   * decided (the comment or its issue gone). Indexing a decision ends it for good; a call by the scan holds for this
   * process only — after a restart the scan finds it once more and lets it go again.
   */
  forgetHeldMention(issueKey: string, commentId: string): void {
    const held = this.heldMentionsByIssue.get(issueKey);
    if (!held) return;
    held.delete(commentId);
    if (held.size === 0) this.heldMentionsByIssue.delete(issueKey);
  }

  /** @description Persist a decision; `false` when the line could not be written (then nothing is indexed). */
  record(record: JiraTriggerRecord): boolean {
    if (!this.file.append(record)) return false;
    this.index(record);
    return true;
  }

  /**
   * @description Index a decision whose line could not be written, for this
   * process only: a request already posted is never posted again before a
   * restart (after one, its trigger reads as new).
   */
  remember(record: JiraTriggerRecord): void {
    this.index(record);
  }
}
