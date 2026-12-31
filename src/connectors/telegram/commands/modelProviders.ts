/**
 * `/model`, `/effort`, `/connect` and `/disconnect` — the provider → models picker, the effort picker and the
 * provider credential flows — with their buttons. See README.md in this folder.
 */
import { Markup, type Context } from 'telegraf';
import { getAdapter, getOpenCodeProfileAdapter, getThreadAdapter } from '../../../adapters/createAdapter';
import { checkIsClaudeBackend, claudeTmuxAdapterName, openCodeAdapterName } from '../../../adapters/adapterNames';
import { getChangeFailureReason } from '../../../adapters/claudeStartError';
import { getErrorText } from '../../../utils/errorText';
import { checkIsBedrockModelArn, checkIsClaudeModelName, checkIsRunningClaudeModel, claudeModelAliases, formatClaudeModelName, readTypedClaudeModelName } from '../../../utils/claudeModelPlan';
import {
  buildClaudeModelScreen,
  buildClaudeVersionsScreen,
  claudeModelMainCallback,
  claudeVersionsCallback,
  exactModelCallbackRe,
  getShownClaudeModelName,
  typeModelNameCallback,
  type ClaudeModelScreenInput,
} from '../../../utils/claudeModelScreenPlan';
import { defaultClaudeProfileName } from '../../../utils/claudeProfiles';
import { buildRefusedOnAccountLine, type ClaudeAccountModelsView } from '../../../claudeModels';
import { readTypedModel } from '../../../utils/readTypedModel';
import { formatOpenCodeChoiceName } from '../../../utils/openCodeChoiceName';
import { resolveDataDir } from '../../../state';
import { AgentBackendNoticeError } from '../../../adapters/backendUnavailableError';
import type { AgentAdapter, EffortSetOutcome } from '../../../types';
import type { SessionKey } from '../../../sessionKey';
import { keyToString } from '../../../sessionKey';
import { checkIsValidProviderId, normalizeProviderId } from '../../../utils/openCodeProviderCatalog';
import { t } from '../../../i18n';
import {
  type ModelCatalog,
  modelPickerNoopCallback,
  buildProviderShowCallback,
  buildProviderPageCallback,
  buildProviderHideCallback,
  getModelShortLabel,
  buildModelPickCallback,
  checkHasProviderLevel,
  modelPickerBackCallback,
  buildModelCatalog,
  providerPageCallbackRe,
  modelPickCallbackRe,
  providerHideCallbackRe,
  providerShowCallbackRe,
} from '../../../utils/modelPickerPlan';
import {
  buildRecentModelPickCallback,
  getRecentModelPick,
  getRecentModelsInCatalog,
  recentModelPickCallbackRe,
  recentModelsOpenCallback,
} from '../../../utils/modelRecentPlan';
import {
  buildDisconnectProviderCallback,
  buildDisconnectPickerKey,
  getEvictedDisconnectPickerKeys,
  disconnectProviderCallbackRe,
  getDisconnectPickerProviderAt,
  getProviderDisconnectReply,
} from '../../../utils/providerDisconnectPlan';
import { getProviderConnectFailureReply } from '../../../utils/providerConnectPlan';
import type { InboundCommand } from '../../../platform/inbound';
import { checkIsApiError, getErrorDescription } from '../../../sendErrorClassifier';
import { getModelSetReplyDecision } from '../../../utils/modelSetReplyDecision';
import { checkIsClaudeEffortLevel, claudeEffortLevels, getEffortAmongLevels, getInstanceDefaultEffort, getThreadEffortView, type ClaudeEffortLevel } from '../../../effortLevels';
import { getCaughtErrnoCode } from '../../../utils/errnoCode';
import { loadInstanceSettingsForUpdate, saveInstanceSettings } from '../../../instanceSettings';
import { buildEffortPicker, effortLevelCallbackRe, effortSameCallback, type EffortPicker } from '../../../utils/effortPickerPlan';
import {
  type OpenCodeAuthMethod,
  checkIsPlausibleProviderApiKey,
  buildConnectMethodButtonLabel,
  checkIsOAuthMethod,
  getConnectMethodHint,
} from '../../../utils/openCodeAuthLogin';
import { claudeAgentProviderId } from '../../../opencodePlugin/claudeAgentProvider';
import { rereadOpenCodeProfile, writeOpenCodeProfileApiKey, type OpenCodeProfile } from '../../../utils/openCodeProfiles';
import { appendLimitsListNote, formatOpenCodeAccountTitle, type OpenCodeAccountTitle } from '../../../agentLogin/agentLogin';
import { appendGeneralValueLine, buildSameAsGeneralButton } from '../../../utils/sameAsGeneralButton';
import { buildButtonKeyboard, buildMessageSnapshotKey, getCallbackMessageId, rememberBoundedSnapshot } from './callbackMessage';
import { buildModelPageButtons, modelPageSize } from './modelPage';
import { answerCallbackQuerySafely, answerCallbackWithFittedText, createWholeTextAnswerer } from './callbackToast';
import type { BotCore } from './botCore';
import type { TypedSteps } from './typedStep';

export interface PendingProviderConnect {
  providerId: string;
  /** The named login the key signs in; absent = OpenCode's own store (`PUT /auth`). */
  profile?: OpenCodeProfile;
}

/** One sign-in method menu, kept per MESSAGE: the account it signs in and its methods in catalog order (`connm_<index>`). */
export interface ConnectMethodSnapshot {
  providerId: string;
  methods: OpenCodeAuthMethod[];
  /** Absent = OpenCode's own store. */
  profile?: OpenCodeProfile;
  /** The question which Claude account an OpenCode account runs on (`claudeAgentPicker.ts`): their ids in button order, until answered. */
  claudeAccounts?: string[];
  /** When the menu was posted; absent for a menu never posted (one method starts at once) and once a method of it was tapped. */
  shownAtMs?: number;
  /** The topic it was posted in (`keyToString`) and its message there; absent for a menu never posted. */
  topic?: string;
  messageId?: number;
}

/** How long a posted method menu counts as a sign-in under way (it keeps a name given at ➕ reserved): a sign-in times out in 5 minutes. */
const connectMethodMenuWaitMs = 15 * 60_000;

/**
 * @description Whether a sign-in method menu of an account — `provider`'s store login, or the named login `profileId` — was posted within
 * {@link connectMethodMenuWaitMs}: the operator may still pick a method. A menu stays usable afterwards (an older menu signs in its own
 * account), but no longer counts as waiting.
 */
export function checkIsConnectMenuWaiting(menus: Iterable<ConnectMethodSnapshot>, account: { provider: string; profileId?: string }, nowMs: number): boolean {
  return [...menus].some((menu) => menu.providerId === account.provider && menu.profile?.id === account.profileId
    && menu.shownAtMs !== undefined && nowMs - menu.shownAtMs < connectMethodMenuWaitMs);
}

/**
 * @description The providers of `topic`'s STORE-login method menus that still wait for a pick — untapped and posted within
 * {@link connectMethodMenuWaitMs}, the window {@link checkIsConnectMenuWaiting} holds a name for — the only menus whose «is a ➕ adding
 * this provider's first account» question `/esc` must answer: an older one holds nothing `/esc` could end. Empty: `/esc` needs no account
 * list (and no OpenCode catalog read) to go on.
 */
export function getWaitingStoreMenuProviders(menus: Iterable<ConnectMethodSnapshot>, topic: string, nowMs: number): string[] {
  const providers = new Set<string>();
  for (const menu of menus) {
    if (menu.topic !== topic || menu.profile !== undefined || menu.shownAtMs === undefined) continue;
    if (nowMs - menu.shownAtMs < connectMethodMenuWaitMs) providers.add(menu.providerId);
  }
  return [...providers];
}

/**
 * @description `/esc` at a sign-in method menu: the topic's menus that still wait for a pick and sign in an account `checkIsEnded` names
 * (a login a ➕ Add just created, or the store login a ➕ Add is giving a provider's first account) stop waiting — the sign-in they
 * offered is over, so what they held is freed. Resolves the menus that ended (none: `/esc` keeps its other meanings). Their buttons are
 * {@link takeConnectMenuMessages}'s.
 */
export function endWaitingConnectMenus(menus: Iterable<ConnectMethodSnapshot>, topic: string, checkIsEnded: (menu: ConnectMethodSnapshot) => boolean): ConnectMethodSnapshot[] {
  const ended: ConnectMethodSnapshot[] = [];
  for (const menu of menus) {
    if (menu.topic !== topic || menu.shownAtMs === undefined || !checkIsEnded(menu)) continue;
    delete menu.shownAtMs;
    ended.push(menu);
  }
  return ended;
}

/**
 * @description `/esc` took back a sign-in: `topic`'s method menus are forgotten, so a late tap on one answers «expired» and starts
 * nothing. `isTappedOnly`: only the menus a method was picked from, whose sign-in is the one that ended — one that still waits for a pick
 * stays. Resolves the ids of their messages, for the caller to take the buttons off.
 */
export function takeConnectMenuMessages(menus: Map<string, ConnectMethodSnapshot>, topic: string, { isTappedOnly }: { isTappedOnly: boolean }): number[] {
  const messageIds: number[] = [];
  for (const [snapshotKey, menu] of [...menus]) {
    if (menu.topic !== topic || menu.messageId === undefined || (isTappedOnly && menu.shownAtMs !== undefined)) continue;
    menus.delete(snapshotKey);
    messageIds.push(menu.messageId);
  }
  return messageIds;
}

/** How many method menus are kept; an older menu's buttons answer «expired». */
export const connectMethodSnapshotLimit = 20;

export const defaultConnectProviderId = 'openai';

/** A model for all topics, tapped in General's `/model`: `mdall_<alias>`, `mdall_-` for «Claude decides». */
const claudeModelForAllPrefix = 'mdall_';
const claudeModelForAllRe = /^mdall_(.+)$/;
const claudeModelDecidesChoice = '-';
/** «As in General» of a Claude topic's `/model`. */
const claudeModelSameCallback = 'mdsame';
/** «As in General» of an OpenCode topic: the account and the model together. */
const openCodeModelSameCallback = 'mdsameoc';
/** How many `/model` messages the bot remembers what they were drawn from. */
const drawnPickersLimit = 200;

interface ConnectCommandArgs {
  providerId: string;
  apiKey: string | null;
}

function checkLooksLikeProviderApiKey(value: string): boolean {
  return value.startsWith('sk-');
}

function getConnectCommandArgs(parsed: InboundCommand): ConnectCommandArgs {
  const args = parsed.args;
  if (args.length === 0) return { providerId: defaultConnectProviderId, apiKey: null };
  if (args.length === 1) {
    const onlyArg = args[0].trim();
    if (checkLooksLikeProviderApiKey(onlyArg)) {
      return { providerId: defaultConnectProviderId, apiKey: onlyArg };
    }
    return { providerId: normalizeProviderId(onlyArg), apiKey: null };
  }
  return {
    providerId: normalizeProviderId(args[0]),
    apiKey: args.slice(1).join(' ').trim(),
  };
}

/**
 * @description The adapter that owns provider credentials.
 *
 * Provider auth is an OpenCode concept, so `/connect` and `/disconnect` BOTH
 * target the OpenCode adapter directly instead of the thread's current
 * backend — otherwise a topic that never started OpenCode could connect a
 * provider (which `/connect` has always allowed) but not disconnect it, and
 * the two are advertised side by side in the bound-thread help.
 */
export function getProviderAuthAdapter(): AgentAdapter {
  return getAdapter('opencode');
}

// ═══════════════════════════════════════════════════════════════════════════════
//  /model — two-level provider → models picker
// ═══════════════════════════════════════════════════════════════════════════════

/** Model label the thread currently runs, or the localized "default" stand-in. */
function getCurrentModelLabel(adapter: AgentAdapter, key: SessionKey): string {
  return adapter.getCurrentModel?.(key) || t('model.current_default');
}

/**
 * @description Provider level: one row per provider, each with a 🙈 button that
 * hides it from the picker. Hidden providers follow in their own section with a
 * 👁 button to bring them back — the only way back, so they must always render.
 *
 * The FIRST row is the "Recently used" shortcut — the flat cross-provider list
 * of models picked before — present only when that list (already filtered
 * against the catalog) has something to offer: an empty level would be a dead
 * end, so the button is simply absent.
 */
