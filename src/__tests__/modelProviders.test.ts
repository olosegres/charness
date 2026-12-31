/**
 * @description The `/model`, `/effort`, `/connect` and `/disconnect` flows
 * (`connectors/telegram/commands/modelProviders.ts`) wired to ports
 * (`commandModuleHarness.ts`: a real telegraf instance against the fake Bot API, the real state store,
 * recording topic sends). The thread runs the default Claude backend, whose model list needs no process.
 * Pinned:
 *
 *   • WIRING — the commands and the twenty buttons the module registers, in order;
 *   • the picker and its per-thread state, which the bot also reads (the numbered-pick arming) and clears
 *     (teardown) — owned by the bot and passed in;
 *   • the provider-credential flow's guards: a key that cannot be real is never taken for a secret, and
 *     arming a pending connect cancels the other single-purpose input modes;
 *   • the method picker's OAuth button reaching the sign-in driver port;
 *   • a model or effort pick goes to the adapter the topic runs once the wake is over, not the one it ran before it.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, beforeEach, describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkIsConnectMenuWaiting, createModelProviders, endWaitingConnectMenus, getWaitingStoreMenuProviders, takeConnectMenuMessages, type ConnectMethodSnapshot, type PendingProviderConnect } from '../connectors/telegram/commands/modelProviders';
import { createTypedSteps, type TypedSteps } from '../connectors/telegram/commands/typedStep';
import { keyToString, type SessionKey } from '../sessionKey';
import { getInstanceDefaultEffort, setInstanceDefaultEffortReader } from '../effortLevels';
import { createInstanceDefaultEffortReader, resetInstanceSettingsCache } from '../instanceSettings';
import { clearEffortPref, saveEffortPref } from '../adapters/claudeCliAdapter';
import { ClaudeStartError } from '../adapters/claudeStartError';
import { ClaudeJsonStreamAdapter } from '../adapters/claudeJsonStreamAdapter';
import { getAdapter, getThreadAdapter, setThreadAdapter } from '../adapters/createAdapter';
import { createOpenCodeProfile, removeOpenCodeProfile } from '../utils/openCodeProfiles';
import { getOpenCodeAuthFilePath } from '../utils/openCodeAuthLogin';
import { buildMessageSnapshotKey } from '../connectors/telegram/commands/callbackMessage';
import { claudeJsonStreamAdapterName, openCodeAdapterName, terminalAdapterName } from '../adapters/adapterNames';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';
import { effortSameCallback } from '../utils/effortPickerPlan';
import { KeyedTransitionQueue } from '../utils/keyedTransitionQueue';
import { enDict } from '../i18n/en';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import type { OpenCodeAuthMethod } from '../utils/openCodeAuthLogin';
import {
  modelPickCallbackRe,
  modelPickerBackCallback,
  modelPickerNoopCallback,
  providerHideCallbackRe,
  providerPageCallbackRe,
  providerShowCallbackRe,
} from '../utils/modelPickerPlan';
import { claudeModelMainCallback, claudeVersionsCallback, exactModelCallbackRe, typeModelNameCallback } from '../utils/claudeModelScreenPlan';
import { recentModelPickCallbackRe, recentModelsOpenCallback } from '../utils/modelRecentPlan';
import { disconnectProviderCallbackRe } from '../utils/providerDisconnectPlan';
import { createCommandHarness, harnessOperator, harnessThreadId, type CommandHarness } from './commandModuleHarness';

const expectedCommandNames = ['connect', 'disconnect', 'model', 'effort'];
const expectedActionPatterns = [
  String(providerPageCallbackRe),
  String(modelPickCallbackRe),
  '/^mdall_(.+)$/',
  'mdsame',
  String(exactModelCallbackRe),
  claudeVersionsCallback,
  claudeModelMainCallback,
  typeModelNameCallback,
  'mdsameoc',
  recentModelsOpenCallback,
  String(recentModelPickCallbackRe),
  String(providerHideCallbackRe),
  String(providerShowCallbackRe),
  modelPickerBackCallback,
  modelPickerNoopCallback,
  String(disconnectProviderCallbackRe),
  '/^model_(.+)$/',
  '/^connm_(\\d+)$/',
  '/^effort_(.+)$/',
  effortSameCallback,
];
const secretMessageId = 77;
const bedrockArn = 'arn:aws:bedrock:us-east-1:111111111111:application-inference-profile/team-prod';
/** What the Claude backend answers to a pick while no agent runs: the pick IS stored, the notice says when it applies. */
const noAgentNotice = 'ℹ️ Level saved. No agent running — it will apply on next start.';

interface SignInRequest {
  key: SessionKey;
  providerId: string;
  methodLabel: string;
  /** The named login it signs in; absent = OpenCode's own store. */
  profileId?: string;
}

/** OpenCode's ChatGPT plugin's methods, as `/provider/auth` lists them. */
const chatGptMethods: OpenCodeAuthMethod[] = [
  { type: 'oauth', label: 'ChatGPT Pro/Plus (browser)', hasPrompts: false },
  { type: 'oauth', label: 'ChatGPT Pro/Plus (headless)', hasPrompts: false },
  { type: 'api', label: 'Manually enter API Key', hasPrompts: false },
];

/** How long a tap may go on by itself before the start beside it ends. */
const tapHeadStartMs = 50;
/** The topics' queue of `bot.ts`, which every start of an agent goes through. */
const transitions = new KeyedTransitionQueue();
let harness: CommandHarness;
let modelProviders: ReturnType<typeof createModelProviders>;
/** The logins the stand-in tracker counts as just created by ➕ (their first sign-in not over). */
const newLoginIds = new Set<string>();
let keyString: string;
const awaitingModelSelection = new Set<string>();
const awaitingSessionSelection = new Set<string>();
const awaitingFolderName = new Set<string>();
const threadModelLists = new Map<string, string[]>();
const pendingProviderConnects = new Map<string, PendingProviderConnect>();
const connectMethodLists = new Map<string, ConnectMethodSnapshot>();
/** What a sign-in waits for ahead of its key, for an account or (absent) the store login; `null`: nothing. */
let whileKeysAreCarried: ((account: string | undefined) => Promise<void>) | null = null;
/** Runs while the stand-in reads an account's name: a test removes a login there, as a removal from another topic would. */
let whileTitleIsRead: (() => void) | null = null;
/** The data dir the named logins of the test live in. */
let dataDir = '';
/** What the limits-list port answers. */
let isAccountMissingFromLimitsList = false;
/** Whether the stand-in bot has an OpenCode account connected. */
let hasOpenCodeAccount = false;
/** What the module asked of the bot about OpenCode's account and model, in order. */
const openCodeCalls: string[] = [];
/** The named OpenCode login the topic runs on, as `bot.ts` tells it. */
let topicOpenCodeLogin: string | undefined;
/** How a move onto another login ends, and how many of a person's picks hold General's pending move back right now. */
let openCodeMoveStatus: 'moved' | 'deferred' | 'asked' | 'refused' = 'moved';
let openCodePicksUnderWay = 0;
/** What the moves of a topic under way hear of a person's model pick, in order. */
const modelPicks: string[] = [];
const disconnectProviderLists = new Map<string, string[]>();
const signInRequests: SignInRequest[] = [];
/** The accounts whose sign-in went to the pick of a Claude account. */
const claudeAccountQuestions: string[] = [];
/** The two steps of ending the topic's other sign-ins, and whether the new key was awaited at each. */
const signInTakeovers: Array<{ step: string; isKeyAwaited: boolean; startingId: string | undefined }> = [];
/** The wake port a pick awaits first (`wakeSleepingSession`): nothing to wake, unless a test puts a move behind it. */
let wakeBeforePick: (key: SessionKey) => Promise<string | null> = async () => null;
/** The typed step of «Type a name». */
let typedSteps: TypedSteps;
/** `settings.json` of the test instance: a throwaway dir, never the operator's config dir. */
let settingsDir = '';
let settingsPath = '';
const settingsLogLines: string[] = [];

/** A hand edit the way an editor saves it: a new file renamed over the old, so the bot's change stamp always moves. */
function writeSettingsByHand(text: string): void {
  const tempPath = `${settingsPath}.by-hand`;
  fs.writeFileSync(tempPath, text);
  fs.renameSync(tempPath, settingsPath);
}

const unknownModelLine = 'I don\'t know this Claude model. If it is a typo, pick another: /model.';

