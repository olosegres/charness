/**
 * The per-topic output settings — `/thinking`, `/tool_results`, `/subagent`, `/verbosity`, the view row and
 * `/timestamps` — their pickers and their buttons. A rendering preference is never sent to the agent; the time
 * stamps only put the send time over each prompt.
 *
 * A topic takes each of them from General until a person chooses it there; a pick in General is the value for
 * all topics without a choice of their own, and «All as in General» / «As in General» / `/timestamps same`
 * hand a topic back. See README.md in this folder.
 */
import { Markup, type Context } from 'telegraf';
import { getThreadAdapter } from '../../../adapters/createAdapter';
import type { DisplayVerbosityMode, ResolvedThreadDisplayPrefs, TopicView } from '../../../types';
import { tryRequestGroupKeyFromString } from '../../../requests/requestGroup';
import { keyToString, type SessionKey } from '../../../sessionKey';
import { displayTopicSettings, type TopicDefaults } from '../../../topicChoices';
import { checkIsTelegramKey } from '../sessionKeyCodec';
import { openCodeAdapterName } from '../../../adapters/adapterNames';
import { t } from '../../../i18n';
import { displayVerbosityModeOptions, normalizeDisplayVerbosityMode } from '../../../utils/displayVerbosity';
import { getUniformVerbosityLevel } from '../../../utils/verbosityRender';
import {
  topicViewOptions,
  checkAreRequestsEnabled,
  parseTopicView,
  topicViewArguments,
} from '../../../utils/topicView';
import { appendGeneralValueLine, buildSameAsGeneralButton } from '../../../utils/sameAsGeneralButton';
import type { BotCore } from './botCore';
import { getCallbackMessageId } from './callbackMessage';
import { createWholeTextAnswerer } from './callbackToast';

/** «All as in General» of the `/verbosity` picker: no underscore, so it is no `verb_<mode>` button. */
const verbositySameCallback = 'verbsame';
/** «As in General» of the `/timestamps` status. */
const timestampsSameCallback = 'tssame';
/** View buttons per row: «Stream only», «Stream + answers» / «Answers only». */
const viewButtonsPerRow = 2;
/** The three levels `/verbosity` sets together and names in one «Detail» line. */
const detailSettings = ['thinking', 'toolResults', 'subagent'] as const;

/** The settings with a one-row mode picker; each name is also its i18n group. */
type ModeSetting = (typeof detailSettings)[number];

/** A picker message: its text and its buttons (none for a status with nothing to tap). */
interface Picker {
  text: string;
  keyboard?: ReturnType<typeof Markup.inlineKeyboard>;
}

// ── /thinking — per-topic chain-of-thought verbosity (both backends, S5) ─────

/**
 * @description Build a display-mode picker keyboard shared by ALL FOUR mode
 * commands (`/thinking`, `/tool_results`, `/subagent`, `/verbosity`): one
 * callback button per unified mode, the `marked` mode (if any) carrying a `✓`.
 * The four families differ only in their i18n label namespace and callback
 * prefix, so one builder removes the four near-identical copies (S2 review
 * note). `marked` is nullable for `/verbosity`'s mixed ("custom") state, where
 * no single level matches — then no button is marked.
 *
 * @param i18nGroup the mode-label namespace (`thinking`/`toolResults`/`subagent`/`verbosity`).
 * @param callbackPrefix the action prefix (`think`/`toolres`/`subag`/`verb`).
 * @param marked the mode to mark with `✓`, or null for no mark.
 */
function buildDisplayModeKeyboard(
  i18nGroup: string,
  callbackPrefix: string,
  marked: DisplayVerbosityMode | null,
) {
  return Markup.inlineKeyboard(buildDisplayModeButtons(i18nGroup, callbackPrefix, marked), { columns: displayVerbosityModeOptions.length });
}

