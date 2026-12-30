/**
 * @description The Claude screens of `/model`, as text and rows of buttons: the short names with the version each stands for now, and the
 * exact versions. A topic and General show the same ones; `connectors/telegram/commands/modelProviders.ts` says what is picked and what a
 * tap does. Exactly one button carries the ✓: the pick, which is not the model that runs — `opus` and Opus 5.6 run the same one today.
 */
import { t } from '../i18n';
import { claudeModelAliases, formatClaudeModelName, parseClaudeModelId, type ClaudeModelVersions } from './claudeModelPlan';
import type { ClaudeModelsView } from './claudeModelVersions';

/** An exact version, by its id: a list of ids moves on with every start of Claude Code, so an index would name another one on an old keyboard. */
const exactModelCallbackPrefix = 'mdlv_';
export const exactModelCallbackRe = /^mdlv_(claude-[\w.@[\]-]+)$/;
/** «Other version…», «Type a name», and the way back from both. */
export const claudeVersionsCallback = 'mdlvers';
export const typeModelNameCallback = 'mdltype';
export const claudeModelMainCallback = 'mdlmain';

const familiesPerRow = 2;
const versionsPerRow = 3;

export interface ModelScreenButton {
  label: string;
  data: string;
}

export interface ModelScreen {
  text: string;
  rows: ModelScreenButton[][];
}

export interface ClaudeModelScreenInput {
  /** What the screen opens with: the model in force and where it comes from. */
  header: string;
  /** The model picked where the screen stands; `null`: none — a topic follows General, in General Claude decides. */
  pickedModel: string | null;
  view: ClaudeModelsView;
  /** The `callback_data` of a short name's button. */
  buildFamilyCallback: (alias: string) => string;
  /** «As in General» of a topic, «Claude decides» of General, its mark included. */
  lastButton: ModelScreenButton;
  /** Name the numbers that pick a short name. */
  isWithNumbers: boolean;
}

function markPicked(label: string, isPicked: boolean): string {
  return isPicked ? `${label} ✓` : label;
}

function getRowsOf(buttons: ModelScreenButton[], perRow: number): ModelScreenButton[][] {
  return Array.from({ length: Math.ceil(buttons.length / perRow) }, (_unused, index) => buttons.slice(index * perRow, (index + 1) * perRow));
}

/** @description The model as a screen names it: the version a short name stands for now, where that is known; `null` is Claude Code's own choice. */
export function getShownClaudeModelName(model: string | null, versions: ClaudeModelVersions): string {
  if (model === null) return t('model.current_default');
  return formatClaudeModelName(versions[model.toLowerCase()] ?? model);
}

/** @description The first screen: the short names, the way to an exact version and to a typed name. */
export function buildClaudeModelScreen({ header, pickedModel, view, buildFamilyCallback, lastButton, isWithNumbers }: ClaudeModelScreenInput): ModelScreen {
  const pickedAlias = claudeModelAliases.find((alias) => alias === pickedModel?.toLowerCase());
  const familyButtons = claudeModelAliases.map((alias) => {
    const version = parseClaudeModelId(view.versions[alias] ?? '')?.version;
    const name = formatClaudeModelName(alias);
    return { label: markPicked(version === undefined ? name : t('model.familyButton', { name, version }), alias === pickedAlias), data: buildFamilyCallback(alias) };
  });
  const text = [
    header,
    t('model.claudeNote'),
    ...(isWithNumbers ? [t('model.sendNumberLine', { list: claudeModelAliases.map((alias, index) => `${index + 1} ${formatClaudeModelName(alias)}`).join(' · ') })] : []),
  ].join('\n\n');
  const otherPick = pickedAlias === undefined ? pickedModel : null;
  return { text, rows: [...getRowsOf(familyButtons, familiesPerRow), ...buildOtherRows(otherPick, view), [lastButton]] };
}

/** «Other version…» and «Type a name», one of them with the pick it holds: with its value a button takes a row, half a row would cut it off. */
function buildOtherRows(otherPick: string | null, view: ClaudeModelsView): ModelScreenButton[][] {
  const versionsButton = { label: t('model.otherVersionButton'), data: claudeVersionsCallback };
  const typeButton = { label: t('model.typeNameButton'), data: typeModelNameCallback };
  const hasVersions = view.exactModels.length > 0;
  if (otherPick === null) return [hasVersions ? [versionsButton, typeButton] : [typeButton]];
  if (hasVersions && parseClaudeModelId(otherPick) !== null) {
    return [[{ ...versionsButton, label: markPicked(t('model.otherVersionPickedButton', { model: formatClaudeModelName(otherPick) }), true) }], [typeButton]];
  }
  const pickedTypeButton = { ...typeButton, label: markPicked(`${typeButton.label}: ${otherPick}`, true) };
  return hasVersions ? [[versionsButton], [pickedTypeButton]] : [[pickedTypeButton]];
}

/** @description The exact versions, family by family, newest first. A picked one that is not offered (an old one, typed) stands with its family. */
export function buildClaudeVersionsScreen({ header, pickedModel, view }: Pick<ClaudeModelScreenInput, 'header' | 'pickedModel' | 'view'>): ModelScreen {
  const picked = pickedModel === null ? null : parseClaudeModelId(pickedModel);
  const checkIsPicked = (model: string): boolean => {
    const identity = parseClaudeModelId(model);
    return identity !== null && picked !== null && identity.family === picked.family && identity.version === picked.version && identity.isLongContext === picked.isLongContext;
  };
  const isPickMissing = pickedModel !== null && picked !== null && exactModelCallbackRe.test(`${exactModelCallbackPrefix}${pickedModel}`) && !view.exactModels.some(checkIsPicked);
  const models = isPickMissing ? [...view.exactModels, pickedModel] : view.exactModels;
  const rows = claudeModelAliases.flatMap((family) => getRowsOf(
    models
      .filter((model) => parseClaudeModelId(model)?.family === family)
      .map((model) => ({ label: markPicked(formatClaudeModelName(model), checkIsPicked(model)), data: `${exactModelCallbackPrefix}${model}` })),
    versionsPerRow,
  ));
  return { text: `${header}\n\n${t('model.versionsNote')}`, rows: [...rows, [{ label: t('fallback.backButton'), data: claudeModelMainCallback }]] };
}