describe('modelProviders: the model, effort and provider flows over their ports', () => {
  before(async () => {
    harness = await createCommandHarness();
    keyString = keyToString(harness.key);
    settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'effort-settings-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-accounts-'));
    settingsPath = path.join(settingsDir, 'settings.json');
    // The wiring `bot.ts` does at start-up: the instance default effort is read from `settings.json`.
    setInstanceDefaultEffortReader(createInstanceDefaultEffortReader(() => settingsPath, (line) => settingsLogLines.push(line)));
    typedSteps = createTypedSteps(harness.core);
    modelProviders = createModelProviders({
      getTopicWorkDir: () => undefined,
      adoptInheritedOpenCode: async () => { openCodeCalls.push('adopt'); },
      getTopicOpenCodeLoginId: () => topicOpenCodeLogin,
      keepOpenCodeChoice: async () => { openCodeCalls.push('keep'); },
      moveOpenCodeAccount: async (_key, loginId, modelId) => {
        openCodeCalls.push(`move ${loginId ?? 'store'} ${modelId}`);
        topicOpenCodeLogin = openCodeMoveStatus === 'moved' ? loginId : topicOpenCodeLogin;
        return { status: openCodeMoveStatus, text: openCodeMoveStatus === 'asked' ? '' : `the move is ${openCodeMoveStatus}` };
      },
      typedSteps,
      runInTransition: (key, step) => transitions.run(keyToString(key), step),
      runPersonPick: async (_key, pick) => {
        openCodePicksUnderWay += 1;
        try { return await pick(); } finally { openCodePicksUnderWay -= 1; }
      },
      runModelPick: async (_key, pick) => {
        modelPicks.push('begun');
        const result = await pick();
        modelPicks.push(result.isOk ? 'made' : 'refused');
        return result;
      },
      noteClaudeModelForAll: () => { modelPicks.push(`for all, over ${harness.core.getState().getClaudeModel(harness.key) ?? 'none'}`); },
      noteOpenCodeModelPicked: () => {}, onOpenCodeAccountSignedIn: async ({ provider, account }) => { openCodeCalls.push(`signed in ${provider} ${account ?? 'store'}`); },
      followGeneralOpenCode: async () => { openCodeCalls.push('follow'); },
      forgetOpenCodeStoreLogin: async (providerId) => { openCodeCalls.push(`forget ${providerId}`); },
      checkHasOpenCodeAccount: async () => hasOpenCodeAccount,
      ...harness.core,
      awaitingModelSelection,
      awaitingSessionSelection,
      awaitingFolderName,
      threadModelLists,
      pendingProviderConnects,
      connectMethodLists,
      waitForCarriedKeys: async (account) => { await whileKeysAreCarried?.(account); },
      disconnectProviderLists,
      showClaudeAccountPicker: async (_key, profile) => { claudeAccountQuestions.push(profile?.id ?? 'a new account'); },
      startOpenCodeOAuthLogin: async (key, providerId, methodLabel, profile) => {
        signInRequests.push({ key, providerId, methodLabel, ...(profile === undefined ? {} : { profileId: profile.id }) });
      },
      endPendingSignIns: (key, starting) => {
        const note = (step: string): void => { signInTakeovers.push({ step, isKeyAwaited: pendingProviderConnects.has(keyToString(key)), startingId: starting?.id }); };
        note('ended');
        return async () => note('told');
      },
      checkIsNewOpenCodeLogin: (profileId) => newLoginIds.has(profileId),
      getOpenCodeAccountTitle: async (providerId, profile) => {
        whileTitleIsRead?.();
        return { name: profile?.label ?? providerId, providerName: providerId === 'openai' ? 'OpenAI' : providerId };
      },
      checkIsOpenCodeAccountMissingFromLimitsList: () => isAccountMissingFromLimitsList,
      getInstanceSettingsPath: () => settingsPath,
      wakeSleepingSession: (key) => wakeBeforePick(key),
    });
    modelProviders.registerProviderCommands();
    modelProviders.registerModelCommands();
    modelProviders.registerModelCallbacks();
  });

  after(async () => {
    setInstanceDefaultEffortReader(() => null);
    resetInstanceSettingsCache();
    fs.rmSync(settingsDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    await harness.stop();
  });

  it('registers /connect /disconnect /model /effort and its twenty buttons, in the order the bot has always had', () => {
    assert.deepEqual(harness.registeredCommandNames, expectedCommandNames);
    assert.deepEqual(harness.registeredActionPatterns, expectedActionPatterns);
  });

  it('/model lists the backend\'s models and arms the numbered pick on the page it shows', async () => {
    await harness.runCommand('model');
    const picker = harness.replies.at(-1);
    assert.equal(picker?.text, [
      '🧠 Model: default — as in General',
      'A short name (Opus) moves to the new version when one comes out. An exact version stays.',
      'Or send a number: 1 Fable · 2 Opus · 3 Sonnet · 4 Haiku',
    ].join('\n\n'));
    assert.deepEqual(harness.getKeyboardData(picker), [['mdl_0_0', 'mdl_0_1'], ['mdl_0_2', 'mdl_0_3'], ['mdlvers', 'mdltype'], ['mdsame']]);
    assert.deepEqual(harness.getKeyboardLabels(picker), [['Fable', 'Opus'], ['Sonnet', 'Haiku'], ['Other version…', 'Type a name'], ['As in General (Claude decides) ✓']]);
    assert.deepEqual(threadModelLists.get(keyString), ['fable', 'opus', 'sonnet', 'haiku']);
    assert.equal(awaitingModelSelection.has(keyString), true, 'a bare digit now picks from this page');
  });

  it('a tap on a model is answered, and — with no session — the model is kept for the next start', async () => {
    const picker = harness.replies.at(-1)?.messageId;
    assert.ok(picker);
    const answersBefore = harness.fakeTelegram.callbackAnswers.length;
    await harness.tapButton(picker, 'mdl_0_1');
    assert.equal(harness.fakeTelegram.callbackAnswers.length, answersBefore + 1);
    assert.match(harness.replies.at(-1)?.text ?? '', /Model saved: Opus — applies on next agent start/);
    assert.equal(harness.state.getClaudeModel(harness.key), 'opus');
    await harness.state.setClaudeModelChoice(harness.key, null);
  });

  it('a model pick the backend refuses is answered with the refusal WHOLE: a short one as the toast, a long one cut for the toast and posted in full — on the picker button and on the legacy button alike', async () => {
    const adapter = getThreadAdapter(harness.key);
    const originalSetModel = adapter.setModel?.bind(adapter);
    assert.ok(originalSetModel);
    const shortRefusal = `Model ${'m'.repeat(80)} is not available to this account.`;
    const longRefusal = `Model sonnet cannot be used: ${'the account has no access to it. '.repeat(10)}`.trimEnd();
    assert.ok(shortRefusal.length > 50 && shortRefusal.length < 190, 'precondition: beyond the old cut, within a toast');
    assert.ok(longRefusal.length > 200, 'precondition: longer than a toast holds');
    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'model picker');
    try {
      for (const callbackData of ['mdl_0_1', 'model_sonnet']) {
        adapter.setModel = async () => shortRefusal;
        let repliesBefore = harness.replies.length;
        await harness.tapButton(picker, callbackData);
        assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), `Error: ${shortRefusal}`, `${callbackData}: not cut at 50 characters`);
        assert.equal(harness.replies.length, repliesBefore, `${callbackData}: a toast that fits needs no message`);

        adapter.setModel = async () => longRefusal;
        repliesBefore = harness.replies.length;
        await harness.tapButton(picker, callbackData);
        const toast = harness.fakeTelegram.callbackAnswers.at(-1) ?? '';
        assert.ok(toast.length <= 200 && toast.endsWith('…') && `Error: ${longRefusal}`.startsWith(toast.slice(0, -1)), `${callbackData}: the start of the refusal fits the toast`);
        assert.equal(harness.replies[repliesBefore]?.text, `Error: ${longRefusal}`, `${callbackData}: the refusal whole, as a message`);
      }
    } finally {
      adapter.setModel = originalSetModel;
    }
  });

  it('a model pick whose toast comes too late (the re-spawn took long) still re-renders the page and posts what follows it', async () => {
    const adapter = getThreadAdapter(harness.key);
    const originalSetModel = adapter.setModel?.bind(adapter);
    assert.ok(originalSetModel);
    adapter.setModel = async () => null; // the backend accepted the pick
    harness.fakeTelegram.isCallbackAnswerExpired = true;
    try {
      await harness.runCommand('model');
      const picker = harness.replies.at(-1)?.messageId;
      assert.ok(picker);
      const pageEditsBefore = harness.edits.length;
      await harness.tapButton(picker, 'mdl_0_1');
      assert.ok(harness.edits.length > pageEditsBefore, 'the picker page was re-rendered with the ✓ on the model just picked');
      // The legacy button posts the backend's own confirmation after the toast.
      const repliesBefore = harness.replies.length;
      await harness.tapButton(picker, 'model_sonnet');
      assert.ok(harness.replies.length > repliesBefore, 'the confirmation after the toast was posted');
    } finally {
      harness.fakeTelegram.isCallbackAnswerExpired = false;
      adapter.setModel = originalSetModel;
    }
  });

  it('a provider hide / show tap whose toast is refused still stores the filter and re-renders the provider level', async () => {
    const provider = getThreadAdapter(harness.key).label;
    harness.fakeTelegram.isCallbackAnswerExpired = true;
    try {
      await harness.runCommand('model');
      const picker = harness.replies.at(-1)?.messageId;
      assert.ok(picker);
      for (const [callbackData, isHidden] of [['mdlhide_0', true], ['mdlshow_0', false]] as const) {
        const pageEditsBefore = harness.fakeTelegram.listCalls('editMessageText').length;
        await harness.tapButton(picker, callbackData);
        assert.equal(harness.state.getHiddenModelProviders().includes(provider), isHidden, `${callbackData}: the filter was stored`);
        assert.ok(harness.edits.length > pageEditsBefore, `${callbackData}: the provider level was re-rendered after the refused toast`);
      }
    } finally {
      harness.fakeTelegram.isCallbackAnswerExpired = false;
    }
  });

  it('a typed number resolves against the page on screen and always consumes the bare-digit affordance', async () => {
    awaitingModelSelection.add(keyString);
    threadModelLists.set(keyString, ['sonnet', 'opus', 'haiku']);
    await harness.runCommand('model', '3');
    assert.equal(awaitingModelSelection.has(keyString), false, 'a typed pick disarms, or the next plain "3" would be swallowed');
    assert.match(harness.replies.at(-1)?.text ?? '', /Model saved: Haiku/);
    await harness.state.setClaudeModelChoice(harness.key, null);

    await harness.runCommand('model', '99');
    assert.match(harness.replies.at(-1)?.text ?? '', /number|invalid/i, 'an out-of-range number is refused');
  });

  it('/model in General is for all topics: its picker, a tap and «Claude decides»; a topic with a model of its own keeps it', async () => {
    const getGeneralData = () => harness.getKeyboardData(harness.replies.at(-1));
    await harness.asGeneral(async () => {
      await harness.runCommand('model');
      const picker = harness.replies.at(-1);
      assert.equal(picker?.text, '🧠 Model for all topics\nClaude: decides itself\nTopics with a model of their own keep it.\n\nA short name (Opus) moves to the new version when one comes out. An exact version stays.');
      assert.deepEqual(getGeneralData(), [['mdall_fable', 'mdall_opus'], ['mdall_sonnet', 'mdall_haiku'], ['mdlvers', 'mdltype'], ['mdall_-']]);
      assert.equal(harness.getKeyboardLabels(picker).flat().at(-1), 'Claude decides ✓');
      assert.ok(picker?.messageId);

      await harness.tapButton(picker.messageId, 'mdall_opus');
      const answer = harness.replies.at(-1)?.text ?? '';
      assert.match(answer, /^✅ Claude model for all topics: Opus\n/);
      assert.doesNotMatch(answer, /already runs on it/, 'General has no agent running');
      assert.ok(harness.getKeyboardLabels(harness.edits.at(-1)).flat().includes('Opus ✓'));
    });
    assert.equal(harness.state.getClaudeModel(harness.key), 'opus', 'a topic with no choice follows');

    await harness.state.setClaudeModelChoice(harness.key, 'haiku');
    await harness.asGeneral(() => harness.runCommand('model', 'sonnet'));
    assert.equal(harness.state.getClaudeModel(harness.key), 'haiku', 'a choice made in the topic stays');
    assert.equal(harness.state.getTopicDefaults().claudeModel, 'sonnet');

    const picker = harness.replies.at(-1)?.messageId;
    assert.ok(picker);
    await harness.asGeneral(() => harness.tapButton(picker, 'mdall_-'));
    assert.equal(harness.state.getTopicDefaults().claudeModel, undefined);
    assert.equal(harness.replies.at(-1)?.text, '✅ Claude for all topics: Claude picks the model itself. New conversations run the one it picks, started ones keep theirs.');
    await harness.state.setClaudeModelChoice(harness.key, null);
  });

  it('a topic\'s /model says where its model comes from and takes General\'s again; a tap of General\'s buttons from a topic is refused', async () => {
    await harness.asGeneral(() => harness.runCommand('model', 'sonnet'));
    await harness.runCommand('model', 'opus');
    await harness.runCommand('model');
    const picker = harness.replies.at(-1);
    assert.match(picker?.text ?? '', /Opus — set for this topic/);
    assert.equal(harness.getKeyboardLabels(picker).flat().at(-1), 'As in General (Sonnet)');
    assert.ok(harness.getKeyboardLabels(picker).flat().includes('Opus ✓'));
    assert.ok(picker?.messageId);

    await harness.tapButton(picker.messageId, 'mdl_0_1');
    await harness.tapButton(picker.messageId, 'mdsame');
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'As in General');
    assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, undefined);
    assert.equal(harness.state.getClaudeModel(harness.key), 'sonnet');
    assert.equal(harness.replies.at(-1)?.text, 'Model saved: Sonnet — applies on next agent start.');
    assert.match(harness.edits.at(-1)?.text ?? '', /Sonnet — as in General/);
    assert.equal(harness.getKeyboardLabels(harness.edits.at(-1)).flat().at(-1), 'As in General (Sonnet) ✓');

    await harness.tapButton(picker.messageId, 'mdall_fable');
    assert.equal(harness.state.getTopicDefaults().claudeModel, 'sonnet', 'only General sets the model for all topics');
    await harness.asGeneral(() => harness.state.setClaudeModelForAllTopics(harness.generalKey, null));
  });

  describe('an exact Claude version', () => {
    const versions = { fable: 'claude-fable-5-2', opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5' };
    const getEditLabels = (): string[] => harness.getKeyboardLabels(harness.edits.at(-1)).flat();
    const openScreen = async (): Promise<number> => {
      await harness.runCommand('model');
      const messageId = harness.replies.at(-1)?.messageId;
      assert.ok(messageId);
      return messageId;
    };
    const type = (text: string, replyToMessageId: number | null = null, key = harness.key): Promise<boolean> =>
      typedSteps.takeText(key, { text, senderId: harnessOperator.id, replyToMessageId, isForwarded: false });

    before(() => { harness.state.setClaudeModels({ accounts: { default: { claudeCodeVersion: '2.1.358', isOtherProvider: false, versions } }, seen: [] }); });
    after(() => { harness.state.setClaudeModels({ accounts: {}, seen: [] }); });
    beforeEach(async () => {
      await typedSteps.end(harness.key);
      await harness.state.setClaudeModelChoice(harness.key, null);
      await harness.state.setClaudeModelForAllTopics(harness.generalKey, null);
      harness.edits.length = 0;
    });

    it('is picked from the list of versions, and the short name of the same model stays another pick', async () => {
      const screen = await openScreen();
      assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)).slice(0, 2), [['Fable · now 5.2', 'Opus · now 5.6'], ['Sonnet · now 5.6', 'Haiku · now 5.5']]);
      assert.equal(modelProviders.checkIsNumberedModelPickArmed(harness.key), true);

      await harness.tapButton(screen, 'mdlvers');
      assert.ok(getEditLabels().includes('Opus 5.5') && getEditLabels().at(-1) === '⬅️ Back', getEditLabels().join());
      assert.equal(modelProviders.checkIsNumberedModelPickArmed(harness.key), false, 'the list of versions has no numbers: «3» is the agent\'s again');

      await harness.tapButton(screen, 'mdlv_claude-opus-5-6');
      assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, 'claude-opus-5-6');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'Model: Opus 5.6');
      assert.match(harness.replies.at(-1)?.text ?? '', /^Model saved: Opus 5\.6 — applies on next agent start\./);
      assert.equal(harness.edits.at(-1)?.messageId, screen);
      assert.match(harness.edits.at(-1)?.text ?? '', /^🧠 Model: Opus 5\.6 — set for this topic\n/);
      assert.deepEqual(getEditLabels().filter((label) => label.includes('✓')), ['Other version: Opus 5.6 ✓']);

      await harness.tapButton(screen, 'mdl_0_1');
      assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, 'opus');
      assert.match(harness.edits.at(-1)?.text ?? '', /^🧠 Model: Opus 5\.6 — set for this topic\n/, 'the same model runs');
      assert.deepEqual(getEditLabels().filter((label) => label.includes('✓')), ['Opus · now 5.6 ✓']);
    });

    it('an older /model message turns off its own numbers alone: those of the newer list still pick, until a model is picked', async () => {
      const older = await openScreen();
      const newer = await openScreen();
      for (const data of ['mdlvers', 'mdlmain']) {
        await harness.tapButton(older, data);
        assert.equal(modelProviders.checkIsNumberedModelPickArmed(harness.key), true, data);
      }
      await harness.tapButton(older, 'mdl_0_1');
      assert.equal(modelProviders.checkIsNumberedModelPickArmed(harness.key), false, 'a model is picked: a digit is the agent\'s again');
      await openScreen();
      await harness.tapButton(newer, 'mdltype');
      assert.equal(modelProviders.checkIsNumberedModelPickArmed(harness.key), false, 'the next text is a name');
    });

    it('a pick by number moves the ✓ in the list it was read from, and takes the numbers off; one that is refused leaves the list as it was', async () => {
      const older = await openScreen();
      const screen = await openScreen();
      await modelProviders.applyNumberedModelPick(harness.key, 2);
      assert.deepEqual(harness.edits.map(({ messageId }) => messageId), [screen], 'the newer list alone');
      assert.notEqual(older, screen);
      assert.match(harness.edits.at(-1)?.text ?? '', /^🧠 Model: Opus 5\.6 — set for this topic\n/);
      assert.doesNotMatch(harness.edits.at(-1)?.text ?? '', /send a number/);
      assert.deepEqual(getEditLabels().filter((label) => label.includes('✓')), ['Opus · now 5.6 ✓']);
      assert.match(harness.replies.at(-1)?.text ?? '', /^Model saved: Opus/);

      await harness.runCommand('model', '4');
      assert.deepEqual(harness.edits.map(({ messageId }) => messageId), [screen, screen], 'the list still stands for a number after the command');
      assert.deepEqual(getEditLabels().filter((label) => label.includes('✓')), ['Haiku · now 5.5 ✓']);

      await harness.runCommand('model', '9');
      assert.equal(harness.edits.length, 2);
    });

    it('General\'s model refused on the topic\'s account: the screens say what runs there, and «As in General» is that', async () => {
      const refuse = (models: string[]): void => {
        harness.state.setClaudeModels({ accounts: { default: { claudeCodeVersion: '2.1.358', isOtherProvider: false, versions } }, seen: [] });
        for (const model of models) harness.state.noteClaudeModelRefusal('default', model);
      };
      await harness.state.setClaudeModelForAllTopics(harness.generalKey, 'sonnet');
      await harness.state.setClaudeModelForAllTopics(harness.generalKey, 'claude-opus-4-7');
      refuse(['claude-opus-4-7']);
      try {
        await openScreen();
        const screen = harness.replies.at(-1);
        assert.match(screen?.text ?? '', /^🧠 Model: Sonnet 5\.6 — instead of Opus 4\.7 from General, which does not work on this account\n/);
        assert.deepEqual(harness.getKeyboardLabels(screen).flat().filter((label) => label.includes('✓')), ['As in General (Sonnet) ✓']);
        await harness.asGeneral(async () => {
          await openScreen();
          assert.match(harness.replies.at(-1)?.text ?? '', /\nClaude: Opus 4\.7\nOn the account Main it does not work\. Topics there: Sonnet\.\n/);
        });
        refuse(['claude-opus-4-7', 'sonnet']);
        await openScreen();
        assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)).at(-1), ['As in General (Claude decides) ✓']);
        await harness.state.setClaudeModelChoice(harness.key, 'haiku');
        await harness.state.setClaudeModelChoice(harness.key, 'claude-opus-4-6');
        refuse(['claude-opus-4-7', 'claude-opus-4-6']);
        const own = await openScreen();
        const ownScreen = harness.replies.at(-1);
        assert.match(ownScreen?.text ?? '', /^🧠 Model: Haiku 5\.5 — instead of your Opus 4\.6, which does not work on this account\n/);
        assert.deepEqual(harness.getKeyboardLabels(ownScreen).flat().filter((label) => label.includes('✓')), ['Haiku · now 5.5 ✓']);
        await harness.tapButton(own, 'mdsame');
        assert.match(harness.replies.at(-1)?.text ?? '', /^Model saved: Sonnet — applies on next agent start/);
        assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, undefined);
      } finally {
        refuse([]);
      }
    });

    it('«Back» of the versions gives the first screen, its numbers off', async () => {
      const screen = await openScreen();
      await harness.tapButton(screen, 'mdlvers');
      await harness.tapButton(screen, 'mdlmain');
      assert.equal(getEditLabels()[0], 'Fable · now 5.2');
      assert.doesNotMatch(harness.edits.at(-1)?.text ?? '', /send a number/);
      assert.equal(modelProviders.checkIsNumberedModelPickArmed(harness.key), false);
    });

    it('is typed as a person says it; the numbers are off while the bot waits', async () => {
      const screen = await openScreen();
      await harness.tapButton(screen, 'mdltype');
      assert.match(harness.edits.at(-1)?.text ?? '', /^⌨️ Send the model's name/);
      assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [['mdlmain']]);
      assert.equal(modelProviders.checkIsNumberedModelPickArmed(harness.key), false);

      assert.equal(await type('5.5'), true);
      assert.match(harness.replies.at(-1)?.text ?? '', /^That is not a model name, and the agent did not get it\./);
      assert.equal(await type('Opus 5.5'), true);
      assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, 'claude-opus-5-5');
      assert.deepEqual(getEditLabels().filter((label) => label.includes('✓')), ['Other version: Opus 5.5 ✓']);
      assert.match(harness.replies.at(-1)?.text ?? '', /^Model saved: Opus 5\.5 — applies on next agent start\./);
    });

    it('a typed name the bot does not know is taken from a reply to the prompt, with the line that says so', async () => {
      const screen = await openScreen();
      await harness.tapButton(screen, 'mdltype');
      assert.equal(await type('team-prod', screen), true);
      assert.ok(harness.replies.at(-1)?.text.endsWith(unknownModelLine), harness.replies.at(-1)?.text);
      assert.deepEqual(getEditLabels().filter((label) => label.includes('✓')), ['Type a name: team-prod ✓']);
    });

    it('Cancel, words for the agent and a pick on another screen end the typing, the buttons back', async () => {
      const screen = await openScreen();
      await harness.tapButton(screen, 'mdltype');
      await harness.tapButton(screen, 'mdlmain');
      assert.equal(getEditLabels()[0], 'Fable · now 5.2');
      assert.equal(typedSteps.checkIsAwaited(), false);

      await harness.tapButton(screen, 'mdltype');
      assert.equal(await type('now fix the failing test'), false);
      await new Promise(setImmediate);
      assert.equal(getEditLabels()[0], 'Fable · now 5.2');

      await harness.tapButton(screen, 'mdltype');
      const other = await openScreen();
      await harness.tapButton(other, 'mdl_0_1');
      assert.equal(typedSteps.checkIsAwaited(), false);
      assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, 'opus');
    });

    it('in General it is the model of all topics, picked or typed', async () => {
      await harness.asGeneral(async () => {
        const screen = await openScreen();
        await harness.tapButton(screen, 'mdlvers');
        await harness.tapButton(screen, 'mdlv_claude-opus-5-5');
        assert.equal(harness.state.getTopicDefaults().claudeModel, 'claude-opus-5-5');
        assert.match(harness.replies.at(-1)?.text ?? '', /^✅ Claude model for all topics: Opus 5\.5\n/);
        assert.match(harness.edits.at(-1)?.text ?? '', /\nClaude: Opus 5\.5\n/);
        assert.deepEqual(getEditLabels().filter((label) => label.includes('✓')), ['Other version: Opus 5.5 ✓']);

        await harness.tapButton(screen, 'mdltype');
        assert.equal(await type('sonnet 4.6', null, harness.generalKey), true);
        assert.equal(harness.state.getTopicDefaults().claudeModel, 'claude-sonnet-4-6');
        assert.deepEqual(getEditLabels().filter((label) => label.includes('✓')), ['Other version: Sonnet 4.6 ✓']);
      });
      await harness.runCommand('model');
      assert.match(harness.replies.at(-1)?.text ?? '', /^🧠 Model: Sonnet 4\.6 — as in General\n/);
      assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)).flat().filter((label) => label.includes('✓')), ['As in General (Sonnet 4.6) ✓']);
    });

    it('an account behind a gateway shows no version and offers none', async () => {
      harness.state.setClaudeModels({ accounts: { default: { claudeCodeVersion: '2.1.358', isOtherProvider: true, versions: {} } }, seen: [] });
      try {
        await openScreen();
        assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)).slice(0, 3), [['Fable', 'Opus'], ['Sonnet', 'Haiku'], ['Type a name']]);
      } finally {
        harness.state.setClaudeModels({ accounts: { default: { claudeCodeVersion: '2.1.358', isOtherProvider: false, versions } }, seen: [] });
      }
    });

    it('the buttons of a Claude screen pick nothing once the topic runs another agent', async () => {
      const screen = await openScreen();
      await harness.tapButton(screen, 'mdltype');
      setThreadAdapter(harness.key, terminalAdapterName);
      try {
        assert.equal(await type('Opus 5.5'), false, 'the words go their usual way');
        for (const data of ['mdlv_claude-opus-5-5', 'mdlvers', 'mdlmain', 'mdltype']) {
          await harness.tapButton(screen, data);
          assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), enDict['cb.model_provider_gone'], data);
        }
        assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, undefined);
      } finally {
        setThreadAdapter(harness.key, claudeJsonStreamAdapterName);
      }
    });
  });

  it('General\'s /model names OpenCode\'s account and model for all topics, only while an OpenCode account is connected', async () => {
    const pickerText = async (): Promise<string> => {
      await harness.asGeneral(() => harness.runCommand('model'));
      return harness.replies.at(-1)?.text ?? '';
    };
    hasOpenCodeAccount = true;
    try {
      assert.match(await pickerText(), /\nClaude: decides itself\nOpenCode: not set\n/);
      await harness.state.setOpenCodeForAllTopics(harness.generalKey, { model: 'openai/gpt-5.5' }, []);
      assert.match(await pickerText(), /\nOpenCode: openai · gpt-5\.5 — \/limits\n/);
    } finally {
      hasOpenCodeAccount = false;
      await harness.state.setOpenCodeForAllTopics(harness.generalKey, null, []);
    }
    assert.doesNotMatch(await pickerText(), /OpenCode/);
  });

  it('/model in an OpenCode topic: «As in General» returns account and model together, and a typed pick is the topic\'s own', async () => {
    const adapter = getAdapter('opencode');
    const { setModel, getAvailableModels, getCurrentModel } = adapter;
    let running = 'openai/gpt-5';
    adapter.setModel = async (_key, modelId) => { openCodeCalls.push(`set ${modelId}`); running = modelId; return null; };
    adapter.getAvailableModels = async () => ['openai/gpt-5', 'openai/o3'];
    adapter.getCurrentModel = () => running;
    setThreadAdapter(harness.key, openCodeAdapterName);
    openCodeCalls.length = 0;
    try {
      await harness.state.setOpenCodeForAllTopics(harness.generalKey, { model: 'openai/o3' }, []);
      await harness.runCommand('model');
      const picker = harness.replies.at(-1);
      assert.equal(harness.getKeyboardLabels(picker).flat().at(-1), 'As in General (openai · o3)');
      await harness.tapButton(picker!.messageId!, 'mdsameoc');
      assert.deepEqual(openCodeCalls, ['follow']);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'As in General');

      openCodeCalls.length = 0;
      await harness.runCommand('model', 'openai/o3');
      assert.deepEqual(openCodeCalls, ['adopt', 'set openai/o3', 'keep'], 'what it took from General is recorded before the model changes');
      await harness.runCommand('model');
      assert.match(harness.replies.at(-1)?.text ?? '', /openai\/o3 — as in General/);

      // The same model on another account is not General's choice.
      await harness.state.setOpenCodeForAllTopics(harness.generalKey, { account: 'research', model: 'openai/o3' }, []);
      await harness.runCommand('model');
      assert.doesNotMatch(harness.replies.at(-1)?.text ?? '', /as in General/);

      // A name a phone would cut stands in the message, and the button keeps its words.
      await harness.state.setOpenCodeForAllTopics(harness.generalKey, { model: 'openrouter/deepseek/deepseek-v4-flash-latest' }, []);
      await harness.runCommand('model');
      assert.equal(harness.getKeyboardLabels(harness.replies.at(-1)).flat().at(-1), '↩ As in General');
      assert.match(harness.replies.at(-1)?.text ?? '', /\nIn General: openrouter · deepseek\/deepseek-v4-flash-latest\n/);

      await harness.state.setOpenCodeForAllTopics(harness.generalKey, { account: 'research', model: 'openai/o3' }, []);
      topicOpenCodeLogin = 'research';
      await harness.runCommand('model');
      assert.match(harness.replies.at(-1)?.text ?? '', /openai\/o3 — as in General/, 'also with nothing recorded for the topic itself');
    } finally {
      topicOpenCodeLogin = undefined;
      Object.assign(adapter, { setModel, getAvailableModels, getCurrentModel });
      setThreadAdapter(harness.key, claudeJsonStreamAdapterName);
      await harness.state.setOpenCodeForAllTopics(harness.generalKey, null, []);
    }
  });

  /** Runs `act` in an OpenCode topic whose login «research» offers two models, whatever each model is told to run. */
  async function runInOpenCodeTopic(act: () => Promise<void>): Promise<void> {
    const adapter = getAdapter('opencode');
    const { setModel, getAvailableModels, getCurrentModel, setEffort } = adapter;
    let running = 'openai/gpt-5';
    adapter.setModel = async (_key, modelId) => { openCodeCalls.push(`set ${modelId}`); running = modelId; return null; };
    // The other account lists its models in another order: a position on the page means another model there.
    adapter.getAvailableModels = async () => (topicOpenCodeLogin === 'research' ? ['openai/gpt-5', 'openai/o3'] : ['openai/gpt-5', 'openai/gpt-9', 'openai/o3']);
    adapter.getCurrentModel = () => running;
    adapter.setEffort = async (_key, level) => { openCodeCalls.push(`effort ${level}`); return { status: 'applied' }; };
    setThreadAdapter(harness.key, openCodeAdapterName);
    topicOpenCodeLogin = 'research';
    openCodeCalls.length = 0;
    try {
      await act();
    } finally {
      topicOpenCodeLogin = undefined;
      openCodeMoveStatus = 'moved';
      wakeBeforePick = async () => null;
      Object.assign(adapter, { setModel, getAvailableModels, getCurrentModel, setEffort });
      setThreadAdapter(harness.key, claudeJsonStreamAdapterName);
    }
  }

  it('a model is picked on the account whose models the person was shown, also when General\'s change moved the topic meanwhile', async () => {
    await runInOpenCodeTopic(async () => {
      const openPage = async (): Promise<number> => {
        topicOpenCodeLogin = 'research';
        await harness.runCommand('model');
        openCodeCalls.length = 0;
        return harness.replies.at(-1)!.messageId!;
      };
      const drawn = await openPage();
      topicOpenCodeLogin = 'general';
      await harness.tapButton(drawn, 'mdl_0_1');
      assert.deepEqual(openCodeCalls, ['adopt', 'move research openai/o3', 'keep'], 'a tap on an older page');
      assert.equal(harness.replies.at(-1)?.text, 'the move is moved');

      await openPage();
      topicOpenCodeLogin = 'general';
      await harness.runCommand('model', '2');
      assert.deepEqual(openCodeCalls, ['adopt', 'move research openai/o3', 'keep'], 'a typed number');

      // The move lands while the pick wakes the conversation.
      topicOpenCodeLogin = 'research';
      openCodeCalls.length = 0;
      wakeBeforePick = async () => { topicOpenCodeLogin = 'general'; return null; };
      await harness.runCommand('model', 'openai/o3');
      assert.deepEqual(openCodeCalls, ['adopt', 'move research openai/o3', 'keep'], 'a typed name');

      topicOpenCodeLogin = 'research';
      wakeBeforePick = async () => null;
      openCodeCalls.length = 0;
      await harness.runCommand('model', 'openai/o3');
      assert.deepEqual(openCodeCalls, ['adopt', 'set openai/o3', 'keep'], 'a topic that stayed is not moved');
    });
  });

  it('a pick by number moves the ✓ on the page of models it was read from: the first page, and one a tap opened', async () => {
    await runInOpenCodeTopic(async () => {
      const getMarked = (): string[] => harness.getKeyboardLabels(harness.edits.at(-1)).flat().filter((label) => label.includes('✓'));
      await harness.runCommand('model');
      const picker = harness.replies.at(-1)!.messageId!;
      harness.edits.length = 0;
      await harness.runCommand('model', '2');
      assert.deepEqual(harness.edits.map(({ messageId }) => messageId), [picker]);
      assert.deepEqual(getMarked(), ['o3 ✓']);
      assert.doesNotMatch(harness.edits.at(-1)?.text ?? '', /^2\. /m);

      // The numbers go to the page a tap opened last, whichever message it is in.
      await harness.runCommand('model');
      await harness.tapButton(picker, 'mdlp_0_0');
      harness.edits.length = 0;
      await modelProviders.applyNumberedModelPick(harness.key, 1);
      assert.deepEqual(harness.edits.map(({ messageId }) => messageId), [picker]);
      assert.deepEqual(getMarked(), ['gpt-5 ✓']);

      topicOpenCodeLogin = 'research';
      await harness.runCommand('model');
      harness.edits.length = 0;
      openCodeMoveStatus = 'refused';
      topicOpenCodeLogin = 'general';
      await harness.runCommand('model', '2');
      assert.equal(harness.replies.at(-1)?.text, 'the move is refused');
      assert.equal(harness.edits.length, 0, 'nothing was picked');
    });
  });

  it('a pick that goes back to the shown account only after the turn is not kept yet; one it cannot make is refused', async () => {
    await runInOpenCodeTopic(async () => {
      for (const [status, calls] of [['deferred', ['adopt', 'move research openai/o3']], ['refused', ['adopt', 'move research openai/o3']]] as const) {
        topicOpenCodeLogin = 'research';
        await harness.runCommand('model');
        const drawn = harness.replies.at(-1)!.messageId!;
        openCodeCalls.length = 0;
        openCodeMoveStatus = status;
        topicOpenCodeLogin = 'general';
        await harness.tapButton(drawn, 'mdl_0_1');
        assert.deepEqual(openCodeCalls, calls, status);
        const said = status === 'refused' ? harness.fakeTelegram.callbackAnswers.at(-1) : harness.replies.at(-1)?.text;
        assert.equal(said, status === 'refused' ? 'Error: the move is refused' : 'the move is deferred');
      }
    });
  });

  it('a pick that waits behind a running command says nothing after the offer to switch now, typed or tapped, and is not kept yet', async () => {
    await runInOpenCodeTopic(async () => {
      topicOpenCodeLogin = 'research';
      await harness.runCommand('model');
      const drawn = harness.replies.at(-1)!.messageId!;
      const repliesBefore = harness.replies.length;
      openCodeCalls.length = 0;
      openCodeMoveStatus = 'asked';
      topicOpenCodeLogin = 'general';
      await harness.tapButton(drawn, 'mdl_0_1');
      assert.deepEqual(openCodeCalls, ['adopt', 'move research openai/o3']);
      wakeBeforePick = async () => { topicOpenCodeLogin = 'general'; return null; };
      topicOpenCodeLogin = 'research';
      await harness.runCommand('model', 'openai/o3');
      assert.equal(openCodeCalls.length, 4);
      assert.equal(harness.replies.length, repliesBefore);
    });
  });

  it('a move of the topic under way hears of every pick of a Claude model: made, refused, «As in General», and General\'s ahead of its change', async () => {
    modelPicks.length = 0;
    await harness.runCommand('model', 'opus');
    await harness.runCommand('model', 'please take opus');
    assert.deepEqual(modelPicks.splice(0), ['begun', 'made', 'begun', 'refused']);

    await harness.runCommand('model');
    const picker = harness.replies.at(-1)?.messageId;
    assert.ok(picker);
    await harness.tapButton(picker, 'mdsame');
    assert.deepEqual(modelPicks.splice(0), ['begun', 'made']);

    await harness.asGeneral(() => harness.runCommand('model', 'sonnet'));
    assert.deepEqual(modelPicks.splice(0), ['begun', 'for all, over none', 'made']);
    await harness.asGeneral(() => harness.state.setClaudeModelForAllTopics(harness.generalKey, null));
  });

  it('a model or effort pick holds General\'s pending move back from its wake on', async () => {
    await runInOpenCodeTopic(async () => {
      const heldAtWake: boolean[] = [];
      wakeBeforePick = async () => { heldAtWake.push(openCodePicksUnderWay > 0); return null; };
      await harness.runCommand('model', 'openai/o3');
      await harness.runCommand('effort', 'high');
      assert.deepEqual(heldAtWake, [true, true]);
      assert.equal(openCodePicksUnderWay, 0);
    });
  });

  it('a model that left the account\'s list since the page was drawn is not picked', async () => {
    await runInOpenCodeTopic(async () => {
      await harness.runCommand('model');
      const drawn = harness.replies.at(-1)!.messageId!;
      openCodeCalls.length = 0;
      getAdapter('opencode').getAvailableModels = async () => ['openai/gpt-5'];
      await harness.tapButton(drawn, 'mdl_0_1');
      assert.deepEqual(openCodeCalls, []);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), enDict['cb.model_provider_gone']);
    });
  });

  it('a page drawn for OpenCode picks nothing once the topic runs Claude', async () => {
    await runInOpenCodeTopic(async () => {
      await harness.runCommand('model');
      const drawn = harness.replies.at(-1)!.messageId!;
      setThreadAdapter(harness.key, claudeJsonStreamAdapterName);
      openCodeCalls.length = 0;
      await harness.tapButton(drawn, 'mdl_0_1');
      assert.deepEqual(openCodeCalls, []);
      assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, undefined);
    });
  });

  it('a Claude model the bot does not know is taken with no agent running and in General, and the answer says so', async () => {
    await harness.runCommand('model', 'gpt-9');
    const topicAnswer = harness.replies.at(-1)?.text ?? '';
    assert.match(topicAnswer, /^Model saved: gpt-9 — applies on next agent start\.\n/);
    assert.ok(topicAnswer.endsWith(`\n${unknownModelLine}`), topicAnswer);
    assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, 'gpt-9');
    await harness.asGeneral(async () => {
      await harness.runCommand('model', 'gpt-9');
      const answer = harness.replies.at(-1)?.text ?? '';
      assert.match(answer, /^✅ Claude model for all topics: gpt-9\n/);
      assert.ok(answer.endsWith(`\n${unknownModelLine}`), answer);
      assert.equal(harness.state.getTopicDefaults().claudeModel, 'gpt-9');
    });
    await harness.state.setClaudeModelForAllTopics(harness.generalKey, null);
    await harness.state.setClaudeModelChoice(harness.key, null);
  });

  it('`provider/model` typed in General points to /limits while an OpenCode account is connected; without one it is a Claude model', async () => {
    await harness.asGeneral(async () => {
      hasOpenCodeAccount = true;
      try {
        await harness.runCommand('model', 'openai/gpt-5.5');
        assert.equal(harness.replies.at(-1)?.text, 'OpenCode for all topics is chosen in /limits.');
        assert.equal(harness.state.getTopicDefaults().claudeModel, undefined);
        await harness.runCommand('model', bedrockArn);
        assert.equal(harness.state.getTopicDefaults().claudeModel, bedrockArn, 'a slash of Bedrock\'s own');
      } finally {
        hasOpenCodeAccount = false;
      }
      await harness.runCommand('model', 'team/prod');
      assert.equal(harness.state.getTopicDefaults().claudeModel, 'team/prod');
    });
    await harness.state.setClaudeModelForAllTopics(harness.generalKey, null);
  });

  /** Runs `act` with a live Claude agent in the topic; resolves to the models that agent was told to run. */
  async function recordAppliedModels(act: () => Promise<void>): Promise<string[]> {
    const adapter = getThreadAdapter(harness.key);
    assert.ok(adapter instanceof ClaudeJsonStreamAdapter);
    adapter['sessions'].set(keyString, createStreamSessionFixture({ key: harness.key, model: 'opus' }));
    const applied: string[] = [];
    const originalSetModel = adapter.setModel;
    adapter.setModel = async (_key, modelId) => {
      applied.push(modelId);
      return null;
    };
    try {
      await act();
    } finally {
      adapter.setModel = originalSetModel;
      adapter['sessions'].delete(keyString);
      await harness.state.setClaudeModelChoice(harness.key, null);
    }
    return applied;
  }

  it('a running Claude is told to run a model the bot does not know, and the answer says so', async () => {
    const applied = await recordAppliedModels(async () => {
      await harness.runCommand('model', 'team-prod');
      const answer = harness.replies.at(-1)?.text ?? '';
      assert.match(answer, /^🧠 Model set to: /);
      assert.ok(answer.endsWith(`\n${unknownModelLine}`), answer);
      assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, 'team-prod');
    });
    assert.deepEqual(applied, ['team-prod']);
  });

  it('a name Claude Code or a cloud provider has for a model is taken without that line, in a topic and in General', async () => {
    const claudeModelNames = [
      'default', 'best', 'opus', 'sonnet[1m]', 'claude-opus-5-5', 'claude-sonnet-4-5@20250929', 'us.anthropic.claude-opus-4-8-v1:0', 'claude-3-5-sonnet-20241022', 'claude-haiku-4-5', bedrockArn,
    ];
    const applied = await recordAppliedModels(async () => {
      for (const model of claudeModelNames) {
        await harness.runCommand('model', model);
        assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, model);
        assert.ok(!harness.replies.at(-1)?.text.includes(unknownModelLine), model);
      }
    });
    assert.deepEqual(applied, claudeModelNames);
    await harness.asGeneral(async () => {
      for (const model of claudeModelNames) {
        await harness.runCommand('model', model);
        assert.equal(harness.state.getTopicDefaults().claudeModel, model);
        assert.ok(!harness.replies.at(-1)?.text.includes(unknownModelLine), model);
      }
    });
    await harness.state.setClaudeModelForAllTopics(harness.generalKey, null);
  });

  it('the model page names a model for the next start only when the agent was not started with it, whatever id it reports', async () => {
    const adapter = getThreadAdapter(harness.key);
    assert.ok(adapter instanceof ClaudeJsonStreamAdapter);
    adapter['sessions'].set(keyString, createStreamSessionFixture({ key: harness.key, model: 'default', reportedModel: 'claude-opus-5-5' }));
    try {
      await harness.state.setClaudeModelChoice(harness.key, 'default');
      await harness.runCommand('model');
      assert.match(harness.replies.at(-1)?.text ?? '', /Opus 5\.5 — set for this topic/);
      await harness.state.setClaudeModelChoice(harness.key, 'haiku');
      await harness.runCommand('model');
      assert.match(harness.replies.at(-1)?.text ?? '', /Haiku — set for this topic \(from the next start; still Opus 5\.5 now\)/);
      assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)).flat().filter((label) => label.includes('✓')), ['Haiku ✓'], 'the mark is on the chosen model');
    } finally {
      adapter['sessions'].delete(keyString);
      await harness.state.setClaudeModelChoice(harness.key, null);
    }
  });

  it('a Claude name with a typo, or one a gateway writes with a slash, is taken with that line, in a topic and in General', async () => {
    const unknownNames = ['claude-sonet', 'claude-opuss-5', 'claude-', 'anthropic/claude-opus-5-5'];
    const applied = await recordAppliedModels(async () => {
      for (const model of unknownNames) {
        await harness.runCommand('model', model);
        assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, model);
        assert.ok(harness.replies.at(-1)?.text.endsWith(`\n${unknownModelLine}`), model);
      }
    });
    assert.deepEqual(applied, unknownNames);
    await harness.asGeneral(async () => {
      for (const model of unknownNames) {
        await harness.runCommand('model', model);
        assert.equal(harness.state.getTopicDefaults().claudeModel, model);
        assert.ok(harness.replies.at(-1)?.text.endsWith(`\n${unknownModelLine}`), model);
      }
    });
    await harness.state.setClaudeModelForAllTopics(harness.generalKey, null);
  });

  it('a name with a space is no model name: refused in a topic on Claude and in General, nothing chosen', async () => {
    const refusal = 'A model name has no spaces — nothing was changed. Pick one: /model.';
    const applied = await recordAppliedModels(async () => {
      await harness.runCommand('model', 'sonnet please');
      assert.equal(harness.replies.at(-1)?.text, refusal);
      assert.equal(harness.state.getTopicChoices(harness.key).claudeModel, undefined);
    });
    assert.deepEqual(applied, []);
    await harness.asGeneral(async () => {
      await harness.runCommand('model', 'claude opus please');
      assert.equal(harness.replies.at(-1)?.text, refusal);
      assert.equal(harness.state.getTopicDefaults().claudeModel, undefined);
    });
  });

  it('General\'s own idle agent takes the model for all topics at once; a working one is left alone', async () => {
    const adapter = getThreadAdapter(harness.generalKey);
    assert.ok(adapter instanceof ClaudeJsonStreamAdapter);
    const generalKeyString = keyToString(harness.generalKey);
    const session = createStreamSessionFixture({ key: harness.generalKey, model: 'opus' });
    adapter['sessions'].set(generalKeyString, session);
    const applied: string[] = [];
    const originalSetModel = adapter.setModel;
    adapter.setModel = async (_key, modelId) => {
      applied.push(modelId);
      return null;
    };
    try {
      await harness.asGeneral(() => harness.runCommand('model', 'sonnet'));
      assert.deepEqual(applied, ['sonnet']);
      assert.match(harness.replies.at(-1)?.text ?? '', /\nThe agent in General already runs on it\.$/);

      await harness.asGeneral(() => harness.runCommand('model', 'claude-sonet'));
      assert.deepEqual(applied.splice(1), ['claude-sonet']);
      assert.doesNotMatch(harness.replies.at(-1)?.text ?? '', /already runs on it/, 'nobody knows yet whether it can run');

      session.isBusy = true;
      await harness.asGeneral(() => harness.runCommand('model', 'haiku'));
      assert.deepEqual(applied, ['sonnet'], 'a turn is not cut short');
      assert.doesNotMatch(harness.replies.at(-1)?.text ?? '', /already runs on it/);
    } finally {
      adapter.setModel = originalSetModel;
      adapter['sessions'].delete(generalKeyString);
      await harness.state.setClaudeModelForAllTopics(harness.generalKey, null);
    }
  });

  describe('a change Claude has to start again for, and it does not start', () => {
    const startError = new ClaudeStartError('Failed to start Claude stream session: claude never wrote its pid file', null);
    const stoppedNote = 'The agent is stopped now. Your next message starts it again with the settings from before.';
    const modelNotice = (model: string) => `⚠️ The model was not changed to ${model}: Claude did not start\n${stoppedNote}`;
    const effortNotice = (level: string) => `⚠️ The effort was not changed to ${level}: Claude did not start\n${stoppedNote}`;

    /** Run `act` with a live agent in the topic whose process does not come up again, as `replaceSessionProcess` leaves it. */
    async function withFailingRestart(key: SessionKey, act: () => Promise<void>, error: Error = startError): Promise<void> {
      const adapter = getThreadAdapter(key);
      assert.ok(adapter instanceof ClaudeJsonStreamAdapter);
      const originalReplace = adapter['replaceSessionProcess'];
      adapter['sessions'].set(keyToString(key), createStreamSessionFixture({ key, model: 'sonnet', effort: 'xhigh' }));
      adapter['checkIsLiveForRespawn'] = (session) => session.isActive;
      adapter['replaceSessionProcess'] = async (session) => {
        session.isActive = false;
        throw error;
      };
      try {
        await act();
      } finally {
        adapter['replaceSessionProcess'] = originalReplace;
        Reflect.deleteProperty(adapter, 'checkIsLiveForRespawn');
        adapter['sessions'].delete(keyToString(key));
      }
    }

    it('a typed model, a typed number and `/model <n>` are answered with the reason; the topic keeps the model it had', async () => {
      await harness.state.setClaudeModelChoice(harness.key, 'sonnet');
      const picks: Array<() => Promise<void>> = [
        () => harness.runCommand('model', 'opus'),
        () => harness.runCommand('model', '1'),
        () => modelProviders.applyNumberedModelPick(harness.key, 1),
      ];
      try {
        for (const pick of picks) {
          threadModelLists.set(keyString, ['opus']);
          const bannerUpdatesBefore = harness.pinnedStatusUpdateKeys.length;
          await withFailingRestart(harness.key, pick);
          assert.equal(harness.replies.at(-1)?.text, modelNotice('Opus'));
          assert.equal(harness.state.getClaudeModel(harness.key), 'sonnet', 'what did not go through is not kept');
          assert.equal(modelPicks.at(-1), 'refused', 'a move under way does not count it');
          assert.ok(harness.pinnedStatusUpdateKeys.length > bannerUpdatesBefore, 'the banner follows: the agent is stopped');
        }
      } finally {
        await harness.state.setClaudeModelChoice(harness.key, null);
      }
    });

    it('what Claude itself said is told, the step of the start that failed is not', async () => {
      const refusal = new ClaudeStartError('Failed to start Claude stream session: the CLI exited at start: error: unknown option', 'error: unknown option');
      await withFailingRestart(harness.key, () => harness.runCommand('model', 'opus'), refusal);
      assert.equal(harness.replies.at(-1)?.text, `⚠️ The model was not changed to Opus: Claude did not start and said: error: unknown option\n${stoppedNote}`);
    });

    it('a tap on a model is answered, and the topic is told: on the picker\'s button and on the older one', async () => {
      const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'model picker');
      for (const callbackData of ['mdl_0_1', 'model_opus']) {
        const repliesBefore = harness.replies.length;
        await withFailingRestart(harness.key, () => harness.tapButton(picker, callbackData));
        assert.match(harness.fakeTelegram.callbackAnswers.at(-1) ?? '', /^⚠️ The model was not changed to Opus: /, `${callbackData}: the toast`);
        assert.deepEqual(harness.replies.slice(repliesBefore).map((reply) => reply.text), [modelNotice('Opus')], `${callbackData}: the topic`);
        assert.equal(harness.state.getClaudeModel(harness.key), null);
      }
    });

    it('«As in General» of the model: the topic is told and keeps its own model', async () => {
      await harness.state.setClaudeModelForAllTopics(harness.generalKey, 'haiku');
      await harness.state.setClaudeModelChoice(harness.key, 'sonnet');
      const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'model picker');
      try {
        await withFailingRestart(harness.key, () => harness.tapButton(picker, 'mdsame'));
        assert.equal(harness.replies.at(-1)?.text, modelNotice('Haiku'));
        assert.equal(harness.state.getClaudeModel(harness.key), 'sonnet');
      } finally {
        await harness.state.setClaudeModelChoice(harness.key, null);
        await harness.state.setClaudeModelForAllTopics(harness.generalKey, null);
      }
    });

    it('General\'s own agent: the model for all topics is set, and the answer says that the agent there did not start', async () => {
      try {
        await withFailingRestart(harness.generalKey, () => harness.asGeneral(() => harness.runCommand('model', 'opus')));
        const answer = harness.replies.at(-1)?.text ?? '';
        assert.match(answer, /^✅ Claude model for all topics: Opus\n/);
        assert.ok(answer.endsWith('\n⚠️ The agent in General is stopped: Claude did not start\nThe next message there starts it on this model.'), answer);
        assert.equal(harness.state.getTopicDefaults().claudeModel, 'opus');
      } finally {
        await harness.state.setClaudeModelForAllTopics(harness.generalKey, null);
      }
    });

    it('a typed effort and a tapped one are answered with the reason; the topic keeps the effort it had', async () => {
      const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'effort picker');
      for (const ownLevel of ['xhigh', null]) {
        if (ownLevel === null) clearEffortPref(harness.key);
        else saveEffortPref(harness.key, ownLevel);
        try {
          await withFailingRestart(harness.key, () => harness.runCommand('effort', 'low'));
          assert.equal(harness.replies.at(-1)?.text, effortNotice('low'));
          assert.equal(getThreadAdapter(harness.key).getOwnEffort?.(harness.key), ownLevel, 'what did not go through is not kept');

          const repliesBefore = harness.replies.length;
          await withFailingRestart(harness.key, () => harness.tapButton(picker, 'effort_low'));
          assert.match(harness.fakeTelegram.callbackAnswers.at(-1) ?? '', /^⚠️ The effort was not changed to low: /);
          assert.deepEqual(harness.replies.slice(repliesBefore).map((reply) => reply.text), [effortNotice('low')]);
          assert.equal(getThreadAdapter(harness.key).getOwnEffort?.(harness.key), ownLevel);
        } finally {
          clearEffortPref(harness.key);
        }
      }
    });

    it('«As in General» of the effort: the topic is told and keeps its own effort', async () => {
      writeSettingsByHand(JSON.stringify({ defaultEffort: 'low' }));
      saveEffortPref(harness.key, 'xhigh');
      const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'effort picker');
      const repliesBefore = harness.replies.length;
      try {
        await withFailingRestart(harness.key, () => harness.tapButton(picker, effortSameCallback));
        assert.match(harness.fakeTelegram.callbackAnswers.at(-1) ?? '', /^⚠️ The effort was not changed to low: /);
        assert.deepEqual(harness.replies.slice(repliesBefore).map((reply) => reply.text), [effortNotice('low')]);
        assert.equal(getThreadAdapter(harness.key).getOwnEffort?.(harness.key), 'xhigh');
      } finally {
        clearEffortPref(harness.key);
        fs.rmSync(settingsPath, { force: true });
      }
    });

    it('a change that breaks off with the agent still running does not call it stopped', async () => {
      const adapter = getThreadAdapter(harness.key);
      assert.ok(adapter instanceof ClaudeJsonStreamAdapter);
      adapter['sessions'].set(keyString, createStreamSessionFixture({ key: harness.key, model: 'sonnet' }));
      const originalSetModel = adapter.setModel;
      adapter.setModel = async () => { throw new Error('no answer'); };
      try {
        await harness.runCommand('model', 'opus');
        assert.equal(harness.replies.at(-1)?.text, '⚠️ The model was not changed to Opus: no answer');
      } finally {
        adapter.setModel = originalSetModel;
        adapter['sessions'].delete(keyString);
      }
    });
  });

  it('/effort in a topic names the level in force and where it comes from; a pick is saved for the next session, answered, and the picker follows', async () => {
    clearEffortPref(harness.key);
    await harness.runCommand('effort');
    const picker = harness.replies.at(-1);
    assert.equal(picker?.text, '⚙️ Effort in this topic: medium — as in General', 'no pick, no settings.json: the code fallback, as in General');
    assert.deepEqual(harness.getKeyboardData(picker), [
      ['effort_low', 'effort_medium', 'effort_high'],
      ['effort_xhigh', 'effort_max', 'effort_auto'],
      ['effort_ultracode'],
      [effortSameCallback],
    ]);
    assert.deepEqual(harness.getKeyboardLabels(picker).flat().filter((label) => label.includes('✓') || label.startsWith('As in')), ['medium ✓', 'As in General (medium)']);
    assert.ok(picker?.messageId);
    const answersBefore = harness.fakeTelegram.callbackAnswers.length;
    const bannerUpdatesBefore = harness.pinnedStatusUpdateKeys.length;
    await harness.tapButton(picker.messageId, 'effort_high');
    assert.equal(harness.fakeTelegram.callbackAnswers.length, answersBefore + 1);
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), noAgentNotice, 'the notice reaches the user whole, not as an "Error:" cut at 50 characters');
    assert.equal(harness.pinnedStatusUpdateKeys.length, bannerUpdatesBefore + 1, 'a pick that is only stored (no agent running) refreshes the banner like any pick');
    const rerendered = harness.edits.at(-1);
    assert.equal(rerendered?.messageId, picker.messageId, 'the picker the tap came from is edited in place');
    assert.equal(rerendered?.text, '⚙️ Effort in this topic: high — set for this topic');
    assert.ok(harness.getKeyboardLabels(rerendered).flat().includes('high ✓'));
  });

  it('a typed `/effort <level>` with no agent running answers with the notice and refreshes the banner; a refused level leaves it alone', async () => {
    clearEffortPref(harness.key);
    const bannerUpdatesBefore = harness.pinnedStatusUpdateKeys.length;
    await harness.runCommand('effort', 'max');
    assert.equal(harness.replies.at(-1)?.text, noAgentNotice);
    assert.equal(harness.pinnedStatusUpdateKeys.length, bannerUpdatesBefore + 1, 'the pick is stored: the banner follows');

    await harness.runCommand('effort', 'turbo');
    assert.match(harness.replies.at(-1)?.text ?? '', /«turbo» is not valid/);
    assert.equal(harness.pinnedStatusUpdateKeys.length, bannerUpdatesBefore + 1, 'a refusal changes nothing, so the banner is not touched');
    clearEffortPref(harness.key);
  });

  it('a typed `/effort <level>` the backend refuses is a refusal even when the topic already holds that pick: no banner refresh', async () => {
    const adapter = getThreadAdapter(harness.key);
    const originalSetEffort = adapter.setEffort?.bind(adapter);
    assert.ok(originalSetEffort);
    saveEffortPref(harness.key, 'high');
    try {
      adapter.setEffort = async () => ({ status: 'refused', reason: 'This model offers no effort levels.' });
      const bannerUpdatesBefore = harness.pinnedStatusUpdateKeys.length;
      await harness.runCommand('effort', 'high');
      assert.equal(harness.replies.at(-1)?.text, 'This model offers no effort levels.');
      assert.equal(harness.pinnedStatusUpdateKeys.length, bannerUpdatesBefore);
    } finally {
      adapter.setEffort = originalSetEffort;
      clearEffortPref(harness.key);
    }
  });

  it('a notice that does not fit a toast is cut for the toast and posted whole as a message; the banner still follows a stored pick, and not a refusal', async () => {
    clearEffortPref(harness.key);
    await harness.runCommand('effort');
    const picker = harness.replies.at(-1);
    assert.ok(picker?.messageId);
    const adapter = getThreadAdapter(harness.key);
    const originalSetEffort = adapter.setEffort?.bind(adapter);
    assert.ok(originalSetEffort);
    const longNotice = `ℹ️ Level saved. ${'No agent is running, so it will apply on the next start. '.repeat(5)}`.trimEnd();
    assert.ok(longNotice.length > 200, 'precondition: longer than a toast holds');
    try {
      // A stored pick with a long notice:
      adapter.setEffort = async (key, level) => {
        await originalSetEffort(key, level);
        return { status: 'stored', notice: longNotice };
      };
      let repliesBefore = harness.replies.length;
      let bannerUpdatesBefore = harness.pinnedStatusUpdateKeys.length;
      await harness.tapButton(picker.messageId, 'effort_low');
      const storedToast = harness.fakeTelegram.callbackAnswers.at(-1) ?? '';
      assert.ok(storedToast.length <= 200 && storedToast.endsWith('…'), `a toast that fits: ${storedToast.length} characters`);
      assert.ok(longNotice.startsWith(storedToast.slice(0, -1)), 'the toast is the start of the notice');
      assert.equal(harness.replies[repliesBefore]?.text, longNotice, 'the notice whole, as a message');
      assert.equal(harness.pinnedStatusUpdateKeys.length, bannerUpdatesBefore + 1);

      // A refusal with a long text: whole as a message too, nothing stored, the banner untouched:
      clearEffortPref(harness.key);
      const longRefusal = `Level \`low\` cannot be used here. ${'The model offers other levels only. '.repeat(8)}`.trimEnd();
      adapter.setEffort = async () => ({ status: 'refused', reason: longRefusal });
      repliesBefore = harness.replies.length;
      bannerUpdatesBefore = harness.pinnedStatusUpdateKeys.length;
      await harness.tapButton(picker.messageId, 'effort_low');
      assert.equal(harness.replies[repliesBefore]?.text, `Error: ${longRefusal}`, 'the refusal whole too');
      assert.equal(harness.pinnedStatusUpdateKeys.length, bannerUpdatesBefore, 'nothing was stored: the banner is as it was');

      // A short refusal fits the toast: shown whole, no message beside it.
      adapter.setEffort = async () => ({ status: 'refused', reason: 'x'.repeat(120) });
      repliesBefore = harness.replies.length;
      await harness.tapButton(picker.messageId, 'effort_low');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), `Error: ${'x'.repeat(120)}`, 'not cut at 50 characters');
      assert.equal(harness.replies.length, repliesBefore, 'a toast that fits needs no message');

      // A refusal is a refusal even when the thread HAS that very pick from before (a model switched to one without
      // levels, an old picker message): the outcome says so, the stored pick does not make it a pick.
      saveEffortPref(harness.key, 'low');
      assert.equal(adapter.getOwnEffort?.(harness.key), 'low', 'precondition: the topic already holds this pick');
      adapter.setEffort = async () => ({ status: 'refused', reason: 'This model offers no effort levels.' });
      bannerUpdatesBefore = harness.pinnedStatusUpdateKeys.length;
      await harness.tapButton(picker.messageId, 'effort_low');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'Error: This model offers no effort levels.', 'shown as the refusal it is');
      assert.equal(harness.pinnedStatusUpdateKeys.length, bannerUpdatesBefore, 'no banner refresh for a refusal');
    } finally {
      adapter.setEffort = originalSetEffort;
      clearEffortPref(harness.key);
    }
  });

  it('«As in General» drops the topic\'s own pick: the topic follows the instance default again, and the button promises General\'s value', async () => {
    writeSettingsByHand(JSON.stringify({ defaultEffort: 'low' }));
    await getThreadAdapter(harness.key).setEffort?.(harness.key, 'high'); // the topic's own pick
    await harness.runCommand('effort');
    const picker = harness.replies.at(-1);
    assert.equal(picker?.text, '⚙️ Effort in this topic: high — set for this topic', 'the topic\'s own pick wins over the instance default');
    assert.equal(harness.getKeyboardLabels(picker).flat().at(-1), 'As in General (low)');
    assert.ok(picker?.messageId);

    const answersBefore = harness.fakeTelegram.callbackAnswers.length;
    const repliesBefore = harness.replies.length;
    await harness.tapButton(picker.messageId, effortSameCallback);
    assert.equal(harness.fakeTelegram.callbackAnswers.length, answersBefore + 1);
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'As in General: low');
    assert.equal(harness.replies[repliesBefore]?.text, '✅ Effort in this topic follows General again: low');
    assert.equal(harness.edits.at(-1)?.text, '⚙️ Effort in this topic: low — as in General');
    assert.ok(harness.getKeyboardLabels(harness.edits.at(-1)).flat().includes('low ✓'));
    assert.ok(harness.pinnedStatusUpdateKeys.length > 0, 'the banner is refreshed');

    await harness.runCommand('effort');
    assert.equal(harness.replies.at(-1)?.text, '⚙️ Effort in this topic: low — as in General', 'the pick is gone from disk, not just from the screen');
  });

  it('a RUNNING session keeps the level it started with when General moves on: /effort shows it with the next start\'s level, and «As in General» brings the session to the default', async () => {
    fs.writeFileSync(`${settingsPath}.tmp`, JSON.stringify({ defaultEffort: 'low' }));
    fs.renameSync(`${settingsPath}.tmp`, settingsPath);
    const adapter = getThreadAdapter(harness.key);
    assert.ok(adapter instanceof ClaudeJsonStreamAdapter, 'the harness topic runs the default Claude backend');
    const session = createStreamSessionFixture({ key: harness.key, effort: 'xhigh', model: null });
    adapter['sessions'].set(keyString, session);
    const respawns: Array<string | null> = [];
    const originalRespawn = adapter['respawnWithChange'];
    adapter['respawnWithChange'] = async (target, change) => {
      respawns.push(change.effort);
      target.effort = change.effort; // what the re-spawn leaves behind: the process runs the new level
    };
    try {
      await harness.runCommand('effort');
      const picker = harness.replies.at(-1);
      assert.equal(picker?.text, '⚙️ Effort in this topic: low — as in General (from the next start; still xhigh now)');
      assert.deepEqual(harness.getKeyboardLabels(picker).flat().filter((label) => label.includes('✓')), ['low ✓'], 'the ✓ is on the level the text names first');
      assert.equal(harness.getKeyboardLabels(picker).flat().at(-1), 'As in General (low)');
      assert.ok(picker?.messageId);

      await harness.tapButton(picker.messageId, effortSameCallback);
      assert.deepEqual(respawns, ['low'], 'the live process is re-spawned at General\'s value');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'As in General: low');
      assert.equal(harness.edits.at(-1)?.text, '⚙️ Effort in this topic: low — as in General', 'nothing left to hint at');
    } finally {
      adapter['respawnWithChange'] = originalRespawn;
      adapter['sessions'].delete(keyString);
    }
  });

  it('«As in General» tapped while the bot starts the sleeping agent: the agent comes up on General\'s value, not on the pick the start had read', async () => {
    writeSettingsByHand(JSON.stringify({ defaultEffort: 'low' }));
    const adapter = getThreadAdapter(harness.key);
    assert.ok(adapter instanceof ClaudeJsonStreamAdapter, 'the harness topic runs the default Claude backend');
    await adapter.setEffort(harness.key, 'max');
    await harness.runCommand('effort');
    const pickerId = harness.replies.at(-1)?.messageId;
    assert.ok(pickerId);

    const originalSpawn = adapter['spawnSession'];
    const originalRespawn = adapter['respawnWithChange'];
    let finishStart = (): void => {};
    const spawning = new Promise<void>((resolveSpawning) => {
      adapter['spawnSession'] = async (_key, _workDir, _sessionId, options) => {
        const finished = new Promise<void>((resolve) => { finishStart = resolve; });
        resolveSpawning();
        await finished;
        adapter['sessions'].set(keyString, createStreamSessionFixture({ key: harness.key, effort: options.effort, model: null }));
      };
    });
    adapter['respawnWithChange'] = async (target, change) => { target.effort = change.effort; };
    try {
      const started = transitions.run(keyString, () => adapter.startSession(harness.key, os.tmpdir()));
      await spawning;
      const tapped = harness.tapButton(pickerId, effortSameCallback);
      await Promise.race([tapped, new Promise((resolve) => setTimeout(resolve, tapHeadStartMs))]);
      finishStart();
      await Promise.all([started, tapped]);
      assert.deepEqual(adapter.getEffortState(harness.key), { running: 'low', nextStart: 'low' });
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'As in General: low');
    } finally {
      adapter['spawnSession'] = originalSpawn;
      adapter['respawnWithChange'] = originalRespawn;
      adapter['sessions'].delete(keyString);
      clearEffortPref(harness.key);
    }
  });

  it('/effort in General is the instance default: it says so, ✓ marks the current default, and a tap writes settings.json and confirms what that means', async () => {
    fs.rmSync(settingsPath, { force: true });
    harness.isGeneral = true;
    try {
      await harness.runCommand('effort');
      const picker = harness.replies.at(-1);
      assert.equal(
        picker?.text,
        '⚙️ Default effort for all topics: medium\nEvery topic that has no effort of its own runs at this level; topics with their own effort keep it.',
      );
      assert.deepEqual(harness.getKeyboardData(picker), [
        ['effort_low', 'effort_medium', 'effort_high'],
        ['effort_xhigh', 'effort_max', 'effort_auto'],
        ['effort_ultracode'],
      ], 'the Claude levels and no «as in General» button — General has nothing to follow');
      assert.ok(harness.getKeyboardLabels(picker).flat().includes('medium ✓'));
      assert.ok(picker?.messageId);

      const answersBefore = harness.fakeTelegram.callbackAnswers.length;
      const repliesBefore = harness.replies.length;
      const bannerUpdatesBefore = harness.pinnedStatusUpdateKeys.length;
      await harness.tapButton(picker.messageId, 'effort_xhigh');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'Effort: xhigh');
      assert.equal(harness.fakeTelegram.callbackAnswers.length, answersBefore + 1);
      assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'xhigh' });
      assert.equal(getInstanceDefaultEffort(), 'xhigh', 'sessions started from now on read it');
      assert.match(harness.replies[repliesBefore]?.text ?? '', /^✅ Default effort for all topics: xhigh\nTopics with their own effort keep it\. It applies from each topic's next session start or wake-up — running sessions are not restarted\.$/);
      assert.match(harness.edits.at(-1)?.text ?? '', /^⚙️ Default effort for all topics: xhigh\n/);
      assert.ok(harness.getKeyboardLabels(harness.edits.at(-1)).flat().includes('xhigh ✓'));
      assert.equal(harness.pinnedStatusUpdateKeys.length, bannerUpdatesBefore, 'General has no banner to refresh');
    } finally {
      harness.isGeneral = false;
    }
  });

  it('a General effort tap whose toast is refused still confirms the new default and re-renders the picker', async () => {
    fs.rmSync(settingsPath, { force: true });
    harness.isGeneral = true;
    harness.fakeTelegram.isCallbackAnswerExpired = true;
    try {
      await harness.runCommand('effort');
      const picker = harness.replies.at(-1);
      assert.ok(picker?.messageId);
      const repliesBefore = harness.replies.length;
      await harness.tapButton(picker.messageId, 'effort_high');
      assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'high' });
      assert.match(harness.replies[repliesBefore]?.text ?? '', /^✅ Default effort for all topics: high\n/, 'the confirmation after the refused toast was posted');
      assert.ok(harness.getKeyboardLabels(harness.edits.at(-1)).flat().includes('high ✓'), 'the picker was re-rendered with the ✓ on the new default');
    } finally {
      harness.fakeTelegram.isCallbackAnswerExpired = false;
      harness.isGeneral = false;
    }
  });

  it('/effort <level> in General sets the default too; an unknown level is refused and nothing is written', async () => {
    harness.isGeneral = true;
    try {
      await harness.runCommand('effort', 'max');
      assert.match(harness.replies.at(-1)?.text ?? '', /^✅ Default effort for all topics: max\n/);
      assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'max' });

      await harness.runCommand('effort', 'turbo');
      assert.match(harness.replies.at(-1)?.text ?? '', /«turbo» is not valid\. Available: low, medium, high, xhigh, max, auto, ultracode\./);
      assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'max' });
    } finally {
      harness.isGeneral = false;
    }
  });

  it('a General pick keeps the other settings in the file, and replaces a broken one (the tapped button is the fix) after logging the problem once', async () => {
    resetInstanceSettingsCache();
    writeSettingsByHand('{ "defaultEffort": "mid" }');
    assert.equal(getInstanceDefaultEffort(), 'medium', 'an unknown level falls back to the code default');
    assert.equal(getInstanceDefaultEffort(), 'medium');
    assert.equal(settingsLogLines.filter((line) => line.includes('settings.json defaultEffort')).length, 1, 'one named error, not one per read');

    harness.isGeneral = true;
    try {
      await harness.runCommand('effort', 'high');
    } finally {
      harness.isGeneral = false;
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'high' });
    assert.equal(getInstanceDefaultEffort(), 'high');
  });

  it('a General pick that cannot be written says so with the path, on the button and in the topic, and changes nothing', async () => {
    const realSettingsPath = settingsPath;
    fs.writeFileSync(path.join(settingsDir, 'plainFile'), '');
    settingsPath = path.join(settingsDir, 'plainFile', 'settings.json'); // a file where the directory should be
    harness.isGeneral = true;
    try {
      await harness.runCommand('effort');
      const picker = harness.replies.at(-1);
      assert.ok(picker?.messageId);
      const repliesBefore = harness.replies.length;
      await harness.tapButton(picker.messageId, 'effort_low');
      // `mkdir -p` over a file is EEXIST on Linux, ENOTDIR elsewhere: the code is the failing call's own.
      const code = /^Error: (ENOTDIR|EEXIST)$/.exec(harness.fakeTelegram.callbackAnswers.at(-1) ?? '')?.[1];
      assert.ok(code, `the button names the errno code: ${harness.fakeTelegram.callbackAnswers.at(-1)}`);
      assert.equal(
        harness.replies[repliesBefore]?.text,
        `⚠️ The default effort could not be saved: ${settingsPath} cannot be written (${code}). Make its directory writable.`,
      );
      assert.equal(harness.replies.length, repliesBefore + 1, 'no confirmation of a change that did not happen');
    } finally {
      harness.isGeneral = false;
      settingsPath = realSettingsPath;
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(realSettingsPath, 'utf8')), { defaultEffort: 'high' });
  });

  it('/connect refuses an invalid provider id and deletes a secret typed beside it', async () => {
    await harness.runCommand('connect', 'bad!id');
    assert.match(harness.replies.at(-1)?.text ?? '', /Invalid provider id «bad!id»/);
    assert.deepEqual(harness.deletedMessageIds, [], 'no key was typed, nothing to delete');

    await harness.runCommand('connect', 'bad!id sk-not-a-real-key', secretMessageId);
    assert.match(harness.replies.at(-1)?.text ?? '', /Invalid provider id/);
    assert.deepEqual(harness.deletedMessageIds, [secretMessageId], 'a key typed with a refused command is still a secret');
  });

  it('an empty or implausible key re-arms the pending connect and stays visible — it is not a secret', async () => {
    awaitingModelSelection.add(keyString);
    awaitingSessionSelection.add(keyString);
    awaitingFolderName.add(keyString);
    const deletedBefore = harness.deletedMessageIds.length;

    await modelProviders.handleProviderConnectKey(harness.key, 'openai', '   ', null);
    assert.deepEqual(pendingProviderConnects.get(keyString), { providerId: 'openai' });
    assert.equal(awaitingModelSelection.has(keyString) || awaitingSessionSelection.has(keyString) || awaitingFolderName.has(keyString), false, 'arming a connect cancels the other single-purpose input modes');

    pendingProviderConnects.delete(keyString);
    await modelProviders.handleProviderConnectKey(harness.key, 'openai', 'this is not a key', 12);
    assert.deepEqual(pendingProviderConnects.get(keyString), { providerId: 'openai' }, 'the connect stays armed for the retry');
    assert.equal(harness.deletedMessageIds.length, deletedBefore, 'an implausible value is kept visible in the topic');
  });

  it('a new API key goes in after the ones a change of the OpenCode version brings along, so the newer one stays', async () => {
    const adapter = getAdapter('opencode');
    const realConnect = adapter.connectProvider;
    const steps: string[] = [];
    adapter.connectProvider = async (_key, providerId) => { steps.push(`stored ${providerId}`); return { kind: 'connected' }; };
    whileKeysAreCarried = async (account) => {
      await new Promise((resolve) => { setImmediate(resolve); });
      steps.push(`carried for ${account ?? 'store'}`);
    };
    try {
      await modelProviders.handleProviderConnectKey(harness.key, 'openrouter', 'sk-or-test-0123456789', null);
      assert.deepEqual(steps, ['carried for store', 'stored openrouter']);
    } finally {
      adapter.connectProvider = realConnect;
      whileKeysAreCarried = null;
    }
  });

  it('a store login\'s API key: the confirmation names the account, and says to add it to the /limits_autoswitch list when the list holds OpenCode rungs but none for it (final review 4, W2)', async () => {
    const adapter = getAdapter('opencode');
    const realConnect = adapter.connectProvider;
    const connected: string[] = [];
    adapter.connectProvider = async (_key, providerId) => { connected.push(providerId); return { kind: 'connected' }; };
    try {
      isAccountMissingFromLimitsList = true;
      openCodeCalls.length = 0;
      await modelProviders.handleProviderConnectKey(harness.key, 'openrouter', 'sk-or-test-0123456789', null);
      assert.deepEqual(connected, ['openrouter']);
      assert.deepEqual(openCodeCalls, ['signed in openrouter store'], 'the topics the account could not take hear of it');
      const confirmation = harness.replies.at(-1)?.text ?? '';
      assert.equal(confirmation.split('\n')[0], '✅ OpenCode account «openrouter» signed in: openrouter · API key.');
      assert.match(confirmation, /Account openrouter is not in the \/limits_autoswitch list yet/);
      isAccountMissingFromLimitsList = false;
      await modelProviders.handleProviderConnectKey(harness.key, 'openrouter', 'sk-or-test-0123456789', null);
      assert.equal(harness.replies.at(-1)?.text, '✅ OpenCode account «openrouter» signed in: openrouter · API key.', 'no hint when the list does not need one');
    } finally {
      adapter.connectProvider = realConnect;
      isAccountMissingFromLimitsList = false;
    }
  });

  it('a removal of a store login that fails, or leaves it active through an environment variable, names the account and says «remove», as the question and the success answer do (mini-review 3, nit 1)', async () => {
    const adapter = getAdapter('opencode');
    const realDisconnect = adapter.disconnectProvider;
    try {
      adapter.disconnectProvider = async () => ({ kind: 'failed', reason: 'the server is down' });
      await harness.runCommand('disconnect', 'openai');
      assert.equal(harness.replies.at(-1)?.text, '⚠️ Failed to remove «openai» (OpenAI): the server is down');
      adapter.disconnectProvider = async () => ({ kind: 'stillActiveViaEnv' });
      await harness.runCommand('disconnect', 'openai');
      assert.equal(harness.replies.at(-1)?.text, '⚠️ The stored sign-in of «openai» (OpenAI) was removed, but it is still active: OpenCode enables it from an environment variable. Unset that variable and restart OpenCode to drop it, or hide it from the picker via /model.');
      openCodeCalls.length = 0;
      adapter.disconnectProvider = async () => ({ kind: 'removed' });
      await harness.runCommand('disconnect', 'openai');
      assert.deepEqual(openCodeCalls, ['forget openai'], 'only a removed sign-in takes the choices of it along');
      assert.equal(harness.replies.at(-1)?.text, '✅ «openai» (OpenAI) removed — its sign-in left OpenCode’s own store.');
      // A typed id that is no provider's has no account to name: it is quoted as typed.
      adapter.disconnectProvider = async () => ({ kind: 'invalidProvider' });
      await harness.runCommand('disconnect', '../openai');
      assert.match(harness.replies.at(-1)?.text ?? '', /\.\.\/openai/);
    } finally {
      adapter.disconnectProvider = realDisconnect;
    }
  });

  it('/disconnect with the id typed in capitals names the account by the id OpenCode keys it by; an id that is no provider\'s reads no name and asks OpenCode nothing (mini-review 4, nit 1)', async () => {
    const adapter = getAdapter('opencode');
    const realDisconnect = adapter.disconnectProvider;
    const asked: string[] = [];
    let titleReads = 0;
    whileTitleIsRead = () => { titleReads += 1; };
    try {
      adapter.disconnectProvider = async (_key, providerId) => { asked.push(providerId); return { kind: 'removed' }; };
      await harness.runCommand('disconnect', ' OpenAI ');
      assert.deepEqual(asked, ['openai'], 'the adapter gets the normalized id');
      assert.equal(harness.replies.at(-1)?.text, '✅ «openai» (OpenAI) removed — its sign-in left OpenCode’s own store.');
      const readsBefore = titleReads;
      await harness.runCommand('disconnect', '../openai');
      assert.deepEqual(asked, ['openai'], 'an invalid id never reaches OpenCode');
      assert.equal(titleReads, readsBefore, 'nor is a name read for it');
      assert.match(harness.replies.at(-1)?.text ?? '', /Invalid provider id \.\.\/openai/);
    } finally {
      adapter.disconnectProvider = realDisconnect;
      whileTitleIsRead = null;
    }
  });

  it('a store login\'s API key that OpenCode refuses: the answer names the account, as the prompt that asked for the key did (mini-review 4, nit 3)', async () => {
    const adapter = getAdapter('opencode');
    const realConnect = adapter.connectProvider;
    adapter.connectProvider = async () => ({ kind: 'failed', reason: 'the server is down' });
    try {
      await modelProviders.handleProviderConnectKey(harness.key, 'openai', 'sk-test-0123456789abcdef', null);
      assert.equal(harness.replies.at(-1)?.text, '❌ «openai» (OpenAI) was not signed in: the server is down');
    } finally {
      adapter.connectProvider = realConnect;
    }
  });

  it('the method picker\'s OAuth button starts the sign-in driver; an expired snapshot says so', async () => {
    const message = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'method picker');
    const answersBefore = harness.fakeTelegram.callbackAnswers.length;
    await harness.tapButton(message, 'connm_0');
    assert.equal(harness.fakeTelegram.callbackAnswers.length, answersBefore + 1);
    assert.deepEqual(signInRequests, [], 'no snapshot, no sign-in');

    connectMethodLists.set(buildMessageSnapshotKey(harness.key, message), { providerId: 'openai', methods: chatGptMethods.slice(0, 1) });
    await harness.tapButton(message, 'connm_0');
    assert.deepEqual(signInRequests, [{ key: harness.key, providerId: 'openai', methodLabel: 'ChatGPT Pro/Plus (browser)' }]);
    signInRequests.length = 0;
  });

  it('every account\'s sign-in menu: OpenAI\'s three methods in the bot\'s words with a line each, kept per message so an older menu signs in its own account', async () => {
    const adapter = getAdapter('opencode');
    const realFetch = adapter.fetchProviderAuthMethods;
    const askedProviders: string[] = [];
    adapter.fetchProviderAuthMethods = async (providerId) => {
      askedProviders.push(providerId);
      return providerId === 'openai' ? chatGptMethods : [chatGptMethods[2]];
    };
    const second = createOpenCodeProfile(dataDir, 'second', 'Second', 'openai');
    try {
      await modelProviders.showConnectMethodPicker(harness.key, 'openai', second);
      const namedMenu = harness.replies.at(-1);
      assert.deepEqual(namedMenu?.text.split('\n'), [
        '🔐 «Second» (OpenAI) — how to sign in?',
        '🌐 ChatGPT in the browser: sign in; your browser then fails to open a localhost page — send me that page\'s address.',
        '📟 ChatGPT with a device code: enter a code on OpenAI\'s page. ChatGPT must allow device codes (Settings → Security).',
        '🔑 API key: paste the provider\'s API key — billed per use.',
      ]);
      assert.deepEqual(harness.getKeyboardLabels(namedMenu), [['🌐 ChatGPT in the browser'], ['📟 ChatGPT with a device code'], ['🔑 API key']]);
      assert.deepEqual(harness.getKeyboardData(namedMenu), [['connm_0'], ['connm_1'], ['connm_2']]);

      await modelProviders.showConnectMethodPicker(harness.key, 'openai');
      const storeMenu = harness.replies.at(-1);
      assert.equal(storeMenu?.text.split('\n')[0], '🔐 «openai» (OpenAI) — how to sign in?');
      assert.deepEqual(askedProviders, ['openai', 'openai'], 'the default server\'s catalog serves every login');

      // The OLDER menu still signs in the named login; the newer one the store.
      await harness.tapButton(namedMenu?.messageId ?? 0, 'connm_0');
      await harness.tapButton(storeMenu?.messageId ?? 0, 'connm_1');
      assert.deepEqual(signInRequests, [
        { key: harness.key, providerId: 'openai', methodLabel: 'ChatGPT Pro/Plus (browser)', profileId: 'second' },
        { key: harness.key, providerId: 'openai', methodLabel: 'ChatGPT Pro/Plus (headless)' },
      ]);

      // A provider with one method skips the menu: its key is asked at once.
      await modelProviders.showConnectMethodPicker(harness.key, 'openrouter');
      assert.equal(harness.replies.at(-1)?.text, '🔑 Send the API key for «openrouter» (openrouter) as the next message — I delete it right away.\n/esc to cancel', 'the store login is asked by its name, with no backticks (final review 3, nit 4)');
      assert.deepEqual(pendingProviderConnects.get(keyString), { providerId: 'openrouter' });
    } finally {
      adapter.fetchProviderAuthMethods = realFetch;
      pendingProviderConnects.delete(keyString);
      signInRequests.length = 0;
      removeOpenCodeProfile(second);
    }
  });

  it('an account that runs Claude Code is signed in by the pick of a Claude account, only where OpenCode has it', async () => {
    const adapter = getAdapter('opencode');
    const realFetch = adapter.fetchProviderAuthMethods;
    adapter.fetchProviderAuthMethods = async () => chatGptMethods;
    try {
      await modelProviders.showConnectMethodPicker(harness.key, claudeAgentProviderId);
      assert.deepEqual(claudeAccountQuestions, [], 'OpenCode 1 has no such provider: whatever it lists is offered as for any other');
      adapter.connectClaudeAccount = async () => ({ kind: 'connected' });
      await modelProviders.showConnectMethodPicker(harness.key, claudeAgentProviderId);
      await modelProviders.showConnectMethodPicker(harness.key, 'openai');
      assert.deepEqual(claudeAccountQuestions, ['a new account']);
    } finally {
      adapter.fetchProviderAuthMethods = realFetch;
      delete adapter.connectClaudeAccount;
    }
  });

  it('a menu that cannot be shown for a login a ➕ Add just created ends its first sign-in: the line says it is not kept; for another login it does not (final review 3, nit 1)', async () => {
    const adapter = getAdapter('opencode');
    const realFetch = adapter.fetchProviderAuthMethods;
    adapter.fetchProviderAuthMethods = async () => { throw new Error('the server is down'); };
    const fresh = createOpenCodeProfile(dataDir, 'fresh', 'Fresh', 'openai');
    newLoginIds.add('fresh');
    try {
      await modelProviders.showConnectMethodPicker(harness.key, 'openai', fresh);
      assert.equal(harness.replies.at(-1)?.text, '⚠️ Could not read how to sign in «Fresh» (OpenAI): the server is down\nThe new account was not kept — add it again with ➕ in /accounts.');
      newLoginIds.delete('fresh');
      await modelProviders.showConnectMethodPicker(harness.key, 'openai', fresh);
      assert.equal(harness.replies.at(-1)?.text, '⚠️ Could not read how to sign in «Fresh» (OpenAI): the server is down', 'an existing login is kept, and its line says nothing of it');
      adapter.fetchProviderAuthMethods = async () => [];
      newLoginIds.add('fresh');
      await modelProviders.showConnectMethodPicker(harness.key, 'openai', fresh);
      assert.equal(harness.replies.at(-1)?.text, '⚠️ OpenCode knows no sign-in method for «Fresh» (OpenAI).\nThe new account was not kept — add it again with ➕ in /accounts.');
    } finally {
      adapter.fetchProviderAuthMethods = realFetch;
      newLoginIds.delete('fresh');
      removeOpenCodeProfile(fresh);
    }
  });

  it('a named login\'s API key: asked by the account\'s name, deleted, written into the login\'s own 0600 sign-in file — never the store — and a login removed meanwhile gets nothing', async () => {
    const team = createOpenCodeProfile(dataDir, 'team', 'Team', 'openrouter');
    const teamAuth = getOpenCodeAuthFilePath({ XDG_DATA_HOME: team.dataHome });
    const snapshotMessage = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'team menu');
    connectMethodLists.set(buildMessageSnapshotKey(harness.key, snapshotMessage), { providerId: 'openrouter', methods: [chatGptMethods[2], chatGptMethods[2]], profile: team });
    try {
      signInTakeovers.length = 0;
      await harness.tapButton(snapshotMessage, 'connm_1');
      assert.deepEqual(signInTakeovers, [
        { step: 'ended', isKeyAwaited: false, startingId: 'team' },
        { step: 'told', isKeyAwaited: true, startingId: 'team' },
      ], 'the topic\'s other sign-in ends before the key is awaited, and its end is told once it is (TGC-134)');
      assert.equal(harness.replies.at(-1)?.text, '🔑 Send the API key for «Team» (openrouter) as the next message — I delete it right away.\n/esc to cancel');
      assert.deepEqual(pendingProviderConnects.get(keyString), { providerId: 'openrouter', profile: team });
      pendingProviderConnects.delete(keyString);

      isAccountMissingFromLimitsList = true;
      const deletedBefore = harness.deletedMessageIds.length;
      await modelProviders.handleProviderConnectKey(harness.key, 'openrouter', '  sk-or-test-0123456789  ', secretMessageId, team);
      assert.deepEqual(harness.deletedMessageIds.slice(deletedBefore), [secretMessageId], 'the key message is a single-use secret');
      assert.deepEqual(JSON.parse(fs.readFileSync(teamAuth, 'utf8')), { openrouter: { type: 'api', key: 'sk-or-test-0123456789' } });
      assert.equal(fs.statSync(teamAuth).mode & 0o777, 0o600);
      const confirmation = harness.replies.at(-1)?.text ?? '';
      assert.equal(confirmation.split('\n')[0], '✅ OpenCode account «Team» signed in: openrouter · API key.');
      assert.match(confirmation, /Account Team is not in the \/limits_autoswitch list yet/);
      assert.ok(!confirmation.includes('sk-or-test'), 'the key is never echoed');

      removeOpenCodeProfile(team);
      await modelProviders.handleProviderConnectKey(harness.key, 'openrouter', 'sk-or-test-9876543210', secretMessageId, team);
      assert.equal(harness.replies.at(-1)?.text, '⚠️ The account «Team» was removed — its sign-in is stopped and nothing was saved.');
      assert.equal(fs.existsSync(teamAuth), false, 'no sign-in file comes back for a removed login');

      // Removed from another topic while the account's name was being read (that read may wait for the shared server).
      fs.rmSync(team.dataHome, { recursive: true, force: true });
      const again = createOpenCodeProfile(dataDir, 'team', 'Team', 'openrouter');
      whileTitleIsRead = () => removeOpenCodeProfile(again);
      await modelProviders.handleProviderConnectKey(harness.key, 'openrouter', 'sk-or-test-5555555555', secretMessageId, again);
      assert.equal(harness.replies.at(-1)?.text, '⚠️ The account «Team» was removed — its sign-in is stopped and nothing was saved.');
      assert.equal(fs.existsSync(teamAuth), false, 'the key never lands in the login removed meanwhile');
    } finally {
      whileTitleIsRead = null;
      isAccountMissingFromLimitsList = false;
      removeOpenCodeProfile(team);
    }
  });


  // Last in the file: it leaves the thread's adapter named explicitly.
  it('a model or effort pick goes to the agent the topic runs once its wake is over: a move queued ahead of the wake has the topic on another backend, and the pick is that backend\'s to take or refuse (review 24 nit 2)', async () => {
    // The wake waits in the conversation's queue behind a move, which hands the topic to another adapter (here a shell, which takes no model).
    wakeBeforePick = async (key) => {
      setThreadAdapter(key, terminalAdapterName);
      return '';
    };
    try {
      await harness.runCommand('model', 'opus');
      assert.equal(harness.replies.at(-1)?.text, 'Model switching not supported for Terminal', 'the pick reached the adapter the topic runs now, not the Claude one it was typed on');
      setThreadAdapter(harness.key, claudeJsonStreamAdapterName);
      await harness.runCommand('effort', 'high');
      assert.equal(harness.replies.at(-1)?.text, 'Effort control is not supported for Terminal.', 'so did the effort');
    } finally {
      wakeBeforePick = async () => null;
      setThreadAdapter(harness.key, claudeJsonStreamAdapterName);
      clearEffortPref(harness.key);
    }
  });
});

