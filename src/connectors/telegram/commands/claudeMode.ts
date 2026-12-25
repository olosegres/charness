/**
 * `/claude_mode` and its buttons: which Claude Code backend a topic runs. A topic takes General's mode until a
 * person chooses one there; a pick in General is the mode of all topics without a choice of their own, and «As in
 * General» hands a topic back. A pick in a topic switches its live session at once; General's reaches a topic when
 * its session next starts or wakes ({@link createClaudeMode}'s `getStartBackend`). See README.md in this folder.
 */
import { Markup, type Context } from 'telegraf';
import {
  getClaudeModeAction,
  getDefaultClaudeBackendName,
  getThreadAdapterNameRaw,
  parseClaudeBackendArg,
  resolveClaudeBackendName,
} from '../../../adapters/createAdapter';
import {
  checkIsClaudeBackend,
  claudeJsonStreamAdapterName,
  claudePerTurnAdapterName,
  claudeTmuxAdapterName,
} from '../../../adapters/adapterNames';
import { keyToString, type SessionKey } from '../../../sessionKey';
import { checkIsTelegramKey } from '../sessionKeyCodec';
import { t } from '../../../i18n';
import { appendGeneralValueLine, buildSameAsGeneralButton } from '../../../utils/sameAsGeneralButton';
import type { BotCore } from './botCore';
import { getCallbackMessageId } from './callbackMessage';

/** «As in General» of the picker: no adapter's name, so it is told apart from a pick. */
const claudeModeSameValue = 'same';
const claudeModeCallbackPrefix = 'ccmode_';

export type ClaudeModePorts = Pick<
  BotCore,
  'bot' | 'command' | 'getState' | 'replyToThread' | 'editThreadMessage' | 'authoriseContext' | 'checkIsGeneral'
> & {
  /** Whether the topic has a running session. */
  checkIsSessionActive: (key: SessionKey) => boolean;
  /** Switch the topic's live session to `target` (or record it for the next start); the line to say. */
  applyClaudeBackendSwitch: (key: SessionKey, target: string) => Promise<string>;
  /** Why the topic's conversation cannot run the per-turn mode, or `null`. */
  getPerTurnRefusal: (key: SessionKey) => { version: string } | null;
};

/** Human label of a Claude backend (the adapters share `label` «Claude Code», so a picker and a notice need their own). */
export function getClaudeBackendLabel(name: string): string {
  if (name === claudeJsonStreamAdapterName) return '⚡ JSON-stream';
  if (name === claudePerTurnAdapterName) return '🔁 Per-turn';
  return '🖥 tmux';
}

/** The `/claude_mode` button text of a backend: its label, the deprecated tmux backend marked as such. A notice
 *  keeps the plain label instead — the deprecation hint under it already says it. */
function getClaudeBackendButtonLabel(name: string): string {
  return name === claudeTmuxAdapterName ? t('claudeMode.tmuxButtonLabel') : getClaudeBackendLabel(name);
}

/** The one-line hint that the tmux backend is deprecated and which backend to use instead. */
function getTmuxDeprecatedHint(): string {
  return t('claudeMode.tmuxDeprecatedHint', { recommended: getClaudeBackendLabel(getDefaultClaudeBackendName()) });
}

/** `text` with the tmux deprecation hint under it when `backendName` is the tmux backend; unchanged otherwise. */
function appendTmuxDeprecatedHint(backendName: string, text: string): string {
  return backendName === claudeTmuxAdapterName ? `${text}\n${getTmuxDeprecatedHint()}` : text;
}

