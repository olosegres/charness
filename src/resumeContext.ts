import { t } from './i18n';
import { checkIsSpokenTurn, getUserPromptWithoutGlue } from './threadContextPreamble';
import type { RecentTurn } from './types';
import { closeCodeBlock, getCodeBlockState, openCodeBlockAgain } from './utils/codeBlocks';
import { checkIsFallbackBridgePrompt, getUserMessageOfBridge } from './utils/fallbackBridge';
import { getSurrogateSafeCutIndex } from './utils/surrogateSafeCut';

/**
 * @description How many recent conversational turns the resume context block
 * shows. Tunable: raising it shows more history, lowering it shows less. Kept
 * small so resuming a long session does not re-flood the topic — this turn
 * count is the only flood bound (each turn is rendered in full; the bot's
 * message-splitting handles turns longer than the Telegram cap).
 */
export const resumeContextTurnLimit = 3;

/**
 * @description How many letters of the turns the recap after a restart takes: with its own lines about three messages (4000 letters each,
 * `messageSplit.ts`). It comes by itself in every topic that missed something, and all topics share one line of sends.
 */
export const reattachRecapTurnsMaxLength = 11_000;

/**
 * What was said, for the person who reads it back: of a hand-over from another agent only what they wrote with the switch — the rest is
 * the bot's, and the messages it quotes are in the topic already.
 */
function getSaidTurns(storedTurns: RecentTurn[]): RecentTurn[] {
  return storedTurns.map((turn) => {
    const words = turn.role === 'user' ? getUserPromptWithoutGlue(turn.text) : turn.text;
    return turn.role === 'user' && checkIsFallbackBridgePrompt(words) ? { ...turn, text: getUserMessageOfBridge(words) } : turn;
  }).filter(checkIsSpokenTurn);
}

/** A turn's rest shorter than this is left out whole: a few words of its end say nothing. */
const shortestTurnEnd = 200;