test('checkIsConnectMenuWaiting: an account\'s method menu posted in the last 15 minutes waits; an older one, another account\'s (store or named), another provider\'s or a menu never posted does not', () => {
  const nowMs = Date.now();
  const menu = (extra: Partial<ConnectMethodSnapshot>): ConnectMethodSnapshot => ({ providerId: 'openai', methods: [], ...extra });
  assert.equal(checkIsConnectMenuWaiting([menu({ shownAtMs: nowMs - 60_000 })], { provider: 'openai' }, nowMs), true);
  assert.equal(checkIsConnectMenuWaiting([menu({ shownAtMs: nowMs - 16 * 60_000 })], { provider: 'openai' }, nowMs), false);
  assert.equal(checkIsConnectMenuWaiting([menu({ shownAtMs: nowMs, profile: { id: 'second', provider: 'openai', label: 'Second', dataHome: '/x' } })], { provider: 'openai' }, nowMs), false);
  assert.equal(checkIsConnectMenuWaiting([menu({ shownAtMs: nowMs })], { provider: 'openrouter' }, nowMs), false);
  assert.equal(checkIsConnectMenuWaiting([menu({})], { provider: 'openai' }, nowMs), false);
  const second = { id: 'second', provider: 'openai', label: 'Second', dataHome: '/x' };
  assert.equal(checkIsConnectMenuWaiting([menu({ shownAtMs: nowMs, profile: second })], { provider: 'openai', profileId: 'second' }, nowMs), true, 'a named login\'s own menu');
  assert.equal(checkIsConnectMenuWaiting([menu({ shownAtMs: nowMs, profile: second })], { provider: 'openai', profileId: 'third' }, nowMs), false);
});

