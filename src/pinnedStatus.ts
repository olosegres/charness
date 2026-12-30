import { t } from './i18n';
import type { BindingData } from './state';

/**
 * @description Inputs for {@link formatPinnedStatus}.
 *
 * Kept as a plain data record (no `SessionKey`, no adapter references) so the
 * formatter is a pure function (its words in the caller's locale) and can be unit-tested without booting any
 * Telegraf / tmux machinery. The bot's `updatePinnedStatus` helper does the
 * impure plumbing (probing the adapter, reading state, calling Telegram).
 *
 * Plan §11 Этап 7 (polish) / §20.5 — pinned per-thread status banner of
 * the form `📁 <subdir> · <agent> · <state>`.
 */
export interface PinnedStatusInputs {
  /** The persistent binding row for this thread. */
  binding: BindingData;
  /** The bound folder as a person reads it (`formatFolderLabel`), in the language of the topic like the rest of the banner. */
  folderLabel: string;
  /**
   * Adapter display label (e.g. `"Claude Code"`). `null` means no adapter
   * has been chosen yet for this thread — the banner shows `"no agent"`.
   */
  agentLabel: string | null;
  /**
   * Currently selected model id (e.g. `"sonnet"` or
   * `"anthropic/claude-3-5-sonnet"`). Optional — many threads run on the
   * adapter default and never call `/model`.
   */
  model: string | null;
  /**
   * The reasoning-effort level the thread runs at (e.g. `"high"`, `"xhigh"`): the live session's own, else the
   * level its next start will use.
   * Optional — shown right after the model when set, omitted otherwise.
   */
  effort?: string | null;
  /**
   * The level the next session start will use when it differs from `effort` (the default changed under a running
   * session); shown beside it.
   */
  effortNextStart?: string | null;
  /** True if the adapter reports an active session right now. */
  isActive: boolean;
  /** The workers the topic's agent watches that still run (`scheduler/workerWatch.ts`); shown after the state when ≥ 1. */
  workerCount?: number;
}

/**
 * @description Compose the one-line pinned status text for a thread.
 *
 * Layout (dot-separated, single line so the Telegram pin stays compact):
 *
 *   📁 <folder> · <agentLabel|no agent> [· <model>] · <state> [· ⏳ workers: <n>]
 *
 * The worker part says the topic is at work while its agent rests and its detached workers run (a stopped process reads
 * `⚪ idle` then); it is left out with no worker and on a closed topic.
 *
 * The state segment is mutually exclusive: a closed topic always shows
 * `🔒 closed` and suppresses the running/idle dot — once the topic is
 * closed the agent can't run anyway, and the banner is the user's only
 * pointer to that fact.
 *
 * Output is plain text (no Markdown). The pinned banner is permanent UI,
 * not assistant output, so Telegram's MarkdownV2 parsing hazards are not
 * worth the formatting noise.
 */
export function formatPinnedStatus(inputs: PinnedStatusInputs): string {
  const parts: string[] = [];

  parts.push(`📁 ${inputs.folderLabel}`);
  parts.push(inputs.agentLabel ?? t('fallback.noAgent'));
  if (inputs.model) parts.push(inputs.model);
  if (inputs.effort) parts.push(`⚙️ ${inputs.effortNextStart ? t('status.effortNextStart', { effort: inputs.effort, next: inputs.effortNextStart }) : inputs.effort}`);

  if (inputs.binding.closed) {
    parts.push(t('status.row_closed'));
  } else {
    parts.push(inputs.isActive ? t('status.row_running') : t('pinnedStatus.idleState'));
    const workerCount = inputs.workerCount ?? 0;
    if (workerCount > 0) parts.push(t('status.workersBadge', { count: workerCount }));
  }

  return parts.join(' · ');
}