function buildModelProviderKeyboard(catalog: ModelCatalog, recentModels: readonly string[], extraRows: ReturnType<typeof Markup.button.callback>[][]) {
  const hiddenProviderSet = new Set(catalog.hiddenProviders);
  const visibleRows: ReturnType<typeof Markup.button.callback>[][] = [];
  const hiddenRows: ReturnType<typeof Markup.button.callback>[][] = [];
  if (recentModels.length > 0) {
    visibleRows.push([
      Markup.button.callback(
        t('model.recent_button', { count: recentModels.length }),
        recentModelsOpenCallback,
      ),
    ]);
  }
  catalog.providers.forEach((provider, providerIndex) => {
    const count = catalog.byProvider.get(provider)?.length ?? 0;
    if (hiddenProviderSet.has(provider)) {
      hiddenRows.push([
        Markup.button.callback(
          t('model.hidden_provider_button', { provider, count }),
          modelPickerNoopCallback,
        ),
        Markup.button.callback(t('model.show_button'), buildProviderShowCallback(providerIndex)),
      ]);
      return;
    }
    visibleRows.push([
      Markup.button.callback(
        t('model.provider_button', { provider, count }),
        buildProviderPageCallback(providerIndex, 0),
      ),
      Markup.button.callback(t('model.hide_button'), buildProviderHideCallback(providerIndex)),
    ]);
  });
  return Markup.inlineKeyboard([...visibleRows, ...hiddenRows, ...extraRows]);
}

function buildModelProviderText(catalog: ModelCatalog, current: string): string {
  // An EMPTY catalog is not "everything is hidden": there is no 👁 row to tap,
  // so that copy would be a dead end. Reachable on the in-place re-render path
  // (hide/show/«back») when the backend's model lookup comes back empty — e.g.
  // a `/disconnect` dropped the last provider, or the CLI lookup failed right
  // after `resetOpenCodeProviderCaches()` wiped the cache.
  if (catalog.providers.length === 0) return t('model.none_available', { current });
  if (catalog.visibleProviders.length === 0) return t('model.all_hidden', { current });
  const header = t('model.pick_provider', { current });
  return catalog.hiddenProviders.length > 0 ? `${header}\n\n${t('model.hidden_header')}` : header;
}

/** A ready-to-send (or ready-to-edit) render of one picker level. */
export interface ModelPickerRender {
  text: string;
  keyboard: ReturnType<typeof Markup.inlineKeyboard>;
  /** Model ids on this page, in button order — empty at the provider level. */
  pageModels: string[];
  /**
   * Whether the rendered TEXT carries the numbered list. Paired with
   * {@link applyModelPagePickArming} so the bare-digit affordance can only ever
   * be armed for a page that actually SHOWS numbers — dead numbers that
   * silently do nothing, or live numbers with no list, are both bugs.
   */
  isNumberedPickArmed: boolean;
}

/**
 * @description Provider level (level 1) as a ready-to-send render. Exported so
 * the "no render path can outgrow Telegram's message cap" guarantee — the whole
 * point of the two-level picker — is assertable on THIS level too, not just on
 * the paginated model level.
 *
 * `recentModels` is the recently-used list ALREADY filtered against `catalog`
 * (`getRecentModelsInCatalog`); the caller passes nothing for a backend that
 * has no providers to hop between (the Claude backends).
 */
export function buildModelProviderRender(
  catalog: ModelCatalog,
  current: string,
  recentModels: readonly string[] = [],
  options: Pick<ModelPageRenderOptions, 'currentText' | 'extraRows'> = {},
): ModelPickerRender {
  return {
    text: buildModelProviderText(catalog, options.currentText ?? current),
    keyboard: buildModelProviderKeyboard(catalog, recentModels, options.extraRows ?? []),
    pageModels: [],
    isNumberedPickArmed: false,
  };
}

/**
 * @description The "Recently used" level: one flat list of full
 * `provider/model` ids (the provider is the point here, so it is NOT
 * stripped), most recent first, ✓ on the current one, and the way back to the
 * providers. Buttons only — no numbered list, so it never arms the bare-digit
 * pick.
 *
 * Each button carries its position AND the entry's identity hash
 * (`mdlr_<i>_<hash>`): the list is reordered by every pick, so an index alone
 * would let a keyboard left in the history apply a different model than the
 * one printed on it.
 *
 * Returns `null` for an empty list — the row that opens this level is absent
 * then, so a tap can only come from a stale keyboard.
 */
export function buildRecentModelsRender(
  recentModels: readonly string[],
  current: string,
): ModelPickerRender | null {
  if (recentModels.length === 0) return null;
  const rows = recentModels.map((modelId, index) => [
    Markup.button.callback(
      modelId === current ? `${modelId} ✓` : modelId,
      buildRecentModelPickCallback(index, modelId),
    ),
  ]);
  rows.push([Markup.button.callback(t('model.back_button'), modelPickerBackCallback)]);
  const header = t('model.recent_header', { count: recentModels.length, current });
  return {
    text: `${header}\n\n${t('model.page_hint_buttons_only')}`,
    keyboard: Markup.inlineKeyboard(rows),
    pageModels: [],
    isNumberedPickArmed: false,
  };
}

/** Render options for {@link buildModelPageRender}. */
export interface ModelPageRenderOptions {
  /**
   * Include the numbered list in the message text. `false` for the re-render
   * that follows a BUTTON pick: the bare-digit affordance is disarmed there, so
   * printing numbers nothing responds to would be worse than printing none.
   */
  isWithNumberedList: boolean;
  /** What the header calls the current model when that is more than the id the ✓ goes by. */
  currentText?: string;
  /** Rows below the page's own. */
  extraRows?: ReturnType<typeof Markup.button.callback>[][];
}

/**
 * @description Model level: one page of a single provider's models.
 *
 * Returns `null` when the provider index no longer resolves (a stale keyboard
 * after the catalog changed) or points at a HIDDEN provider — hiding must make
 * a provider unreachable here, not just invisible one level up.
 */
export function buildModelPageRender(
  catalog: ModelCatalog,
  providerIndex: number,
  page: number,
  current: string,
  options: ModelPageRenderOptions,
): ModelPickerRender | null {
  const provider = catalog.providers[providerIndex];
  if (provider === undefined || catalog.hiddenProviders.includes(provider)) return null;
  const providerModels = catalog.byProvider.get(provider) ?? [];
  const { rows, pageModels, currentPage, totalPages } = buildModelPageButtons({
    provider,
    models: providerModels,
    page,
    current,
    callbacks: {
      buildPage: (targetPage) => buildProviderPageCallback(providerIndex, targetPage),
      buildPick: (modelIndex) => buildModelPickCallback(providerIndex, modelIndex),
      noop: modelPickerNoopCallback,
      // No back row when the provider level was skipped — it would lead nowhere.
      back: checkHasProviderLevel(catalog.visibleProviders.length, catalog.hiddenProviders.length)
        ? { label: t('model.back_button'), data: modelPickerBackCallback }
        : null,
    },
  });

  const header = t('model.page_header', {
    provider,
    count: providerModels.length,
    page: currentPage + 1,
    totalPages,
    current: options.currentText ?? current,
  });
  const numberedList = options.isWithNumberedList
    ? pageModels.map((modelId, offset) => `${offset + 1}. ${getModelShortLabel(modelId, provider)}`).join('\n')
    : '';
  const hint = options.isWithNumberedList ? t('model.page_hint') : t('model.page_hint_buttons_only');
  const text = [header, numberedList, hint].filter((part) => part.length > 0).join('\n\n');

  return {
    text,
    keyboard: Markup.inlineKeyboard([...rows, ...(options.extraRows ?? [])]),
    pageModels,
    isNumberedPickArmed: options.isWithNumberedList,
  };
}

/**
 * @description Swap a picker message to another level/page in place, keeping
 * the thread clean. A no-op edit (same button tapped twice) comes back as
 * Telegram's "message is not modified" 400, which is swallowed.
 */
async function editModelPickerMessage(
  ctx: Context,
  render: ModelPickerRender,
): Promise<void> {
  try {
    await ctx.editMessageText(render.text, render.keyboard);
  } catch (e) {
    const desc = checkIsApiError(e) ? getErrorDescription(e) : '';
    if (!/message is not modified/i.test(desc)) {
      console.warn('[model picker] edit failed:', desc || e);
    }
  }
}

/** @description The inline keyboard of an `/effort` picker plan (a thin Markup wrapper over its rows). */
function buildEffortKeyboard(picker: EffortPicker) {
  return buildButtonKeyboard(picker.rows);
}

/**
 * What `/model`, `/effort`, `/connect` and `/disconnect` need from the bot: the shared core, the per-thread picker
 * and pending-input state the bot also clears on teardown or reads in its text handler, and the OAuth sign-in
 * driver.
 */
export interface ModelProvidersPorts
  extends Pick<
    BotCore,
    'bot' | 'command' | 'getState' | 'replyToThread' | 'editThreadMessage' | 'deleteThreadMessage' | 'authoriseContext' | 'updatePinnedStatus' | 'wakeSleepingSession' | 'checkIsGeneral' | 'withThreadLocale' | 'getClaudeModelsView'
  > {
  /** The typed step all settings screens share: «Type a name» of a Claude screen. */
  typedSteps: TypedSteps;
  awaitingModelSelection: Set<string>;
  awaitingSessionSelection: Set<string>;
  awaitingFolderName: Set<string>;
  threadModelLists: Map<string, string[]>;
  pendingProviderConnects: Map<string, PendingProviderConnect>;
  connectMethodLists: Map<string, ConnectMethodSnapshot>;
  /** Resolves once the API keys that a change of the OpenCode version brings to `account` (absent = the store login) are in its store. */
  waitForCarriedKeys: (account?: string) => Promise<void>;
  disconnectProviderLists: Map<string, string[]>;
  /** The sign-in of an account that runs Claude Code: which Claude account pays for it (`claudeAgentPicker.ts`). */
  showClaudeAccountPicker: (key: SessionKey, profile: OpenCodeProfile | undefined) => Promise<void>;
  startOpenCodeOAuthLogin: (key: SessionKey, providerId: string, methodLabel: string, profile?: OpenCodeProfile, methodId?: string) => Promise<void>;
  /**
   * End whatever sign-in waits in the topic, right before the API-key step takes its place; the returned step tells the topic, once the key
   * is awaited (`agentLogin/agentLogin.ts` `endPendingSignIns`). `starting` is the named login the key is for.
   */
  endPendingSignIns: (key: SessionKey, starting?: OpenCodeProfile) => () => Promise<void>;
  /** What the sign-in messages call an OpenCode account (`profile` absent = OpenCode's own store); the same reader the sign-in driver uses. */
  getOpenCodeAccountTitle: (providerId: string, profile: OpenCodeProfile | undefined) => Promise<OpenCodeAccountTitle>;
  /** Whether the named login is one a ➕ Add just created that has never signed in: a line that ends its first sign-in says it is not kept. */
  checkIsNewOpenCodeLogin?: (profileId: string) => boolean;
  /** Whether the `/limits_autoswitch` list names OpenCode logins but not this one (`accountId` absent = the store login). */
  checkIsOpenCodeAccountMissingFromLimitsList: (providerId: string, accountId: string | undefined) => boolean;
  /** Where `settings.json` (the instance default effort `/effort` sets in General) lives. */
  getInstanceSettingsPath: () => string;
  /** The topic's project folder, whose model list a backend may answer by; `undefined` = none bound. */
  getTopicWorkDir: (key: SessionKey) => string | undefined;
  /** Record what an OpenCode topic with nothing recorded runs on, ahead of a pick that changes the model alone. */
  adoptInheritedOpenCode: (key: SessionKey) => Promise<void>;
  /** The named login the topic runs OpenCode on, General's while nothing is recorded for it; `undefined` on OpenCode's own store login. */
  getTopicOpenCodeLoginId: (key: SessionKey) => string | undefined;
  /** Move the topic's OpenCode conversation onto `modelId` of a named login (`undefined`: OpenCode's own store login), as a pick in `/accounts` does; `asked`: the topic was told, `text` is empty. */
  moveOpenCodeAccount: (key: SessionKey, loginId: string | undefined, modelId: string) => Promise<{ status: 'moved' | 'deferred' | 'asked' | 'refused'; text: string }>;
  /**
   * Run `step` as the conversation's own, in its queue: no start, stop or move of the topic goes on beside it, but for a move to another
   * Claude account, which the adapter makes. Never call it from inside such a step: the queue would wait for itself.
   */
  runInTransition: <TResult>(key: SessionKey, step: () => Promise<TResult>) => Promise<TResult>;
  /** Make a person's pick with General's pending OpenCode move held back (`openCodeForAllTopics.ts` `runPersonPick`). */
  runPersonPick: <TResult>(key: SessionKey, pick: () => Promise<TResult>) => Promise<TResult>;
  /** Make a person's pick of a model, known from its start to a move of the topic under way: the model that move brings gives way to it. */
  runModelPick: <TResult extends { isOk: boolean }>(key: SessionKey, pick: () => Promise<TResult>) => Promise<TResult>;
  /** General's Claude model is about to change: the moves under way in the topics without one of their own keep it. */
  noteClaudeModelForAll: () => void;
  /** An OpenCode account was signed in by an API key (`account` absent = OpenCode's own store): the one call every sign-in ends in. */
  onOpenCodeAccountSignedIn: (signedIn: { provider: string; account?: string }) => Promise<void>;
  /** A model was picked for an OpenCode topic (`provider/model`): a wait for a sign-in to another provider is over. */
  noteOpenCodeModelPicked: (key: SessionKey, modelLabel: string) => void;
  /** Keep the OpenCode account and model a person just put the topic on as its own. */
  keepOpenCodeChoice: (key: SessionKey) => Promise<void>;
  /** Whether any OpenCode account is connected: General's `/model` names what OpenCode runs only then. */
  checkHasOpenCodeAccount: () => Promise<boolean>;
  /** «As in General» in an OpenCode topic: it takes General's account and model again. */
  followGeneralOpenCode: (key: SessionKey) => Promise<void>;
  /** OpenCode's own login of a provider was removed: no choice of it is left, General's or a topic's. */
  forgetOpenCodeStoreLogin: (providerId: string) => Promise<void>;
}