test('getWaitingStoreMenuProviders: only THIS topic\'s store-login menus that still wait — so an /esc with none of them never reads the OpenCode catalog (review 1, Critical 1)', () => {
  const nowMs = Date.now();
  const second = { id: 'second', provider: 'openai', label: 'Second', dataHome: '/x' };
  const menus: ConnectMethodSnapshot[] = [
    { providerId: 'openai', methods: [], topic: 'A' }, // tapped: no longer waits
    { providerId: 'anthropic', methods: [], shownAtMs: nowMs, topic: 'B' }, // another topic's
    { providerId: 'openai', methods: [], profile: second, shownAtMs: nowMs, topic: 'A' }, // a named login's
    { providerId: 'acme', methods: [], shownAtMs: nowMs, topic: 'A' },
    { providerId: 'acme', methods: [], shownAtMs: nowMs, topic: 'A' },
  ];
  assert.deepEqual(getWaitingStoreMenuProviders(menus, 'A', nowMs), ['acme'], 'once per provider');
  assert.deepEqual(getWaitingStoreMenuProviders(menus.slice(0, 3), 'A', nowMs), [], 'a tapped store menu, another topic\'s and a named login\'s: none');
  // An untapped menu older than the wait checkIsConnectMenuWaiting uses no longer holds anything an /esc could end (mini-review 1, W1).
  const fifteenMinutesMs = 15 * 60_000;
  const old: ConnectMethodSnapshot[] = [{ providerId: 'openai', methods: [], shownAtMs: nowMs - fifteenMinutesMs, topic: 'A' }];
  assert.deepEqual(getWaitingStoreMenuProviders(old, 'A', nowMs), [], 'an untapped menu past its 15 minutes: none');
  assert.equal(checkIsConnectMenuWaiting(old, { provider: 'openai' }, nowMs), false, 'the same window as the name hold');
  assert.deepEqual(getWaitingStoreMenuProviders(old, 'A', nowMs - 1), ['openai'], 'just inside it: still asked');
});

