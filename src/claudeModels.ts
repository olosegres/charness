/**
 * @description The Claude models of this bot's accounts. A start of Claude Code and every answer tell which versions there are
 * (`utils/claudeModelVersions.ts` keeps them for the model screens). And a model a person picked is on trial until it answers
 * (`StateStore.getClaudeModelTrial`): Claude Code takes any `--model`, so whether an account has it shows only at the first turn. Refused
 * there, or replaced by another version without a word, the pick goes back to the one before, the topic is told, and interrupted work goes on.
 *
 * No loop can come of it: a pick is taken back once, and what stood before it is not on trial.
 */
import type { ClaudeModelRejection } from './adapters/claudeConfigDir';
import { t } from './i18n';
import { keyToString, type SessionKey } from './sessionKey';
import type { StateStore } from './state';
import type { TurnModelAnswer } from './types';
import { checkIsOtherClaudeVersion, formatClaudeModelName } from './utils/claudeModelPlan';
import {
  buildClaudeModelsView,
  getStoreAfterClaudeModelAnswer,
  getStoreAfterClaudeModelRefusal,
  getStoreAfterClaudeStart,
  type ClaudeHandshakeModels,
  type ClaudeModelsView,
  type ClaudeModelStore,
} from './utils/claudeModelVersions';

export interface ClaudeModelsPorts {
  getState: () => StateStore;
  /** The account that owns a config directory; `null` for a directory that is none of the bot's. */
  resolveAccount: (configDir: string | null) => string | null;
  /** The version of the Claude Code the next start runs; `null` while it is not known. */
  getInstalledVersion: () => string | null;
  /** General of the group a topic is in. */
  getGeneralKey: (key: SessionKey) => SessionKey;
  checkIsWorking: (key: SessionKey) => boolean;
  /** Post a line in a topic, built in the topic's language. */
  tell: (key: SessionKey, buildText: () => string) => Promise<void>;
  /** Start a live process again on the model now kept for the conversation. */
  applyKeptModel: (key: SessionKey) => Promise<void>;
  /** Start the conversation if it is down, and hand it the work the refused turn left; a start that fails says so in the topic. */
  continueWork: (key: SessionKey) => Promise<void>;
}

/** What was put back: the topic's own pick, or General's for all topics. */
type RestoredPick = 'topic' | 'general';

export interface ClaudeModels {
  /** What the model screens show for an account. */
  getView: (account: string) => ClaudeModelsView;
  noteStart: (configDir: string | null, started: ClaudeHandshakeModels) => void;
  /** A turn ended on a real model answer: its version is offered from now on, and the pick it ran on is proven. */
  noteAnswer: (key: SessionKey, answer: TurnModelAnswer) => void;
  handleRejection: (key: SessionKey, rejection: ClaudeModelRejection) => Promise<void>;
}

