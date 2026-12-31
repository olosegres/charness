/**
 * @description An exact Claude version picked in `/model`, at PROCESS level: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`) against the fake Bot API of `telegramE2e/fakeTelegram.ts`, with a fake `claude` that names its versions as the
 * real one does (`fakeClaudeModelsFileName`). The same walk is made twice, by an operator whose Telegram is English and then Russian:
 *
 *   before Claude Code has started once: the short names stand without a version
 *   → `/claude` → each short name with the version it stands for now → Sonnet by its button → «Other version…»: the list → Opus 5.5 by a button: the agent runs it
 *   → «Type a name»: a text that is no name gets a hint, words for the agent reach it and end the step, «Sonnet 5.5» is taken
 *   → a version the account does not have, with two messages sent one behind the other: the topic says so once, goes back, and the agent goes on
 *     on the version before, both messages in its conversation once and in their order
 *   → one Claude Code replaces without a word: the topic says so and goes back
 *   → «As in General» → General: the same screen for all topics
 *   → General's version refused in the topic: it stays General's, the topic runs the one before, both chats say so → back to «Claude decides»
 *   → `/quit`, `/sleep` or `/new` while the topic is on its way back from a refused version: nothing more is said and nothing goes on
 *   → `/limits`, `/limits_autoswitch` and `/workers` name the current versions
 *   → an account on another provider: no version anywhere, no «Other version…», and the typed name stays.
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId, type FakeTelegramMessage, type TelegramUser } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeClaudeLogFileNames, fakeClaudeModelsFileName, getFakeClaudeTranscriptPath, getFlagValues, type FakeClaudeModels, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getUnservedPort,
  IsolatedCharness,
  listTmuxSessions,
  readJsonLines,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { assertOnceSaved, getSessionLaunches, readPersistedState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { enDict } from '../i18n/en';
import { ruDict } from '../i18n/ru';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator: TelegramUser = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

const replyTimeoutMs = 20 * 1000;
const agentTimeoutMs = 60 * 1000;

/** What an account of Anthropic's own service has: `replaced` is what the real CLI does with a version retired long ago. */
const anthropicModels: FakeClaudeModels = {
  versions: { fable: 'claude-fable-5-2', opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5' },
  apiProvider: 'firstParty',
  refused: ['claude-opus-4-7', 'claude-opus-4-6'],
  // Time enough for a second message to be read behind the refused one.
  refusalDelayMs: 4000,
  replaced: { 'claude-opus-4-1': 'claude-opus-5-6' },
};
const currentVersions = 'Fable 5.2 · Opus 5.6 · Sonnet 5.6 · Haiku 5.5';

/** One pass of the walk: the operator's Telegram language, the screen's words in it, and what that person types. */
interface Walk {
  language: 'en' | 'ru';
  dict: Record<string, string>;
  from: TelegramUser;
  threadId: number;
  folder: string;
  /** A version the account does not have; each walk its own, as a refused one leaves the list. */
  refused: { id: string; name: string };
  wordsForAgent: string;
  firstTask: string;
  /** Answered on Sonnet 5.5, so that it is what a refused version goes back to. */
  provingTask: string;
  secondTask: string;
  /** Sent while Claude Code still works on `secondTask`. */
  followUp: string;
  /** Sent once the agent goes on. */
  nextTask: string;
  lastTask: string;
  /** Sent on a model of General's that the account does not have. */
  generalTask: string;
  /** What the person sends while the topic is on its way back from a refused version. */
  endings: string[];
}

const englishWalk: Walk = {
  language: 'en', dict: enDict, from: { ...operator, language_code: 'en' }, threadId: 111, folder: 'proj-en',
  refused: { id: 'claude-opus-4-7', name: 'Opus 4.7' },
  wordsForAgent: 'look at the failing test', firstTask: 'rename the button', provingTask: 'sort the list', secondTask: 'fix the login page', followUp: 'and check it on a phone', nextTask: 'now the footer', lastTask: 'update the notes', generalTask: 'check the links', endings: ['/quit', '/sleep'],
};
const russianWalk: Walk = {
  language: 'ru', dict: ruDict, from: { ...operator, language_code: 'ru' }, threadId: 222, folder: 'proj-ru',
  refused: { id: 'claude-opus-4-6', name: 'Opus 4.6' },
  wordsForAgent: 'посмотри упавший тест', firstTask: 'переименуй кнопку', provingTask: 'отсортируй список', secondTask: 'исправь страницу входа', followUp: 'и проверь на телефоне', nextTask: 'теперь подвал сайта', lastTask: 'обнови заметки', generalTask: 'проверь ссылки', endings: ['/new'],
};

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let defaultTmuxSessionsBefore: string[] = [];

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

function removeInstanceSync(): void {
  removeIsolatedInstanceSync(layout, charness);
}

function writeModels(models: FakeClaudeModels): void {
  fs.mkdirSync(getLayout().fakeStateDir, { recursive: true });
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeModelsFileName), JSON.stringify(models));
}

