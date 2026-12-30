/**
 * @description The Claude models of this bot's accounts. A start of Claude Code and every answer tell which versions there are
 * (`utils/claudeModelVersions.ts` keeps them for the model screens). Claude Code takes any `--model`, so whether an account has it shows
 * only at the first turn; one refused there, or replaced by another version without a word, takes the topic one step back, by one rule:
 *
 *   a topic's own model gives way to the one before it, and General's stays General's: only the topics on the account that was refused it
 *   run the one General had before, or what Claude decides when that is refused too.
 *
 * The topic is told, its agent starts again and goes on with the interrupted work. No loop can come of it: every refusal takes one name
 * away from what the topic may run, and with none left Claude decides.
 */
import type { ClaudeModelRejection } from './adapters/claudeConfigDir';
import { t } from './i18n';
import { keyToString, type SessionKey } from './sessionKey';
import type { StateStore } from './state';
import type { KeptModelApplyOptions, TurnModelAnswer } from './types';
import { checkIsOtherClaudeVersion, formatClaudeModelName } from './utils/claudeModelPlan';
import {
  buildClaudeModelsView,
  getStoreAfterClaudeModelAnswer,
  getStoreAfterClaudeModelRefusal,
  getStoreAfterClaudeStart,
  getStoreOfClaudeLogin,
  type ClaudeHandshakeModels,
  type ClaudeModelsView,
  type ClaudeModelStore,
  type InstalledClaudeCode,
} from './utils/claudeModelVersions';
import { getClaudeProfileLabel } from './utils/claudeProfileLabels';

/** What a way back does as one of the topic's moves (`utils/topicMoves.ts`): a person's pick goes before it. */
export interface ClaudeModelMove {
  waitForPicks: KeptModelApplyOptions['waitForPicks'];
  /** Start the conversation if it is down, and hand it the work the refused turns left; a start that fails says so in the topic. */
  continueWork: () => Promise<void>;
}

export interface ClaudeModelsPorts {
  getState: () => StateStore;
  /** The account that owns a config directory; `null` for a directory that is none of the bot's. */
  resolveAccount: (configDir: string | null) => string | null;
  /** The stamp of the login an account holds now; `null` when none can be read. */
  readLogin: (account: string) => string | null;
  /** What is known of the Claude Code the next start runs. */
  getInstalledVersion: () => InstalledClaudeCode;
  /** Post a line in a topic, built in the topic's language. */
  tell: (key: SessionKey, buildText: () => string) => Promise<void>;
  /** `AgentAdapter.applyKeptModel`. */
  applyKeptModel: (key: SessionKey, options: KeptModelApplyOptions) => Promise<boolean>;
  runMove: (key: SessionKey, run: (move: ClaudeModelMove) => Promise<void>) => Promise<void>;
}

/** What the model screens show for an account. */
export interface ClaudeAccountModelsView extends ClaudeModelsView {
  /** What the topics there run of General's (`StateStore.getClaudeModelForAllOn`). */
  modelForAll: string | null;
}

export interface ClaudeModels {
  getView: (account: string) => ClaudeAccountModelsView;
  /** The model a conversation starts on now (`StateStore.getClaudeModel`), for the login its account holds now. */
  getLaunchModel: (key: SessionKey) => string | null;
  noteStart: (configDir: string | null, started: ClaudeHandshakeModels) => void;
  /** A turn ended on a real model answer: its version is offered from now on, and the topic's pick it ran on is proven. */
  noteAnswer: (key: SessionKey, answer: TurnModelAnswer) => void;
  handleRejection: (key: SessionKey, rejection: ClaudeModelRejection) => Promise<void>;
}

/** «Opus 5.5»; with no model kept, what the screens call that. */
const getModelNameOrClaudeDecides = (model: string | null): string => (model === null ? t('model.general.claudeDecidesButton') : formatClaudeModelName(model));

/** @description The line on the topics of an account that was refused General's model, in the notice to General and on its `/model` screen. */
export function buildRefusedOnAccountLine(account: string, modelForAll: string | null): string {
  return t('model.refusedOnAccount', { account: getClaudeProfileLabel(account), model: getModelNameOrClaudeDecides(modelForAll) });
}