/** What the Claude screens of a topic or General open with, and what is picked there (`null`: the topic follows General, in General Claude decides). */
type ClaudeModelChoice = Pick<ClaudeModelScreenInput, 'header' | 'pickedModel' | 'lastButton'>;

/** What a `/model` message was drawn from: a pick on it is a model of that account, whatever the topic runs on by then. */
interface ModelPickerSource {
  adapterName: string;
  /** The named OpenCode login whose models it lists; `undefined`: OpenCode's own, or a Claude topic. */
  loginId: string | undefined;
  catalog: ModelCatalog;
}

/**
 * How a model pick ended. `isDeferred`: it is made once the agent's turn is over; its `message` is empty when the topic was told
 * already. `isBrokenOff`: it was not made, an error of its own ended it (Claude did not start again for it), and `message` says so.
 */
export interface ModelPickResult {
  isOk: boolean;
  isDeferred: boolean;
  isBrokenOff?: boolean;
  message: string;
  setModelError: string | null;
  displayLabel: string;
}

/** How an effort pick ended: what the adapter did with it, or the notice of one an error of its own ended (Claude did not start again for it). */
type EffortPickOutcome = EffortSetOutcome | { status: 'brokenOff'; notice: string };

/**
 * @description Build the model, effort and provider-credential flows over their ports. It returns what the bot's
 * text handler reaches into (a pasted provider key, a numbered model pick) and the `register…()` calls, which the
 * bot makes at the positions its neighbouring commands and buttons are registered.
 */