async function setUpInstance(): Promise<void> {
  if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
  layout = createIsolatedInstanceLayout('charness-models-', [englishWalk.folder, russianWalk.folder], getFlowDeadlineMs());
  defaultTmuxSessionsBefore = listTmuxSessions([]);
  writeModels(anthropicModels);

  process.on('exit', removeInstanceSync);
  process.once('SIGINT', exitOnSignal);
  process.once('SIGTERM', exitOnSignal);

  fakeTelegram = new FakeTelegram({ botUser, operator, group });
  const apiRoot = await fakeTelegram.start();
  writeInstanceEnvFile(layout, {
    TELEGRAM_BOT_TOKEN: fakeBotToken,
    TELEGRAM_API_ROOT: apiRoot,
    ALLOWED_GROUP_ID: group.id.toString(),
    CHAT_MODE: 'group',
    DATA_DIR: layout.dataDir,
    WORK_ROOT: layout.workRoot,
    TMUX_TMPDIR: layout.tmuxTmpDir,
    CLAUDE_BIN: writeFakeClaudeLauncher(layout, null),
    // A free port nothing listens on: the boot's OpenCode pre-start finds no server and no binary, and gives up.
    OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
    SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
    ...getTelegramFlowTestTimingsEnv(),
  });
  charness = await startCharnessOnInstance(layout, fakeTelegram);
}

async function tearDownInstance(): Promise<void> {
  await charness?.stop();
  removeInstanceSync();
  await fakeTelegram?.stop();
  process.off('exit', removeInstanceSync);
  process.off('SIGINT', exitOnSignal);
  process.off('SIGTERM', exitOnSignal);
  assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
}

// ─── what the operator does and sees ───

/** A text of the walk's language with its `{…}` filled in. */
function say(walk: Walk, key: string, values: Record<string, string> = {}): string {
  return Object.entries(values).reduce((text, [name, value]) => text.replace(`{${name}}`, value), walk.dict[key]);
}

/** One topic of the walk (or General) with its operator. */
class ModelScreens extends TopicDriver {
  constructor(private readonly walk: Walk, private readonly screenThreadId: number) {
    super(fakeTelegram, getCharness, screenThreadId, replyTimeoutMs);
  }

  type(text: string): number {
    return this.fakeTelegram.pushOperatorMessage(this.screenThreadId, text, { from: this.walk.from });
  }

  async sendAndWait(text: string, expectedText: string): Promise<FakeTelegramMessage> {
    const sentMessageId = this.type(text);
    return this.waitForMessage(`the answer to «${text}»`, (message) => message.message_id > sentMessageId && message.text.includes(expectedText), agentTimeoutMs);
  }

  async open(): Promise<FakeTelegramMessage> {
    const sentMessageId = this.type('/model');
    return this.waitForMessage('the /model screen', (message) => message.message_id > sentMessageId && this.getKeyboardData(message).flat().includes('mdltype'));
  }