/** One button per display-verbosity mode (`<callbackPrefix>_<mode>`), `✓` on `marked` — the row every mode picker shares. */
function buildDisplayModeButtons(i18nGroup: string, callbackPrefix: string, marked: DisplayVerbosityMode | null) {
  return displayVerbosityModeOptions.map((mode) =>
    Markup.button.callback(
      mode === marked ? `${t(`${i18nGroup}.mode.${mode}`)} ✓` : t(`${i18nGroup}.mode.${mode}`),
      `${callbackPrefix}_${mode}`,
    ),
  );
}

// ── /verbosity — per-topic macro over ALL THREE display prefs ───────────────
// Sets thinking + toolResults + subagent to one level at once; the individual
// commands keep point-overriding afterwards (they all write the same store,
// last write per pref wins — no extra mechanism). Like /subagent there is no
// backend or session gate: the prefs are bot-side rendering state, valid on
// both backends and with no session running.

/**
 * @description Render the picker's "current state" fragment: the shared mode
 * label when all three prefs agree, else the i18n'd "custom" line spelling
 * out each pref so the user sees WHAT is mixed.
 */
function formatVerbosityCurrent(prefs: ResolvedThreadDisplayPrefs): string {
  const matched = getUniformVerbosityLevel(prefs);
  if (matched) return t(`verbosity.mode.${matched}`);
  return t('verbosity.custom', {
    thinking: t(`verbosity.mode.${prefs.thinking}`),
    toolResults: t(`verbosity.mode.${prefs.toolResults}`),
    subagent: t(`verbosity.mode.${prefs.subagent}`),
  });
}

/** The localized name of a view (`verbosity.view.*`). */
export function formatTopicView(view: TopicView): string {
  return t(`verbosity.view.${view}`);
}

/**
 * @description Per-family config for the ONE shared display-mode callback
 * handler ({@link handleDisplayModeCallback}). The four mode-button callbacks
 * (`think_`/`toolres_`/`subag_`/`verb_`) differ only in these fields, so the
 * handler is written once (S2 review note — was four near-identical copies).
 */
interface DisplayModeCallbackConfig {
  /** i18n mode-label namespace (`thinking`/`toolResults`/`subagent`/`verbosity`). */
  i18nGroup: ModeSetting | 'verbosity';
  /** Action prefix used for the re-rendered keyboard's callbacks. */
  callbackPrefix: string;
  /** `true` to gate the callback to OpenCode-bound topics. All four families
   * drive both backends now (S5 un-gated `/thinking`), so this is `false` for
   * every config — kept as a field for the rare future per-backend display pref. */
  isOpenCodeOnly: boolean;
  /** Persist the picked mode (the per-command apply helper). */
  apply: (key: SessionKey, mode: DisplayVerbosityMode) => Promise<void>;
  /** cb-query i18n key for the bad-mode answer. */
  errorCbKey: string;
  /** cb-query i18n key for the success answer. */
  setCbKey: string;
  /** The picker to re-render after the pick: its text names the value and where it comes from. */
  buildPicker: (key: SessionKey) => Picker;
}

/**
 * What the display-mode commands need from the bot.
 */
export type DisplayModesPorts = Pick<
  BotCore,
  'bot' | 'command' | 'getState' | 'replyToThread' | 'editThreadMessage' | 'authoriseContext' | 'cancelConversationRequest' | 'checkIsGeneral'
>;