test('endWaitingConnectMenus: /esc ends this topic\'s waiting menus of the accounts it names — a new named login, or the store login a ➕ is adding — they stop waiting; another topic\'s, a tapped one and an account not named are left', () => {
  const nowMs = Date.now();
  const second = { id: 'second', provider: 'openai', label: 'Second', dataHome: '/x' };
  const third = { id: 'third', provider: 'openai', label: 'Third', dataHome: '/y' };
  const menus: ConnectMethodSnapshot[] = [
    { providerId: 'openai', methods: [], profile: second, shownAtMs: nowMs, topic: 'A' },
    { providerId: 'openai', methods: [], profile: second, shownAtMs: nowMs, topic: 'B' },
    { providerId: 'openai', methods: [], profile: third, shownAtMs: nowMs, topic: 'A' },
    { providerId: 'openai', methods: [], shownAtMs: nowMs, topic: 'A' },
    { providerId: 'openai', methods: [], profile: second, topic: 'A' },
    { providerId: 'anthropic', methods: [], shownAtMs: nowMs, topic: 'A' },
  ];
  // Named: Second; the store login being added: anthropic's (openai's store login is not being added).
  const checkIsEnded = (menu: ConnectMethodSnapshot): boolean => (menu.profile === undefined ? menu.providerId === 'anthropic' : menu.profile.id === 'second');
  assert.deepEqual(endWaitingConnectMenus(menus, 'A', checkIsEnded).map((menu) => `${menu.profile?.id ?? 'store'}/${menu.providerId}`), ['second/openai', 'store/anthropic']);
  assert.equal(checkIsConnectMenuWaiting(menus, { provider: 'openai', profileId: 'second' }, nowMs), true, 'topic B\'s menu still waits');
  assert.equal(checkIsConnectMenuWaiting(menus, { provider: 'anthropic' }, nowMs), false, 'the store login being added no longer holds its name');
  assert.deepEqual(menus.map((menu) => menu.shownAtMs === undefined), [true, false, false, false, true, true], 'the others as they were');
  assert.deepEqual(endWaitingConnectMenus(menus, 'A', checkIsEnded), [], 'a second /esc finds nothing');
});

test('takeConnectMenuMessages: /esc takes this topic\'s menus — with `isTappedOnly` only those a method was picked from; another topic\'s stays', () => {
  const nowMs = Date.now();
  const createMenus = (): Map<string, ConnectMethodSnapshot> => new Map([
    ['a-untapped', { providerId: 'openai', methods: [], topic: 'A', messageId: 1, shownAtMs: nowMs }],
    ['a-tapped', { providerId: 'openai', methods: [], topic: 'A', messageId: 2 }],
    ['b-tapped', { providerId: 'openai', methods: [], topic: 'B', messageId: 3 }],
  ]);
  const tappedOnly = createMenus();
  assert.deepEqual(takeConnectMenuMessages(tappedOnly, 'A', { isTappedOnly: true }), [2]);
  assert.deepEqual([...tappedOnly.keys()], ['a-untapped', 'b-tapped']);
  const all = createMenus();
  assert.deepEqual(takeConnectMenuMessages(all, 'A', { isTappedOnly: false }), [1, 2]);
  assert.deepEqual([...all.keys()], ['b-tapped']);
  assert.deepEqual(takeConnectMenuMessages(all, 'A', { isTappedOnly: false }), [], 'a second /esc finds nothing');
});
