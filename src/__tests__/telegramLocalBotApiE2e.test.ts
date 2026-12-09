/**
 * @description Voice notes and files through a self-hosted Bot API server run with `--local`, at PROCESS level: the BUILT
 * charness started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API in its local mode
 * (`telegramE2e/fakeTelegram.ts` `localMode`), a fake speech engine and the fake agent. Such a server answers `getFile` with
 * the ABSOLUTE path of the file on its own disk (its README: "make sure that the bot can correctly handle absolute file paths
 * in response to getFile requests") and serves no file over HTTP; telegraf turns that path into a `file:` link. The bot used
 * to hand that link to Node's http client, and every voice note ended in «Failed to transcribe voice message. (Protocol
 * "file:" not supported. Expected "http:")». One flow, in order:
 *
 *   boot → a topic is bound and the agent started
 *   → a VOICE note: the bot reads it from the server's disk — the engine gets the whole file, the topic the 🎤 echo, the agent
 *     the transcript, and nothing is asked of the file endpoint
 *   → a voice note held at the engine: its copy waits in a private folder (mode 700) of the bot's temp folder — the platform's
 *     (`os.tmpdir()`; the instance's own `TMPDIR` here, `%TEMP%` on Windows), not a fixed `/tmp`, which on Windows is
 *     `<drive>:\tmp` and usually missing — and the folder is gone once the text is there
 *   → a DOCUMENT: saved from the server's disk and announced to the agent; the saved copy holds the file's bytes
 *   → a voice note and a document whose file the bot cannot see (the server's disk is not the bot's): each failure says so in
 *     plain words — and never names the path, which holds the bot token; `/doctor`'s line about the last voice note gives the
 *     failure as the voice path's cleaned error (`utils/voiceOutcome.ts`), without the path or the token either
 *   → a voice note while the bot's temp folder is gone (a `TMPDIR` / `%TEMP%` that is not there): the answer gives the reason
 *     («Write failed: ENOENT»), never the path, which names the OS user, and so does `/doctor`; the bot keeps running.
 *
 * What the unit tests cover instead: the copy, its time limit, the refused protocols and redirects, the errno classes
 * (`download.test.ts`), which `getFile` answers are read from the disk — on Windows too (`telegramFileSource.test.ts`), and the
 * plain words of a read the bot is not allowed (`localBotApiFile.test.ts`).
 *
 * The server's folder holds a `%25` in its name: a path sent through a `file:` link and decoded back names another folder, and
 * every step above failed that way.
 *
 * Nothing leaves the machine: the Bot API and the speech engine are on loopback and the agent is a fake. Everything the test
 * starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeSpeechEngine, type FakeSpeechReply } from './telegramE2e/fakeSpeechEngine';
import { FakeTelegram, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeClaudeLogFileNames, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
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
import { startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { enDict } from '../i18n/en';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 251;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path. Its second half names the server's folder of the bot. */
const fakeBotToken = '1000000001:fake-token-for-the-local-bot-api';
const tokenSecretPart = 'fake-token-for-the-local-bot-api';
const projectFolder = 'local-api-proj';
const voiceFileId = 'voice-local-1';
const unseenVoiceFileId = 'voice-local-2';
const documentFileId = 'document-local-1';
const unseenDocumentFileId = 'document-local-2';
const heldVoiceFileId = 'voice-local-3';
const noTempFolderVoiceFileId = 'voice-local-4';
/** The engine request the flow holds: the second voice that reaches it (the first is the plain voice step's). */
const heldRequestIndex = 1;
const heldTranscript = 'recognised while the test looked';
const heldVoiceByte = 11;
const voiceFileBytes = 2048;
const documentFileBytes = 1024;
const voiceDurationSeconds = 2;
const spokenTranscript = 'read from the server disk';
const documentCaption = 'the report, from the local server';
const unseenDocumentCaption = 'a report the bot cannot see';
const replyTimeoutMs = 20 * 1000;
const transcribingNoteText = enDict['voice.transcribing'];
const missingFileReason = enDict['file.localBotApiFileMissingReason'];
/**
 * The text the fake agent streams for a prompt naming no label (`jiraE2e/fakeClaudeSession.ts`, `Working on <label>.`). A step that
 * hands the agent a prompt waits for it, so a late answer never passes for the next step's answer.
 */
