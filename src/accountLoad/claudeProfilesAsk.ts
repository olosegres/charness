import type { ClaudeWorkerLaunch } from '../utils/claudeAccountSettings';
import type { AccountLoadSettings } from '../instanceSettings';
import type { ClaudeLaunchPlaces, ClaudeProfilesReport } from '../utils/claudeUsage';
import { parseOpenCodeModelLabel } from '../utils/fallbackChain';
import { getUsedUpProviderUntil, type OpenCodeWorkerAccount } from '../utils/openCodeProfiles';
import { resolveWorkerRole, type WorkerRoleId, type WorkerRoleReport, type WorkerRolesSetting } from '../utils/workerRoles';
import { conversationMarkEnvName, getConversationMark } from './conversationMark';
import type { Occupancy, OccupancyAsk, OccupancyReservation } from './occupancy';

/**
 * @description The decisions of ONE ask for a worker (plan `2026-12-14-account-load-and-context-caps` S3, the ask table): what kind of
 * ask it is, who asks and what its count leaves out, what the answer carries, and which place the answer holds. Shared by the
 * `claude_profiles` MCP tool (`bot.ts` `listClaudeProfilesForAgent`) and, where they apply, `charness claude-profiles` (`cli/claudeProfiles.ts`).
 * Pure: the caller reads the settings, the count and the catalogs.
 */

/**
 * @name ClaudeProfilesAskKind
 * @description An ask's kind: an OPENCODE ask — its `role` resolves to OpenCode, or its `model` is `<provider>/<model>` (`openCodeModel`) —
 * needs no Claude account: it ranks without places, its `model` is never read as a Claude model and the Claude-only resume inputs
 * (`currentProfile`, `isStoppedByLimit`, `lastRunEndedAtMs`) are ignored by the pick ({@link getOpenCodeLoginStoppedByAgent} reads them);
 * only the workers cap applies to it.
 */
export interface ClaudeProfilesAskKind {
  openCodeModel: string | null;
  isOpenCodeRole: boolean;
  isOpenCodeAsk: boolean;
}

/** @description The kind of an ask by `role` / `model` ({@link ClaudeProfilesAskKind}). */
export function getClaudeProfilesAskKind(workerRoles: WorkerRolesSetting, role: WorkerRoleId | null, model: string | null): ClaudeProfilesAskKind {
  const isOpenCodeRole = role !== null && resolveWorkerRole(workerRoles, role).value.cli === 'opencode';
  const openCodeModel = model !== null && parseOpenCodeModelLabel(model) !== null ? model : null;
  return { openCodeModel, isOpenCodeRole, isOpenCodeAsk: isOpenCodeRole || openCodeModel !== null };
}

/** @name ClaudeResumeInputs @description The Claude-only inputs of a resume ask. */
export interface ClaudeResumeInputs {
  currentProfile: string | null;
  isStoppedByLimit: boolean;
  lastRunEndedAtMs: number | null;
}

/** @description The resume inputs the Claude pick reads: an OpenCode ask's are ignored (no Claude account to keep or leave). */
export function getClaudeResumeInputs(inputs: ClaudeResumeInputs, kind: Pick<ClaudeProfilesAskKind, 'isOpenCodeAsk'>): ClaudeResumeInputs {
  if (kind.isOpenCodeAsk) return { currentProfile: null, isStoppedByLimit: false, lastRunEndedAtMs: null };
  return { currentProfile: inputs.currentProfile, isStoppedByLimit: inputs.isStoppedByLimit, lastRunEndedAtMs: inputs.lastRunEndedAtMs };
}

/**
 * @description The OpenCode account an agent says its worker was stopped on by a usage limit: an ask by an OpenCode `model` whose
 * `currentProfile` is that account's id. `null` for any other ask.
 */
export function getOpenCodeLoginStoppedByAgent(inputs: Pick<ClaudeResumeInputs, 'currentProfile' | 'isStoppedByLimit'>, kind: Pick<ClaudeProfilesAskKind, 'openCodeModel'>): { id: string; provider: string } | null {
  const provider = kind.openCodeModel === null ? undefined : parseOpenCodeModelLabel(kind.openCodeModel)?.providerId;
  return provider === undefined || !inputs.isStoppedByLimit || inputs.currentProfile === null ? null : { id: inputs.currentProfile, provider };
}

/**
 * @name ClaudeProfilesAsker
 * @description Who asks: the asking conversation's mark (`null`: the bot cannot tell — a folder of several topics asked without
 * `threadKey` — so the pick carries no `workerEnvironment`, holds no owner and meets no workers cap) and what its count leaves out
 * ({@link OccupancyAsk}: the worker it resumes, and its OWN running turn on the account that turn runs on — it ends right after the launch,
 * so one counts once; never for an OpenCode ask, which ranks without places).
 */
export interface ClaudeProfilesAsker {
  mark: string | null;
  exclusions: OccupancyAsk;
}

/** @description The asker of an ask from `askerThreadKey` (a serialized key; `null` = unknown), with the bot's running turns now. */
export function getClaudeProfilesAsker(input: {
  askerThreadKey: string | null;
  resumeSessionId: string | null;
  runningTurns: ReadonlyArray<{ conversation: string; account: string }>;
}): ClaudeProfilesAsker {
  if (input.askerThreadKey === null) return { mark: null, exclusions: { resumeSessionId: input.resumeSessionId, askerTurnAccount: null } };
  const askerTurn = input.runningTurns.find((turn) => turn.conversation === input.askerThreadKey);
  return {
    mark: getConversationMark(input.askerThreadKey),
    exclusions: { resumeSessionId: input.resumeSessionId, askerTurnAccount: askerTurn?.account ?? null },
  };
}

