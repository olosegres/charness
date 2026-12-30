/**
 * @description The Claude models of this bot's accounts. A start of Claude Code and every answer tell which versions there are
 * (`utils/claudeModelVersions.ts` keeps them for the model screens). Claude Code takes any `--model`, so whether an account has it shows
 * only at the first turn; one refused there, or replaced by another version without a word, takes the topic one step back, by one rule:
 *
 *   a model an account was refused is passed over there for a day, for the one picked before it, and only a pick that never answered on any
 *   account is taken back for good.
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
  getStoreAfterClaudeStart,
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
  /** Whether a person ended or put to sleep the conversation since the move began: there is nothing to bring back. */
  checkIsConversationOver: () => boolean;
}

export interface ClaudeModelsPorts {
  getState: () => StateStore;
  /** The account that owns a config directory; `null` for a directory that is none of the bot's. */
  resolveAccount: (configDir: string | null) => string | null;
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
  noteStart: (configDir: string | null, started: ClaudeHandshakeModels) => void;
  /** A turn ended on a real model answer: its model works on that account, and a way back from it in this topic is off. */
  noteAnswer: (key: SessionKey, answer: TurnModelAnswer) => void;
  handleRejection: (key: SessionKey, rejection: ClaudeModelRejection) => Promise<void>;
}

/** A topic on its way back from a model. */
interface WayBack {
  /** The model answered in the topic after all: the last word of Claude Code on it. */
  isAnswered: boolean;
  ended: Promise<void>;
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
  const waysBack = new Map<string, WayBack>();
  const getWayBackId = (key: SessionKey, model: string): string => `${keyToString(key)} ${model}`;

  function updateStore(account: string | null, getStoreAfter: (store: ClaudeModelStore, account: string) => ClaudeModelStore): void {
    if (account === null) return;
    const store = getState().getClaudeModels();
    const storeAfter = getStoreAfter(store, account);
    if (storeAfter !== store) getState().setClaudeModels(storeAfter);
  }

  function noteAnswer(key: SessionKey, { configDir, launchedModel, reportedModel }: TurnModelAnswer): void {
    // Another version answered in its place: the pick is not proven by it (`handleRejection` takes it back).
    if (reportedModel === null || checkIsOtherClaudeVersion(launchedModel, reportedModel)) return;
    updateStore(ports.resolveAccount(configDir), (store, account) => getStoreAfterClaudeModelAnswer(store, account, reportedModel, launchedModel));
    const wayBack = launchedModel === null ? undefined : waysBack.get(getWayBackId(key, launchedModel));
    if (wayBack !== undefined) wayBack.isAnswered = true;
  }

  function buildCauseLine({ model, actualModel }: ClaudeModelRejection): string {
    const name = formatClaudeModelName(model);
    return actualModel === null ? t('model.refused', { model: name }) : t('model.replaced', { model: name, actual: formatClaudeModelName(actualModel) });
  }

  async function stepBack(key: SessionKey, account: string | null, rejection: ClaudeModelRejection, move: ClaudeModelMove, wayBack: WayBack, onRestarted: () => void): Promise<void> {
    const { model, actualModel } = rejection;
    const state = getState();
    const keyStr = keyToString(key);
    const isRefused = actualModel === null;
    console.log(`[model] ${keyStr}: Claude Code did not run ${model} (${isRefused ? 'refused' : `started ${actualModel}`})`);
    const kept = state.getClaudeModel(key);
    if (kept === model && account === null) {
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
    if (wayBack.isAnswered || move.checkIsConversationOver()) return;

    if (account !== null) await state.takeBackClaudeModel(key, model, account);
    const modelNow = state.getClaudeModel(key);
    // A person moved the topic to another account or picked the model again, or it answered in another topic: it is tried (again), and only
    // what comes of that is news.
    const isTriedAgain = modelNow === model;
    const isRefusalStanding = account !== null && state.listRefusedClaudeModels(account).includes(model);
    const pickedInGeneral = isRefusalStanding && state.getTopicDefaults().claudeModel === model ? state.getClaudeModelForAllPickedIn() : null;
    const isGeneral = pickedInGeneral !== null && keyToString(pickedInGeneral) === keyStr;
    const buildBackLine = (): string => (isGeneral && account !== null
      ? buildRefusedOnAccountLine(account, state.getClaudeModelForAllOn(account))
      : t('model.backToPrevious', { previous: kept === null ? t('model.current_default') : formatClaudeModelName(kept) }));
    // A person picked another model meanwhile: the topic is not back on anything.
    const isBack = modelNow === kept;
    if (!isTriedAgain) await ports.tell(key, () => [buildCauseLine(rejection), ...(isBack ? [[buildBackLine(), ...(agentLine === null ? [] : [t(agentLine)])].join(' ')] : [])].join('\n'));
    if (pickedInGeneral !== null && account !== null && state.noteClaudeModelForAllTold(account) && (isTriedAgain || !isGeneral)) {
      await ports.tell(pickedInGeneral, () => `${buildCauseLine(rejection)}\n${buildRefusedOnAccountLine(account, state.getClaudeModelForAllOn(account))}`);
    }
    // The notices may have waited in line for a while.
    if (isRefused && !move.checkIsConversationOver()) await move.continueWork();
  }

  function handleRejection(key: SessionKey, rejection: ClaudeModelRejection): Promise<void> {
    const { model } = rejection;
    const account = ports.resolveAccount(rejection.configDir);
    if (account !== null) getState().noteClaudeModelRefusal(account, model);
    const id = getWayBackId(key, model);
    const underWay = waysBack.get(id);
    if (underWay !== undefined) {
      underWay.isAnswered = false;
      return underWay.ended;
    }
    const wayBack: WayBack = { isAnswered: false, ended: Promise.resolve() };
    waysBack.set(id, wayBack);
    // From its restart on, the same model refused is a new pick of it.
    const handleRestarted = (): void => {
      if (waysBack.get(id) === wayBack) waysBack.delete(id);
    };
    wayBack.ended = ports.runMove(key, (move) => stepBack(key, account, rejection, move, wayBack, handleRestarted)).finally(handleRestarted);
    return wayBack.ended;
  }

  return {
    getView: (account) => {
      const state = getState();
      return {
        ...buildClaudeModelsView(state.getClaudeModels(), account, ports.getInstalledVersion(), state.listRefusedClaudeModels(account)),
        modelForAll: state.getClaudeModelForAllOn(account),
      };
    },
    noteStart: (configDir, started) => { updateStore(ports.resolveAccount(configDir), (store, account) => getStoreAfterClaudeStart(store, account, started)); },
    noteAnswer,
    handleRejection,
  };
}