/** What the topic shows as a block, a heading or a table only when it stands at the start of a line (`renderAgentHtml.ts`). */
const lineStartMarkupRe = /^[^\S\n]*(?:`{3,}|#{1,6}\s|\|)/;

/**
 * @description Render the last conversational turns as role-labeled blocks, each
 * in FULL (no per-turn truncation — the bot's message-splitting handles over-cap
 * blocks). Shared by {@link formatResumeContext} (the `/sessions` resume block)
 * and {@link formatReattachRecap} (the silent-reattach recap) so the turn body
 * looks identical in both. `turns` must be chronological (oldest→newest).
 * The bot shows both as it shows the agent's answers, so a turn cut inside of a
 * code block is closed: the ones after it would stand in the block. And a turn that
 * begins with a block goes under its label: behind it the opening fence is no fence,
 * and the closing one would open a block over the words that follow.
 *
 * Pure (only reads i18n) — the stored user prompts carry the forwarded
 * "[Telegram thread context]" glue and, at their end, a stale accounts note (`limitNotes/`) — service noise when shown back, and
 * figures that must not reach a new agent — so both are stripped from user turns only (assistant text is never touched).
 */
export function renderTurns(turns: RecentTurn[]): string[] {
  const userLabel = t('resume.context_user_label');
  const assistantLabel = t('resume.context_assistant_label');
  return turns.map((turn) => {
    const label = turn.role === 'user' ? userLabel : assistantLabel;
    const visibleText = turn.role === 'user' ? getUserPromptWithoutGlue(turn.text) : turn.text;
    return `${label}${lineStartMarkupRe.test(visibleText) ? '\n' : ' '}${closeCodeBlock(visibleText)}`;
  });
}

/**
 * @description The end of `text`, `maxLength` letters at most: from the start of a line, else of a word, and a code block it begins inside of
 * is opened again.
 */
function getTextEnd(text: string, maxLength: number): string {
  const earliestStart = getSurrogateSafeCutIndex(text, text.length - maxLength);
  const breakAt = ['\n', ' '].map((sign) => text.indexOf(sign, earliestStart)).find((index) => index !== -1 && index - earliestStart < maxLength / 2);
  const start = breakAt === undefined ? earliestStart : breakAt + 1;
  return openCodeBlockAgain(text.slice(start), getCodeBlockState(text.slice(0, start)));
}

/** @description The last `maxLength` letters of `turns` at most: the oldest ones go first, and the one that fits in part keeps its end. */
function getLastTurns(turns: RecentTurn[], maxLength: number): { turns: RecentTurn[]; isCut: boolean } {
  const lastTurns: RecentTurn[] = [];
  let lengthLeft = maxLength;
  for (const turn of [...turns].reverse()) {
    const text = turn.role === 'user' ? getUserPromptWithoutGlue(turn.text) : turn.text;
    if (text.length > lengthLeft) {
      const isEndShown = lastTurns.length === 0 || lengthLeft >= shortestTurnEnd;
      return { turns: isEndShown ? [{ ...turn, text: getTextEnd(text, lengthLeft) }, ...lastTurns] : lastTurns, isCut: true };
    }
    lastTurns.unshift(turn);
    lengthLeft -= text.length;
  }
  return { turns: lastTurns, isCut: false };
}

/**
 * @description Render the short resume context block from the last conversational
 * turns of a resumed session. `storedTurns` must already be chronological
 * (oldest→newest) and capped to {@link resumeContextTurnLimit} by the caller
 * (the adapter's `getRecentTurns`).
 *
 * Output is a localized header (with the turn count) followed by the
 * role-labeled turn blocks from {@link renderTurns}, each rendered in FULL — the
 * user expects the complete last messages, and the bot's message-splitting path
 * (`getOutputFlushPlan` → `splitMessage`) chunks a block over the Telegram cap.
 * Returns `null` when there are no turns (brand-new / pruned-history session)
 * so the caller emits nothing extra.
 *
 * Pure (only reads i18n, no I/O) so it is unit-testable without a live backend.
 */
export function formatResumeContext(storedTurns: RecentTurn[]): string | null {
  const turns = getSaidTurns(storedTurns);
  if (turns.length === 0) return null;

  const header = t('resume.context_header', { count: turns.length });
  return [header, ...renderTurns(turns)].join('\n\n');
}

/**
 * @description Anti-spam gate for the silent-reattach recap. Decides whether
 * {@link formatReattachRecap}'s output should actually be posted, given the boot
 * mode. Two trigger paths:
 *
 * - **Known missed output** (`missedCount > 0`) → ALWAYS post: the agent produced
 *   messages the user never saw, regardless of whether the gap was a hot reload
 *   or a cold start. Recovering them is the whole point.
 * - **Fallback** (watermark unknown but there ARE turns) → post ONLY on a COLD
 *   start. On a hot reload (sub-second blink) nothing was actually missed, so
 *   re-showing the last turns is pure noise — and a watermark-less session (first
 *   run after ship, pruned transcript) would otherwise re-spam every active topic
 *   on every hot rebuild (the exact regression the old recent-turns block was
 *   disabled to avoid).
 *
 * Pure (no I/O) so it is unit-testable. A clean reload with a known watermark and
 * no missed output (`missedCount === 0`, known) is always silent.
 */
export function checkShouldPostReattachRecap(args: {
  missedCount: number;
  isWatermarkKnown: boolean;
  hasTurns: boolean;
  isColdStart: boolean;
}): boolean {
  const { missedCount, isWatermarkKnown, hasTurns, isColdStart } = args;
  if (missedCount > 0) return true;
  return isColdStart && !isWatermarkKnown && hasTurns;
}

/**
 * @description Format the post-restart recap shown on a SILENT reattach (the bot
 * re-adopted a session that kept working while the bot was down), so output
 * produced during the downtime is recovered instead of lost. Mirrors
 * {@link formatResumeContext}'s turn body (via {@link renderTurns}) under a
 * scale-conveying header:
 *
 * - `isWatermarkKnown && missedCount > 0` → the count header
 *   ("⚠️ Missed N message(s) …"); the body stays the last few turns regardless
 *   of N (the count conveys scale, the hard turn cap is the flood bound).
 * - otherwise (watermark unknown / untrusted) → the no-number fallback header.
 *
 * Longer than {@link reattachRecapTurnsMaxLength} the turns lose their beginning, and a line under the header says so.
 * A best-effort trailing "still working …" line is appended only when `isActive`.
 * Returns `null` when there are no turns to show (the caller posts nothing).
 *
 * Pure (only reads i18n, no I/O) so it is unit-testable. The caller
 * (`reattachExistingSessions`) owns the anti-spam gate — it invokes this only
 * when `missedCount > 0` OR (watermark unknown AND there are turns).
 */
export function formatReattachRecap(args: {
  missedCount: number;
  turns: RecentTurn[];
  isActive: boolean;
  isWatermarkKnown: boolean;
}): string | null {
  const { missedCount, isActive, isWatermarkKnown } = args;
  const turns = getSaidTurns(args.turns);
  if (turns.length === 0) return null;

  const header =
    isWatermarkKnown && missedCount > 0
      ? t('recap.missedCountHeader', { count: missedCount })
      : t('recap.restartedFallbackHeader');

  const { turns: lastTurns, isCut } = getLastTurns(turns, reattachRecapTurnsMaxLength);
  const lines = [header, ...(isCut ? [t('recap.beginningCutLine')] : []), ...renderTurns(lastTurns)];
  if (isActive) lines.push(t('recap.stillWorkingLine'));
  return lines.join('\n\n');
}
