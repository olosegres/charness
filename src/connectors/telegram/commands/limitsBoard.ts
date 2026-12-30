/**
 * `/limits` — the switch board: every Claude account and every OpenCode account (each provider's store login and every named
 * login) on one screen, so a topic moves to another one with a single tap. An account a sign-in mends stays on it as a `🔑` row that
 * signs it in (never a switch target). The MESSAGE carries the figures — the usage of each account, every ChatGPT login its own entry,
 * one blank line apart, in the `/accounts` wording; the state of the two automatic-switching settings (their screen is
 * `/limits_autoswitch`, `fallbackChain.ts`) and the caption «Choose the active model:»; a row is one full-width button
 * with its name only (`[✓ ]Claude · work`, `OpenCode · Second · openai`) — the figures do not fit a phone's button. A tap in a topic
 * switches the topic through the one switch path (`switchTopicByOperator`, `bot.ts`): a Claude account changes the account, an OpenCode
 * account opens its model page and a model pick moves the topic onto that account, the ✓ row opens the model page of where the topic
 * runs; in General a Claude row sets the account for all topics and an OpenCode row opens the models of its account, one of which —
 * or «Not set» — becomes OpenCode's account and model for all topics.
 * The old text verbs (`rebuild`, `clear`, `switch`, `wait`) are handed to the `/limits_autoswitch` runner. The reminders setting is not
 * on the board (D24); an older board's reminders row still opens the `/limits_reminders` picker. See README.md in this folder and
 * `utils/limitsBoardPlan.ts`.
 */
import { Markup, type Context } from 'telegraf';
import type { SessionKey } from '../../../sessionKey';
import { t } from '../../../i18n';
import type { InboundCommand } from '../../../platform/inbound';
import { buildSkipArmedRetryCallbackData } from '../../../utils/autoContinueOnLimit';
import { buildAccountSignInCallback } from '../../../utils/claudeAccountPickerPlan';
import { findClaudeModelInForce, formatClaudeModelName } from '../../../utils/claudeModelPlan';
import { formatClaudeVersionsNow } from '../../../utils/claudeModelVersions';
import { getClaudeProfileLabel } from '../../../utils/claudeProfileLabels';
import type { ClaudeProfileUsageSource } from '../../../utils/claudeProfileUsageLines';
import { getOpenCodeAccountName } from '../../../utils/openCodeProfiles';
import { getOpenCodeProviderName, type OpenCodeProviderCatalog } from '../../../utils/openCodeProviderCatalog';
import {
  buildOpenCodeModelLabel,
  getRunningModelOfAccount,
  listOpenCodeModelsOfAccount,
  type FallbackChainEntry,
  type FallbackDetection,
} from '../../../utils/fallbackChain';
import { formatLimitSettingState, readLimitSetting, type LimitSettingId, type LimitSettingValue } from '../../../utils/limitSettings';
import { buildLimitsBoardRows, formatLimitsUsageBlock, type LimitsBoardRow } from '../../../utils/limitsBoardPlan';
import { modelPickerNoopCallback } from '../../../utils/modelPickerPlan';
import type { OperatorSwitchOutcome } from '../../../utils/operatorSwitchPlan';
import { refreshUsageWithinBudget } from '../../../utils/usageRefreshBudget';
import { buildMessageSnapshotKey, createDrawingRevisions, getCallbackMessageId, rememberBoundedSnapshot } from './callbackMessage';
import { answerCallbackQuerySafely, createWholeTextAnswerer } from './callbackToast';
import { buildOpenCodeProviderPage, buildProviderModelPage, decideProviderTap, handleModelPick, handleProviderTap, type ProviderModelPage } from './modelPage';
import { formatOpenCodeChoiceName, getOpenCodeChoiceRung } from '../../../utils/openCodeChoiceName';
import type { OpenCodeChoice } from '../../../topicChoices';
import { resolveDataDir } from '../../../state';
import type { BotCore } from './botCore';

/**
 * Claude account row / OpenCode account row: the REVISION of the board drawing and an INDEX into its rows — every drawing of a message
 * stores a new revision, so a tap queued from an older drawing is refused, never resolved against rows that changed since. Model on the
 * open page / page arrow / back to the board: an index into the page's snapshot.
 */