  async tap(message: FakeTelegramMessage, label: string): Promise<string> {
    return this.tapAndAwaitAnswer(message, this.getButtonData(message, label), this.walk.from);
  }

  /** Wait until the screen in `message` has exactly one ✓, on the button `label`. */
  async waitForPick(message: FakeTelegramMessage, label: string): Promise<void> {
    const getPicked = (): string[] => this.getKeyboardLabels(message).flat().filter((shown) => shown.endsWith(' ✓'));
    await this.getCharness().waitFor(`the ✓ on «${label}» alone`, agentTimeoutMs, () => getPicked().join('|') === `${label} ✓`);
  }
}

function getFamilyLabels(walk: Walk): string[] {
  return [['Fable', '5.2'], ['Opus', '5.6'], ['Sonnet', '5.6'], ['Haiku', '5.5']].map(([name, version]) => say(walk, 'model.familyButton', { name, version }));
}

function getPickedVersionLabel(walk: Walk, model: string): string {
  return say(walk, 'model.otherVersionPickedButton', { model });
}

function readModelChoice(walk: Walk): string | null | undefined {
  return readPersistedState(getLayout()).topicChoices?.[`${group.id}:${walk.threadId}`]?.claudeModel;
}

/** The `--model` of the process that read `task`, one entry per process. */
function getModelsThatRead(task: string): Array<string | null> {
  const launches = getSessionLaunches(getLayout());
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts))
    .filter((prompt) => prompt.text.split('\n').includes(task))
    .map((prompt) => getFlagValues(launches.filter((launch) => launch.pid === prompt.pid).at(-1)?.argv ?? [], '--model')[0] ?? null);
}

/** What stands in the walk's conversation of `tasks`, in the order it stands there. */
function getTasksInConversation(walk: Walk, tasks: string[]): string[] {
  const { instanceHome, workRoot } = getLayout();
  const sessionId = readPersistedState(getLayout()).agents?.[`${group.id}:${walk.threadId}`]?.claudeSessionId ?? '';
  return readJsonLines<{ message?: { content?: string } }>(getFakeClaudeTranscriptPath({ homeDir: instanceHome, workDir: path.join(workRoot, walk.folder), sessionId }))
    .flatMap((entry) => tasks.filter((task) => entry.message?.content?.split('\n').includes(task)));
}

async function waitForModelsThatRead(task: string, models: Array<string | null>): Promise<void> {
  await getCharness().waitFor(`«${task}» to be read on ${models.join(', then ')}`, agentTimeoutMs, () => getModelsThatRead(task).length >= models.length);
  assert.deepEqual(getModelsThatRead(task), models);
}