/**
 * @name ClaudeProfilesAskLoad
 * @description What the pick ranks with: the places per account with the per-account cap (`null`: no cap, or an OpenCode ask — ranked
 * without places, never `accountsBusy`), and the asker's workers with the per-conversation cap (`null`: no cap, or no asker).
 */
export interface ClaudeProfilesAskLoad {
  places: ClaudeLaunchPlaces | null;
  workers: { inUse: number; max: number } | null;
}

/** @description The load an ask ranks with, off the caps and the count as this ask sees it ({@link ClaudeProfilesAskLoad}). */
export function getClaudeProfilesAskLoad(input: {
  settings: AccountLoadSettings;
  occupancy: Occupancy;
  mark: string | null;
  isOpenCodeAsk: boolean;
}): ClaudeProfilesAskLoad {
  const { settings, occupancy, mark } = input;
  return {
    places: settings.maxPerAccount > 0 && !input.isOpenCodeAsk ? { inUse: occupancy.placesByAccount, maxPerAccount: settings.maxPerAccount } : null,
    workers: mark !== null && settings.maxWorkersPerConversation > 0 ? { inUse: occupancy.workersByMark.get(mark) ?? 0, max: settings.maxWorkersPerConversation } : null,
  };
}

/**
 * @description The answer of an ask: the report, what a worker launched off it carries (`workerEnvironment`: the asker's mark) and what a
 * Claude one is started with (`claudeAccountSettings`, `claudeUnsetEnv`: they keep it on the account's own sign-in), and, for an
 * OpenCode ask by `model`, that model; then the role's launch (`worker`) and every OpenCode account — EXCEPT at the asker's workers cap
 * (`workersBusy`): nothing launches off that answer, of either CLI, so it names no role launch and no OpenCode account.
 */
export function composeClaudeProfilesAnswer(report: ClaudeProfilesReport, input: {
  mark: string | null;
  openCodeModel: string | null;
  worker?: WorkerRoleReport | null;
  openCodeAccounts?: OpenCodeWorkerAccount[];
  /** No detached worker can be started on an OpenCode account here (OpenCode 2). */
  isWithoutOpenCodeWorkers?: boolean;
  claudeLaunch?: ClaudeWorkerLaunch;
}): ClaudeProfilesReport {
  const askFields = {
    ...(input.mark === null ? {} : { workerEnvironment: { [conversationMarkEnvName]: input.mark } }),
    ...(input.openCodeModel === null ? {} : { openCodeModel: input.openCodeModel }),
    ...(input.isWithoutOpenCodeWorkers === true ? { isWithoutOpenCodeWorkers: true as const } : {}),
  };
  if (report.pickReason === 'workersBusy') return { ...report, ...askFields };
  const claudeLaunch = report.recommended === null ? undefined : input.claudeLaunch;
  return {
    ...report,
    ...(input.openCodeAccounts === undefined ? {} : { openCodeAccounts: input.openCodeAccounts }),
    ...(claudeLaunch === undefined || claudeLaunch.unsetEnv.length === 0 ? {} : { claudeUnsetEnv: claudeLaunch.unsetEnv }),
    ...(claudeLaunch === undefined || claudeLaunch.settings === null ? {} : { claudeAccountSettings: claudeLaunch.settings }),
    ...askFields,
    ...(input.worker === null || input.worker === undefined ? {} : { worker: input.worker }),
  };
}

/**
 * @description The place an answer holds for the worker it was given for (`reservations.ts`; `null`: none). Only an answer a worker
 * launches from holds one: a Claude pick (a resume's: its account) on its account, owned by the asker (no owner: any new worker on that
 * account uses it up); an OpenCode ask with no Claude place, owned by the asker (no owner: nothing to hold). Nothing for no pick, a busy
 * answer (`accountsBusy`, `workersBusy`), `worker.unavailable` (the re-ask with the fallback model holds), an OpenCode ask where no
 * OpenCode worker can run or every account of the model's provider is used up (so does its re-ask) or a hand-over (the NEW worker's own ask holds). A resume names the worker it replaces.
 */
export function planClaudeProfilesReservation(answer: ClaudeProfilesReport, input: {
  mark: string | null;
  resumeSessionId: string | null;
  isOpenCodeAsk: boolean;
}): OccupancyReservation | null {
  if (answer.pickReason === 'workersBusy' || answer.pickReason === 'accountsBusy') return null;
  if (answer.worker?.unavailable !== undefined && answer.worker.unavailable !== null) return null;
  if (answer.resume?.verdict === 'handOver') return null;
  if (input.isOpenCodeAsk && answer.isWithoutOpenCodeWorkers === true) return null;
  const openCodeProvider = answer.openCodeModel === undefined ? null : parseOpenCodeModelLabel(answer.openCodeModel)?.providerId ?? null;
  if (openCodeProvider !== null && getUsedUpProviderUntil(answer.openCodeAccounts ?? [], openCodeProvider) !== null) return null;
  if (input.isOpenCodeAsk) return input.mark === null ? null : { account: null, mark: input.mark, replaces: input.resumeSessionId };
  const account = answer.resume?.verdict === 'resume' ? answer.resume.profile : answer.recommended;
  return account === null ? null : { account, mark: input.mark, replaces: input.resumeSessionId };
}
