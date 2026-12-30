/**
 * @description The pure side of a MANUAL switch of a topic between the two agent backends, Claude and OpenCode
 * (`/claude` and `/opencode`, a Claude account picked in `/accounts` on an OpenCode topic). A switch that has a
 * conversation to hand over asks once first — the operator is told the context is handed over in compacted form — and a
 * topic with nothing to carry switches at once.
 *
 * This module decides WHEN to ask, words the question and owns the two `callback_data` of its one-shot keyboard.
 * The question and the buttons are `connectors/telegram/commands/backendSwitch.ts`; the switch itself is `bot.ts`
 * (`executeBackendSwitch`, the same cross-backend move the usage-limit switch makes).
 */

import { t } from '../i18n';
import { checkIsClaudeBackend, openCodeAdapterName } from '../adapters/adapterNames';
import { formatClaudeModelName } from './claudeModelPlan';
import { getClaudeProfileLabel } from './claudeProfileLabels';
import { getOpenCodeAccountLabel } from './openCodeProfiles';

const backendFamilies = ['claude', 'opencode'] as const;
/** The two agent families a topic can hand a conversation between. */
export type BackendFamily = (typeof backendFamilies)[number];

/**
 * Where a manual switch goes. A Claude target names an account: `isProfilePicked` is whether the operator PICKED it
 * (an account tap, `/accounts use`) — the switch then records it as the topic's own pick — or it is only the account
 * the topic already follows (`/claude`), which the switch leaves to General; `model` is the CLI alias the switch pins
 * (`null`: the session's own model). An OpenCode target carries `modelLabel`, the model the question names (`null` when
 * the server's default cannot be read), and `model`, the model the operator PICKED — the switch pins it after the move;
 * `null` leaves the model alone, so a topic that follows the server's default keeps following it. `account` is the OpenCode login the
 * operator picked — a named login's id, or `null` for the provider's own store login (a picked store rung); absent when none was named
 * (`/opencode`), so the topic comes back to the login of its parked session.
 */
export type BackendSwitchTarget =
  | { backend: 'claude'; profile: string; isProfilePicked: boolean; model: string | null }
  | { backend: 'opencode'; modelLabel: string | null; model: { providerId: string; modelId: string } | null; account?: string | null };

/**
 * What became of a manual switch: `agentDown` — its agent did not come up, said in the topic already; `overtaken` — a newer pick of the
 * topic was made while the switch was prepared, so nothing was switched.
 */
export type BackendSwitchOutcome = 'switched' | 'agentDown' | 'overtaken';

/** The family an adapter name belongs to; `null` for a shell or an unknown name (nothing to hand over from or to). */
export function getBackendFamily(adapterName: string | undefined): BackendFamily | null {
  if (adapterName === undefined) return null;
  if (checkIsClaudeBackend(adapterName)) return 'claude';
  return adapterName === openCodeAdapterName ? 'opencode' : null;
}

/**
 * @description Whether a switch to `target` must ask first: the topic runs on the OTHER backend and that backend
 * holds a conversation to hand over. Any other switch — the same family (a flip between the Claude backends, a
 * plain restart), a topic that runs nothing or only a shell, a fresh topic — goes ahead without a question.
 */
export function checkNeedsBackendSwitchConfirmation(input: {
  currentAdapterName: string | undefined;
  targetBackend: BackendFamily;
  hasConversation: boolean;
}): boolean {
  const currentFamily = getBackendFamily(input.currentAdapterName);
  return currentFamily !== null && currentFamily !== input.targetBackend && input.hasConversation;
}

/** The model a switch to `target` pins once the target runs: a Claude alias, an OpenCode `provider/model` label; `null` pins nothing. */
export function getBackendSwitchModelToPin(target: BackendSwitchTarget): string | null {
  if (target.model === null) return null;
  return target.backend === 'claude' ? target.model : `${target.model.providerId}/${target.model.modelId}`;
}

/** The one-shot keyboard of the question: continue / cancel. The question itself is identified by its message. */
export const backendSwitchContinueCallback = 'bsw_ok';
export const backendSwitchCancelCallback = 'bsw_no';
export const backendSwitchCallbackRe = /^bsw_(ok(_claude|_opencode)?|no)$/;

/**
 * @description The data of ✅ Continue. A question that carries a text typed with the command names the agent the text is for: the text
 * itself is kept in memory only, so after a restart the button is all that says there was one (TGC-112).
 */
export function buildBackendSwitchContinueData(input: { target: BackendSwitchTarget; userMessage?: string }): string {
  return input.userMessage === undefined ? backendSwitchContinueCallback : `${backendSwitchContinueCallback}_${input.target.backend}`;
}

/**
 * @description What a tap on a question that is out of date says, by the tapped button's data ({@link buildBackendSwitchContinueData}):
 * nothing was switched and, when the question carried a typed text, that the text did not reach the agent it was for.
 */
export function buildBackendSwitchStaleText(callbackData: string): string {
  const stale = t('backendSwitch.stale');
  const textFor = backendFamilies.find((family) => callbackData === `${backendSwitchContinueCallback}_${family}`);
  return textFor === undefined ? stale : `${stale}\n${t('agent.queued_prompt_dropped', { label: formatBackendFamily(textFor) })}`;
}

/** A family by name: `Claude` / `OpenCode`. */
export function formatBackendFamily(family: BackendFamily): string {
  return family === 'claude' ? t('fallback.backendClaude') : t('fallback.backendOpenCode');
}

/**
 * The target as the question names it: `Claude «Work»` (the account's display name), `Claude «Work» (sonnet)`, `OpenCode openai/gpt-5`, or
 * `OpenCode` when its model is unknown.
 */
export function formatBackendSwitchTarget(target: BackendSwitchTarget): string {
  if (target.backend === 'claude') {
    const account = `${t('fallback.backendClaude')} «${getClaudeProfileLabel(target.profile)}»`;
    return target.model === null ? account : `${account} (${formatClaudeModelName(target.model)})`;
  }
  const program = typeof target.account !== 'string' ? t('fallback.backendOpenCode') : `${t('fallback.backendOpenCode')} «${getOpenCodeAccountLabel(target.account)}»`;
  return target.modelLabel === null ? program : `${program} ${target.modelLabel}`;
}

/** The outcome of a switch whose target agent did not come up; its reason is a message of its own, posted by the start. */
export function buildBackendSwitchNotStartedNotice(target: BackendSwitchTarget): string {
  return t('backendSwitch.failed', { to: formatBackendSwitchTarget(target), error: t('backendSwitch.agentNotStarted') });
}

/** The target as the context bridge names it, the way a chain rung is labelled: `Claude · work`, `OpenCode · openai/gpt-5`. */
export function formatBackendSwitchBridgeLabel(target: BackendSwitchTarget): string {
  if (target.backend === 'claude') return `${t('fallback.backendClaude')} · ${target.profile}${target.model === null ? '' : ` · ${target.model}`}`;
  const program = typeof target.account !== 'string' ? t('fallback.backendOpenCode') : `${t('fallback.backendOpenCode')} · ${target.account}`;
  return target.modelLabel === null ? program : `${program} · ${target.modelLabel}`;
}

/** The question: where the topic goes from and to, then the shared line about the hand-over. */
export function buildBackendSwitchQuestion(input: { from: BackendFamily; target: BackendSwitchTarget }): string {
  const question = t('backendSwitch.question', { from: formatBackendFamily(input.from), to: formatBackendSwitchTarget(input.target) });
  return `${question}\n${t('handover.note')}`;
}