describe('Exact Claude versions in /model, end to end: built charness, fake Bot API', () => {
  before(setUpInstance);

  after(tearDownInstance);

  for (const walk of [englishWalk, russianWalk]) {
    const pickedOpus = getPickedVersionLabel(walk, 'Opus 5.5');
    const pickedSonnet = getPickedVersionLabel(walk, 'Sonnet 5.5');
    const generalLabel = say(walk, 'topicSetting.sameAsGeneralButton', { value: say(walk, 'model.general.claudeDecidesButton') });

    describe(`the operator in ${walk.language}`, () => {
      let topic: ModelScreens;
      let screen: FakeTelegramMessage;

      before(() => { topic = new ModelScreens(walk, walk.threadId); });

      it('the short names carry the versions Claude Code named at its last start; before the first one they carry none', async () => {
        await topic.sendAndWait(`/bind ${walk.folder}`, walk.folder);
        if (walk === englishWalk) {
          const unknown = await topic.open();
          assert.deepEqual(topic.getKeyboardLabels(unknown).slice(0, 2), [['Fable', 'Opus'], ['Sonnet', 'Haiku']]);
        }
        const sentMessageId = topic.type('/claude');
        await topic.waitForMessage('the agent to be ready', (message) => message.message_id > sentMessageId && message.text.includes('Claude Code'), agentTimeoutMs);
        await getCharness().waitFor('the versions to be known', agentTimeoutMs, () => readPersistedState(getLayout()).claudeModels?.accounts.default !== undefined);
        screen = await topic.open();
        const [fable, opus, sonnet, haiku] = getFamilyLabels(walk);
        assert.deepEqual(topic.getKeyboardLabels(screen), [
          [fable, opus], [sonnet, haiku],
          [say(walk, 'model.otherVersionButton'), say(walk, 'model.typeNameButton')],
          [`${generalLabel} ✓`],
        ]);
        assert.ok(screen.text.includes(say(walk, 'model.claudeNote')), screen.text);
      });

      it('a short name picked by its number has the ✓ in the list the number was read from', async () => {
        const haiku = getFamilyLabels(walk)[3];
        topic.type('4');
        await topic.waitForPick(screen, haiku);
        assert.ok(screen.text.startsWith(say(walk, 'model.claudeTitle', { model: 'Haiku 5.5' })), screen.text);
        await assertOnceSaved(() => assert.equal(readModelChoice(walk), 'haiku'));
      });

      it('a short name tapped is the topic\'s, with the ✓ on it and the version it stands for in the title', async () => {
        const sonnet = getFamilyLabels(walk)[2];
        await topic.tap(screen, sonnet);
        await topic.waitForPick(screen, sonnet);
        assert.ok(screen.text.startsWith(say(walk, 'model.claudeTitle', { model: 'Sonnet 5.6' })), screen.text);
        await assertOnceSaved(() => assert.equal(readModelChoice(walk), 'sonnet'));
      });

      it('a version tapped in the list is the topic\'s, with the ✓ on it, and the agent runs it', async () => {
        await topic.tap(screen, say(walk, 'model.otherVersionButton'));
        await topic.waitForMessageText('the list of versions', screen, (text) => text.endsWith(say(walk, 'model.versionsNote')));
        const listed = topic.getKeyboardLabels(screen).flat();
        for (const name of ['Fable 5.1', 'Opus 5.6', 'Opus 5.5', walk.refused.name, 'Sonnet 5.5', 'Haiku 4.5']) assert.ok(listed.includes(name), `${name} in ${listed.join(' | ')}`);
        await topic.tap(screen, 'Opus 5.5');
        await topic.waitForPick(screen, pickedOpus);
        assert.ok(screen.text.startsWith(say(walk, 'model.claudeTitle', { model: 'Opus 5.5' })), screen.text);
        await assertOnceSaved(() => assert.equal(readModelChoice(walk), 'claude-opus-5-5'));
        topic.type(walk.firstTask);
        await waitForModelsThatRead(walk.firstTask, ['claude-opus-5-5']);
      });

      it('a typed name is taken; a text that is none gets a hint, and words for the agent reach it', async () => {
        const openPrompt = async (): Promise<void> => {
          await topic.tap(screen, say(walk, 'model.typeNameButton'));
          await topic.waitForMessageText('the prompt for a name', screen, (text) => text === say(walk, 'model.inputPrompt'));
          assert.deepEqual(topic.getKeyboardLabels(screen), [[say(walk, 'typedStep.cancelButton')]]);
        };
        await openPrompt();
        topic.type(walk.wordsForAgent);
        await waitForModelsThatRead(walk.wordsForAgent, ['claude-opus-5-5']);
        await topic.waitForPick(screen, pickedOpus);

        await openPrompt();
        await topic.sendAndWait('5.5', say(walk, 'model.inputUnclear'));
        topic.type('Sonnet 5.5');
        await topic.waitForPick(screen, pickedSonnet);
        await assertOnceSaved(() => assert.equal(readModelChoice(walk), 'claude-sonnet-5-5'));
        topic.type(walk.provingTask);
        await waitForModelsThatRead(walk.provingTask, ['claude-sonnet-5-5']);
        await getCharness().waitFor('Sonnet 5.5 to have answered', agentTimeoutMs, () => readPersistedState(getLayout()).claudeModels?.accounts.default?.answered?.includes('claude-sonnet-5-5') === true);
        assert.deepEqual([...getModelsThatRead('5.5'), ...getModelsThatRead('Sonnet 5.5')], [], 'neither reached the agent');
      });

      it('a version the account does not have: the topic says so once, goes back, and the agent goes on, no message lost or read twice', async () => {
        await topic.tap(screen, pickedSonnet + ' ✓');
        await topic.waitForMessageText('the list of versions', screen, (text) => text.endsWith(say(walk, 'model.versionsNote')));
        await topic.tap(screen, walk.refused.name);
        await topic.waitForPick(screen, getPickedVersionLabel(walk, walk.refused.name));
        const refusedText = say(walk, 'model.refused', { model: walk.refused.name });
        topic.type(walk.secondTask);
        await waitForModelsThatRead(walk.secondTask, [walk.refused.id]);
        const notice = await topic.sendAndWait(walk.followUp, refusedText);
        assert.ok(notice.text.includes(`${say(walk, 'model.backToPrevious', { previous: 'Sonnet 5.5' })} ${say(walk, 'model.agentGoesOn')}`), notice.text);
        // The messages themselves stand in the conversation Claude Code resumes.
        await waitForModelsThatRead(say(walk, 'apiRetry.continueNudge'), ['claude-sonnet-5-5']);
        topic.type(walk.nextTask);
        await waitForModelsThatRead(walk.nextTask, ['claude-sonnet-5-5']);
        for (const message of [walk.secondTask, walk.followUp]) assert.deepEqual(getModelsThatRead(message), [walk.refused.id], `«${message}» reached one process`);
        assert.deepEqual(getTasksInConversation(walk, [walk.secondTask, walk.followUp]), [walk.secondTask, walk.followUp], 'both stand in the conversation once, in order');
        assert.deepEqual(getModelsThatRead(say(walk, 'apiRetry.continueNudge')), ['claude-sonnet-5-5'], 'told to go on once');
        assert.equal(topic.listMessages().filter((message) => message.text.includes(refusedText)).length, 1, 'said once');
        await assertOnceSaved(() => assert.equal(readModelChoice(walk), 'claude-sonnet-5-5'));

        screen = await topic.open();
        await topic.waitForPick(screen, pickedSonnet);
        await topic.tap(screen, `${pickedSonnet} ✓`);
        await topic.waitForMessageText('the list of versions', screen, (text) => text.endsWith(say(walk, 'model.versionsNote')));
        assert.ok(!topic.getKeyboardLabels(screen).flat().includes(walk.refused.name), 'it is offered no more');
        await topic.tap(screen, say(walk, 'fallback.backButton'));
        await topic.waitForPick(screen, pickedSonnet);
      });

      it('a version Claude Code replaces without a word: the topic says which one runs and goes back', async () => {
        await topic.sendAndWait('/model Opus 4.1', 'Opus 4.1');
        const notice = await topic.sendAndWait(walk.lastTask, say(walk, 'model.replaced', { model: 'Opus 4.1', actual: 'Opus 5.6' }));
        assert.ok(notice.text.includes(say(walk, 'model.backToPrevious', { previous: 'Sonnet 5.5' })), notice.text);
        await assertOnceSaved(() => assert.equal(readModelChoice(walk), 'claude-sonnet-5-5'));
      });

      it('«As in General» gives the topic back; General picks a version for all topics on the same screen', async () => {
        screen = await topic.open();
        await topic.tap(screen, generalLabel);
        await topic.waitForPick(screen, generalLabel);
        assert.equal(readModelChoice(walk), undefined);

        const general = new ModelScreens(walk, generalTopicThreadId);
        const generalScreen = await general.open();
        assert.deepEqual(general.getKeyboardLabels(generalScreen).slice(0, 2).flat(), getFamilyLabels(walk));
        await general.waitForPick(generalScreen, say(walk, 'model.general.claudeDecidesButton'));
        await general.tap(generalScreen, say(walk, 'model.otherVersionButton'));
        await general.waitForMessageText('the list of versions in General', generalScreen, (text) => text.endsWith(say(walk, 'model.versionsNote')));
        await general.tap(generalScreen, 'Haiku 4.5');
        await general.waitForPick(generalScreen, getPickedVersionLabel(walk, 'Haiku 4.5'));
        assert.ok(generalScreen.text.includes(say(walk, 'model.general.claudeLine', { model: 'Haiku 4.5' })), generalScreen.text);

        const following = await topic.open();
        await topic.waitForPick(following, say(walk, 'topicSetting.sameAsGeneralButton', { value: 'Haiku 4.5' }));
      });

      it('General\'s model refused in a topic: it stays General\'s, the topics of that account run the one before, and both chats say so', async () => {
        const general = new ModelScreens(walk, generalTopicThreadId);
        await general.sendAndWait(`/model ${walk.refused.name}`, walk.refused.name);
        const refusedText = say(walk, 'model.refused', { model: walk.refused.name });
        const accountLine = say(walk, 'model.refusedOnAccount', { account: say(walk, 'account.mainLabel'), model: 'Haiku 4.5' });
        topic.type('/new');
        const notice = await topic.sendAndWait(walk.generalTask, refusedText);
        assert.equal(notice.text, [refusedText, `${say(walk, 'model.backToPrevious', { previous: 'Haiku 4.5' })} ${say(walk, 'model.agentGoesOn')}`].join('\n'));
        const told = await general.waitForMessage('General to be told', (message) => message.text.includes(refusedText));
        assert.equal(told.text, `${refusedText}\n${accountLine}`);
        await getCharness().waitFor('the agent to be told to go on', agentTimeoutMs, () => getModelsThatRead(say(walk, 'apiRetry.continueNudge')).at(-1)?.startsWith('claude-haiku-4-5') === true);

        const following = await topic.open();
        await topic.waitForPick(following, say(walk, 'topicSetting.sameAsGeneralButton', { value: 'Haiku 4.5' }));
        assert.ok(following.text.split('\n')[0].endsWith(` — ${say(walk, 'model.insteadOfGeneral', { model: walk.refused.name })}`), following.text);
        const generalScreen = await general.open();
        assert.ok(generalScreen.text.includes(`${say(walk, 'model.general.claudeLine', { model: walk.refused.name })}\n${accountLine}`), generalScreen.text);
        await general.tap(generalScreen, say(walk, 'model.general.claudeDecidesButton'));
        await general.waitForPick(generalScreen, say(walk, 'model.general.claudeDecidesButton'));
      });

      for (const [index, command] of walk.endings.entries()) {
        it(`${command} while the topic is on its way back from a refused version: nothing more is said, and the agent is not told to go on`, async () => {
          topic.type('/new');
          await topic.sendAndWait('/model Sonnet 5.5', 'Sonnet 5.5');
          await topic.sendAndWait(`/model ${walk.refused.name}`, walk.refused.name);
          const refusedText = say(walk, 'model.refused', { model: walk.refused.name });
          const countNotices = (): number => topic.listMessages().filter((message) => message.text.includes(refusedText)).length;
          const nudge = say(walk, 'apiRetry.continueNudge');
          const [noticeCount, nudgeCount, outputLength] = [countNotices(), getModelsThatRead(nudge).length, getCharness().output.length];
          topic.type(`${walk.secondTask} ${index}`);
          topic.type(`${walk.followUp} ${index}`);
          await getCharness().waitFor('the way back to begin', agentTimeoutMs, () => getCharness().output.slice(outputLength).includes(`did not run ${walk.refused.id}`));
          topic.type(command);
          if (command === '/quit') {
            await topic.waitForMessage('the agent to be stopped', (message) => message.text.includes(say(walk, 'agent.stopped', { label: 'Claude Code (stream)' })));
            topic.type('/claude');
          }
          if (command === '/sleep') {
            const question = await topic.waitForMessage('the question of /sleep', (message) => topic.getKeyboardLabels(message).flat().includes(say(walk, 'sleep.sleepButtonLabel')));
            await topic.tap(question, say(walk, 'sleep.sleepButtonLabel'));
            await topic.waitForMessage('the topic to be asleep', (message) => message.text.includes(say(walk, 'sleep.resultTitleText')), agentTimeoutMs);
          }
          const task = `${walk.nextTask} ${command.slice(1)}`;
          topic.type(task);
          await waitForModelsThatRead(task, ['claude-sonnet-5-5']);
          assert.equal(countNotices(), noticeCount);
          assert.equal(getModelsThatRead(nudge).length, nudgeCount);

          const kept = await topic.open();
          await topic.waitForPick(kept, pickedSonnet);
          assert.ok(kept.text.split('\n')[0].endsWith(` — ${say(walk, 'model.insteadOfOwn', { model: walk.refused.name })}`), kept.text);
          await topic.tap(kept, generalLabel);
          await topic.waitForPick(kept, generalLabel);
        });
      }

      it('/limits, /limits_autoswitch and /workers name the current versions in one line', async () => {
        const versionsLine = say(walk, 'model.versionsNow', { list: currentVersions });
        topic.type('/limits');
        const getAccountRow = (message: FakeTelegramMessage): string | undefined => topic.getKeyboardData(message).flat().find((data) => data.startsWith('lim_c'));
        const board = await topic.waitForMessage('the /limits board', (message) => getAccountRow(message) !== undefined);
        await topic.tapAndAwaitAnswer(board, getAccountRow(board) ?? '', walk.from);
        await topic.waitForMessageText('the account\'s models on /limits', board, (text) => text.endsWith(versionsLine));

        topic.type('/limits_autoswitch');
        const list = await topic.waitForMessage('the /limits_autoswitch screen', (message) => topic.getKeyboardData(message).flat().includes('fbk_add'));
        await topic.tapAndAwaitAnswer(list, 'fbk_add', walk.from);
        await getCharness().waitFor('the accounts to add', replyTimeoutMs, () => topic.getKeyboardData(list).flat().includes('fbk_addc_default'));
        await topic.tapAndAwaitAnswer(list, 'fbk_addc_default', walk.from);
        await topic.waitForMessageText('the models to add', list, (text) => text.endsWith(versionsLine));

        topic.type('/workers');
        const workers = await topic.waitForMessage('the /workers screen', (message) => topic.getKeyboardData(message).flat().includes('wkr_r0'));
        await topic.tapAndAwaitAnswer(workers, 'wkr_r0', walk.from);
        await topic.waitForMessageText('a worker role', workers, (text) => text.includes(versionsLine));
      });

      it('an account on another provider: no version, no «Other version…», and a typed name of its own stays', async () => {
        writeModels({ ...anthropicModels, apiProvider: 'bedrock' });
        try {
          topic.type('/new');
          await getCharness().waitFor('the account\'s provider to be known', agentTimeoutMs, () => readPersistedState(getLayout()).claudeModels?.accounts.default?.isOtherProvider === true);
          screen = await topic.open();
          assert.deepEqual(topic.getKeyboardLabels(screen), [['Fable', 'Opus'], ['Sonnet', 'Haiku'], [say(walk, 'model.typeNameButton')], [`${generalLabel} ✓`]]);
          await topic.tap(screen, say(walk, 'model.typeNameButton'));
          await topic.waitForMessageText('the prompt for a name', screen, (text) => text === say(walk, 'model.inputPrompt'));
          fakeTelegram.pushOperatorMessage(walk.threadId, 'team-prod', { from: walk.from, replyToMessageId: screen.message_id });
          await topic.waitForPick(screen, `${say(walk, 'model.typeNameButton')}: team-prod`);
          await topic.tap(screen, generalLabel);
          await topic.waitForPick(screen, generalLabel);
        } finally {
          writeModels(anthropicModels);
        }
        topic.type('/new');
        await getCharness().waitFor('the versions to be known again', agentTimeoutMs, () => readPersistedState(getLayout()).claudeModels?.accounts.default?.isOtherProvider === false);
      });
    });
  }
});