const boardClaudeRowCallbackRe = /^lim_c_(\d{1,9})_(\d{1,3})$/;
const boardOpenCodeRowCallbackRe = /^lim_o_(\d{1,9})_(\d{1,3})$/;
/** A row of a board drawn before rows carried a revision (`lim_c_<i>` / `lim_o_<i>`): answered as out of date, never resolved. */
const boardUnrevisedRowCallbackRe = /^lim_[co]_\d{1,3}$/;
const boardModelPickCallbackRe = /^lim_m_(\d{1,3})$/;
const boardPageCallbackRe = /^lim_pg_(\d{1,3})$/;
const boardBackCallback = 'lim_back';
/** «Not set» on a model page in General: no OpenCode account and model for all topics. */
const boardUnsetCallback = 'lim_unset';
/** The reminders row of a board from before the row left it (D24): its tap still opens the `/limits_reminders` picker. */
const boardRemindersCallback = 'lim_rem';

function buildClaudeRowCallback(revision: number, index: number): string {
  return `lim_c_${revision}_${index}`;
}

function buildOpenCodeRowCallback(revision: number, index: number): string {
  return `lim_o_${revision}_${index}`;
}

function buildModelPickCallback(index: number): string {
  return `lim_m_${index}`;
}

function buildPageCallback(page: number): string {
  return `lim_pg_${page}`;
}

/**
 * The callback of a board row: a Claude or OpenCode row carries an INDEX into the message's snapshot; a signed-out account's row bakes
 * the account's NAME into the sign-in callback of `/accounts` (`acct_signin_<name>`, handled by `claudeAccounts.ts`), so an old
 * keyboard can only ever start the sign-in of the account it named and the row is never a switch target.
 */
function buildRowCallback(row: LimitsBoardRow, revision: number, index: number): string {
  if (row.kind === 'claudeSignIn') return buildAccountSignInCallback(row.id);
  // An OpenCode row and a named login's sign-in row share `lim_o_`: the tap reads which one from the snapshot.
  return row.kind === 'claude' ? buildClaudeRowCallback(revision, index) : buildOpenCodeRowCallback(revision, index);
}

/** Screens whose snapshot is kept (the newest); an older keyboard is refused as out of date. */
const snapshotLimit = 50;

/**
 * What the board needs from the bot: the shared core, the detection of what is signed in, where the topic runs, the
 * picks (an account the `/accounts` way, anything else through the one switch path) and the `/limits_autoswitch`
 * runner the old text verbs go to.
 */
export interface LimitsBoardPorts
  extends Pick<
    BotCore,
    'bot' | 'command' | 'getState' | 'replyToThread' | 'editThreadMessage' | 'authoriseContext' | 'withThreadLocale' | 'checkIsGeneral' | 'getClaudeModelsView'
  > {
  getInstanceTimezone: () => string;
  /** Bring the usage snapshots (Claude profiles and OpenCode subscriptions) up to date; never throws. */
  refreshUsage: (options: { maxAgeMs?: number }) => Promise<void>;
  /** What is connected now: the Claude profiles with usage, the OpenCode catalog, the limit marks. */
  detectFallbackOptions: () => Promise<FallbackDetection>;
  /** The rung the topic runs on now; `null` for no agent, a shell, or an OpenCode on the server's default model. */
  getTopicPosition: (key: SessionKey) => FallbackChainEntry | null;
  /** The named OpenCode login the topic runs on, by its id: also one nobody is signed in to, where no model is known. */
  getTopicOpenCodeLogin: (key: SessionKey) => string | undefined;
  /**
   * A Claude account picked the `/accounts` way (`claudeAccounts.ts`): refused when it is not signed in; in General it
   * becomes the instance default, in a topic it goes through the switch path. The line to show, or `null` when the
   * hand-over question is already in the topic.
   */
  pickClaudeAccount: (key: SessionKey, isGeneral: boolean, name: string) => Promise<string | null>;
  /** Any other pick of a topic — an OpenCode model, a Claude model — through the one switch path (`bot.ts`). */
  switchTopicByOperator: (key: SessionKey, to: FallbackChainEntry) => Promise<OperatorSwitchOutcome>;
  /** The model aliases the topic's Claude adapter offers. */
  listClaudeModels: (key: SessionKey) => Promise<string[]>;
  /** The old text verbs of `/limits` (`rebuild`, `clear`, `switch`, `wait`): the `/limits_autoswitch` runner. */
  runAutoSwitchCommand: (key: SessionKey, verb: string, value: string, usageKey: 'limits.usage') => Promise<void>;
  /** The fire time of the limit wait armed for the topic, or `null` — the board then offers «skip once». */
  getArmedLimitRetryFireAt: (key: SessionKey) => number | null;
  /** Open the `/limits_reminders` picker in the topic as a message of its own (an older board's reminders row). */
  openRemindersPicker: (key: SessionKey) => Promise<void>;
  /** What is known of an OpenCode account's usage (`account` absent = the store login): the windows of its subscription, and until when it is at its limit. */
  getOpenCodeAccountUsage: (account: { provider: string; account?: string }) => ClaudeProfileUsageSource | undefined;
  /** The shared OpenCode server's provider catalog when known — never starting the server; `null` otherwise. */
  peekOpenCodeProviderCatalog: () => Promise<OpenCodeProviderCatalog | null>;
  /** Start the sign-in of the named OpenCode login `account` (its provider's method menu); says so when the login is gone. */
  startOpenCodeAccountSignIn: (key: SessionKey, account: string) => Promise<void>;
  /** General's OpenCode account and model for all topics (`null`: none), reaching the topics without a choice of their own; resolves why not, else `null`. */
  setOpenCodeForAllTopics: (generalKey: SessionKey, choice: OpenCodeChoice | null) => Promise<string | null>;
  /** S3: a Claude account's places in use under the per-account cap and the bot's wakes waiting for it; `null` while no cap is set. */
  getAccountPlaces: (account: string) => { inUse: number; max: number; waitingWakes: number } | null;
}