export function createClaudeMode(ports: ClaudeModePorts) {
  const { bot, command, getState, replyToThread, editThreadMessage, authoriseContext, checkIsGeneral, checkIsSessionActive, applyClaudeBackendSwitch, getPerTurnRefusal } = ports;

  /** General's mode, the default one while General never chose. */
  function getGeneralBackend(): string {
    return getState().getTopicDefaults().claudeMode ?? getDefaultClaudeBackendName();
  }

  /**
   * @description The Claude backend a start or a wake of the topic takes, when `adapterName` is what it ran: its own
   * choice, else General's. General's own agent keeps what an older state left it until the next pick there. A conversation too old for General's per-turn mode keeps the one it has. Anything that is
   * not a Claude backend of a Telegram topic is left as it is.
   */
  function getStartBackend(key: SessionKey, adapterName: string): string {
    if (!checkIsTelegramKey(key) || !checkIsClaudeBackend(adapterName)) return adapterName;
    const own = getState().getTopicChoices(key).claudeMode;
    if (own !== undefined) return own;
    const general = getGeneralBackend();
    return general === claudePerTurnAdapterName && getPerTurnRefusal(key) !== null ? adapterName : general;
  }

  /** The mode in force in a topic: its live session's, else the one its next start takes. */
  function getTopicBackend(key: SessionKey): string {
    const current = resolveClaudeBackendName(key);
    return checkIsSessionActive(key) ? current : getStartBackend(key, current);
  }

  /** One button per Claude backend, `✓` on `chosen`. Callback data `ccmode_<adapterName>`. */
  function buildModeRows(chosen: string) {
    return [claudeJsonStreamAdapterName, claudePerTurnAdapterName, claudeTmuxAdapterName].map((name) => [
      Markup.button.callback(
        name === chosen ? `${getClaudeBackendButtonLabel(name)} ✓` : getClaudeBackendButtonLabel(name),
        `${claudeModeCallbackPrefix}${name}`,
      ),
    ]);
  }

  function buildPicker(key: SessionKey) {
    if (checkIsGeneral(key)) {
      return {
        text: t('claudeMode.pickGeneral', { label: getClaudeBackendLabel(getGeneralBackend()), note: t('topicSetting.generalNote'), hint: getTmuxDeprecatedHint() }),
        keyboard: Markup.inlineKeyboard(buildModeRows(getGeneralBackend())),
      };
    }
    const running = getTopicBackend(key);
    // A live session goes on in its mode after General's changed: the screen names the topic's mode and says which one runs until then.
    const chosen = getStartBackend(key, running);
    const isOwn = getState().getTopicChoices(key).claudeMode !== undefined;
    const source = isOwn ? 'topicSetting.sourceTopic' : chosen === getGeneralBackend() ? 'topicSetting.sourceGeneral' : null;
    const label = getClaudeBackendLabel(chosen);
    const value = source === null ? label : t('topicSetting.valueWithSource', { value: label, source: t(source) });
    const sameButton = buildSameAsGeneralButton({ value: getClaudeBackendLabel(getGeneralBackend()) });
    return {
      text: t('claudeMode.pick', {
        label: appendGeneralValueLine(chosen === running ? value : t('topicSetting.valueNextStart', { value, current: getClaudeBackendLabel(running) }), sameButton),
        hint: getTmuxDeprecatedHint(),
      }),
      keyboard: Markup.inlineKeyboard([...buildModeRows(chosen), [Markup.button.callback(sameButton.label, `${claudeModeCallbackPrefix}${claudeModeSameValue}`)]]),
    };
  }

  /** A pick in General: the mode of all topics. No running session is restarted for it. */
  async function pickForAllTopics(generalKey: SessionKey, target: string): Promise<string> {
    await getState().setTopicDefault(generalKey, 'claudeMode', target);
    return appendTmuxDeprecatedHint(target, t('claudeMode.setGeneral', { label: getClaudeBackendLabel(target) }));
  }

  /**
   * @description A pick in a topic: its choice, also when it is the mode it already runs, applied at once. A per-turn
   * pick the conversation is too old for is refused and chooses nothing.
   */
  async function pickForTopic(key: SessionKey, target: string): Promise<string> {
    const isRefused = target === claudePerTurnAdapterName && getPerTurnRefusal(key) !== null;
    if (!isRefused) await getState().setTopicChoice(key, 'claudeMode', target);
    return appendTmuxDeprecatedHint(target, await applyClaudeBackendSwitch(key, target));
  }

  /** «As in General»: the topic drops its choice; a live session moves to General's mode at once. The line to say, if any. */
  async function followGeneral(key: SessionKey): Promise<string | null> {
    await getState().setTopicChoice(key, 'claudeMode', null);
    // A topic that runs OpenCode or a shell meanwhile is not moved to Claude for it.
    const adapterName = getThreadAdapterNameRaw(key);
    if (!checkIsSessionActive(key) || (adapterName !== undefined && !checkIsClaudeBackend(adapterName))) return null;
    const current = resolveClaudeBackendName(key);
    const target = getStartBackend(key, current);
    return target === current ? null : appendTmuxDeprecatedHint(target, await applyClaudeBackendSwitch(key, target));
  }

  async function renderPicker(ctx: Context, key: SessionKey): Promise<void> {
    const messageId = getCallbackMessageId(ctx);
    if (messageId === null) return;
    const picker = buildPicker(key);
    await editThreadMessage(key, messageId, picker.text, picker.keyboard);
  }

  async function handleTap(ctx: Context, key: SessionKey, value: string): Promise<void> {
    if (value === claudeModeSameValue && !checkIsGeneral(key)) {
      await ctx.answerCbQuery(t('cb.topic_setting_same'));
      const line = await followGeneral(key);
      if (line !== null) await replyToThread(key, line);
      await renderPicker(ctx, key);
      return;
    }
    if (!checkIsClaudeBackend(value)) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
    if (checkIsGeneral(key)) {
      await ctx.answerCbQuery(getClaudeBackendLabel(value));
      await replyToThread(key, await pickForAllTopics(key, value));
      await renderPicker(ctx, key);
      return;
    }
    // Against the mode in force, not the topic's raw adapter name: a topic with no pick reads as the default one.
    if (value === getTopicBackend(key)) {
      await getState().setTopicChoice(key, 'claudeMode', value);
      await ctx.answerCbQuery(t('cb.claudeMode_already'));
    } else {
      await ctx.answerCbQuery(t('cb.claudeMode_switching'));
      await replyToThread(key, await pickForTopic(key, value));
    }
    await renderPicker(ctx, key);
  }

  function registerClaudeModeCommands(): void {
    command('claude_mode', async (_ctx, key, parsed) => {
      const requested = parseClaudeBackendArg(parsed.argsText.toLowerCase());
      if (checkIsGeneral(key)) {
        if (requested !== null) { await replyToThread(key, await pickForAllTopics(key, requested)); return; }
        const picker = buildPicker(key);
        await replyToThread(key, picker.text, picker.keyboard);
        return;
      }
      // Gate on the topic's adapter name — the raw pick, else the Claude default via `resolveClaudeBackendName` so a
      // fresh topic with no pick still reads as a Claude one — but compare against the mode in force
      // (`getClaudeModeAction` has the live bug this split fixes).
      const action = getClaudeModeAction({
        threadAdapterName: getThreadAdapterNameRaw(key) ?? resolveClaudeBackendName(key),
        effectiveBackendName: getTopicBackend(key),
        requestedBackendName: requested,
      });
      if (action.kind === 'notClaude') { await replyToThread(key, t('claudeMode.not_claude')); return; }
      if (action.kind === 'already') {
        await getState().setTopicChoice(key, 'claudeMode', action.backendName);
        await replyToThread(key, appendTmuxDeprecatedHint(action.backendName, t('claudeMode.already', { label: getClaudeBackendLabel(action.backendName) })));
        return;
      }
      if (action.kind === 'switch') {
        await replyToThread(key, await pickForTopic(key, action.backendName));
        return;
      }
      const picker = buildPicker(key);
      await replyToThread(key, picker.text, picker.keyboard);
    });
  }

  function registerClaudeModeCallbacks(): void {
    bot.action(new RegExp(`^${claudeModeCallbackPrefix}(.+)$`), async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      try {
        await handleTap(ctx, key, ctx.match[1]);
      } catch (e) {
        console.error(`[claude_mode] ${keyToString(key)}: the tap failed:`, e);
        throw e;
      }
    });
  }

  return { getStartBackend, registerClaudeModeCommands, registerClaudeModeCallbacks };
}