export function createClaudeModels(ports: ClaudeModelsPorts): ClaudeModels {
  const { getState } = ports;
  /** The replaced versions a topic was told of, by topic and version: such a process says it again at every start. */
  const toldReplacements = new Set<string>();

  function updateStore(configDir: string | null, getStoreAfter: (store: ClaudeModelStore, account: string) => ClaudeModelStore): void {
    const account = ports.resolveAccount(configDir);
    if (account === null) return;
    const store = getState().getClaudeModels();
    const storeAfter = getStoreAfter(store, account);
    if (storeAfter !== store) getState().setClaudeModels(storeAfter);
  }

  function checkHasOwnChoice(key: SessionKey): boolean {
    return getState().getTopicChoices(key).claudeModel !== undefined;
  }

  function noteAnswer(key: SessionKey, { configDir, launchedModel, reportedModel }: TurnModelAnswer): void {
    // Another version answered in its place: the pick is not proven by it (`handleRejection` takes it back).
    if (reportedModel === null || checkIsOtherClaudeVersion(launchedModel, reportedModel)) return;
    updateStore(configDir, (store, account) => getStoreAfterClaudeModelAnswer(store, account, reportedModel));
    if (launchedModel === null) return;
    for (const pickedIn of checkHasOwnChoice(key) ? [key] : [key, ports.getGeneralKey(key)]) {
      if (getState().getClaudeModelTrial(pickedIn)?.model === launchedModel) getState().endClaudeModelTrial(pickedIn);
    }
  }

  /** Takes an unproven pick of `model` back: the topic's own, then General's, which the topic may follow now. */
  async function restoreModelBefore(key: SessionKey, model: string): Promise<RestoredPick | null> {
    let restored: RestoredPick | null = null;
    const ownTrial = getState().getClaudeModelTrial(key);
    if (checkHasOwnChoice(key) && ownTrial?.model === model) {
      await getState().setClaudeModelChoice(key, ownTrial.previous);
      restored = 'topic';
    }
    const generalKey = ports.getGeneralKey(key);
    const generalTrial = getState().getClaudeModelTrial(generalKey);
    if (!checkHasOwnChoice(key) && generalTrial?.model === model) {
      await getState().setClaudeModelForAllTopics(generalKey, generalTrial.previous);
      restored = 'general';
    }
    return restored;
  }

  function buildCauseLine({ model, actualModel }: ClaudeModelRejection): string {
    const name = formatClaudeModelName(model);
    return actualModel === null ? t('model.refused', { model: name }) : t('model.replaced', { model: name, actual: formatClaudeModelName(actualModel) });
  }

  async function handleRejection(key: SessionKey, rejection: ClaudeModelRejection): Promise<void> {
    const { configDir, model, actualModel } = rejection;
    const keyStr = keyToString(key);
    console.log(`[model] ${keyStr}: Claude Code did not run ${model} (${actualModel === null ? 'refused' : `started ${actualModel}`})`);
    updateStore(configDir, (store, account) => getStoreAfterClaudeModelRefusal(store, account, model));
    const restored = await restoreModelBefore(key, model);
    const kept = getState().getClaudeModel(key);
    if (kept === model) {
      const told = `${keyStr} ${model}`;
      if (actualModel !== null && toldReplacements.has(told)) return;
      if (actualModel !== null) toldReplacements.add(told);
      await ports.tell(key, () => `${buildCauseLine(rejection)}\n${t('model.pickAnother')}`);
      return;
    }

    // Refused, the turn did nothing and nothing runs; replaced, it was answered and the process may work on.
    const isRefused = actualModel === null;
    let isOnKeptModel = isRefused || !ports.checkIsWorking(key);
    if (isOnKeptModel) {
      try {
        await ports.applyKeptModel(key);
      } catch (e) {
        isOnKeptModel = false;
        console.error(`[model] ${keyStr}: the agent did not start again on ${kept ?? 'its default model'}:`, e instanceof Error ? e.message : e);
      }
    }
    const buildBackLine = (): string =>
      t(restored === 'general' ? 'model.backToPreviousForAll' : 'model.backToPrevious', { previous: kept === null ? t('model.current_default') : formatClaudeModelName(kept) });
    await ports.tell(key, () => `${buildCauseLine(rejection)}\n${buildBackLine()}${isRefused && isOnKeptModel ? ` ${t('model.agentGoesOn')}` : ''}`);
    const generalKey = ports.getGeneralKey(key);
    if (restored === 'general' && keyToString(generalKey) !== keyStr) await ports.tell(generalKey, () => `${buildCauseLine(rejection)}\n${buildBackLine()}`);
    if (isRefused) await ports.continueWork(key);
  }

  return {
    getView: (account) => buildClaudeModelsView(getState().getClaudeModels(), account, ports.getInstalledVersion()),
    noteStart: (configDir, started) => updateStore(configDir, (store, account) => getStoreAfterClaudeStart(store, account, started)),
    noteAnswer,
    handleRejection,
  };
}