/** The row a board button stands for, as the message listed it. */
type BoardRowRef = Pick<LimitsBoardRow, 'kind' | 'id' | 'account'>;

/** What a message's keyboard indexes into: the board's rows, or the open model page's models. */
type BoardSnapshot =
  | { kind: 'board'; revision: number; rows: BoardRowRef[] }
  | { kind: 'page'; row: BoardRowRef; models: string[] };

/** @description Build the `/limits` board over its ports: the command, its buttons. */
export function createLimitsBoard(ports: LimitsBoardPorts) {
  const {
    bot, command, getState, replyToThread, editThreadMessage, authoriseContext, withThreadLocale, checkIsGeneral, getClaudeModelsView,
    getInstanceTimezone, refreshUsage, detectFallbackOptions, getTopicPosition, getTopicOpenCodeLogin, pickClaudeAccount, switchTopicByOperator,
    listClaudeModels, runAutoSwitchCommand, getArmedLimitRetryFireAt, openRemindersPicker, getOpenCodeAccountUsage, startOpenCodeAccountSignIn, peekOpenCodeProviderCatalog,
    getAccountPlaces, setOpenCodeForAllTopics,
  } = ports;
  const answerWithWholeText = createWholeTextAnswerer(replyToThread);

  /** Per MESSAGE, keyed by chat + message id (`buildMessageSnapshotKey`): a message id is unique only within one chat. */
  const snapshots = new Map<string, BoardSnapshot>();

  function rememberSnapshot(key: SessionKey, messageId: number, snapshot: BoardSnapshot): void {
    rememberBoundedSnapshot(snapshots, buildMessageSnapshotKey(key, messageId), snapshot, snapshotLimit);
  }

  function getSnapshot(key: SessionKey, messageId: number | null): BoardSnapshot | undefined {
    return messageId === null ? undefined : snapshots.get(buildMessageSnapshotKey(key, messageId));
  }

  /** The board drawings' revisions (see {@link boardClaudeRowCallbackRe}). */
  const drawingRevisions = createDrawingRevisions();

  /** The row a board button points at (`match`: its revision and index) — only while that drawing is the message's current one. */
  function resolveBoardRow(key: SessionKey, messageId: number | null, match: RegExpExecArray): BoardRowRef | undefined {
    const snapshot = getSnapshot(key, messageId);
    return snapshot?.kind === 'board' && snapshot.revision === Number(match[1]) ? snapshot.rows[Number(match[2])] : undefined;
  }

  /** An OpenCode account's name: a named login's, or the name kept for the provider's store login (else its provider id). */
  function readOpenCodeAccountLabel(account: { provider: string; account?: string }): string {
    return getOpenCodeAccountName(getState().getOpenCodeDefaultLabels(), account);
  }

  function getProgramWords(): { claude: string; openCode: string } {
    return { claude: t('fallback.backendClaude'), openCode: t('fallback.backendOpenCode') };
  }

  /** Where the topic runs; in General the Claude account for all topics (the ✓ of the board there). */
  function getCurrentRung(key: SessionKey, isGeneral: boolean): FallbackChainEntry | null {
    return isGeneral ? { backend: 'claude', profile: getState().getClaudeProfileGlobalDefault(), model: null } : getTopicPosition(key);
  }

  /** ` (as in General)` after a topic's setting that follows General; nothing for its own value and in General. */
  function formatSourceSuffix(setting: LimitSettingValue, isGeneral: boolean): string {
    return !isGeneral && setting.override === undefined ? ` (${t('limits.sourceGeneral')})` : '';
  }

  function formatSettingsLine(key: SessionKey, isGeneral: boolean): string {
    const read = (id: LimitSettingId): LimitSettingValue => readLimitSetting(getState(), id, key, isGeneral);
    const switchSetting = read('switch');
    const waitSetting = read('wait');
    return t('limits.boardSettings', {
      switch: formatLimitSettingState(switchSetting.effective),
      switchSource: formatSourceSuffix(switchSetting, isGeneral),
      wait: formatLimitSettingState(waitSetting.effective),
      waitSource: formatSourceSuffix(waitSetting, isGeneral),
    });
  }

  /** General's line with OpenCode's account and model for all topics: the ✓ on a button names the account alone. */
  function formatOpenCodeForAllTopics(): string[] {
    const choice = getState().getTopicDefaults().openCode;
    return choice === undefined ? [] : [t('accounts.headerGeneralOpenCode', { name: formatOpenCodeChoiceName(resolveDataDir(), getState().getOpenCodeDefaultLabels(), choice) })];
  }

  /**
   * The board: the usage block (the heading and a line per account / provider with a figure or a limit — nothing when
   * there is none), the two settings' state with the link to their screen, the caption, then one full-width button per
   * account / provider and «skip once» while a limit wait is armed for the topic.
   */
  async function buildBoard(key: SessionKey, isGeneral: boolean, revision: number): Promise<{ text: string; keyboard: ReturnType<typeof Markup.inlineKeyboard>; rows: BoardRowRef[] }> {
    const [detection, catalog] = await Promise.all([detectFallbackOptions(), peekOpenCodeProviderCatalog()]);
    const getOpenCodeProviderNameOf = (provider: string): string => getOpenCodeProviderName(catalog, provider);
    const rows = buildLimitsBoardRows({
      detection,
      current: getCurrentRung(key, isGeneral),
      ...(isGeneral ? { generalOpenCode: getOpenCodeChoiceRung(getState().getTopicDefaults().openCode) } : {}),
      openCodeLogin: isGeneral ? getState().getTopicDefaults().openCode?.account : getTopicOpenCodeLogin(key),
      words: getProgramWords(),
      getOpenCodeAccountLabel: readOpenCodeAccountLabel,
      getOpenCodeProviderName: getOpenCodeProviderNameOf,
    });
    const usageBlock = formatLimitsUsageBlock({
      detection,
      getOpenCodeAccountLabel: readOpenCodeAccountLabel,
      getOpenCodeProviderName: getOpenCodeProviderNameOf,
      getOpenCodeAccountUsage,
      nowMs: Date.now(),
      timezone: getInstanceTimezone(),
      getAccountPlaces,
    });
    const settingsLine = formatSettingsLine(key, isGeneral);
    const parts = [
      ...(usageBlock === '' ? [] : [usageBlock]),
      isGeneral ? `${t('limits.boardGeneral')}${settingsLine}` : settingsLine,
      isGeneral ? [...formatOpenCodeForAllTopics(), t('limits.boardCaptionGeneral')].join('\n') : t('limits.boardCaption'),
    ];
    const keyboardRows = rows.map((row, index) => [
      Markup.button.callback(row.label, buildRowCallback(row, revision, index)),
    ]);
    const armedFireAt = getArmedLimitRetryFireAt(key);
    if (armedFireAt !== null) keyboardRows.push([Markup.button.callback(t('autoContinueLimits.skipButton'), buildSkipArmedRetryCallbackData(armedFireAt))]);
    return { text: parts.join('\n\n'), keyboard: Markup.inlineKeyboard(keyboardRows), rows: rows.map(({ kind, id, account }) => ({ kind, id, ...(account === undefined ? {} : { account }) })) };
  }

  /** Open the board as a fresh message; the usage is refreshed first (bounded: a slow endpoint never holds the screen). */
  async function openBoard(key: SessionKey): Promise<void> {
    await refreshUsageWithinBudget(refreshUsage);
    const revision = drawingRevisions.allocate();
    const board = await buildBoard(key, checkIsGeneral(key), revision);
    const messageId = await replyToThread(key, board.text, board.keyboard);
    if (messageId !== null) rememberSnapshot(key, messageId, { kind: 'board', revision, rows: board.rows });
  }

  /** Re-render the board IN PLACE off the cached usage (a tap never waits on the usage endpoint); best-effort. */
  async function rerenderBoard(key: SessionKey, messageId: number | null, isGeneral: boolean): Promise<void> {
    if (messageId === null) return;
    const revision = drawingRevisions.allocate();
    const board = await buildBoard(key, isGeneral, revision);
    rememberSnapshot(key, messageId, { kind: 'board', revision, rows: board.rows });
    await editThreadMessage(key, messageId, board.text, board.keyboard);
  }

  /** The models of the ✓ Claude row's page: the short names, and the version a person keeps the topic on, so that it is named and marked. */
  async function listClaudePageModels(key: SessionKey): Promise<string[]> {
    const names = await listClaudeModels(key);
    const kept = getState().getClaudeModel(key);
    return kept === null || names.includes(kept) ? names : [...names, kept];
  }

  /** The model page of a row, in the message the board sits in: the shared page builder, the snapshot its buttons index. */
  async function showModelPage(key: SessionKey, messageId: number, row: BoardRowRef, models: string[], page: number): Promise<void> {
    const isForAllTopics = checkIsGeneral(key) && row.kind === 'opencode';
    const rung = isForAllTopics ? getOpenCodeChoiceRung(getState().getTopicDefaults().openCode) : getTopicPosition(key);
    const callbacks = {
      buildPage: buildPageCallback,
      buildPick: buildModelPickCallback,
      noop: modelPickerNoopCallback,
      back: { label: t('fallback.backButton'), data: boardBackCallback },
    };
    const { versions } = getClaudeModelsView(row.id);
    const versionsNow = formatClaudeVersionsNow(versions);
    const shown: ProviderModelPage = row.kind === 'opencode'
      ? buildOpenCodeProviderPage({
        providerId: row.id,
        ...(row.account === undefined ? {} : { account: row.account }),
        models,
        page,
        rung,
        limits: (await detectFallbackOptions()).openCodeLimits,
        timezone: getInstanceTimezone(),
        nowMs: Date.now(),
        callbacks,
        ...(isForAllTopics ? {
          isForAllTopics,
          providerName: readOpenCodeAccountLabel({ provider: row.id, account: row.account }),
          extraRows: getState().getTopicDefaults().openCode === undefined ? [] : [[Markup.button.callback(t('limits.notSetButton'), boardUnsetCallback)]],
        } : {}),
      })
      : buildProviderModelPage({
        program: t('fallback.backendClaude'),
        providerId: row.id,
        providerName: getClaudeProfileLabel(row.id),
        models,
        page,
        current: rung?.backend === 'claude' && rung.profile === row.id
          ? findClaudeModelInForce(models, { runningModel: rung.model, keptModel: getState().getClaudeModel(key), versions })
          : null,
        callbacks,
        formatModel: formatClaudeModelName,
        note: versionsNow === null ? null : t('model.versionsNow', { list: versionsNow }),
      });
    rememberSnapshot(key, messageId, { kind: 'page', row, models });
    await editThreadMessage(key, messageId, shown.text, shown.keyboard);
  }

  /** The tap prologue: authorise, resolve the topic, run under its locale. */
  async function handleTap(ctx: Context, run: (key: SessionKey, isGeneral: boolean, messageId: number | null) => Promise<void>): Promise<void> {
    const key = await authoriseContext(ctx);
    if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
    await withThreadLocale(key, () => run(key, checkIsGeneral(key), getCallbackMessageId(ctx)));
  }

  /** A tap whose message the board knows nothing about (a restart, an older screen): say so and re-render; it never acts. */
  async function answerStale(ctx: Context, key: SessionKey, messageId: number | null, isGeneral: boolean): Promise<void> {
    await answerCallbackQuerySafely(ctx, t('accounts.stale'));
    await rerenderBoard(key, messageId, isGeneral);
  }

  /** What the shared provider-pick handlers need from the board: the switch path, the toast and the way back to the board. */
  function buildPickDeps(ctx: Context, key: SessionKey, messageId: number, isGeneral: boolean) {
    return { ctx, key, switchTopicByOperator, answerWholeText: answerWithWholeText, rerender: () => rerenderBoard(key, messageId, isGeneral) };
  }

  /** A model picked in General: its account and model become OpenCode's for all topics. */
  async function pickOpenCodeForAll(ctx: Context, key: SessionKey, messageId: number, row: BoardRowRef, modelId: string): Promise<void> {
    const choice: OpenCodeChoice = { ...(row.account === undefined ? {} : { account: row.account }), model: buildOpenCodeModelLabel({ providerId: row.id, modelId }) };
    const refusal = await setOpenCodeForAllTopics(key, choice);
    const name = formatOpenCodeChoiceName(resolveDataDir(), getState().getOpenCodeDefaultLabels(), choice);
    await answerWithWholeText(ctx, key, refusal ?? t('limits.openCodeForAllSet', { name }));
    await rerenderBoard(key, messageId, true);
  }

  /** An OpenCode row tapped in General: the account's models, the one there is at once — «for all topics» either way. */
  async function handleGeneralOpenCodeTap(ctx: Context, key: SessionKey, messageId: number, row: BoardRowRef): Promise<void> {
    const detection = await detectFallbackOptions();
    const target = { providerId: row.id, account: row.account };
    const isSignedOut = row.account !== undefined && detection.openCodeAccounts?.find(({ id }) => id === row.account)?.isSignedIn !== true;
    const models = isSignedOut ? [] : listOpenCodeModelsOfAccount(detection, target);
    const decision = decideProviderTap({ models, isHere: getRunningModelOfAccount(getOpenCodeChoiceRung(getState().getTopicDefaults().openCode), row.id, row.account) !== null });
    if (decision === 'stale') { await answerStale(ctx, key, messageId, true); return; }
    if (decision === 'switchNow') { await pickOpenCodeForAll(ctx, key, messageId, row, models[0]); return; }
    await answerCallbackQuerySafely(ctx);
    await showModelPage(key, messageId, row, models, 0);
  }

  function checkIsBound(key: SessionKey): boolean {
    return getState().getBinding(key) !== null;
  }

  function registerLimitsBoardCommands(): void {
    // `/limits` — bare: the board. The old text verbs (`rebuild`, `clear`, `switch`, `wait`) still work and go to the
    // `/limits_autoswitch` runner. Not gated on a session: the default account must be pickable before any agent runs.
    command('limits', async (_ctx, key, parsed: InboundCommand) => {
      const [verb = '', value = ''] = parsed.args;
      if (verb === '') await openBoard(key);
      else await runAutoSwitchCommand(key, verb, value, 'limits.usage');
    });
  }

  function registerLimitsBoardCallbacks(): void {
    // A Claude account's row: in General the instance default; in a topic the account switch — or, on the ✓ row, the
    // model page of the account the topic runs on.
    bot.action(boardClaudeRowCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const row = resolveBoardRow(key, messageId, ctx.match);
      if (messageId === null || row === undefined || row.kind !== 'claude') { await answerStale(ctx, key, messageId, isGeneral); return; }
      if (!isGeneral && !checkIsBound(key)) { await answerWithWholeText(ctx, key, t('thread.bind_required')); return; }
      const current = isGeneral ? null : getTopicPosition(key);
      if (current?.backend === 'claude' && current.profile === row.id) {
        await answerCallbackQuerySafely(ctx);
        await showModelPage(key, messageId, row, await listClaudePageModels(key), 0);
        return;
      }
      const line = await pickClaudeAccount(key, isGeneral, row.id);
      if (line === null) await answerCallbackQuerySafely(ctx);
      else await answerWithWholeText(ctx, key, line);
      await rerenderBoard(key, messageId, isGeneral);
    }));

    // An OpenCode account's row: its model page (an account with one model switches at once), in General for all topics. A named
    // login without its sign-in: its sign-in, anywhere.
    bot.action(boardOpenCodeRowCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const row = resolveBoardRow(key, messageId, ctx.match);
      if (messageId === null || row === undefined || (row.kind !== 'opencode' && row.kind !== 'openCodeSignIn')) { await answerStale(ctx, key, messageId, isGeneral); return; }
      if (row.kind === 'openCodeSignIn' && row.account !== undefined) {
        await answerCallbackQuerySafely(ctx);
        await startOpenCodeAccountSignIn(key, row.account);
        return;
      }
      if (isGeneral) { await handleGeneralOpenCodeTap(ctx, key, messageId, row); return; }
      if (!checkIsBound(key)) { await answerWithWholeText(ctx, key, t('thread.bind_required')); return; }
      const detection = await detectFallbackOptions();
      const models = listOpenCodeModelsOfAccount(detection, { providerId: row.id, account: row.account });
      await handleProviderTap({
        ...buildPickDeps(ctx, key, messageId, isGeneral),
        providerId: row.id,
        ...(row.account === undefined ? {} : { account: row.account }),
        models,
        rung: getTopicPosition(key),
        showPage: () => showModelPage(key, messageId, row, models, 0),
        answerStale: () => answerStale(ctx, key, messageId, isGeneral),
      });
    }));

    // A row of a board drawn by an older build: the toast and a fresh drawing — its index may point anywhere today.
    bot.action(boardUnrevisedRowCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      await answerStale(ctx, key, messageId, isGeneral);
    }));

    bot.action(boardPageCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const snapshot = getSnapshot(key, messageId);
      if (messageId === null || snapshot?.kind !== 'page') { await answerStale(ctx, key, messageId, isGeneral); return; }
      await answerCallbackQuerySafely(ctx);
      await showModelPage(key, messageId, snapshot.row, snapshot.models, Number(ctx.match[1]));
    }));

    // A model on the open page: the switch. A refusal stays on the page; anything else returns to the board, whose ✓ moved.
    bot.action(boardModelPickCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const snapshot = getSnapshot(key, messageId);
      const model = snapshot?.kind === 'page' ? snapshot.models[Number(ctx.match[1])] : undefined;
      if (messageId === null || snapshot?.kind !== 'page' || model === undefined) { await answerStale(ctx, key, messageId, isGeneral); return; }
      if (isGeneral && snapshot.row.kind === 'opencode') { await pickOpenCodeForAll(ctx, key, messageId, snapshot.row, model); return; }
      const to: FallbackChainEntry = snapshot.row.kind === 'claude'
        ? { backend: 'claude', profile: snapshot.row.id, model }
        : { backend: 'opencode', providerId: snapshot.row.id, modelId: model, ...(snapshot.row.account === undefined ? {} : { account: snapshot.row.account }) };
      await handleModelPick(buildPickDeps(ctx, key, messageId, isGeneral), to);
    }));

    bot.action(boardUnsetCallback, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      if (messageId === null || !isGeneral || getSnapshot(key, messageId)?.kind !== 'page') { await answerStale(ctx, key, messageId, isGeneral); return; }
      const refusal = await setOpenCodeForAllTopics(key, null);
      await answerWithWholeText(ctx, key, refusal ?? t('model.general.notSet', { program: t('fallback.backendOpenCode') }));
      await rerenderBoard(key, messageId, isGeneral);
    }));

    bot.action(boardBackCallback, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      await answerCallbackQuerySafely(ctx);
      await rerenderBoard(key, messageId, isGeneral);
    }));

    // The reminders row: the picker as a new message. The board stays as it is; its label follows the value at its next render.
    bot.action(boardRemindersCallback, (ctx) => handleTap(ctx, async (key) => {
      await answerCallbackQuerySafely(ctx);
      await openRemindersPicker(key);
    }));
  }

  return { registerLimitsBoardCommands, registerLimitsBoardCallbacks };
}
