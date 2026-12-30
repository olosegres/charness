/**
 * @description Which commands and buttons start, move or end a conversation: they are answered with the reason while the bot changes its
 * OpenCode version (`openCodeHold.ts`), as what they do would be lost to the change or break it. Everything else works as always: a screen
 * opens, a setting changes, a message is kept.
 *
 * The picks of an account or model on `/limits` and `/accounts` are not here: they share one way in (`switchTopicByOperator` and
 * `setOpenCodeForAllTopics`, `bot.ts`), which asks for itself.
 */

import { bindCreateFolderCallback, bindLeaveCurrentCallback } from '../connectors/telegram/bindPicker';
import { accountOpenCodeRemoveConfirmCallbackRe } from './accountsScreenPlan';
import { backendSwitchCallbackRe } from './backendSwitchPlan';
import { accountFollowOpenCodeCallback } from './claudeAccountPickerPlan';
import { effortLevelCallbackRe, effortSameCallback } from './effortPickerPlan';
import { fallbackSwitchCallbackRe } from './fallbackChain';
import { modelPickCallbackRe } from './modelPickerPlan';
import { recentModelPickCallbackRe } from './modelRecentPlan';
import { disconnectProviderCallbackRe } from './providerDisconnectPlan';
import { parseSleepCallbackData } from './sleepPlan';

/** Whose hold counts: the topic's own (a topic on Claude has none), or that of any OpenCode topic. */
export type HeldCommandReach = 'topic' | 'openCode';

interface HeldCommandContext {
  /** In General a model and an effort are values for all topics: they touch no conversation. */
  isGeneral: boolean;
}

const topicCommands: ReadonlySet<string> = new Set(['claude', 'terminal', 'new', 'quit', 'q', 'sleep', 'sessions', 'resume', 'bind', 'compact']);
/** A model or effort is taken over by the running agent, which is woken for it. */
const pickCommands: ReadonlySet<string> = new Set(['model', 'effort']);
/** They bring a topic onto OpenCode, or touch conversations of other topics. */
const openCodeCommands: ReadonlySet<string> = new Set(['opencode', 'oc', 'quitall', 'disconnect']);

/** They ask the topic's OpenCode server first, however long it stays silent. */
const serverAwaitingCommands: ReadonlySet<string> = new Set(['claude', 'model', 'compact']);

const claudeHandOverCallback = 'bsw_ok_claude';
const cancelHandOverCallback = 'bsw_no';
const startOpenCodeCallback = 'agent_opencode';
const openCodeModelSameCallback = 'mdsameoc';

const topicButtons: readonly RegExp[] = [
  /^agent_/,
  /^open_sessions$/,
  /^resume_\d+$/,
  // The folder list's pages only turn.
  /^bind_(?!page_(?:\d+|noop)$)/,
  new RegExp(`^(?:${bindCreateFolderCallback}|${bindLeaveCurrentCallback}|${accountFollowOpenCodeCallback}|${openCodeModelSameCallback}|${claudeHandOverCallback})$`),
  fallbackSwitchCallbackRe,
  /^ocmv_\d+$/,
];
const pickButtons: readonly RegExp[] = [modelPickCallbackRe, recentModelPickCallbackRe, /^model_/, effortLevelCallbackRe, new RegExp(`^${effortSameCallback}$`)];
const openCodeButtons: readonly RegExp[] = [accountOpenCodeRemoveConfirmCallbackRe, disconnectProviderCallbackRe, new RegExp(`^${startOpenCodeCallback}$`)];

/** @description Whose hold has the command `name` answered with the reason; `null`: it works as always. */
export function getHeldCommandReach(name: string, { isGeneral }: HeldCommandContext): HeldCommandReach | null {
  if (openCodeCommands.has(name)) return 'openCode';
  if (topicCommands.has(name)) return 'topic';
  return pickCommands.has(name) && !isGeneral ? 'topic' : null;
}

/** @description Does the command `name` stand still while the topic's OpenCode server is silent? */
export function checkIsServerAwaitedByCommand(name: string): boolean {
  return serverAwaitingCommands.has(name);
}

/** @description {@link getHeldCommandReach} of a button, by its callback data. */
export function getHeldButtonReach(data: string, { isGeneral }: HeldCommandContext): HeldCommandReach | null {
  const checkIsOneOf = (patterns: readonly RegExp[]): boolean => patterns.some((pattern) => pattern.test(data));
  if (checkIsOneOf(openCodeButtons)) return 'openCode';
  // A question without a typed text does not name its target: asked in a topic on Claude, it is OpenCode.
  if (backendSwitchCallbackRe.test(data) && data !== claudeHandOverCallback && data !== cancelHandOverCallback) return 'openCode';
  if (checkIsOneOf(topicButtons) || parseSleepCallbackData(data)?.isConfirmed === true) return 'topic';
  return checkIsOneOf(pickButtons) && !isGeneral ? 'topic' : null;
}