export function createClaudeModels(ports: ClaudeModelsPorts): ClaudeModels {
  const { getState } = ports;
  /** The ways back under way, by conversation and model: every message sent behind the first is refused as well, and joins it. */
  const waysBack = new Map<string, Promise<void>>();

  /** Whether the store changed. */
  function updateStore(account: string | null, getStoreAfter: (store: ClaudeModelStore, account: string) => ClaudeModelStore): boolean {
    if (account === null) return false;
    const store = getState().getClaudeModels();
    const storeAfter = getStoreAfter(store, account);
    if (storeAfter === store) return false;
    getState().setClaudeModels(storeAfter);
    return true;
  }

  function forgetRefusalsOfFormerLogin(account: string): void {
    // The login is read from files: only where there is something to forget.
    if (getState().getClaudeModels().accounts[account]?.refused === undefined) return;
    updateStore(account, (store) => getStoreOfClaudeLogin(store, account, ports.readLogin(account)));
  }

  function noteAnswer(key: SessionKey, { configDir, launchedModel, reportedModel }: TurnModelAnswer): void {
    // Another version answered in its place: the pick is not proven by it (`handleRejection` takes it back).
    if (reportedModel === null || checkIsOtherClaudeVersion(launchedModel, reportedModel)) return;
    updateStore(ports.resolveAccount(configDir), (store, account) => getStoreAfterClaudeModelAnswer(store, account, reportedModel, launchedModel));
    if (launchedModel !== null && getState().getClaudeModelTrial(key)?.model === launchedModel) getState().endClaudeModelTrial(key);
  }

  function buildCauseLine({ model, actualModel }: ClaudeModelRejection): string {
    const name = formatClaudeModelName(model);
    return actualModel === null ? t('model.refused', { model: name }) : t('model.replaced', { model: name, actual: formatClaudeModelName(actualModel) });
  }

  async function stepBack(key: SessionKey, rejection: ClaudeModelRejection, move: ClaudeModelMove, onRestarted: () => void): Promise<void> {
    const { model, actualModel } = rejection;
    const state = getState();
    const keyStr = keyToString(key);
    const isRefused = actualModel === null;
    console.log(`[model] ${keyStr}: Claude Code did not run ${model} (${isRefused ? 'refused' : `started ${actualModel}`})`);
    const account = ports.resolveAccount(rejection.configDir);
    const isNewOnAccount = updateStore(account, (store, refusing) => getStoreAfterClaudeModelRefusal(store, refusing, model, ports.readLogin(refusing)));
    await state.takeBackClaudeModel(key, model);
    const kept = state.getClaudeModel(key);
    if (kept === model) {
      onRestarted();
      await ports.tell(key, () => `${buildCauseLine(rejection)}\n${t('model.pickAnother')}`);
      return;
    }

    let agentLine: 'model.agentGoesOn' | 'model.agentChangesLater' | null = null;
    try {
      // Refused, every turn sent to that process ends at once; replaced, it was answered and the process may work on.
      const isOnKeptModel = await ports.applyKeptModel(key, { isWorkAwaited: isRefused, waitForPicks: move.waitForPicks });
      if (!isOnKeptModel) agentLine = 'model.agentChangesLater';
      else if (isRefused) agentLine = 'model.agentGoesOn';
    } catch (e) {
      console.error(`[model] ${keyStr}: the agent did not start again on ${kept ?? 'its default model'}:`, e instanceof Error ? e.message : e);
    }
    onRestarted();

    const pickedInGeneral = state.getTopicDefaults().claudeModel === model ? state.getClaudeModelForAllPickedIn() : null;
    const isGeneral = pickedInGeneral !== null && keyToString(pickedInGeneral) === keyStr;
    const buildBackLine = (): string => (isGeneral && account !== null
      ? buildRefusedOnAccountLine(account, state.getClaudeModelForAllOn(account))
      : t('model.backToPrevious', { previous: kept === null ? t('model.current_default') : formatClaudeModelName(kept) }));
    // A person picked another model meanwhile: the topic is not back on anything.
    const isBack = state.getClaudeModel(key) === kept;
    await ports.tell(key, () => [buildCauseLine(rejection), ...(isBack ? [[buildBackLine(), ...(agentLine === null ? [] : [t(agentLine)])].join(' ')] : [])].join('\n'));
    if (pickedInGeneral !== null && !isGeneral && account !== null && isNewOnAccount) {
      await ports.tell(pickedInGeneral, () => `${buildCauseLine(rejection)}\n${buildRefusedOnAccountLine(account, state.getClaudeModelForAllOn(account))}`);
    }
    if (isRefused) await move.continueWork();
  }

  function handleRejection(key: SessionKey, rejection: ClaudeModelRejection): Promise<void> {
    const id = `${keyToString(key)} ${rejection.model}`;
    const underWay = waysBack.get(id);
    if (underWay !== undefined) return underWay;
    // From its restart on, the same model refused is a new pick of it.
    let isOver = false;
    const handleRestarted = (): void => {
      if (!isOver) waysBack.delete(id);
      isOver = true;
    };
    const wayBack = ports.runMove(key, (move) => stepBack(key, rejection, move, handleRestarted)).finally(handleRestarted);
    waysBack.set(id, wayBack);
    return wayBack;
  }

  return {
    getView: (account) => {
      forgetRefusalsOfFormerLogin(account);
      return { ...buildClaudeModelsView(getState().getClaudeModels(), account, ports.getInstalledVersion()), modelForAll: getState().getClaudeModelForAllOn(account) };
    },
    getLaunchModel: (key) => {
      forgetRefusalsOfFormerLogin(getState().resolveClaudeProfileName(key));
      return getState().getClaudeModel(key);
    },
    noteStart: (configDir, started) => { updateStore(ports.resolveAccount(configDir), (store, account) => getStoreAfterClaudeStart(store, account, started)); },
    noteAnswer,
    handleRejection,
  };
}