const agentTurnText = 'Working on unknown.';
/** How the bot names the private folder of a voice copy (`bot.ts` `processVoiceJob`). */
const voiceCopyFolderPrefix = 'charness-voice-';
/** A folder only the bot's user may enter: no other local user reads a voice note or plants a link in its place. */
const privateFolderMode = 0o700;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let speechEngine: FakeSpeechEngine;
let topic: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];
let releaseHeldRecognition: (() => void) | null = null;
const heldRecognition = new Promise<void>((resolve) => { releaseHeldRecognition = resolve; });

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

/**
 * The "disk" of the local Bot API server: a folder of the instance's temp tree, which `removeInstanceSync` removes too. Its name
 * holds a `%25`, which a `file:` link would decode into `%` — another folder: the bot must read the path the server named, as is.
 */
function getServerDirectory(instance: IsolatedInstanceLayout): string {
  return path.join(instance.testRoot, 'local bot api server 100%25');
}

/** The instance's temp folder (`TMPDIR` in its env file): what `os.tmpdir()` answers in the bot. */
function getBotTempDirectory(instance: IsolatedInstanceLayout): string {
  return path.join(instance.testRoot, 'bot-tmp');
}

/** The private folders the bot holds its voice copies in, inside its temp folder. */
function listVoiceCopyFolders(): string[] {
  const tempDirectory = getBotTempDirectory(getLayout());
  return fs.readdirSync(tempDirectory).filter((name) => name.startsWith(voiceCopyFolderPrefix)).map((name) => path.join(tempDirectory, name));
}

function readAgentPrompts(): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts));
}

async function waitForAgentPrompt(words: string): Promise<FakeClaudePrompt> {
  let found: FakeClaudePrompt | undefined;
  await getCharness().waitFor(`the agent to read «${words}»`, replyTimeoutMs, () => {
    found = readAgentPrompts().find((prompt) => prompt.text.includes(words));
    return found !== undefined;
  });
  if (!found) throw new Error(`the agent never read «${words}»`);
  return found;
}

/** The bot's first answer to a message: what it posted after it, the «transcribing» note aside. */
async function waitForAnswerTo(messageId: number, description: string): Promise<FakeTelegramMessage> {
  return topic.waitForMessage(description, (message) => message.message_id > messageId && message.from.id === botUser.id && message.text !== transcribingNoteText);
}

/** Waits until the agent's answer to the prompt `messageId` led to is in the topic. */
async function waitForAgentAnswerAfter(messageId: number): Promise<void> {
  await topic.waitForMessage('the agent to answer', (message) => message.message_id > messageId && message.from.id === botUser.id && message.text.includes(agentTurnText));
}

function assertNamesNoPath(text: string): void {
  assert.ok(!text.includes(tokenSecretPart) && !text.includes(getServerDirectory(getLayout())), `the answer names neither the token nor the path: «${text}»`);
}

/**
 * Asks `/doctor` and checks its line about the last voice note: a failure with `error` — the voice path's download error as the
 * record keeps it, cleaned: no path of the instance's test tree (the server's folder, the bot's temp folder) — and no token anywhere.
 */
async function assertDoctorLastVoiceFailed(error: string): Promise<void> {
  const doctor = await topic.sendAndAwaitReply('/doctor', 'Charness Doctor');
  const lastVoiceLine = doctor.text.split('\n').find((line) => line.includes('Last voice note, '));
  const failedLine = enDict['doctor.warnWithoutHint'].replace('{label}', enDict['doctor.about.lastVoiceFailed'].replace('{error}', error));
  const [beforeAgo, afterAgo] = failedLine.split('{ago}');
  assert.ok(lastVoiceLine !== undefined && lastVoiceLine.startsWith(beforeAgo) && lastVoiceLine.endsWith(afterAgo), `the last voice note failed with «${error}»:\n${doctor.text}`);
  assert.ok(!lastVoiceLine.includes(getLayout().testRoot), `no path of the test tree in the line: «${lastVoiceLine}»`);
  assert.ok(!doctor.text.includes(tokenSecretPart), `no token in /doctor:\n${doctor.text}`);
}