export function createDisplayModes(ports: DisplayModesPorts) {
  const { bot, command, getState, replyToThread, editThreadMessage, authoriseContext, cancelConversationRequest, checkIsGeneral } = ports;
  const answerWithWholeText = createWholeTextAnswerer(replyToThread);

  /** A person's pick: a topic's own choice, or (General) the value for all topics. */
  async function pickSetting<TSetting extends keyof TopicDefaults>(key: SessionKey, setting: TSetting, value: NonNullable<TopicDefaults[TSetting]>): Promise<void> {
    await getState().pickTopicSetting(key, checkIsGeneral(key), setting, value);
  }

  /** `value` as a picker shows it: in a topic with where it comes from («as in General» / «set for this topic»). */
  function formatWithSource(key: SessionKey, value: string, settings: readonly (keyof TopicDefaults)[]): string {
    if (checkIsGeneral(key)) return value;
    const isOwnChoice = settings.some((setting) => getState().getTopicChoices(key)[setting] !== undefined);
    return t('topicSetting.valueWithSource', { value, source: t(isOwnChoice ? 'topicSetting.sourceTopic' : 'topicSetting.sourceGeneral') });
  }

  /** A General pick's answer says whom it reaches; a topic's answer is the pick alone. */
  function formatPickAnswer(key: SessionKey, answer: string): string {
    return checkIsGeneral(key) ? `${answer}\n${t('topicSetting.generalSetNote')}` : answer;
  }

  function buildModePicker(key: SessionKey, setting: ModeSetting, callbackPrefix: string): Picker {
    const mode = getState().getDisplayPrefs(key)[setting];
    const current = t(`${setting}.mode.${mode}`);
    const text = checkIsGeneral(key)
      ? t(`${setting}.chooseGeneral`, { current, note: t('topicSetting.generalNote') })
      : t(`${setting}.choose`, { current: formatWithSource(key, current, [setting]) });
    return { text, keyboard: buildDisplayModeKeyboard(setting, callbackPrefix, mode) };
  }

  /**
   * @description The `/verbosity` picker: the detail and view in force and where they come from, the shared detail
   * row (`verb_<mode>`, ✓ on an exact match only — see {@link formatVerbosityCurrent}), the view buttons
   * (`view_<view>`, ✓ on the view in force) and, in a topic, «All as in General». One builder for the command and
   * the callback re-renders, so they never drift.
   */
  function buildVerbosityPicker(key: SessionKey): Picker {
    const isGeneral = checkIsGeneral(key);
    const prefs = getState().getDisplayPrefs(key);
    const text = [
      t(isGeneral ? 'verbosity.titleGeneral' : 'verbosity.title'),
      t('verbosity.detailLine', { current: formatWithSource(key, formatVerbosityCurrent(prefs), detailSettings) }),
      t('verbosity.viewLine', { view: formatWithSource(key, formatTopicView(prefs.view), ['view']) }),
      ...(isGeneral ? [t('topicSetting.generalNote')] : []),
    ].join('\n');
    const viewButtons = topicViewOptions.map((view) =>
      Markup.button.callback(view === prefs.view ? `${formatTopicView(view)} ✓` : formatTopicView(view), `view_${view}`),
    );
    const viewRows = Array.from({ length: Math.ceil(viewButtons.length / viewButtonsPerRow) }, (_unused, index) =>
      viewButtons.slice(index * viewButtonsPerRow, (index + 1) * viewButtonsPerRow),
    );
    const detailRow = buildDisplayModeButtons('verbosity', 'verb', getUniformVerbosityLevel(prefs));
    const sameRows = isGeneral ? [] : [[Markup.button.callback(t('topicSetting.allSameAsGeneralButton'), verbositySameCallback)]];
    return { text, keyboard: Markup.inlineKeyboard([detailRow, ...viewRows, ...sameRows]) };
  }

  /** `/timestamps` status; a topic with its own choice carries the way back to General. */
  function buildTimestampsStatus(key: SessionKey): Picker {
    const formatState = (isEnabled: boolean): string => t(isEnabled ? 'timestamps.stateOn' : 'timestamps.stateOff');
    const state = formatState(getState().checkIsTimestampsEnabled(key));
    if (checkIsGeneral(key)) return { text: t('timestamps.statusGeneral', { state }) };
    const text = t('timestamps.status', { state: formatWithSource(key, state, ['timestamps']) });
    if (getState().getTopicChoices(key).timestamps === undefined) return { text };
    const generalState = formatState(getState().getTopicDefaults().timestamps ?? false);
    const sameButton = buildSameAsGeneralButton({ value: generalState });
    return { text: appendGeneralValueLine(text, sameButton), keyboard: Markup.inlineKeyboard([[Markup.button.callback(sameButton.label, timestampsSameCallback)]]) };
  }

  /**
   * @description After a view change: close the open request of every conversation whose view now turns requests
   * off. A topic's pick concerns that topic; General's concerns the topics that follow it (General among them) —
   * one with a view of its own keeps its request, and a tracker conversation takes no view from General.
   */
  function cancelRequestsTurnedOff(key: SessionKey): void {
    const affected = checkIsGeneral(key) ? listFollowingConversationsWithRequest() : [key];
    for (const conversation of affected) {
      if (!checkAreRequestsEnabled(getState().getDisplayPrefs(conversation).view)) cancelConversationRequest(conversation);
    }
  }

  function listFollowingConversationsWithRequest(): SessionKey[] {
    const conversations = new Map<string, SessionKey>();
    for (const groupKeyString of Object.keys(getState().getOpenRequests())) {
      const conversation = tryRequestGroupKeyFromString(groupKeyString)?.conversation;
      if (conversation && checkIsTelegramKey(conversation) && getState().getTopicChoices(conversation).view === undefined) {
        conversations.set(keyToString(conversation), conversation);
      }
    }
    return [...conversations.values()];
  }

  /** «All as in General»: the topic drops its own detail levels and view. */
  async function followGeneralOutput(key: SessionKey): Promise<void> {
    for (const setting of displayTopicSettings) await getState().setTopicChoice(key, setting, null);
    cancelRequestsTurnedOff(key);
  }

  async function followGeneralTimestamps(key: SessionKey): Promise<void> {
    await getState().setTopicChoice(key, 'timestamps', null);
  }

  /**
   * @description Persist a new thinking mode for `key` and apply it best-effort to
   * the live reasoning stream (it always governs the NEXT one). Shared by the
   * `/thinking <mode>` direct form and the `think_<mode>` callback so the two
   * paths can never diverge.
   */
  async function applyThinkingMode(key: SessionKey, mode: DisplayVerbosityMode): Promise<void> {
    await pickSetting(key, 'thinking', mode);
  }

  // ── /tool_results — per-topic tool-output verbosity (OpenCode only, S3) ──────
  // Telegram bot commands cannot contain '-', so the plan's "/tool-results" is
  // registered as `tool_results` (same convention as /rename_session).

  /**
   * @description Persist a new tool-results mode for `key` — it governs every
   * `toolResult` event from now on (the mode is resolved per event, so a live
   * turn picks it up immediately). Shared by the `/tool_results <mode>` direct
   * form and the `toolres_<mode>` callback so the two paths can never diverge.
   */
  async function applyToolResultMode(key: SessionKey, mode: DisplayVerbosityMode): Promise<void> {
    await pickSetting(key, 'toolResults', mode);
  }

  // ── /subagent — per-topic sub-agent transcript verbosity (both backends) ────
  // `minimal` and `short` are equivalent here (v1): both are status-only — the
  // user always wants the "working" indicator visible (locked decision), so no
  // mode ever hides it. Unlike /thinking and /tool_results (OpenCode-only
  // render prefs), the pref is backend-agnostic: OpenCode branches its
  // child-session SSE parts on it, Claude tails the on-disk sub-agent
  // transcripts in `full` mode (plan 2026-06-11 S2/S3).

  /**
   * @description Persist a new sub-agent mode for `key` — the adapter reads it
   * per child event (the injected reader), so a delegation already streaming
   * picks the change up immediately. Shared by the `/subagent <mode>` direct
   * form and the `subag_<mode>` callback so the two paths can never diverge.
   */
  async function applySubagentMode(key: SessionKey, mode: DisplayVerbosityMode): Promise<void> {
    await pickSetting(key, 'subagent', mode);
  }

  /**
   * @description Apply ONE level to all three display prefs (the `/verbosity`
   * macro). Reuses the per-command apply helpers so the macro and the point
   * commands can never write through different paths.
   */
  async function applyVerbosityLevel(key: SessionKey, mode: DisplayVerbosityMode): Promise<void> {
    await applyThinkingMode(key, mode);
    await applyToolResultMode(key, mode);
    await applySubagentMode(key, mode);
  }

  /**
   * @description Persist the picked view (request/answer plan S6). It applies
   * from the next message: nothing in flight is re-rendered. Switching to the
   * full stream turns requests off, so the open requests of the topics it
   * reaches close silently — nothing wakes them and no alert follows. Shared by
   * the typed form and the `view_<view>` picker button so the two paths can
   * never diverge.
   */
  async function applyTopicView(key: SessionKey, view: TopicView): Promise<void> {
    await pickSetting(key, 'view', view);
    cancelRequestsTurnedOff(key);
  }

  /**
   * @description Re-render a picker message after a button press so its text and
   * ✓ follow the new state.
   */
  async function rerenderPicker(ctx: Context, key: SessionKey, picker: Picker): Promise<void> {
    const pickerMessageId = getCallbackMessageId(ctx);
    if (pickerMessageId !== null) await editThreadMessage(key, pickerMessageId, picker.text, picker.keyboard);
  }

  /**
   * @description Shared handler for a display-mode button press. Authorises,
   * optionally gates to OpenCode (no family does today; see {@link
   * DisplayModeCallbackConfig.isOpenCodeOnly}), normalizes the picked mode
   * (legacy names on stale buttons keep working), persists it, answers the
   * callback, and re-renders the picker so its text and `✓` follow the new mode.
   */
  async function handleDisplayModeCallback(
    ctx: Context & { match: RegExpExecArray },
    config: DisplayModeCallbackConfig,
  ): Promise<void> {
    const key = await authoriseContext(ctx);
    if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
    // Optional OpenCode-only gate (no family uses it today — see
    // `DisplayModeCallbackConfig.isOpenCodeOnly`): a stale button on a topic
    // switched to Claude after the picker was shown must not silently set an
    // unused pref.
    if (config.isOpenCodeOnly && getThreadAdapter(key).name !== openCodeAdapterName) {
      await ctx.answerCbQuery(t('cb.not_supported', { label: getThreadAdapter(key).label }));
      return;
    }
    // Normalize BEFORE validating: picker messages posted before the vocabulary
    // was unified still carry old mode names (`think_detailed`, `subag_compact`,
    // `toolres_hide`) in their buttons — those must keep working.
    const picked = normalizeDisplayVerbosityMode(ctx.match[1]);
    if (!picked) {
      await answerWithWholeText(ctx, key, t(config.errorCbKey, { error: ctx.match[1] }));
      return;
    }
    await config.apply(key, picked);
    await ctx.answerCbQuery(t(config.setCbKey, { mode: t(`${config.i18nGroup}.mode.${picked}`) }));

    await rerenderPicker(ctx, key, config.buildPicker(key));
  }

  function registerDisplayModeCommands(): void {
    command('thinking', async (_ctx, key, parsed) => {
      // No backend gate (un-gated in S5): the pref drives both backends now —
      // OpenCode's thinking SSE render and Claude's scrape-chunk relay routing.
      const arg = parsed.argsText.toLowerCase();

      if (arg) {
        // Normalization keeps retired names (`detailed`/`brief`/`hide`) working as
        // hidden aliases; the reply always names the NEW mode.
        const mode = normalizeDisplayVerbosityMode(arg);
        if (!mode) {
          await replyToThread(key, t('thinking.invalid_mode', {
            mode: arg,
            valid: displayVerbosityModeOptions.join(', '),
          }));
          return;
        }
        await applyThinkingMode(key, mode);
        await replyToThread(key, formatPickAnswer(key, t('thinking.set_success', { mode: t(`thinking.mode.${mode}`) })));
        return;
      }

      // No arg: show current mode + a button per mode.
      const picker = buildModePicker(key, 'thinking', 'think');
      await replyToThread(key, picker.text, picker.keyboard);
    });

    command('tool_results', async (_ctx, key, parsed) => {
      // No backend gate (un-gated in S4): the pref drives both backends now —
      // OpenCode's `toolResult` SSE render and Claude's scrape-chunk relay routing.
      const arg = parsed.argsText.toLowerCase();

      if (arg) {
        // Normalization keeps the retired `hide` name working as a hidden alias;
        // the reply always names the NEW mode.
        const mode = normalizeDisplayVerbosityMode(arg);
        if (!mode) {
          await replyToThread(key, t('toolResults.invalid_mode', {
            mode: arg,
            valid: displayVerbosityModeOptions.join(', '),
          }));
          return;
        }
        await applyToolResultMode(key, mode);
        await replyToThread(key, formatPickAnswer(key, t('toolResults.set_success', { mode: t(`toolResults.mode.${mode}`) })));
        return;
      }

      // No arg: show current mode + a button per mode.
      const picker = buildModePicker(key, 'toolResults', 'toolres');
      await replyToThread(key, picker.text, picker.keyboard);
    });

    command('subagent', async (_ctx, key, parsed) => {
      const arg = parsed.argsText.toLowerCase();

      if (arg) {
        // Normalization keeps the retired `compact` name working as a hidden
        // alias (→ `short`); the reply always names the NEW mode.
        const mode = normalizeDisplayVerbosityMode(arg);
        if (!mode) {
          await replyToThread(key, t('subagent.invalid_mode', {
            mode: arg,
            valid: displayVerbosityModeOptions.join(', '),
          }));
          return;
        }
        await applySubagentMode(key, mode);
        await replyToThread(key, formatPickAnswer(key, t('subagent.set_success', { mode: t(`subagent.mode.${mode}`) })));
        return;
      }

      // No arg: show current mode + a button per mode.
      const picker = buildModePicker(key, 'subagent', 'subag');
      await replyToThread(key, picker.text, picker.keyboard);
    });

    command('verbosity', async (_ctx, key, parsed) => {
      const arg = parsed.argsText.toLowerCase();

      if (arg) {
        // Normalization keeps the retired names (`detailed`/`brief`/`hide`/
        // `compact`) working as hidden aliases; the reply always names the NEW mode.
        const mode = normalizeDisplayVerbosityMode(arg);
        if (mode) {
          await applyVerbosityLevel(key, mode);
          await replyToThread(key, formatPickAnswer(key, t('verbosity.set_success', { mode: t(`verbosity.mode.${mode}`) })));
          return;
        }
        // Not a level: the view vocabulary (`stream|stream_answers|answers`, S6).
        const view = parseTopicView(arg);
        if (!view) {
          await replyToThread(key, t('verbosity.invalid_mode', {
            mode: arg,
            valid: displayVerbosityModeOptions.join(', '),
            views: topicViewOptions.map((option) => topicViewArguments[option]).join(', '),
          }));
          return;
        }
        await applyTopicView(key, view);
        const successKey = checkIsGeneral(key) ? 'verbosity.view_set_successGeneral' : 'verbosity.view_set_success';
        await replyToThread(key, formatPickAnswer(key, t(successKey, { view: formatTopicView(view) })));
        return;
      }

      // No arg: show the current state (exact level, or "custom" with the three
      // values spelled out, plus the view) + the button rows.
      const picker = buildVerbosityPicker(key);
      await replyToThread(key, picker.text, picker.keyboard);
    });

    /**
     * @description `/timestamps` — toggle the prompt-timestamp injection.
     *
     *   /timestamps on   → prepend the send-time (local-offset ISO top line) to
     *                      every prompt forwarded to THIS topic's agent
     *   /timestamps off  → stop injecting
     *   /timestamps same → this topic follows General again
     *   /timestamps      → status: on/off, and where it comes from
     *
     * In General `on` / `off` hold for all topics without a choice of their own.
     * Agent-facing only: the line rides the forwarded prompt like the thread-context
     * preamble and is never posted to the topic. Persisted in `state.json`,
     * lifecycle-independent — nothing in the session lifecycle touches it. Default
     * OFF. Use case: long multi-day sessions where the agent needs absolute time to
     * interpret "yesterday" / "2-3 days ago".
     */
    command('timestamps', async (_ctx, key, parsed) => {
      const args = parsed.args.map((arg) => arg.toLowerCase());
      if (args.length === 0) {
        const status = buildTimestampsStatus(key);
        await replyToThread(key, status.text, status.keyboard);
        return;
      }
      const [action] = args;
      const isGeneral = checkIsGeneral(key);
      if (args.length === 1 && action === 'same' && !isGeneral) {
        await followGeneralTimestamps(key);
        await replyToThread(key, buildTimestampsStatus(key).text);
        return;
      }
      if (args.length > 1 || (action !== 'on' && action !== 'off')) {
        await replyToThread(key, t('timestamps.usageHint'));
        return;
      }
      const isEnabled = action === 'on';
      await pickSetting(key, 'timestamps', isEnabled);
      if (isGeneral) await replyToThread(key, t(isEnabled ? 'timestamps.onGeneralReply' : 'timestamps.offGeneralReply'));
      else await replyToThread(key, t(isEnabled ? 'timestamps.onReply' : 'timestamps.offReply'));
    });
  }

  function registerDisplayModeCallbacks(): void {
    // All four mode callbacks drive both backends (S5 un-gated /thinking). Each is a
    // one-line delegation to the shared handler above.
    bot.action(/^think_(.+)$/, (ctx) => handleDisplayModeCallback(ctx, {
      i18nGroup: 'thinking', callbackPrefix: 'think', isOpenCodeOnly: false,
      apply: applyThinkingMode, errorCbKey: 'cb.thinking_error', setCbKey: 'cb.thinking_set',
      buildPicker: (key) => buildModePicker(key, 'thinking', 'think'),
    }));

    bot.action(/^toolres_(.+)$/, (ctx) => handleDisplayModeCallback(ctx, {
      i18nGroup: 'toolResults', callbackPrefix: 'toolres', isOpenCodeOnly: false,
      apply: applyToolResultMode, errorCbKey: 'cb.toolresults_error', setCbKey: 'cb.toolresults_set',
      buildPicker: (key) => buildModePicker(key, 'toolResults', 'toolres'),
    }));

    bot.action(/^subag_(.+)$/, (ctx) => handleDisplayModeCallback(ctx, {
      i18nGroup: 'subagent', callbackPrefix: 'subag', isOpenCodeOnly: false,
      apply: applySubagentMode, errorCbKey: 'cb.subagent_error', setCbKey: 'cb.subagent_set',
      buildPicker: (key) => buildModePicker(key, 'subagent', 'subag'),
    }));

    bot.action(/^verb_(.+)$/, (ctx) => handleDisplayModeCallback(ctx, {
      i18nGroup: 'verbosity', callbackPrefix: 'verb', isOpenCodeOnly: false,
      apply: applyVerbosityLevel, errorCbKey: 'cb.verbosity_error', setCbKey: 'cb.verbosity_set',
      buildPicker: buildVerbosityPicker,
    }));

    // The `/verbosity` picker's second row (S6): the topic's view. Same shape as the
    // level callbacks — authorise, validate the payload, persist, answer, re-render.
    bot.action(/^view_(.+)$/, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      const picked = parseTopicView(ctx.match[1]);
      if (!picked) {
        await answerWithWholeText(ctx, key, t('cb.verbosity_error', { error: ctx.match[1] }));
        return;
      }
      await applyTopicView(key, picked);
      await ctx.answerCbQuery(t(checkIsGeneral(key) ? 'cb.view_setGeneral' : 'cb.view_set', { view: formatTopicView(picked) }));
      await rerenderPicker(ctx, key, buildVerbosityPicker(key));
    });

    bot.action(verbositySameCallback, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      await followGeneralOutput(key);
      await ctx.answerCbQuery(t('cb.topic_setting_same'));
      await rerenderPicker(ctx, key, buildVerbosityPicker(key));
    });

    bot.action(timestampsSameCallback, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      await followGeneralTimestamps(key);
      await ctx.answerCbQuery(t('cb.topic_setting_same'));
      await rerenderPicker(ctx, key, buildTimestampsStatus(key));
    });
  }

  return { registerDisplayModeCommands, registerDisplayModeCallbacks };
}