export function createModelProviders(ports: ModelProvidersPorts) {
  const { getTopicWorkDir, awaitingModelSelection, awaitingSessionSelection, awaitingFolderName, threadModelLists, pendingProviderConnects, connectMethodLists, waitForCarriedKeys, disconnectProviderLists, showClaudeAccountPicker, startOpenCodeOAuthLogin, endPendingSignIns, getOpenCodeAccountTitle, checkIsNewOpenCodeLogin, checkIsOpenCodeAccountMissingFromLimitsList, getInstanceSettingsPath, adoptInheritedOpenCode, getTopicOpenCodeLoginId, moveOpenCodeAccount, runInTransition, runPersonPick, runModelPick, noteClaudeModelForAll, onOpenCodeAccountSignedIn, noteOpenCodeModelPicked, keepOpenCodeChoice, followGeneralOpenCode, forgetOpenCodeStoreLogin, checkHasOpenCodeAccount, bot, command, getState, replyToThread, editThreadMessage, deleteThreadMessage, authoriseContext, updatePinnedStatus, wakeSleepingSession, checkIsGeneral, withThreadLocale, getClaudeModelsView, typedSteps } = ports;

  const answerWithWholeText = createWholeTextAnswerer(replyToThread);
  /** What each `/model` message was drawn from, and the login of each topic's numbered list. In memory: older ones read the topic as it is now. */
  const drawnPickers = new Map<string, ModelPickerSource>();
  const numberedListLogins = new Map<string, string | undefined>();
  /** The message whose numbers a bare digit picks from. */
  const numberedListMessages = new Map<string, number>();

  /**
   * @description What the topic is told of a change that an internal error ended: `buildHeadline` names what was not changed and why, and
   * a line more says how the agent runs again when the change left it stopped (a Claude process is started again for a model or an effort).
   */
  async function reportBrokenOffChange(key: SessionKey, error: unknown, buildHeadline: (reason: string) => string): Promise<string> {
    const headline = buildHeadline(getChangeFailureReason(error));
    console.error(`[modelProviders] ${keyToString(key)}: ${headline} (${getErrorText(error)})`);
    await updatePinnedStatus(key).catch(() => {});
    return getThreadAdapter(key).checkIsActive(key) ? headline : `${headline}\n${t('agent.stoppedByChangeNote')}`;
  }

  /** A tap whose change broke off: the toast is gone in seconds, and the topic keeps why its agent stands still. */
  async function answerBrokenOffTap(ctx: Context, key: SessionKey, notice: string): Promise<void> {
    await answerCallbackWithFittedText(ctx, notice);
    await replyToThread(key, notice);
  }

  /** The answer to a tap on a model that was not taken. */
  async function answerRefusedPick(ctx: Context, key: SessionKey, pick: ModelPickResult): Promise<void> {
    if (pick.isBrokenOff) await answerBrokenOffTap(ctx, key, pick.message);
    else await answerWithWholeText(ctx, key, t('cb.model_error', { error: pick.setModelError ?? pick.message }));
  }

  /**
   * @description Wake a sleeping conversation first (L-D4), then set `level` on the agent the topic runs once it is up. The agent is read
   * inside the conversation's queue: a move queued ahead has the topic on the other one now (review 24 nit 2), and one that comes while
   * the level is still looked up waits, so the conversation comes up with it on the OpenCode account the move goes to. An adapter with no
   * effort contract there refuses it.
   */
  function setEffortOnWokenAgent(key: SessionKey, level: string): Promise<EffortPickOutcome> {
    return runPersonPick(key, async () => {
      const wakeNotice = await wakeSleepingSession(key);
      if (wakeNotice) await replyToThread(key, wakeNotice);
      try {
        return await runInTransition(key, async (): Promise<EffortPickOutcome> => {
          const adapter = getThreadAdapter(key);
          if (!adapter.setEffort) return { status: 'refused', reason: t('effort.unsupported_backend', { label: adapter.label }) };
          return adapter.setEffort(key, level);
        });
      } catch (e) {
        const notice = await reportBrokenOffEffort(key, level, e);
        return { status: 'brokenOff', notice };
      }
    });
  }

  function reportBrokenOffEffort(key: SessionKey, level: string, error: unknown): Promise<string> {
    return reportBrokenOffChange(key, error, (reason) => t('effort.changeFailedNotice', { level, error: reason }));
  }

  /**
   * @description Single choke point for the four `/model`-set paths (the
   * `/model <num>` and `/model <name>` commands, the text-handler numeric pick,
   * and the `model_<id>` button callback). Drives the thread's adapter and turns
   * the outcome into a ready reply via the pure {@link getModelSetReplyDecision}.
   *
   * No session gate here: each adapter decides what "no session" means
   * (OpenCode persists the pick for the next start and succeeds; Claude refuses
   * with a notice). On success the pinned banner is refreshed best-effort.
   *
   * `shown`: the OpenCode login whose models the person was looking at; the one the topic runs on when absent. A topic that General's
   * change took to another login meanwhile goes back to the shown one: the pick is a model of that account.
   */
  async function applyModelSelection(
    key: SessionKey,
    modelId: string,
    shown?: { loginId: string | undefined },
  ): Promise<ModelPickResult> {
    const shownLogin = shown ?? (getThreadAdapter(key).name === openCodeAdapterName ? { loginId: getTopicOpenCodeLoginId(key) } : null);
    // A sleeping conversation is woken first (L-D4), so the pick applies to its live session
    // instead of the "start the agent first" refusal of an idle backend.
    const wakeNotice = await wakeSleepingSession(key);
    if (wakeNotice) await replyToThread(key, wakeNotice);
    // Read after the wake, which waited in the conversation's queue: a move across backends queued ahead has the topic on the other
    // adapter now, and the pick goes to the agent the topic runs (review 24 nit 2).
    const adapter = getThreadAdapter(key);
    // A topic that has been taking General's account keeps it under a model of its own.
    if (adapter.name === openCodeAdapterName) await adoptInheritedOpenCode(key);
    if (adapter.name === openCodeAdapterName && shownLogin !== null && getTopicOpenCodeLoginId(key) !== shownLogin.loginId) {
      const move = await moveOpenCodeAccount(key, shownLogin.loginId, modelId);
      const isOk = move.status !== 'refused';
      if (move.status === 'moved') await getState().addRecentModel(modelId);
      return { isOk, isDeferred: move.status === 'deferred' || move.status === 'asked', message: move.text, setModelError: isOk ? null : move.text, displayLabel: modelId };
    }
    const setModelError = adapter.setModel ? await adapter.setModel(key, modelId) : null;
    // With no live process a Claude adapter names the model of the one before: the pick is what the next start runs.
    const isNotRunning = checkIsClaudeBackend(adapter.name) && !adapter.checkIsActive(key);
    const setModelId = (isNotRunning ? null : adapter.getCurrentModel?.(key)) || modelId;
    const displayLabel = checkIsClaudeBackend(adapter.name) ? formatClaudeModelName(setModelId) : setModelId;
    // Read AFTER the switch: a model that does not offer the level in force
    // clears it (`effort.cleared_on_model_switch`), so a pre-switch read would
    // report a level the new model no longer runs. Same resolution rule as
    // `/status` — no `getEffortState` means the backend has no effort concept at all.
    const effort = getThreadEffortView(adapter, key)?.level ?? null;
    const decision = getModelSetReplyDecision(
      {
        hasSetModel: Boolean(adapter.setModel),
        setModelError,
        isActive: adapter.checkIsActive(key),
        adapterLabel: adapter.label,
        displayLabel,
        effort,
      },
      t,
    );
    if (decision.isOk) {
      await updatePinnedStatus(key).catch(() => {});
      // The "Recently used" list is an OpenCode concept (providers to hop
      // between); a Claude alias has none. `displayLabel` is the adapter's
      // resolved `provider/model`, not whatever shorthand the user typed.
      if (adapter.name === openCodeAdapterName && displayLabel.includes('/')) {
        noteOpenCodeModelPicked(key, displayLabel);
        await getState().addRecentModel(displayLabel);
      }
    }
    return { ...decision, isDeferred: false, setModelError, displayLabel };
  }

  /** {@link applyModelSelection} for `/model`: a change that an error of its own ends is an answer too, like one the adapter refuses. */
  async function applyModelOrReport(key: SessionKey, modelId: string, shown?: { loginId: string | undefined }): Promise<ModelPickResult> {
    try {
      return await applyModelSelection(key, modelId, shown);
    } catch (e) {
      const shownModel = checkIsClaudeBackend(getThreadAdapter(key).name) ? formatClaudeModelName(modelId) : modelId;
      const message = await reportBrokenOffChange(key, e, (reason) => t('model.changeFailedNotice', { model: shownModel, error: reason }));
      return { ...buildRefusedPick(message, modelId), isBrokenOff: true };
    }
  }

  // ── the Claude model: a topic's own choice, or General's for all topics ──

  function buildRefusedPick(message: string, modelId: string): ModelPickResult {
    return { isOk: false, isDeferred: false, message, setModelError: message, displayLabel: modelId };
  }

  /** The answer to a Claude pick, with a line more for a name the bot does not know: a gateway's own, a newer alias, or a typo. */
  function appendUnknownClaudeModelLine(answer: string, modelId: string): string {
    return checkIsClaudeModelName(modelId) ? answer : `${answer}\n${t('model.unknownClaude')}`;
  }

  /**
   * @description A model a person picked through `/model`: in a topic on Claude it is the topic's own from then on, so it is kept over
   * `/new` and, with no agent running, for the next start; in General it is the model of every topic without one. Any name is taken but
   * one with a space in it, which is a sentence, not a name — but for a model as a person says it («Opus 5.5»). On OpenCode the topic's
   * own choice is the account with the model.
   */
  function applyPersonModelPick(key: SessionKey, modelId: string, shown?: { loginId: string | undefined }): Promise<ModelPickResult> {
    return runPersonPick(key, () => runModelPick(key, () => makePersonModelPick(key, modelId, shown)));
  }

  async function makePersonModelPick(key: SessionKey, asked: string, shown: { loginId: string | undefined } | undefined): Promise<ModelPickResult> {
    const isGeneral = checkIsGeneral(key);
    const isForClaude = checkHasClaudeScreen(key);
    const modelId = isForClaude ? readTypedClaudeModelName(asked) : asked;
    if (/\s/.test(modelId) && isForClaude) return buildRefusedPick(t('model.nameWithSpaces'), modelId);
    if (isGeneral) {
      // `provider/model` is how OpenCode names a model, and how a gateway may.
      if (modelId.includes('/') && !checkIsBedrockModelArn(modelId) && await checkHasOpenCodeAccount()) {
        return buildRefusedPick(t('model.general.openCodeInLimits'), modelId);
      }
      const message = appendUnknownClaudeModelLine(await setClaudeModelForAll(key, modelId), modelId);
      return { isOk: true, isDeferred: false, message, setModelError: null, displayLabel: formatClaudeModelName(modelId) };
    }
    const result = await applyModelOrReport(key, modelId, shown);
    if (result.isOk && checkIsClaudeBackend(getThreadAdapter(key).name)) {
      await getState().setClaudeModelChoice(key, modelId);
      await updatePinnedStatus(key).catch(() => {});
      return { ...result, message: appendUnknownClaudeModelLine(result.message, modelId) };
    }
    // One that waits for the turn's end is kept once it is made.
    if (result.isOk && !result.isDeferred && getThreadAdapter(key).name === openCodeAdapterName) await keepOpenCodeChoice(key);
    return result;
  }

  /** General's model for all topics (`null`: Claude decides), and the answer to the pick. */
  async function setClaudeModelForAll(key: SessionKey, model: string | null): Promise<string> {
    noteClaudeModelForAll();
    await getState().setClaudeModelForAllTopics(key, model);
    if (model === null) return t('model.general.claudeDecidesSet');
    const answer = t('model.general.setConfirmation', { model: formatClaudeModelName(model) });
    const agentLine = await applyModelToGeneralAgent(key, model);
    return agentLine === null ? answer : `${answer}\n${agentLine}`;
  }

  /**
   * General's own idle agent takes a new model at once, the person being there to see it; a working one is not cut short. The line the
   * answer says of that agent; `null` when there is nothing to say.
   */
  async function applyModelToGeneralAgent(key: SessionKey, model: string): Promise<string | null> {
    const adapter = getThreadAdapter(key);
    // The tmux backend takes it at its next start, as every topic there does.
    if (!checkIsClaudeBackend(adapter.name) || adapter.name === claudeTmuxAdapterName || !adapter.setModel || !adapter.checkIsActive(key)) return null;
    if (adapter.checkIsWorking?.(key) ?? adapter.checkIsBusy?.(key) ?? false) return null;
    try {
      const error = await adapter.setModel(key, model);
      if (error !== null) {
        console.warn(`[model] ${keyToString(key)}: General's agent did not take ${model}:`, error);
        return null;
      }
    } catch (e) {
      console.error(`[model] ${keyToString(key)}: General's agent did not start again on ${model}: ${getErrorText(e)}`);
      await updatePinnedStatus(key).catch(() => {});
      return t('model.general.notRestartedNotice', { error: getChangeFailureReason(e) });
    }
    await updatePinnedStatus(key).catch(() => {});
    // Whether a model runs under a name the bot does not know shows only with the agent's next answer.
    return checkIsClaudeModelName(model) ? t('model.general.runsNow') : null;
  }

  // ── the Claude screens: the short names, the exact versions, a typed name ──

  /** Whether the place has the Claude screens: a topic on Claude, and General, whose model is every topic's. */
  function checkHasClaudeScreen(key: SessionKey): boolean {
    return checkIsGeneral(key) || checkIsClaudeBackend(getThreadAdapter(key).name);
  }

  const getClaudeView = (key: SessionKey): ClaudeAccountModelsView => getClaudeModelsView(getState().resolveClaudeProfileName(key));

  async function readClaudeChoice(key: SessionKey): Promise<ClaudeModelChoice> {
    return checkIsGeneral(key) ? readGeneralClaudeChoice(key) : readTopicClaudeChoice(key);
  }

  async function readGeneralClaudeChoice(key: SessionKey): Promise<ClaudeModelChoice> {
    const model = getState().getTopicDefaults().claudeModel ?? null;
    const openCode = getState().getTopicDefaults().openCode;
    const hasOpenCodeAccount = await checkHasOpenCodeAccount();
    const openCodeLine = !hasOpenCodeAccount
      ? []
      : [openCode === undefined
        ? t('model.general.openCodeNotSetLine')
        : t('model.general.openCodeLine', { name: formatOpenCodeChoiceName(resolveDataDir(), getState().getOpenCodeDefaultLabels(), openCode) })];
    // The topics of an account that was refused it run another one.
    const refusedLines = model === null ? [] : [defaultClaudeProfileName, ...getState().getClaudeProfileNames()].flatMap((account) => {
      const { modelForAll } = getClaudeModelsView(account);
      return modelForAll === model ? [] : [buildRefusedOnAccountLine(account, modelForAll)];
    });
    const header = [
      t('model.general.title'),
      model === null ? t('model.general.claudeDecidesLine') : t('model.general.claudeLine', { model: getShownClaudeModelName(model, getClaudeView(key).versions) }),
      ...refusedLines,
      ...openCodeLine,
      t('model.general.keepNote'),
    ].join('\n');
    const label = t('model.general.claudeDecidesButton');
    return { header, pickedModel: model, lastButton: { label: model === null ? `${label} ✓` : label, data: `${claudeModelForAllPrefix}${claudeModelDecidesChoice}` } };
  }

  /**
   * @description A topic's: its model, where that comes from, and «As in General». While the agent still runs another one, the screen names
   * the model of the next start, and says which one runs until then.
   */
  function readTopicClaudeChoice(key: SessionKey): ClaudeModelChoice {
    const adapter = getThreadAdapter(key);
    const { versions, modelForAll } = getClaudeView(key);
    const running = adapter.checkIsActive(key) ? adapter.getCurrentModel?.(key) ?? null : null;
    const kept = getState().getClaudeModel(key);
    const choice = getState().getTopicChoices(key).claudeModel;
    const passedOver = getState().getPassedOverClaudeModel(key);
    const isNextDifferent = running !== null && kept !== null && adapter.getLaunchedModel?.(key) !== kept && !checkIsRunningClaudeModel(running, kept, versions);
    const name = getShownClaudeModelName(isNextDifferent ? kept : running ?? kept, versions);
    const isFollowingGeneral = choice === undefined && kept === modelForAll;
    // A model a limit move brought is neither: it is named alone.
    let source = isFollowingGeneral ? t('topicSetting.sourceGeneral') : choice === kept ? t('topicSetting.sourceTopic') : null;
    // The pick stays, and its account does not run it now.
    if (passedOver !== null) source = t(choice === undefined ? 'model.insteadOfGeneral' : 'model.insteadOfOwn', { model: formatClaudeModelName(passedOver) });
    const value = source === null ? name : t('topicSetting.valueWithSource', { value: name, source });
    const sameButton = buildSameAsGeneralButton({
      value: modelForAll === null ? t('model.general.claudeDecidesButton') : formatClaudeModelName(modelForAll),
      isCurrent: isFollowingGeneral,
    });
    const title = t('model.claudeTitle', {
      model: isNextDifferent ? t('topicSetting.valueNextStart', { value, current: formatClaudeModelName(running) }) : value,
    });
    return {
      header: appendGeneralValueLine(title, sameButton),
      pickedModel: isFollowingGeneral ? null : kept,
      lastButton: { label: sameButton.label, data: claudeModelSameCallback },
    };
  }

  /** The first Claude screen of a topic or General. Numbers pick in a topic only, on a screen that names them. */
  async function buildClaudeMainRender(key: SessionKey, { isWithNumberedList }: ModelPageRenderOptions): Promise<ModelPickerRender> {
    const isGeneral = checkIsGeneral(key);
    const isWithNumbers = isWithNumberedList && !isGeneral;
    const choice = await readClaudeChoice(key);
    const { text, rows } = buildClaudeModelScreen({
      ...choice,
      view: getClaudeView(key),
      isWithNumbers,
      buildFamilyCallback: (alias) => (isGeneral ? `${claudeModelForAllPrefix}${alias}` : buildModelPickCallback(0, claudeModelAliases.indexOf(alias))),
    });
    return { text, keyboard: buildButtonKeyboard(rows), pageModels: isWithNumbers ? [...claudeModelAliases] : [], isNumberedPickArmed: isWithNumbers };
  }

  async function buildClaudeVersionsRender(key: SessionKey): Promise<ModelPickerRender> {
    const { header, pickedModel } = await readClaudeChoice(key);
    const { text, rows } = buildClaudeVersionsScreen({ header, pickedModel, view: getClaudeView(key) });
    return { text, keyboard: buildButtonKeyboard(rows), pageModels: [], isNumberedPickArmed: false };
  }

  /** Draw a screen into the `/model` message `messageId`, whose buttons are this one's from then on; it turns off its own numbers, not a newer list's. */
  async function drawModelScreen(key: SessionKey, messageId: number, render: ModelPickerRender, source: ModelPickerSource | null): Promise<void> {
    if (render.isNumberedPickArmed || (numberedListMessages.get(keyToString(key)) ?? messageId) === messageId) applyModelPagePickArming(key, render, source?.loginId);
    if (source !== null) rememberDrawnPicker(key, messageId, source);
    await editThreadMessage(key, messageId, render.text, render.keyboard);
  }

  /** The first screen of the place again, whatever its agent is by now: numbers have been dropped by the tap that led away from it. */
  async function redrawMainScreen(key: SessionKey, messageId: number): Promise<void> {
    await withThreadLocale(key, async () => {
      const options = { isWithNumberedList: false };
      if (checkIsGeneral(key)) {
        const generalRender = await buildClaudeMainRender(key, options);
        await drawModelScreen(key, messageId, generalRender, null);
        return;
      }
      const source = await readPickerSource(key, (notice) => replyToThread(key, notice));
      const render = source === null ? null : await buildFirstRender(key, getThreadAdapter(key), source.catalog, options);
      if (render !== null) await drawModelScreen(key, messageId, render, source);
    });
  }

  /** «Type a name»: the screen asks for it and reads the next text of the person who tapped (`typedStep.ts`). */
  async function openTypedModelStep(key: SessionKey, userId: number, messageId: number): Promise<void> {
    clearModelPagePick(key);
    await typedSteps.open(key, {
      userId,
      messageId,
      buildPrompt: () => t('model.inputPrompt'),
      cancelCallback: claudeModelMainCallback,
      read: (text, options) => {
        // A move to the other backend took the topic from the screen: a name of a Claude model means nothing there.
        const reading = checkHasClaudeScreen(key) ? readTypedModel(text, options) : { kind: 'release' as const };
        if (reading.kind === 'hint') return { kind: 'hint', text: t('model.inputUnclear') };
        if (reading.kind === 'release') return reading;
        return { kind: 'take', apply: () => withThreadLocale(key, async () => (await applyPersonModelPick(key, reading.model)).message) };
      },
      redraw: (promptMessageId) => redrawMainScreen(key, promptMessageId),
    });
  }

  /** A model page as the topic's agent wants it. */
  async function buildThreadModelPage(
    key: SessionKey,
    adapter: AgentAdapter,
    catalog: ModelCatalog,
    providerIndex: number,
    page: number,
    options: ModelPageRenderOptions,
  ): Promise<ModelPickerRender | null> {
    return checkIsClaudeBackend(adapter.name)
      ? buildClaudeMainRender(key, options)
      : buildModelPageRender(catalog, providerIndex, page, getCurrentModelLabel(adapter, key), { ...options, ...buildOpenCodeChoiceView(key, adapter) });
  }

  /** What `/model` opens with: the providers, or the page of the one there is. */
  async function buildFirstRender(key: SessionKey, adapter: AgentAdapter, catalog: ModelCatalog, options: ModelPageRenderOptions): Promise<ModelPickerRender | null> {
    return checkHasProviderLevel(catalog.visibleProviders.length, catalog.hiddenProviders.length)
      ? buildModelProviderRender(catalog, getCurrentModelLabel(adapter, key), getRecentModelsForPicker(adapter, catalog), buildOpenCodeChoiceView(key, adapter))
      // Single offered provider → the provider level is a one-button detour;
      // `providers` then holds exactly that one entry, hence index 0.
      : buildThreadModelPage(key, adapter, catalog, 0, 0, options);
  }

  /**
   * @description What an OpenCode topic's `/model` adds: where its account and model come from, and «As in General». General has no
   * choice of its own, so its screens add nothing.
   */
  function buildOpenCodeChoiceView(key: SessionKey, adapter: AgentAdapter): Pick<ModelPageRenderOptions, 'currentText' | 'extraRows'> {
    if (adapter.name !== openCodeAdapterName || checkIsGeneral(key)) return {};
    const current = getCurrentModelLabel(adapter, key);
    const general = getState().getTopicDefaults().openCode;
    const isFromGeneral = general !== undefined && general.account === getTopicOpenCodeLoginId(key) && general.model === current;
    const source = getState().getTopicChoices(key).openCode !== undefined ? 'topicSetting.sourceTopic' : isFromGeneral ? 'topicSetting.sourceGeneral' : null;
    const generalName = general === undefined ? t('model.current_default') : formatOpenCodeChoiceName(resolveDataDir(), getState().getOpenCodeDefaultLabels(), general);
    const sameButton = buildSameAsGeneralButton({ value: generalName });
    return {
      currentText: appendGeneralValueLine(source === null ? current : t('topicSetting.valueWithSource', { value: current, source: t(source) }), sameButton),
      extraRows: [[Markup.button.callback(sameButton.label, openCodeModelSameCallback)]],
    };
  }

  /**
   * @description The recently-used entries the picker may offer for `adapter`:
   * the persisted list filtered against the live catalog (a stale entry must
   * not render a button that resolves to nothing), and nothing at all for a
   * backend without providers — the Claude backends never show the row.
   */
  function getRecentModelsForPicker(adapter: AgentAdapter, catalog: ModelCatalog): string[] {
    if (adapter.name !== openCodeAdapterName) return [];
    return getRecentModelsInCatalog(getState().getRecentModels(), catalog);
  }

  function armProviderConnect(key: SessionKey, providerId: string, profile?: OpenCodeProfile): void {
    const keyString = keyToString(key);
    awaitingModelSelection.delete(keyString);
    awaitingSessionSelection.delete(keyString);
    awaitingFolderName.delete(keyString);
    pendingProviderConnects.set(keyString, profile === undefined ? { providerId } : { providerId, profile });
  }

  /** Where the login's server keeps the logins (OpenCode 2), the key goes to it; else into the login's own sign-in file. */
  async function writeNamedLoginApiKey(key: SessionKey, adapter: AgentAdapter, profile: OpenCodeProfile, providerId: string, apiKey: string): Promise<boolean> {
    if (adapter.startProviderSignIn && adapter.connectProvider) {
      await waitForCarriedKeys(profile.id);
      const { kind } = await adapter.connectProvider(key, providerId, apiKey);
      return kind === 'connected';
    }
    try {
      writeOpenCodeProfileApiKey(profile, apiKey);
    } catch (e) {
      console.warn(`[connect] the API key of the OpenCode login ${profile.id} could not be saved:`, e instanceof Error ? e.message : e);
      return false;
    }
    if (adapter.reloadProviderAuth && !(await adapter.reloadProviderAuth())) console.warn(`[connect] the OpenCode login ${profile.id} did not reload its sign-in; its next start reads the key`);
    return true;
  }

  /**
   * @description A key pasted for a named login (its message already deleted): written into that login's own sign-in file
   * and its server told to reload — never OpenCode's store. `providerId` is the login's own provider, or on OpenCode 2 the one the
   * topic's sign-in notice named. A login removed (or re-created for another provider) since the
   * key was asked gets nothing. The key is never logged or echoed.
   */
  async function saveNamedLoginApiKey(key: SessionKey, asked: OpenCodeProfile, providerId: string, apiKey: string): Promise<void> {
    // The name first (it may wait for the shared server); the login is re-read right before the write, with no await between, so a
    // removal that lands meanwhile from another topic is never written into.
    const account = await getOpenCodeAccountTitle(providerId, asked);
    const profile = rereadOpenCodeProfile(asked);
    if (profile === undefined) {
      await replyToThread(key, t('connect.accountGone', { name: asked.label }));
      return;
    }
    const adapter = getOpenCodeProfileAdapter(profile);
    if (!(await writeNamedLoginApiKey(key, adapter, profile, providerId, apiKey))) {
      const isNewLogin = checkIsNewOpenCodeLogin?.(profile.id) === true;
      await replyToThread(key, t(isNewLogin ? 'connect.oauth_failedNewAccount' : 'connect.oauth_failed', { account: formatOpenCodeAccountTitle(account), reason: t('connect.keyNotSaved') }));
      return;
    }
    console.log(`[connect] an API key was stored for the OpenCode login ${profile.id}`);
    const confirmation = t('connect.apiKey_success_account', { name: account.name, provider: account.providerName });
    await replyToThread(key, appendLimitsListNote(confirmation, account.name, checkIsOpenCodeAccountMissingFromLimitsList(profile.provider, profile.id)));
    // After the confirmation: what goes on by itself is said under it.
    await onOpenCodeAccountSignedIn({ provider: providerId, account: profile.id });
  }

  async function handleProviderConnectKey(
    key: SessionKey,
    providerId: string,
    apiKey: string,
    secretMessageId: number | null,
    profile?: OpenCodeProfile,
  ): Promise<void> {
    const trimmedApiKey = apiKey.trim();
    if (!trimmedApiKey) {
      armProviderConnect(key, providerId, profile);
      await replyToThread(key, t('connect.empty_key'));
      return;
    }
    // Reject a value that can't be a real key (spaces / non-Latin-1 / controls)
    // BEFORE storing it — otherwise a stray chat message captured by a stale
    // `/connect` state becomes a broken `Authorization` header that only fails
    // (cryptically) on the next request. An implausible value is NOT a secret, so
    // keep it visible, re-arm, and hint. (live 2026-07-20)
    if (!checkIsPlausibleProviderApiKey(trimmedApiKey)) {
      armProviderConnect(key, providerId, profile);
      await replyToThread(key, t('connect.invalid_key'));
      return;
    }
    // A plausible key IS a single-use secret → delete it from history now.
    if (secretMessageId !== null) {
      await deleteThreadMessage(key, secretMessageId);
    }
    if (profile !== undefined) {
      await saveNamedLoginApiKey(key, profile, providerId, trimmedApiKey);
      return;
    }

    const adapter = getAdapter('opencode');
    if (!adapter.connectProvider) {
      await replyToThread(key, t('connect.unsupported_backend'));
      return;
    }
    await waitForCarriedKeys();
    const result = await adapter.connectProvider(key, providerId, trimmedApiKey);
    const account = await getOpenCodeAccountTitle(providerId, undefined);
    if (result.kind !== 'connected') {
      // Named as the prompt that asked for the key named it (`«Team» (OpenRouter)`), not by the provider id.
      await replyToThread(key, getProviderConnectFailureReply(result, { account: formatOpenCodeAccountTitle(account), providerId }));
      return;
    }
    const confirmation = t('connect.apiKey_success_account', { name: account.name, provider: account.providerName });
    // As for a named login: the hint to add it to the `/limits_autoswitch` list when the list holds OpenCode rungs but none for it.
    await replyToThread(key, appendLimitsListNote(confirmation, account.name, checkIsOpenCodeAccountMissingFromLimitsList(providerId, undefined)));
    await onOpenCodeAccountSignedIn({ provider: providerId });
  }

  /**
   * The adapter that says how an account signs in: its own where its server keeps the logins (OpenCode 2), else the default
   * server's, whose plugins serve every login.
   */
  function getSignInAdapter(profile: OpenCodeProfile | undefined): AgentAdapter {
    const own = profile === undefined ? undefined : getOpenCodeProfileAdapter(profile);
    return own?.startProviderSignIn ? own : getAdapter('opencode');
  }

  /**
   * @description The sign-in method menu of an OpenCode account (`profile` absent = OpenCode's own store; `/connect
   * <provider>` and every account's «sign in»): one button per method of the catalog of {@link getSignInAdapter},
   * the bot's own words and a one-line explanation for the known ones (🌐 browser · 📟 device code ·
   * 🔑 API key). A provider with ONE method skips the menu. The menu is kept per message, so an older menu (another
   * account's) can never sign in the account of a newer one. An account that runs Claude Code has no such menu ({@link ModelProvidersPorts.showClaudeAccountPicker}).
   */
  async function showConnectMethodPicker(key: SessionKey, providerId: string, profile?: OpenCodeProfile): Promise<void> {
    // A line that ends the first sign-in of a login a ➕ Add just created says the login is not kept (the caller removes it).
    const replyEnding = (line: string): Promise<number | null> => replyToThread(key, profile !== undefined && checkIsNewOpenCodeLogin?.(profile.id) === true ? `${line}\n${t('connect.newAccountNotKept')}` : line);
    const adapter = getSignInAdapter(profile);
    if (providerId === claudeAgentProviderId && adapter.connectClaudeAccount) {
      await showClaudeAccountPicker(key, profile);
      return;
    }
    if (!adapter.fetchProviderAuthMethods) {
      await replyEnding(t('connect.unsupported_backend'));
      return;
    }
    let methods: OpenCodeAuthMethod[];
    try {
      methods = await adapter.fetchProviderAuthMethods(providerId);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      await replyEnding(t('connect.methodsFailed', { account: formatOpenCodeAccountTitle(await getOpenCodeAccountTitle(providerId, profile)), reason }));
      return;
    }
    if (methods.length === 0) {
      await replyEnding(t('connect.no_methods', { account: formatOpenCodeAccountTitle(await getOpenCodeAccountTitle(providerId, profile)) }));
      return;
    }
    const snapshot: ConnectMethodSnapshot = profile === undefined ? { providerId, methods } : { providerId, methods, profile };
    if (methods.length === 1) {
      await startConnectMethod(key, snapshot, methods[0]);
      return;
    }
    const account = formatOpenCodeAccountTitle(await getOpenCodeAccountTitle(providerId, profile));
    const hints = methods.map((method) => getConnectMethodHint(providerId, method)).filter((hint) => hint !== null);
    const buttons = methods.map((method, index) => Markup.button.callback(buildConnectMethodButtonLabel(providerId, method), `connm_${index}`));
    const messageId = await replyToThread(
      key,
      [t('connect.pick_method', { account }), ...hints].join('\n'),
      Markup.inlineKeyboard(buttons, { columns: 1 }),
    );
    if (messageId !== null) rememberBoundedSnapshot(connectMethodLists, buildMessageSnapshotKey(key, messageId), { ...snapshot, shownAtMs: Date.now(), topic: keyToString(key), messageId }, connectMethodSnapshotLimit);
  }

  /** A method picked (or the only one): OAuth signs in out-of-band (`agentLogin`); the API key arms the key paste. */
  async function startConnectMethod(key: SessionKey, snapshot: ConnectMethodSnapshot, method: OpenCodeAuthMethod): Promise<void> {
    const { providerId, profile } = snapshot;
    if (checkIsOAuthMethod(method)) {
      await startOpenCodeOAuthLogin(key, providerId, method.label, profile, method.id);
      return;
    }
    const reportEndedSignIns = endPendingSignIns(key, profile);
    armProviderConnect(key, providerId, profile);
    await reportEndedSignIns();
    // Every account is asked by its name — OpenCode's own store login too (`«Team» (OpenRouter)`, the provider id until named).
    const account = formatOpenCodeAccountTitle(await getOpenCodeAccountTitle(providerId, profile));
    await replyToThread(key, `${t('connect.prompt_key_account', { account })}\n${t('login.esc_hint')}`);
  }

  /**
   * @description Apply a `/disconnect` for one provider — also what `/accounts`' 🗑 Remove of a store login runs — and report the outcome
   * in the account's name (`getProviderDisconnectReply`): removed, the honest caveat that the provider is still active because the backend
   * enables it from an environment variable (the `openrouter` / `OPENROUTER_API_KEY` case that `DELETE /auth/:id` cannot touch, and the
   * reason `/model` also has a bot-side hide toggle), or a failure.
   */
  async function applyProviderDisconnect(key: SessionKey, typedProviderId: string): Promise<void> {
    const adapter = getProviderAuthAdapter();
    if (!adapter.disconnectProvider) {
      await replyToThread(key, t('disconnect.unsupported_backend'));
      return;
    }
    // The id OpenCode keys the provider by, checked once: its name is read by it (`/disconnect OpenRouter` names «Team»), and an id that
    // is no provider's reads no catalog and asks OpenCode nothing.
    const providerId = normalizeProviderId(typedProviderId);
    if (!checkIsValidProviderId(providerId)) {
      await replyToThread(key, getProviderDisconnectReply({ kind: 'invalidProvider' }, { account: typedProviderId, providerId: typedProviderId }));
      return;
    }
    // Named before the sign-in goes: the name the operator gave the store login is released with it.
    const account = formatOpenCodeAccountTitle(await getOpenCodeAccountTitle(providerId, undefined));
    const result = await adapter.disconnectProvider(key, providerId);
    if (result.kind === 'removed') await forgetOpenCodeStoreLogin(providerId);
    await replyToThread(key, getProviderDisconnectReply(result, { account, providerId }));
  }

  /**
   * @description Bare `/disconnect` → one button per currently active provider.
   * The provider list comes from OpenCode's live model catalog (a provider
   * serving no models is not connected in any useful sense) and INCLUDES hidden
   * ones — hiding is a picker preference, orthogonal to dropping credentials.
   *
   * The snapshot is stored under the SENT MESSAGE's id, so this keyboard can only
   * ever resolve against the list it actually shows.
   */
  async function showDisconnectProviderPicker(key: SessionKey): Promise<void> {
    const adapter = getProviderAuthAdapter();
    if (!adapter.disconnectProvider) {
      await replyToThread(key, t('disconnect.unsupported_backend'));
      return;
    }
    // Of OpenCode, whatever agent the topic runs.
    const catalog = await getModelCatalog(key, adapter, (notice) => replyToThread(key, notice));
    if (catalog === null) return;
    if (catalog.providers.length === 0) {
      await replyToThread(key, t('disconnect.no_providers'));
      return;
    }
    const buttons = catalog.providers.map((provider, index) =>
      Markup.button.callback(
        t('disconnect.provider_button', { provider }),
        buildDisconnectProviderCallback(index),
      ),
    );
    const messageId = await replyToThread(
      key,
      t('disconnect.pick_provider'),
      Markup.inlineKeyboard(buttons, { columns: 1 }),
    );
    // A failed send has no keyboard to resolve against — recording the snapshot
    // would only leak an entry.
    if (messageId === null) return;
    disconnectProviderLists.set(buildDisconnectPickerKey(keyToString(key), messageId), catalog.providers);
    for (const evictedKey of getEvictedDisconnectPickerKeys(disconnectProviderLists.keys())) {
      disconnectProviderLists.delete(evictedKey);
    }
  }

  /**
   * @description Read the thread backend's model list (that of the topic's folder, where the backend keeps one per folder)
   * and split it for the picker. Re-derived on every render (command AND callback) rather than
   * snapshotted per thread — the same self-healing approach `bind_page` takes,
   * and both adapters cache the underlying lookup.
   *
   * A backend without `getAvailableModels` (or a failing one) yields an empty
   * catalog, which the caller turns into the "set it manually" notice. One that
   * has its own line for why it cannot serve the topic (a wrong OpenCode server)
   * gets that line said through `sayNotice` instead, and the answer is `null`:
   * nothing more to show.
   */
  async function getModelCatalog(
    key: SessionKey,
    adapter: AgentAdapter,
    sayNotice: (notice: string) => Promise<unknown>,
  ): Promise<ModelCatalog | null> {
    let models: string[] = [];
    if (adapter.getAvailableModels) {
      try {
        models = await adapter.getAvailableModels(getTopicWorkDir(key));
      } catch (e) {
        console.error('[Bot] getAvailableModels:', e);
        if (e instanceof AgentBackendNoticeError) {
          await sayNotice(e.notice);
          return null;
        }
      }
    }
    // Claude reports slash-less aliases (`sonnet`, `opus`, …) — they group under
    // the adapter label, otherwise the picker would render an empty list.
    return buildModelCatalog(models, adapter.label, getState().getHiddenModelProviders());
  }

  /** {@link getModelCatalog} with the login it lists; read first, so a move that lands meanwhile never passes for the one shown. */
  async function readPickerSource(key: SessionKey, sayNotice: (notice: string) => Promise<unknown>): Promise<ModelPickerSource | null> {
    const adapter = getThreadAdapter(key);
    const loginId = adapter.name === openCodeAdapterName ? getTopicOpenCodeLoginId(key) : undefined;
    const catalog = await getModelCatalog(key, adapter, sayNotice);
    return catalog === null ? null : { adapterName: adapter.name, loginId, catalog };
  }

  function rememberDrawnPicker(key: SessionKey, messageId: number | null, source: ModelPickerSource): void {
    if (messageId !== null) rememberBoundedSnapshot(drawnPickers, buildMessageSnapshotKey(key, messageId), source, drawnPickersLimit);
  }

  /** What the tapped `/model` message lists; `null`: nothing can be picked from it, and the person was told. */
  async function readTappedPicker(ctx: Context, key: SessionKey): Promise<ModelPickerSource | null> {
    const messageId = getCallbackMessageId(ctx);
    const drawn = messageId === null ? undefined : drawnPickers.get(buildMessageSnapshotKey(key, messageId));
    if (drawn === undefined) return readPickerSource(key, (notice) => answerWithWholeText(ctx, key, notice));
    if (checkIsClaudeBackend(drawn.adapterName) === checkIsClaudeBackend(getThreadAdapter(key).name)) return drawn;
    await ctx.answerCbQuery(t('cb.model_provider_gone'));
    return null;
  }

  /**
   * Whether a model of the tapped page can still be picked. The page may be older than what the login offers now, and OpenCode takes any
   * name; a topic that has left the login since is moved back, and that move checks the model itself.
   */
  async function checkIsStillListed(ctx: Context, key: SessionKey, source: ModelPickerSource, modelId: string): Promise<boolean> {
    if (source.adapterName !== openCodeAdapterName || getTopicOpenCodeLoginId(key) !== source.loginId) return true;
    const current = await readPickerSource(key, (notice) => answerWithWholeText(ctx, key, notice));
    if (current === null) return false;
    if ([...current.catalog.byProvider.values()].some((models) => models.includes(modelId))) return true;
    await ctx.answerCbQuery(t('cb.model_provider_gone'));
    return false;
  }

  /** Draw another level or page into the tapped `/model` message. */
  async function redrawPicker(ctx: Context, key: SessionKey, render: ModelPickerRender, source: ModelPickerSource): Promise<void> {
    const messageId = getCallbackMessageId(ctx);
    applyModelPagePickArming(key, render, source.loginId);
    if (messageId !== null && checkIsNumberedModelPickArmed(key)) numberedListMessages.set(keyToString(key), messageId);
    rememberDrawnPicker(key, messageId, source);
    await editModelPickerMessage(ctx, render);
  }

  /** The answer to a model pick in the topic; one that waits behind a running command was told by the offer to switch now. */
  async function sayPick(key: SessionKey, { message }: ModelPickResult): Promise<void> {
    if (message !== '') await replyToThread(key, message);
  }

  /** The toast of a model pick that was taken; one that waits for the turn's end is told by its message alone. */
  async function answerTakenPick(ctx: Context, pick: ModelPickResult): Promise<void> {
    if (pick.isDeferred) await answerCallbackQuerySafely(ctx);
    else await answerCallbackQuerySafely(ctx, t('cb.model_set', { model: pick.displayLabel.split('/').pop() || pick.displayLabel }));
  }

  /**
   * @description Arm the numbered-reply affordance for the page just rendered.
   * Scoped to the CURRENT PAGE: `threadModelLists` holds that page's ids in
   * button order, so a bare digit picks what the user is looking at.
   */
  function armModelPagePick(key: SessionKey, pageModels: string[], loginId: string | undefined): void {
    const kStr = keyToString(key);
    threadModelLists.set(kStr, pageModels);
    numberedListLogins.set(kStr, loginId);
    awaitingModelSelection.add(kStr);
  }

  /**
   * @description Whether a bare digit in this thread is currently read as a
   * `/model` page pick. Read-only probe, exported so the "a BUTTON pick must
   * disarm the numbered affordance" rule is directly assertable in tests — an
   * armed thread silently swallows a later ordinary "3" prompt.
   */
  function checkIsNumberedModelPickArmed(key: SessionKey): boolean {
    return awaitingModelSelection.has(keyToString(key));
  }

  /** Disarm the numbered-reply affordance — the provider level shows no numbers. */
  function clearModelPagePick(key: SessionKey): void {
    const kStr = keyToString(key);
    threadModelLists.delete(kStr);
    numberedListLogins.delete(kStr);
    numberedListMessages.delete(kStr);
    awaitingModelSelection.delete(kStr);
  }

  /**
   * @description Resolve a numbered pick against the page the thread is currently
   * looking at, and CONSUME the bare-digit affordance. `null` when the number
   * addresses nothing on that page.
   *
   * The single resolver behind BOTH numbered entry points — `/model <n>` and the
   * plain "3" reply — so the range check and the disarm cannot drift apart. The
   * disarm is unconditional because an armed thread silently swallows a later
   * ordinary "3" prompt as a model pick instead of forwarding it to the agent;
   * `/model <n>` used to skip it entirely. The page list itself survives, so a
   * follow-up `/model 4` still resolves against the list still on screen.
   *
   * Exported so that rule is directly assertable without a Telegram surface.
   */
  function getNumberedModelPick(key: SessionKey, num: number): string | null {
    const kStr = keyToString(key);
    const pageModels = threadModelLists.get(kStr);
    awaitingModelSelection.delete(kStr);
    if (!pageModels || num < 1 || num > pageModels.length) return null;
    return pageModels[num - 1];
  }

  /**
   * @description Apply a numbered pick and reply — the shared tail of `/model <n>`
   * and the plain "3" reply. Always replies (even for an adapter that cannot set a
   * model), so both call sites can return unconditionally afterwards.
   */
  async function applyNumberedModelPick(key: SessionKey, num: number): Promise<void> {
    const selected = getNumberedModelPick(key, num);
    if (selected === null) {
      await replyToThread(key, t('model.invalid_number'));
      return;
    }
    const kStr = keyToString(key);
    const shown = numberedListLogins.has(kStr) ? { loginId: numberedListLogins.get(kStr) } : undefined;
    // Read ahead of the pick: a list opened meanwhile is another one.
    const listMessageId = numberedListMessages.get(kStr);
    const pick = await applyPersonModelPick(key, selected, shown);
    if (pick.isOk && listMessageId !== undefined) await redrawNumberedList(key, listMessageId, selected);
    await sayPick(key, pick);
  }

  /**
   * @description The list a number was picked from, drawn again without its numbers and with the ✓ on the model that is current now, as
   * after a tap. The numbers stay known, for a `/model <n>` that follows.
   */
  async function redrawNumberedList(key: SessionKey, messageId: number, modelId: string): Promise<void> {
    const source = drawnPickers.get(buildMessageSnapshotKey(key, messageId));
    const adapter = getThreadAdapter(key);
    if (source === undefined || checkIsClaudeBackend(source.adapterName) !== checkIsClaudeBackend(adapter.name)) return;
    const { catalog } = source;
    const providerIndex = catalog.providers.findIndex((provider) => catalog.byProvider.get(provider)?.includes(modelId));
    const modelIndex = catalog.byProvider.get(catalog.providers[providerIndex])?.indexOf(modelId) ?? 0;
    const render = await buildThreadModelPage(key, adapter, catalog, providerIndex, Math.floor(modelIndex / modelPageSize), { isWithNumberedList: false });
    if (render !== null) await editThreadMessage(key, messageId, render.text, render.keyboard);
  }

  /**
   * @description Arm (or disarm) the bare-digit pick to match what the render
   * actually shows. THE single choke point: a button pick re-renders its page
   * WITHOUT numbers, and leaving `awaitingModelSelection` armed there made a
   * later ordinary "3" prompt get swallowed as a model pick instead of reaching
   * the agent. `loginId`: the named OpenCode login whose models the page lists.
   */
  function applyModelPagePickArming(key: SessionKey, render: ModelPickerRender, loginId?: string): void {
    if (render.isNumberedPickArmed && render.pageModels.length > 0) {
      armModelPagePick(key, render.pageModels, loginId);
      return;
    }
    clearModelPagePick(key);
  }

  /**
   * @description Open the `/model` picker as a NEW message. Starts at the model
   * level when the catalog has a single offered provider (the Claude aliases),
   * otherwise at the provider level.
   */
  async function showModelPicker(key: SessionKey, adapter: AgentAdapter): Promise<void> {
    const current = getCurrentModelLabel(adapter, key);
    const source = await readPickerSource(key, (notice) => replyToThread(key, notice));
    if (source === null) {
      clearModelPagePick(key);
      return;
    }
    const { catalog } = source;
    if (catalog.providers.length === 0) {
      clearModelPagePick(key);
      await replyToThread(key, t('model.none_available', { current }));
      return;
    }

    const render = await buildFirstRender(key, adapter, catalog, { isWithNumberedList: true });
    if (!render) {
      clearModelPagePick(key);
      await replyToThread(key, t('model.none_available', { current }));
      return;
    }

    applyModelPagePickArming(key, render, source.loginId);
    const messageId = await replyToThread(key, render.text, render.keyboard);
    if (messageId !== null && checkIsNumberedModelPickArmed(key)) numberedListMessages.set(keyToString(key), messageId);
    rememberDrawnPicker(key, messageId, source);
  }

  /** Re-render the provider level in place (after a hide/show toggle or «back»): the tap is answered already, so a notice is a message. */
  async function refreshModelProviderLevel(ctx: Context, key: SessionKey): Promise<void> {
    const adapter = getThreadAdapter(key);
    const source = await readPickerSource(key, (notice) => replyToThread(key, notice));
    if (source === null) return;
    const { catalog } = source;
    const render = buildModelProviderRender(
      catalog,
      getCurrentModelLabel(adapter, key),
      getRecentModelsForPicker(adapter, catalog),
      buildOpenCodeChoiceView(key, adapter),
    );
    await redrawPicker(ctx, key, render, source);
  }

  /**
   * @description Re-render the "Recently used" level in place. Falls back to the
   * provider level when the list came out empty (nothing left after the catalog
   * filter), so the message never shows a level with no buttons.
   */
  async function refreshRecentModelsLevel(ctx: Context, key: SessionKey): Promise<void> {
    const adapter = getThreadAdapter(key);
    const source = await readPickerSource(key, (notice) => replyToThread(key, notice));
    if (source === null) return;
    const { catalog } = source;
    const render = buildRecentModelsRender(
      getRecentModelsForPicker(adapter, catalog),
      getCurrentModelLabel(adapter, key),
    );
    if (!render) { await refreshModelProviderLevel(ctx, key); return; }
    await redrawPicker(ctx, key, render, source);
  }

  function registerProviderCommands(): void {
    command('connect', async (ctx, key, parsed) => {
      const { providerId, apiKey } = getConnectCommandArgs(parsed);
      if (!checkIsValidProviderId(providerId)) {
        if (apiKey !== null) await deleteThreadMessage(key, ctx.message.message_id);
        await replyToThread(key, t('connect.invalid_provider', { provider: providerId }));
        return;
      }
      // Inline API-key fast path: `/connect <provider> sk-…` connects with the key
      // directly (and deletes the secret message). No key → show the method picker
      // so the user can choose OAuth (subscription) vs API key.
      if (apiKey !== null) {
        await handleProviderConnectKey(key, providerId, apiKey, ctx.message.message_id);
        return;
      }
      await showConnectMethodPicker(key, providerId);
    });

    command('disconnect', async (_ctx, key, parsed) => {
      // No thread-adapter gate — `/connect` has none either; the unsupported-build
      // guard lives where the provider-auth adapter is resolved.
      const providerId = parsed.argsText;
      if (!providerId) {
        await showDisconnectProviderPicker(key);
        return;
      }
      await applyProviderDisconnect(key, providerId);
    });
  }

  /**
   * @description How a regular topic's effort reads against the levels its backend offers: the level its running
   * session uses (else the one its next start will), the next start's level when that differs, and what General's
   * value really is for it. OpenCode offers the model's variants only: a level it lacks runs as the nearest it has,
   * so every level shown is that one.
   */
  function getTopicEffortAmongLevels(key: SessionKey, adapter: AgentAdapter, levels: readonly string[]) {
    const instanceDefault = getEffortAmongLevels(getInstanceDefaultEffort(), levels);
    const view = getThreadEffortView(adapter, key);
    const inForce = view ? getEffortAmongLevels(view.level, levels) : instanceDefault;
    const nextStartLevel = view?.nextStartLevel ? getEffortAmongLevels(view.nextStartLevel, levels) : null;
    return { instanceDefault, inForce, nextStartLevel: nextStartLevel === inForce ? null : nextStartLevel };
  }

  /** @description The levels `adapter` offers the thread; `[]` when it offers none (or cannot say). */
  async function listTopicEffortLevels(key: SessionKey, adapter: AgentAdapter): Promise<string[]> {
    try {
      return (await adapter.getAvailableEffortLevels?.(key)) ?? [];
    } catch (e) {
      console.error('[Bot] getAvailableEffortLevels:', e);
      return [];
    }
  }

  /**
   * @description The `/effort` picker of a regular topic: the level its session uses, where the next start's level
   * comes from (its own pick or General's value), and a button per level the backend offers. `null` when the backend
   * offers none.
   */
  async function buildTopicEffortPicker(key: SessionKey, adapter: AgentAdapter): Promise<EffortPicker | null> {
    const levels = await listTopicEffortLevels(key, adapter);
    if (levels.length === 0) return null;
    return buildEffortPicker(
      {
        isGeneral: false,
        levels,
        ...getTopicEffortAmongLevels(key, adapter, levels),
        isOwnPick: (adapter.getOwnEffort?.(key) ?? null) !== null,
        canClear: Boolean(adapter.clearEffort),
      },
      t,
    );
  }

  /** @description The `/effort` picker as it stands now, for the screen of `key`; `null` when there is nothing to pick. */
  async function buildEffortPickerFor(key: SessionKey): Promise<EffortPicker | null> {
    if (checkIsGeneral(key)) {
      return buildEffortPicker({ isGeneral: true, levels: claudeEffortLevels, instanceDefault: getInstanceDefaultEffort() }, t);
    }
    return buildTopicEffortPicker(key, getThreadAdapter(key));
  }

  /**
   * @description Re-render the picker a tap came from, text and buttons: the ✓ AND the level named in the text
   * (and its source) follow the new state instead of staying on the previous one. "Message is not modified" (the
   * same tap twice) is swallowed by the shared edit helper.
   */
  async function rerenderEffortPicker(ctx: Context, key: SessionKey): Promise<void> {
    const messageId = getCallbackMessageId(ctx);
    if (messageId === null) return;
    const picker = await buildEffortPickerFor(key);
    if (!picker) return;
    await editThreadMessage(key, messageId, picker.text, buildEffortKeyboard(picker));
  }

  /**
   * @description Write the instance default effort (`settings.json`) on top of what the file already holds.
   * Returns `null` on success, else the errno code of the failed write — logged here with the file's path; the
   * caller words it for the user.
   */
  function saveInstanceDefaultEffort(level: ClaudeEffortLevel): string | null {
    const filePath = getInstanceSettingsPath();
    try {
      saveInstanceSettings(filePath, { ...loadInstanceSettingsForUpdate(filePath), defaultEffort: level });
      return null;
    } catch (e) {
      const code = getCaughtErrnoCode(e);
      console.warn(`[Settings] could not write ${filePath} (${code})`);
      return code;
    }
  }

  /** @description `/effort` in General: the picker of the instance default, or `/effort <level>` to set it. */
  async function handleGeneralEffortCommand(key: SessionKey, args: string): Promise<void> {
    if (!args) {
      const picker = await buildEffortPickerFor(key);
      if (picker) await replyToThread(key, picker.text, buildEffortKeyboard(picker));
      return;
    }
    if (!checkIsClaudeEffortLevel(args)) {
      await replyToThread(key, t('effort.invalid_level', { level: args, valid: claudeEffortLevels.join(', ') }));
      return;
    }
    const writeCode = saveInstanceDefaultEffort(args);
    await replyToThread(
      key,
      writeCode === null
        ? t('effort.general.setConfirmation', { level: args })
        : t('effort.general.writeFailedNotice', { path: getInstanceSettingsPath(), code: writeCode }),
    );
  }

  /** @description A level button in General: save it as the instance default, confirm, and re-render the picker. */
  async function handleGeneralEffortTap(ctx: Context, key: SessionKey, level: string): Promise<void> {
    if (!checkIsClaudeEffortLevel(level)) {
      await ctx.answerCbQuery(t('cb.effort_error', { error: level }));
      return;
    }
    const writeCode = saveInstanceDefaultEffort(level);
    if (writeCode !== null) {
      await answerCallbackQuerySafely(ctx, t('cb.effort_error', { error: writeCode }));
      await replyToThread(key, t('effort.general.writeFailedNotice', { path: getInstanceSettingsPath(), code: writeCode }));
      return;
    }
    await answerCallbackQuerySafely(ctx, t('cb.effort_set', { level }));
    await replyToThread(key, t('effort.general.setConfirmation', { level }));
    await rerenderEffortPicker(ctx, key);
  }

  function registerModelCommands(): void {
    command('model', async (_ctx, key, parsed) => {
      const adapter = getThreadAdapter(key);
      const args = parsed.argsText;

      // numeric selection from the last rendered page
      if (/^\d+$/.test(args)) {
        await applyNumberedModelPick(key, parseInt(args, 10));
        return;
      }

      // direct «/model provider/name» — resolves a HIDDEN provider too: hiding
      // filters the picker only and must never break an explicit pick or a saved
      // model pref.
      if (args) {
        await sayPick(key, await applyPersonModelPick(key, args));
        return;
      }

      // General has no model of its own to pick: its picker is for all topics.
      if (checkIsGeneral(key)) {
        const screen = await buildClaudeMainRender(key, { isWithNumberedList: false });
        await replyToThread(key, screen.text, screen.keyboard);
        return;
      }
      await showModelPicker(key, adapter);
    });

    command('effort', async (_ctx, key, parsed) => {
      const args = parsed.argsText;

      // General sets the instance default, which needs no backend at all.
      if (checkIsGeneral(key)) {
        await handleGeneralEffortCommand(key, args);
        return;
      }

      const adapter = getThreadAdapter(key);

      // Backend must support the effort contract (both methods are optional).
      if (!adapter.setEffort || !adapter.getAvailableEffortLevels) {
        await replyToThread(key, t('effort.unsupported_backend', { label: adapter.label }));
        return;
      }
      // No `checkIsActive` gate — like `/model`, effort works pre-session: the
      // adapter persists the pick (OpenCode/Claude) and a later session replays it.
      // The picker lists the PROSPECTIVE model's levels; the direct-set path
      // surfaces the adapter's own notice (e.g. Claude's `effort.start_agent_first`).

      // Direct set: `/effort <level>`. The adapter validates (Claude against its
      // canonical set, OpenCode against the model's variants) and returns a
      // user-facing notice string on any non-success.
      if (args) {
        const outcome = await setEffortOnWokenAgent(key, args);
        await replyToThread(key, outcome.status === 'applied' ? t('effort.set_success', { level: args }) : outcome.status === 'refused' ? outcome.reason : outcome.notice);
        // A pick the adapter stored but could not apply yet (no agent running) is a pick all the same: the banner
        // follows it. A refusal leaves the banner as it was, and one that broke off has refreshed it.
        if (outcome.status === 'applied' || outcome.status === 'stored') await updatePinnedStatus(key).catch(() => {});
        return;
      }

      // No arg: the level in force, where it comes from, and a button per available level.
      const picker = await buildTopicEffortPicker(key, adapter);
      if (!picker) {
        // Empty means the current model declares no variants (OpenCode) or the
        // backend reports no levels — not an error, just nothing to pick.
        await replyToThread(key, t('effort.not_available'));
        return;
      }
      await replyToThread(key, picker.text, buildEffortKeyboard(picker));
    });
  }

  /** The place whose Claude screen was tapped; `null`: the person may not tap, or the topic runs another agent by now, and they were told. */
  async function readClaudeScreenTap(ctx: Context): Promise<{ key: SessionKey; messageId: number } | null> {
    const key = await authoriseContext(ctx);
    const messageId = getCallbackMessageId(ctx);
    if (key !== null && messageId !== null && checkHasClaudeScreen(key)) return { key, messageId };
    await ctx.answerCbQuery(t(key === null ? 'cb.access_denied' : 'cb.model_provider_gone'));
    return null;
  }

  function registerClaudeScreenCallbacks(): void {
    bot.action(exactModelCallbackRe, async (ctx) => {
      const tap = await readClaudeScreenTap(ctx);
      if (tap === null) return;
      const { key, messageId } = tap;
      const pick = await applyPersonModelPick(key, ctx.match[1]);
      if (!pick.isOk) {
        await answerRefusedPick(ctx, key, pick);
        return;
      }
      await answerTakenPick(ctx, pick);
      await typedSteps.end(key, messageId);
      clearModelPagePick(key);
      await redrawMainScreen(key, messageId);
      await sayPick(key, pick);
    });

    bot.action(claudeVersionsCallback, async (ctx) => {
      const tap = await readClaudeScreenTap(ctx);
      if (tap === null) return;
      await ctx.answerCbQuery();
      await typedSteps.end(tap.key, tap.messageId);
      const versions = await buildClaudeVersionsRender(tap.key);
      await drawModelScreen(tap.key, tap.messageId, versions, null);
    });

    // «Back» of the versions and Cancel of the typed step, after a restart too.
    bot.action(claudeModelMainCallback, async (ctx) => {
      const tap = await readClaudeScreenTap(ctx);
      if (tap === null) return;
      await ctx.answerCbQuery();
      await typedSteps.end(tap.key, tap.messageId);
      await redrawMainScreen(tap.key, tap.messageId);
    });

    bot.action(typeModelNameCallback, async (ctx) => {
      const tap = await readClaudeScreenTap(ctx);
      if (tap === null) return;
      await ctx.answerCbQuery();
      if (ctx.from !== undefined) await openTypedModelStep(tap.key, ctx.from.id, tap.messageId);
    });
  }

  function registerModelCallbacks(): void {
    /**
     * @description `/model` picker callbacks — the two-level provider → models
     * keyboard. All of them are registered BEFORE the generic `model_(.+)$`
     * handler below (which is the legacy "pick this model id" button kept for
     * back-compat) so no prefix can be mis-matched; Telegraf dispatches action
     * regexes first-match-wins, the same ordering rule `bind_page_(\d+)$` relies on.
     */

    // Provider tapped (or a page arrow) → render that provider's model page.
    bot.action(providerPageCallbackRe, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const adapter = getThreadAdapter(key);
      const source = await readPickerSource(key, (notice) => answerWithWholeText(ctx, key, notice));
      if (source === null) return;
      const render = await buildThreadModelPage(key, adapter, source.catalog, Number(ctx.match[1]), Number(ctx.match[2]), { isWithNumberedList: true });
      if (!render) { await ctx.answerCbQuery(t('cb.model_provider_gone')); return; }
      await redrawPicker(ctx, key, render, source);
      await ctx.answerCbQuery();
    });

    // Model tapped → same apply path as `/model <name>` and the numeric reply.
    bot.action(modelPickCallbackRe, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const adapter = getThreadAdapter(key);
      if (!adapter.setModel) {
        await ctx.answerCbQuery(t('cb.not_supported', { label: adapter.label }));
        return;
      }
      const source = await readTappedPicker(ctx, key);
      if (source === null) return;
      const { catalog } = source;
      const providerIndex = Number(ctx.match[1]);
      const modelIndex = Number(ctx.match[2]);
      const provider = catalog.providers[providerIndex];
      const modelId = provider === undefined
        ? undefined
        : catalog.byProvider.get(provider)?.[modelIndex];
      if (modelId === undefined) { await ctx.answerCbQuery(t('cb.model_provider_gone')); return; }
      if (!await checkIsStillListed(ctx, key, source, modelId)) return;

      const pick = await applyPersonModelPick(key, modelId, source);
      if (!pick.isOk) {
        await answerRefusedPick(ctx, key, pick);
        return;
      }
      await answerTakenPick(ctx, pick);
      await typedSteps.end(key, getCallbackMessageId(ctx));

      // The pick is made, so the page's bare-digit affordance must go (an armed
      // thread swallows a later ordinary "3" prompt) — and with it the numbers in
      // the text. Re-render the SAME page so the ✓ moves to the model just picked.
      // In General the pick was for all topics: a page of General's own agent has nothing to show for it.
      const messageId = getCallbackMessageId(ctx);
      if (messageId !== null && !checkIsGeneral(key) && checkIsClaudeBackend(adapter.name)) {
        clearModelPagePick(key);
        await redrawMainScreen(key, messageId);
        await sayPick(key, pick);
        return;
      }
      const refreshed = checkIsGeneral(key)
        ? null
        : await buildThreadModelPage(key, adapter, catalog, providerIndex, Math.floor(modelIndex / modelPageSize), { isWithNumberedList: false });
      if (refreshed) {
        await redrawPicker(ctx, key, refreshed, source);
      } else {
        clearModelPagePick(key);
      }
      await sayPick(key, pick);
    });

    bot.action(claudeModelForAllRe, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const choice = ctx.match[1];
      const isKnown = choice === claudeModelDecidesChoice || claudeModelAliases.includes(choice);
      if (!checkIsGeneral(key) || !isKnown) { await ctx.answerCbQuery(t('cb.model_provider_gone')); return; }
      const model = choice === claudeModelDecidesChoice ? null : choice;
      await answerCallbackQuerySafely(ctx, t('cb.model_set', { model: model === null ? t('model.general.claudeDecidesButton') : formatClaudeModelName(model) }));
      await replyToThread(key, await setClaudeModelForAll(key, model));
      const messageId = getCallbackMessageId(ctx);
      await typedSteps.end(key, messageId);
      if (messageId !== null) await redrawMainScreen(key, messageId);
    });

    // The topic drops its own model; a running agent takes General's now, like any pick made here.
    bot.action(claudeModelSameCallback, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      await answerCallbackQuerySafely(ctx, t('cb.topic_setting_same'));
      const { message } = await runModelPick(key, async () => {
        const model = checkIsClaudeBackend(getThreadAdapter(key).name) ? getClaudeView(key).modelForAll : null;
        if (model === null) {
          await getState().setClaudeModelChoice(key, null);
          return { isOk: true, message: null };
        }
        const isRunning = getThreadAdapter(key).checkIsActive(key);
        let appliedMessage: string | null = null;
        if (isRunning) {
          const applied = await applyModelOrReport(key, model);
          // The topic keeps its own model when the agent did not take General's.
          if (!applied.isOk) return applied;
          appliedMessage = applied.message;
        }
        await getState().setClaudeModelChoice(key, null);
        await updatePinnedStatus(key).catch(() => {});
        return { isOk: true, message: isRunning ? appliedMessage : t('model.saved_for_next_start', { model: formatClaudeModelName(model) }) };
      });
      if (message !== null) await replyToThread(key, message);
      const messageId = getCallbackMessageId(ctx);
      await typedSteps.end(key, messageId);
      clearModelPagePick(key);
      if (messageId !== null && checkHasClaudeScreen(key)) await redrawMainScreen(key, messageId);
    });

    registerClaudeScreenCallbacks();

    bot.action(openCodeModelSameCallback, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      await answerCallbackQuerySafely(ctx, t('cb.topic_setting_same'));
      await followGeneralOpenCode(key);
      const adapter = getThreadAdapter(key);
      if (adapter.name !== openCodeAdapterName) return;
      const source = await readPickerSource(key, (notice) => replyToThread(key, notice));
      if (source === null) return;
      const { catalog } = source;
      const render = await buildFirstRender(key, adapter, catalog, { isWithNumberedList: false });
      if (!render) return;
      await redrawPicker(ctx, key, render, source);
    });

    // 🕘 Recently used → the flat cross-provider list of earlier picks.
    bot.action(recentModelsOpenCallback, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      await ctx.answerCbQuery();
      await refreshRecentModelsLevel(ctx, key);
    });

    // A recent entry tapped → the same apply path as every other pick. Resolved
    // by the identity hash the button carries, against the list AS IT IS NOW:
    // an old keyboard can name a model that moved (still applied — it is the
    // model printed on the button) or one that left the list (refused), never
    // a different one.
    bot.action(recentModelPickCallbackRe, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const adapter = getThreadAdapter(key);
      if (!adapter.setModel) {
        await ctx.answerCbQuery(t('cb.not_supported', { label: adapter.label }));
        return;
      }
      const source = await readTappedPicker(ctx, key);
      if (source === null) return;
      const modelId = getRecentModelPick(
        getRecentModelsForPicker(adapter, source.catalog),
        { index: Number(ctx.match[1]), identity: ctx.match[2] },
      );
      if (modelId === null) { await ctx.answerCbQuery(t('cb.model_recent_gone')); return; }
      if (!await checkIsStillListed(ctx, key, source, modelId)) return;

      const pick = await applyPersonModelPick(key, modelId, source);
      if (!pick.isOk) {
        await answerRefusedPick(ctx, key, pick);
        return;
      }
      await answerTakenPick(ctx, pick);
      // Re-render the SAME level: the pick just moved to the head and takes the ✓.
      await refreshRecentModelsLevel(ctx, key);
      await sayPick(key, pick);
    });

    // 🙈 / 👁 — the bot-side provider filter. GLOBAL for the instance and the only
    // lever that works for a provider OpenCode enables from an environment
    // variable, which `/disconnect` cannot remove.
    bot.action(providerHideCallbackRe, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const catalog = await getModelCatalog(key, getThreadAdapter(key), (notice) => answerWithWholeText(ctx, key, notice));
      if (catalog === null) return;
      const provider = catalog.providers[Number(ctx.match[1])];
      if (provider === undefined) { await ctx.answerCbQuery(t('cb.model_provider_gone')); return; }
      await getState().setModelProviderHidden(provider, true);
      await answerCallbackQuerySafely(ctx, t('cb.model_hidden', { provider }));
      await refreshModelProviderLevel(ctx, key);
    });

    bot.action(providerShowCallbackRe, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const catalog = await getModelCatalog(key, getThreadAdapter(key), (notice) => answerWithWholeText(ctx, key, notice));
      if (catalog === null) return;
      const provider = catalog.providers[Number(ctx.match[1])];
      if (provider === undefined) { await ctx.answerCbQuery(t('cb.model_provider_gone')); return; }
      await getState().setModelProviderHidden(provider, false);
      await answerCallbackQuerySafely(ctx, t('cb.model_shown', { provider }));
      await refreshModelProviderLevel(ctx, key);
    });

    // «⬅️ providers» — back to the provider level.
    bot.action(modelPickerBackCallback, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      await ctx.answerCbQuery();
      await refreshModelProviderLevel(ctx, key);
    });

    // Inert label buttons (the "2/5" page pill, a hidden provider's name).
    bot.action(modelPickerNoopCallback, async (ctx) => {
      await ctx.answerCbQuery();
    });

    // Bare-`/disconnect` picker row → drop that provider's stored credentials.
    // Resolved against the snapshot of the message the button sits on, so an older
    // picker left in the history can never map its index onto a newer list and
    // delete the wrong provider's credentials.
    bot.action(disconnectProviderCallbackRe, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const provider = getDisconnectPickerProviderAt(
        disconnectProviderLists,
        keyToString(key),
        getCallbackMessageId(ctx),
        Number(ctx.match[1]),
      );
      if (provider === null) { await ctx.answerCbQuery(t('cb.disconnect_expired')); return; }
      await ctx.answerCbQuery();
      await applyProviderDisconnect(key, provider);
    });

    bot.action(/^model_(.+)$/, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const modelId = ctx.match[1];
      const adapter = getThreadAdapter(key);
      // No bot-side session gate: the adapter owns the no-session decision
      // (OpenCode persists the pick for next start and succeeds; Claude refuses
      // with a notice surfaced as the error toast below).
      if (!adapter.setModel) {
        await ctx.answerCbQuery(t('cb.not_supported', { label: adapter.label }));
        return;
      }
      const pick = await applyPersonModelPick(key, modelId);
      if (!pick.isOk) {
        await answerRefusedPick(ctx, key, pick);
        return;
      }
      await answerTakenPick(ctx, pick);
      await sayPick(key, pick);
    });

    bot.action(/^connm_(\d+)$/, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const messageId = getCallbackMessageId(ctx);
      const entry = messageId === null ? undefined : connectMethodLists.get(buildMessageSnapshotKey(key, messageId));
      const method = entry?.methods[Number(ctx.match[1])];
      if (!entry || !method) { await ctx.answerCbQuery(t('cb.connect_method_expired')); return; }
      await ctx.answerCbQuery();
      // A tapped menu no longer waits for a pick: the sign-in it started is under way by itself (its flow, its key prompt), and once
      // that ends without a sign-in nothing holds the account any more. The menu itself stays usable, until /esc.
      delete entry.shownAtMs;
      await startConnectMethod(key, entry, method);
    });

    bot.action(effortLevelCallbackRe, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const level = ctx.match[1];

      if (checkIsGeneral(key)) {
        await handleGeneralEffortTap(ctx, key, level);
        return;
      }

      const adapter = getThreadAdapter(key);
      // No `checkIsActive` gate — effort is persisted pre-session (mirrors the
      // `/effort` command and `/model`). The adapter returns its own notice when the
      // pick can't apply live; it is shown whole (see below).
      if (!adapter.setEffort) {
        await ctx.answerCbQuery(t('cb.not_supported', { label: adapter.label }));
        return;
      }
      const outcome = await setEffortOnWokenAgent(key, level);
      if (outcome.status === 'refused') {
        await answerWithWholeText(ctx, key, t('cb.effort_error', { error: outcome.reason }));
        return;
      }
      if (outcome.status === 'brokenOff') {
        await answerBrokenOffTap(ctx, key, outcome.notice);
        return;
      }
      if (outcome.status === 'stored') {
        // Made, but no agent is running to apply it: what follows a pick follows this one too — only the toast carries
        // the notice (whole) instead of "set".
        await answerWithWholeText(ctx, key, outcome.notice);
      } else {
        await answerCallbackQuerySafely(ctx, t('cb.effort_set', { level }));
        await replyToThread(key, t('effort.set_success', { level }));
      }
      await updatePinnedStatus(key).catch(() => {});
      await rerenderEffortPicker(ctx, key);
    });

    // «As in General»: drop the topic's own pick. Registered with the level buttons: `effortsame` has no
    // underscore, so `effortLevelCallbackRe` never takes it.
    bot.action(effortSameCallback, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const adapterAtTap = getThreadAdapter(key);
      if (!adapterAtTap.clearEffort) {
        await ctx.answerCbQuery(t('cb.not_supported', { label: adapterAtTap.label }));
        return;
      }
      try {
        // In the conversation's queue, as a level is set: a start under way has read the topic's own level already.
        await runInTransition(key, async () => getThreadAdapter(key).clearEffort?.(key));
      } catch (e) {
        const adapter = getThreadAdapter(key);
        const levels = await listTopicEffortLevels(key, adapter);
        const notice = await reportBrokenOffEffort(key, getTopicEffortAmongLevels(key, adapter, levels).instanceDefault, e);
        await answerBrokenOffTap(ctx, key, notice);
        return;
      }
      const adapter = getThreadAdapter(key);
      const { inForce: level } = getTopicEffortAmongLevels(key, adapter, await listTopicEffortLevels(key, adapter));
      await answerCallbackQuerySafely(ctx, t('cb.effort_same', { level }));
      await replyToThread(key, t('effort.sameAsGeneralConfirmation', { level }));
      await updatePinnedStatus(key).catch(() => {});
      await rerenderEffortPicker(ctx, key);
    });
  }

  return {
    showConnectMethodPicker,
    applyProviderDisconnect,
    handleProviderConnectKey,
    applyNumberedModelPick,
    applyModelSelection,
    applyModelPagePickArming,
    checkIsNumberedModelPickArmed,
    getNumberedModelPick,
    registerProviderCommands,
    registerModelCommands,
    registerModelCallbacks,
  };
}