describe('a local Bot API server (--local) end to end: built charness, fake Bot API in local mode, fake speech engine, fake agent', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-local-api-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group, localMode: { directory: getServerDirectory(layout), botToken: fakeBotToken } });
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    speechEngine = new FakeSpeechEngine((requestIndex) => (requestIndex === heldRequestIndex
      ? heldRecognition.then((): FakeSpeechReply => ({ status: 200, text: heldTranscript }))
      : { status: 200, text: spokenTranscript }));
    const speechUrl = await speechEngine.start();
    fs.writeFileSync(path.join(path.dirname(layout.envFile), 'stt.json'), `${JSON.stringify({ engines: [{ id: 'u1', kind: 'url', url: speechUrl }] }, null, 2)}\n`);
    fakeTelegram.registerFile(voiceFileId, Buffer.alloc(voiceFileBytes, 7));
    fakeTelegram.registerFile(unseenVoiceFileId, Buffer.alloc(voiceFileBytes, 8));
    fakeTelegram.registerFile(documentFileId, Buffer.alloc(documentFileBytes, 9));
    fakeTelegram.registerFile(unseenDocumentFileId, Buffer.alloc(documentFileBytes, 10));
    fakeTelegram.registerFile(heldVoiceFileId, Buffer.alloc(voiceFileBytes, heldVoiceByte));
    fakeTelegram.registerFile(noTempFolderVoiceFileId, Buffer.alloc(voiceFileBytes, 12));
    fs.mkdirSync(getBotTempDirectory(layout));
    const apiRoot = await fakeTelegram.start();
    writeInstanceEnvFile(layout, {
      CONNECTORS: 'telegram',
      TELEGRAM_BOT_TOKEN: fakeBotToken,
      TELEGRAM_API_ROOT: apiRoot,
      ALLOWED_GROUP_ID: group.id.toString(),
      CHAT_MODE: 'group',
      DATA_DIR: layout.dataDir,
      WORK_ROOT: layout.workRoot,
      TMUX_SOCKET_NAME: layout.tmuxSocketName,
      TMUX_TMPDIR: layout.tmuxTmpDir,
      TMPDIR: getBotTempDirectory(layout),
      CLAUDE_BIN: writeFakeClaudeLauncher(layout, null),
      // A free port nothing listens on: the boot's OpenCode pre-start finds no server and no binary, and gives up.
      OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      ...getTelegramFlowTestTimingsEnv(),
    });
  });

  after(async () => {
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    await speechEngine?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
  });

  it('boots, binds the topic and starts the agent', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
  });

  it('a voice note is read from the server\'s disk: the engine gets the whole file, the topic the echo, the agent the transcript', async () => {
    const voiceMessageId = fakeTelegram.pushOperatorVoice(topicThreadId, voiceFileId, voiceDurationSeconds);
    const answer = await waitForAnswerTo(voiceMessageId, 'the answer to the voice note');
    assert.equal(answer.text, `🎤 ${spokenTranscript}`);
    assert.deepEqual(speechEngine.requests.map((request) => request.audioBytes), [voiceFileBytes], 'the engine got the voice\'s whole file, once');
    await waitForAgentPrompt(spokenTranscript);
    assert.deepEqual(fakeTelegram.downloadedFilePaths, [], 'nothing was asked of the file endpoint: a local server serves none');
    await waitForAgentAnswerAfter(answer.message_id);
  });

  it('a voice note\'s copy waits in a private folder of the bot\'s temp folder — the platform\'s, not a fixed /tmp — while it is recognised, and is gone after', async () => {
    const voiceMessageId = fakeTelegram.pushOperatorVoice(topicThreadId, heldVoiceFileId, voiceDurationSeconds);
    try {
      await getCharness().waitFor('the held voice to reach the engine', replyTimeoutMs, () => speechEngine.requests.length > heldRequestIndex);
      const folders = listVoiceCopyFolders();
      assert.equal(folders.length, 1, `one private folder for the voice in the bot's temp folder, found: [${folders.join(', ')}]`);
      assert.equal(fs.statSync(folders[0]).mode & 0o777, privateFolderMode, 'only the bot\'s user may enter the folder');
      const copies = fs.readdirSync(folders[0]);
      assert.equal(copies.length, 1, `one copy of the voice in its folder, found: [${copies.join(', ')}]`);
      assert.deepEqual(fs.readFileSync(path.join(folders[0], copies[0])), Buffer.alloc(voiceFileBytes, heldVoiceByte), 'the copy holds the voice');
    } finally {
      // Released whatever happened: a voice left in recognition would hold the topic's later voices behind it.
      releaseHeldRecognition?.();
    }
    const answer = await waitForAnswerTo(voiceMessageId, 'the answer to the held voice note');
    assert.equal(answer.text, `🎤 ${heldTranscript}`);
    await getCharness().waitFor('the copy and its folder to be removed', replyTimeoutMs, () => listVoiceCopyFolders().length === 0);
    await waitForAgentAnswerAfter(answer.message_id);
  });

  it('a document is saved from the server\'s disk and announced to the agent', async () => {
    const documentMessageId = fakeTelegram.pushOperatorFile(topicThreadId, 'document', documentFileId, { fileName: 'report.txt', caption: documentCaption });
    const prompt = await waitForAgentPrompt(documentCaption);
    // `… saved to: <path> (1 KB)` — the size Telegram gave follows the path (`buildFilePromptText`).
    const savedPath = /\[Telegram file\] document saved to: (.+?)(?: \([^()]*\))?\n/.exec(prompt.text)?.[1];
    assert.ok(savedPath, `the announcement names the saved file in:\n${prompt.text}`);
    assert.deepEqual(fs.readFileSync(savedPath), Buffer.alloc(documentFileBytes, 9), 'the saved copy holds the bytes of the server\'s file');
    assert.ok(!savedPath.startsWith(getServerDirectory(getLayout())), 'the agent gets the bot\'s own copy, not the server\'s file');
    await waitForAgentAnswerAfter(documentMessageId);
  });

  it('a voice note whose file the bot cannot see: the failure says so in plain words, without the path, and /doctor records it cleaned', async () => {
    fs.rmSync(fakeTelegram.getLocalFilePath(unseenVoiceFileId));
    const engineRequestsBefore = speechEngine.requests.length;
    const voiceMessageId = fakeTelegram.pushOperatorVoice(topicThreadId, unseenVoiceFileId, voiceDurationSeconds);
    const answer = await waitForAnswerTo(voiceMessageId, 'the answer to the unseen voice note');
    assert.equal(answer.text, `${enDict['voice.failed']} ${missingFileReason}`);
    assertNamesNoPath(answer.text);
    assert.equal(speechEngine.requests.length, engineRequestsBefore, 'nothing reached the speech engine');
    await assertDoctorLastVoiceFailed('download failed: Could not read the file the local Bot API server keeps on its disk (ENOENT)');
  });

  it('a document whose file the bot cannot see: the failure says so in plain words, without the path', async () => {
    fs.rmSync(fakeTelegram.getLocalFilePath(unseenDocumentFileId));
    const documentMessageId = fakeTelegram.pushOperatorFile(topicThreadId, 'document', unseenDocumentFileId, { fileName: 'unseen.txt', caption: unseenDocumentCaption });
    const answer = await waitForAnswerTo(documentMessageId, 'the answer to the unseen document');
    assert.equal(answer.text, enDict['file.downloadFailedWithReasonNotice'].replace('{reason}', missingFileReason));
    assertNamesNoPath(answer.text);
    assert.ok(!readAgentPrompts().some((prompt) => prompt.text.includes(unseenDocumentCaption)), 'the agent was not told of a file that never came');
  });

  it('a voice note while the bot\'s temp folder is gone: the answer gives the reason, without the path, and the bot goes on; /doctor records it', async () => {
    const tempDirectory = getBotTempDirectory(getLayout());
    const movedTempDirectory = `${tempDirectory}-moved`;
    const engineRequestsBefore = speechEngine.requests.length;
    fs.renameSync(tempDirectory, movedTempDirectory);
    let answer: FakeTelegramMessage;
    try {
      const voiceMessageId = fakeTelegram.pushOperatorVoice(topicThreadId, noTempFolderVoiceFileId, voiceDurationSeconds);
      answer = await waitForAnswerTo(voiceMessageId, 'the answer to the voice note with no temp folder');
    } finally {
      fs.renameSync(movedTempDirectory, tempDirectory);
    }
    assert.equal(answer.text, `${enDict['voice.failed']} (Write failed: ENOENT)`);
    assert.ok(!answer.text.includes(tempDirectory), `the answer names no path: «${answer.text}»`);
    assert.equal(speechEngine.requests.length, engineRequestsBefore, 'nothing reached the speech engine');
    // The bot still answers: a temp folder it could not use failed this voice note only.
    await topic.sendAndAwaitReply('/status', 'Account:');
    await assertDoctorLastVoiceFailed('download failed: Write failed: ENOENT');
  });
});
