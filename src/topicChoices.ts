/**
 * @description The settings a topic takes from General until a person chooses its own value there. `state.json` keeps
 * General's values in `topicDefaults` (the Claude account stays in `claudeProfileDefault`) and what a person chose in each
 * topic in `topicChoices`; what a topic RUNS on — the bot's own moves among it (a usage limit, a lost sign-in, spreading
 * the load) — stays in its records (`claudeProfileOverrides`, the OpenCode model picks, `claudeModelRuns`), which a move
 * never turns into a choice. A topic uses: its record, else its choice, else General's value, else the built-in default.
 *
 * Only a person's tap or command in a topic writes a choice, and a choice equal to General's value counts too.
 * General has no choice of its own: a pick there is the value for all topics.
 */

import { claudePerTurnAdapterName, claudeTmuxAdapterName } from './adapters/adapterNames';
import { resolveClaudeProfileOverrideSource, type ClaudeProfileOverrideSource } from './accountLoad/wakeAdmission';
import type { DisplayVerbosityMode, ThreadDisplayPrefs, TopicView } from './types';
import { normalizeDisplayVerbosityMode } from './utils/displayVerbosity';
import { parseTopicView } from './utils/topicView';

/** The file in `DATA_DIR` that keeps each topic's OpenCode model (`utils/openCodePrefs.ts`). */
export const openCodeModelPrefsFileName = '.opencode-model-prefs.json';

/**
 * @name OpenCodeChoice
 * @description An OpenCode account and model, ONE choice: `account` is a named login's id (absent: OpenCode's own store
 * login), `model` a `provider/model` label (absent: the server's default).
 */
export interface OpenCodeChoice {
  account?: string;
  model?: string;
}

/**
 * @name TopicChoices
 * @description The inherited settings, as one topic (a person's choices) or General (the values for all topics) holds them.
 */
export interface TopicChoices {
  claudeAccount?: string;
  claudeModel?: string;
  /** The Claude backend's adapter name (`/claude_mode`). */
  claudeMode?: string;
  openCode?: OpenCodeChoice;
  thinking?: DisplayVerbosityMode;
  toolResults?: DisplayVerbosityMode;
  subagent?: DisplayVerbosityMode;
  view?: TopicView;
  timestamps?: boolean;
}

export type TopicSetting = keyof TopicChoices;

/** What General holds here: everything but the Claude account. */
export type TopicDefaults = Omit<TopicChoices, 'claudeAccount'>;

/** The display settings (`/verbosity`, `/thinking`, `/tool_results`, `/subagent`): «All as in General» returns them together. */
export const displayTopicSettings = ['thinking', 'toolResults', 'subagent', 'view'] as const;

/** The slice of a `state.json` written before choices were kept that {@link buildTopicChoicesFromOldState} reads. */
export interface OldChoiceState {
  agents: Record<string, { name: string; openCodeProfileId?: string }>;
  parkedSessions?: Record<string, { adapterName: string; openCodeProfileId?: string }>;
  displayPrefs?: Record<string, ThreadDisplayPrefs>;
  timestampThreads?: string[];
  claudeProfileOverrides?: Record<string, string>;
  claudeProfileOverrideSources?: Record<string, ClaudeProfileOverrideSource>;
}

export interface OldChoiceInput {
  state: OldChoiceState;
  /** The saved OpenCode `provider/model` of each conversation, by its key string. */
  openCodeModels: Record<string, string>;
  /** Whether the key string is a Telegram topic: a tracker conversation takes none of General's new values. */
  checkIsTelegramKeyString: (keyString: string) => boolean;
}

/** The Claude modes a person can only have set by hand: `json-stream` is the default every topic starts with. */
const handPickedClaudeModes: readonly string[] = [claudeTmuxAdapterName, claudePerTurnAdapterName];

/**
 * @description The one-time reading of an older state: which of a topic's stored values a person chose there, so General's
 * next pick leaves them alone. A detail level, a view, time stamps ON and a tmux or per-turn mode are only ever stored by
 * hand; an OpenCode model or named account counts as by hand (the bot's limit move left the same record); the Claude account
 * carries who picked it (a record older than that is a person's in a topic, the bot's in a tracker conversation).
 * A conversation with nothing chosen has no entry.
 */
export function buildTopicChoicesFromOldState({ state, openCodeModels, checkIsTelegramKeyString }: OldChoiceInput): Record<string, TopicChoices> {
  const choicesByKey: Record<string, TopicChoices> = {};
  const addChoice = (keyString: string, choice: TopicChoices): void => {
    choicesByKey[keyString] = { ...choicesByKey[keyString], ...choice };
  };
  for (const [keyString, account] of Object.entries(state.claudeProfileOverrides ?? {})) {
    const source = resolveClaudeProfileOverrideSource(state.claudeProfileOverrideSources?.[keyString], checkIsTelegramKeyString(keyString));
    if (source === 'operator') addChoice(keyString, { claudeAccount: account });
  }
  for (const [keyString, prefs] of Object.entries(state.displayPrefs ?? {})) {
    if (!checkIsTelegramKeyString(keyString)) continue;
    const thinking = normalizeDisplayVerbosityMode(prefs.thinking);
    const toolResults = normalizeDisplayVerbosityMode(prefs.toolResults);
    const subagent = normalizeDisplayVerbosityMode(prefs.subagent);
    const view = parseTopicView(prefs.view);
    const chosen: TopicChoices = {
      ...(thinking === null ? {} : { thinking }),
      ...(toolResults === null ? {} : { toolResults }),
      ...(subagent === null ? {} : { subagent }),
      ...(view === null ? {} : { view }),
    };
    if (Object.keys(chosen).length > 0) addChoice(keyString, chosen);
  }
  for (const keyString of state.timestampThreads ?? []) {
    if (checkIsTelegramKeyString(keyString)) addChoice(keyString, { timestamps: true });
  }
  const conversationKeys = new Set([...Object.keys(state.agents), ...Object.keys(state.parkedSessions ?? {}), ...Object.keys(openCodeModels)]);
  for (const keyString of conversationKeys) {
    if (!checkIsTelegramKeyString(keyString)) continue;
    const agent = state.agents[keyString];
    const parked = state.parkedSessions?.[keyString];
    const claudeMode = [agent?.name, parked?.adapterName].find((name) => name !== undefined && handPickedClaudeModes.includes(name));
    if (claudeMode !== undefined) addChoice(keyString, { claudeMode });
    const account = agent?.openCodeProfileId ?? parked?.openCodeProfileId;
    const model = openCodeModels[keyString];
    if (account !== undefined || model !== undefined) {
      addChoice(keyString, { openCode: { ...(account === undefined ? {} : { account }), ...(model === undefined ? {} : { model }) } });
    }
  }
  return choicesByKey;
}
