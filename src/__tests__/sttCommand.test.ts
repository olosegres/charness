/**
 * @description The `/stt` command module end to end, with fake Telegram ports and a real `stt.json` on disk:
 * the screen opens, taps edit and save (a stale keyboard is refused), a key is accepted only when plausible,
 * deleted from the topic BEFORE it is used and never appears in any message the bot sends, a custom address is
 * completed and asked for a key, the typed steps end by command, cancel or timeout, "Add engine → GigaAM (local)"
 * hands its message to the install job and puts the engine first, and removing the files drops the engine.
 */

import { test, beforeEach, afterEach, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Context } from 'telegraf';
import { createStt, sttInputTimeoutMs, type SttPorts } from '../connectors/telegram/commands/stt';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString, type SessionKey } from '../sessionKey';
import type { SttInstallProgressMessage } from '../state';
import { getSttPaths, type SttInstallProgress } from '../stt/sttInstall';
import { appendInstallProgress, holdInstallLock, writeInstalledMarker } from './fixtures/sttInstallFiles';
import { computeSttRevision } from '../stt/sttScreenPlan';
import {
  createEmptySttConfig,
  loadSttConfig,
  resetSttConfigCache,
  resolveSttSettings,
  saveSttConfig,
  type SttConfigFile,
} from '../stt/sttSettings';
import type { SttInstallJobOptions } from '../stt/sttAutoInstall';

const sampleKey = 'gsk_sampleSecretKey1234567890';
const key: SessionKey = makeTelegramKey(-1001111111111, 77);
const generalKey: SessionKey = makeTelegramKey(-1001111111111, 1);
const messageId = 900;

interface SentMessage {
  id: number;
  text: string;
  buttons: string[];
}

let dataDir = '';
let configPath = '';
let sent: SentMessage[] = [];
let edits: Array<{ id: number; text: string; buttons: string[] }> = [];
let deleted: number[] = [];
let storedInstallMessage: SttInstallProgressMessage | null = null;
let ownerCalls: string[] = [];
let installRuns: Array<{ progressReports: SttInstallProgress[] }> = [];
let installOutcome: SttInstallProgress = { phase: 'done', detail: '', bytesDownloaded: 0 };
let nextMessageId = 1000;
let commandHandler: ((ctx: Context, key: SessionKey) => Promise<void>) | null = null;
let actionHandler: ((ctx: Context) => Promise<void>) | null = null;
let isAuthorised = true;
/** How often the module ended whatever else waited for a typed text. */
let endedTextWaits = 0;
let pairedGeneralKey: SessionKey | null = generalKey;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-command-'));
  configPath = path.join(dataDir, 'config', 'stt.json');
  resetSttConfigCache();
  sent = [];
  edits = [];
  deleted = [];
  storedInstallMessage = null;
  ownerCalls = [];
  installRuns = [];
  installOutcome = { phase: 'done', detail: '', bytesDownloaded: 0 };
  nextMessageId = 1000;
  commandHandler = null;
  actionHandler = null;
  isAuthorised = true;
  endedTextWaits = 0;
  pairedGeneralKey = generalKey;
});

afterEach(() => {
  mock.timers.reset();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function buttonsOf(extra: object | undefined): string[] {
  const markup = extra as { reply_markup?: { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> } } | undefined;
  return (markup?.reply_markup?.inline_keyboard ?? []).flat().map((button) => `${button.text}|${button.callback_data}`);
}

/** Let the fire-and-forget parts of a tap (the install flow) run to their end. */
async function settle(): Promise<void> {
  for (let round = 0; round < 10; round++) await new Promise((resolve) => setImmediate(resolve));
}

function createFeature(overrides: Partial<SttPorts> = {}) {
  const ports: SttPorts = {
    bot: {
      action: (_pattern: RegExp, handler: (ctx: Context) => Promise<void>) => { actionHandler = handler; },
    } as unknown as SttPorts['bot'],
    command: (_names, handler) => { commandHandler = handler as unknown as (ctx: Context, key: SessionKey) => Promise<void>; },
    getState: () => ({
      getSttInstallProgressMessage: () => storedInstallMessage,
      setSttInstallProgressMessage: async (message: SttInstallProgressMessage | null) => { storedInstallMessage = message; },
    }) as unknown as ReturnType<SttPorts['getState']>,
    replyToThread: async (_key, text, extra) => {
      const id = nextMessageId++;
      sent.push({ id, text, buttons: buttonsOf(extra) });
      return id;
    },
    editThreadMessage: async (_key, id, text, extra) => { edits.push({ id, text, buttons: buttonsOf(extra) }); return true; },
    deleteThreadMessage: async (_key, id) => { deleted.push(id); return true; },
    authoriseContext: async () => (isAuthorised ? key : null),
    withThreadLocale: (_key, fn) => fn(),
    endOtherTextWaits: () => { endedTextWaits += 1; },
    getConfigPath: () => configPath,
    getDataDir: () => dataDir,
    getResolvedSettings: () =>
      resolveSttSettings(loadSttConfig(configPath), {
        isGigaamInstalled: fs.existsSync(getSttPaths(dataDir).markerFile),
        isGigaamInstalling: false,
        isGigaamUnhealthy: false,
        hasOwnerContext: true,
      }, { getGigaamEndpoint: async () => ({ url: 'http://127.0.0.1:1/x', model: 'm' }) }),
    getOwnerContext: () => ({ pid: 1, startToken: 't' }),
    owner: {
      getStatus: async () => ({ state: 'notRunning' as const }),
      stop: async () => { ownerCalls.push('stop'); },
      applySettingsChange: async () => { ownerCalls.push('applySettingsChange'); },
      resetSpawnGuard: () => { ownerCalls.push('resetSpawnGuard'); },
    },
    installJobs: {
      start: async ({ reportTo }: SttInstallJobOptions) => {
        const run = { progressReports: [{ phase: 'downloadingModel', detail: '1/216 MB', bytesDownloaded: 1 } as SttInstallProgress] };
        installRuns.push(run);
        for (const report of run.progressReports) await reportTo(report);
        if (installOutcome.phase === 'done') writeInstalledMarker(dataDir);
        await reportTo(installOutcome);
        return installOutcome;
      },
    },
    getGeneralKey: () => pairedGeneralKey,
    ...overrides,
  };
  const feature = createStt(ports);
  feature.registerSttCommands();
  feature.registerSttCallbacks();
  return feature;
}

interface FakeCallbackContext {
  ctx: Context;
  answers: Array<string | undefined>;
}

function tapContext(data: string): FakeCallbackContext {
  const answers: Array<string | undefined> = [];
  const ctx = {
    match: [data],
    callbackQuery: { data, message: { message_id: messageId } },
    answerCbQuery: async (text?: string) => { answers.push(text); },
  } as unknown as Context;
  return { ctx, answers };
}

async function tap(action: string, args: Array<string | number> = [], revision?: string): Promise<FakeCallbackContext> {
  const currentRevision = revision ?? computeSttRevision(loadSttConfig(configPath).config ?? createEmptySttConfig());
  const data = ['stt', action, ...args, currentRevision].join('_');
  const fake = tapContext(data);
  assert.ok(actionHandler, 'the callbacks are registered');
  await actionHandler(fake.ctx);
  return fake;
}

function writeConfig(overrides: Partial<SttConfigFile>): void {
  saveSttConfig(configPath, { ...createEmptySttConfig(), ...overrides });
}

function readConfig(): SttConfigFile {
  resetSttConfigCache();
  return loadSttConfig(configPath).config ?? createEmptySttConfig();
}

const lastEdit = (): { id: number; text: string; buttons: string[] } => {
  const edit = edits.at(-1);
  assert.ok(edit, 'a message was edited');
  return edit;
};

test('/stt opens the main screen as a new message in the topic, whatever the topic is', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  createFeature();
  assert.ok(commandHandler);
  await commandHandler({} as Context, key);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Voice recognition/);
  assert.deepEqual(
    sent[0].buttons.map((button) => button.replace(/_[0-9a-f]{6}$/, '')),
    ['1. Groq · 10s+25% · ✓|stt_oe_q1', '➕ Add engine|stt_ad', '🌐 Language: auto|stt_lg', '✖️ Close|stt_cl'],
    'nothing of the local engine on the main screen',
  );
  assert.ok(!sent.some((message) => message.text.includes(sampleKey)), 'the key is never printed');
});

test('a tap that is not authorised is refused with the standard answer and changes nothing', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  createFeature();
  isAuthorised = false;
  const { answers } = await tap('us', ['q1']);
  assert.equal(answers.length, 1);
  assert.notEqual(answers[0], undefined);
  assert.equal(readConfig().engines[0].isDisabled, undefined);
  assert.deepEqual(edits, []);
});

test('engine card taps save: use / don\'t use, a timeout preset, the order — and each save tells the owner', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }, { id: 'o1', kind: 'openai', apiKey: 'sk-sampleSecretKey12345' }] });
  createFeature();

  await tap('us', ['q1']);
  assert.equal(readConfig().engines[0].isDisabled, true);
  assert.match(lastEdit().text, /Not in use/);

  await tap('tb', ['q1', 30]);
  assert.deepEqual(readConfig().engines[0].timeout, { baseSeconds: 30, percentOfDuration: 25 });
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('30 s ✓|')));

  await tap('dn', ['q1']);
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['o1', 'q1']);
  assert.equal(ownerCalls.filter((call) => call === 'applySettingsChange').length, 3);
});

test('a keyboard from before a hand edit is refused: the toast says so, the main screen re-renders, nothing is written', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  createFeature();
  const staleRevision = computeSttRevision(readConfig());
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }], language: 'ru' }); // a hand edit
  const before = fs.readFileSync(configPath, 'utf8');

  const { answers } = await tap('us', ['q1'], staleRevision);
  assert.deepEqual(answers, ['The settings changed — refreshed.']);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
  assert.match(lastEdit().text, /Language: ru/);
});

test('checkIsAnySttInputAwaited: true while a topic waits for a pasted key or address, false once it is given', async () => {
  writeConfig({});
  const feature = createFeature();
  assert.equal(feature.checkIsAnySttInputAwaited(), false);
  await tap('ad');
  await tap('an', ['gq']);
  assert.equal(feature.checkIsAnySttInputAwaited(), true);
  await feature.submitSttInput(key, sampleKey, 801);
  assert.equal(feature.checkIsAnySttInputAwaited(), false);
});

test('adding Groq: the key step is armed, an implausible paste stays visible and re-arms, a plausible one is deleted FIRST and saved', async () => {
  writeConfig({});
  const feature = createFeature();
  await tap('ad');
  await tap('an', ['gq']);
  assert.match(lastEdit().text, /Paste the API key now/);
  assert.equal(feature.getAwaitedSttStep(key), 'key');

  await feature.submitSttInput(key, 'я перезагрузил сервис', 501);
  assert.deepEqual(deleted, [], 'not a secret: it stays visible');
  assert.equal(sent.at(-1)?.text.startsWith('❌ That does not look like an API key'), true);
  assert.equal(feature.getAwaitedSttStep(key), 'key', 'still armed');
  assert.deepEqual(readConfig().engines, []);

  await feature.submitSttInput(key, `  ${sampleKey}\n`, 502);
  assert.deepEqual(deleted, [502], 'the pasted key is removed from the topic');
  assert.equal(feature.getAwaitedSttStep(key), null);
  const saved = readConfig();
  assert.deepEqual(saved.engines.map((engine) => [engine.id, engine.kind, engine.apiKey]), [['q1', 'groq', sampleKey]]);
  assert.match(lastEdit().text, /Key saved/);
  assert.match(lastEdit().text, /1\/1 · Groq/);

  const everythingSent = JSON.stringify([...sent, ...edits]);
  assert.ok(!everythingSent.includes(sampleKey), 'the key never appears in anything the bot sent or edited');
  assert.ok(!everythingSent.includes('gsk_'), 'not even a prefix of it');
});

test('changing the key of an existing engine replaces it and shows no key', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  const feature = createFeature();
  await tap('ky', ['q1']);
  const replacement = 'gsk_replacementKey9876543210';
  await feature.submitSttInput(key, replacement, 777);
  assert.deepEqual(deleted, [777]);
  assert.equal(readConfig().engines[0].apiKey, replacement);
  assert.ok(!JSON.stringify([...sent, ...edits]).includes(replacement));
});

test('a custom server: the address is completed, then "does it need a key?" — no saves it, yes arms the key', async () => {
  writeConfig({});
  const feature = createFeature();
  await tap('ad');
  assert.equal(endedTextWaits, 0);
  await tap('an', ['ur']);
  assert.equal(endedTextWaits, 1, 'the address is the one text the topic waits for');
  assert.match(lastEdit().text, /Send the address of the server/);
  assert.equal(feature.getAwaitedSttStep(key), 'url', 'the output trace redacts the address message too');

  await feature.submitSttInput(key, 'not an address', 601);
  assert.match(sent.at(-1)?.text ?? '', /not an http\(s\) address/);
  await feature.submitSttInput(key, 'http://me:pw@stt.local/v1', 602);
  assert.deepEqual(deleted, [602], 'an address with a login in it is removed from the topic');
  assert.match(sent.at(-1)?.text ?? '', /Do not put a login or key into the address/);

  await feature.submitSttInput(key, 'http://stt.local:8000', 603);
  assert.deepEqual(deleted, [602], 'a plain address stays');
  assert.match(lastEdit().text, /Does this server need an API key/);
  assert.equal(feature.getAwaitedSttStep(key), null, 'the next plain message is not swallowed while the buttons are awaited');

  await tap('ku', ['n']);
  assert.deepEqual(readConfig().engines, [{ id: 'u1', kind: 'url', url: 'http://stt.local:8000/v1/audio/transcriptions' }]);
});

test('a custom server with a key: yes arms the paste for the new engine and the key lands on it, deleted from the topic', async () => {
  writeConfig({});
  const feature = createFeature();
  await tap('an', ['ur']);
  await feature.submitSttInput(key, 'https://stt.example/v1', 701);
  await tap('ku', ['y']);
  assert.equal(feature.getAwaitedSttStep(key), 'key');
  await feature.submitSttInput(key, sampleKey, 702);
  assert.deepEqual(deleted, [702]);
  assert.deepEqual(readConfig().engines, [{ id: 'u1', kind: 'url', url: 'https://stt.example/v1/audio/transcriptions', apiKey: sampleKey }]);
  assert.ok(!JSON.stringify([...sent, ...edits]).includes(sampleKey));
});

test('the step is armed before its prompt is out: what ends it meanwhile really ends it', async () => {
  writeConfig({});
  let feature: ReturnType<typeof createFeature> | null = null;
  const seen: Array<string | null> = [];
  feature = createFeature({
    // The edit fails, so the prompt is a new message; another question of the topic opens while it is on its way.
    editThreadMessage: async () => false,
    replyToThread: async (_key, text) => {
      seen.push(feature?.getAwaitedSttStep(key) ?? null);
      await feature?.cancelSttInput(key, { isSilent: true });
      sent.push({ id: nextMessageId, text, buttons: [] });
      return nextMessageId++;
    },
  });
  await tap('an', ['gq']);
  assert.deepEqual(seen, ['key']);
  assert.equal(feature.getAwaitedSttStep(key), null, 'the newer question stands alone');
});

test('the prompt that came as a new message is the one that is edited', async () => {
  writeConfig({});
  const editedIds: number[] = [];
  const feature = createFeature({ editThreadMessage: async (_key, id) => { editedIds.push(id); return id !== messageId; } });
  await tap('an', ['gq']);
  await feature.cancelSttInput(key);
  assert.deepEqual(editedIds, [messageId, sent.at(-1)?.id]);
});

test('a prompt that could not be sent leaves no step behind', async () => {
  writeConfig({});
  const feature = createFeature({ editThreadMessage: async () => false, replyToThread: async () => null });
  await tap('an', ['gq']);
  assert.equal(feature.getAwaitedSttStep(key), null);
});

test('a command, the cancel button and a silent teardown each end an armed step; a plain message is then no longer swallowed', async () => {
  writeConfig({});
  const feature = createFeature();
  await tap('an', ['gq']);
  await feature.cancelSttInput(key);
  assert.equal(feature.getAwaitedSttStep(key), null);
  assert.equal(lastEdit().text, 'Cancelled.');

  await tap('an', ['gq']);
  await tap('cn');
  assert.equal(feature.getAwaitedSttStep(key), null);
  assert.match(lastEdit().text, /Voice recognition/, 'the cancel button returns to the main screen');

  await tap('an', ['gq']);
  const editsBefore = edits.length;
  await feature.cancelSttInput(key, { isSilent: true });
  assert.equal(feature.getAwaitedSttStep(key), null);
  assert.equal(edits.length, editsBefore, 'a teardown says nothing');
});

test('an armed step expires after ten minutes: the prompt is retired and a late paste is no longer taken for a key', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  writeConfig({});
  const feature = createFeature();
  await tap('an', ['gq']);
  assert.equal(feature.getAwaitedSttStep(key), 'key');
  mock.timers.tick(sttInputTimeoutMs - 1);
  assert.equal(feature.getAwaitedSttStep(key), 'key');
  mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(feature.getAwaitedSttStep(key), null);
  assert.match(lastEdit().text, /Timed out/);
});

test('re-arming (a wrong paste) restarts the ten minutes instead of leaving the old timer to cut the new try short', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  writeConfig({});
  const feature = createFeature();
  await tap('an', ['gq']);
  mock.timers.tick(sttInputTimeoutMs - 1000);
  await feature.submitSttInput(key, 'too short', 801);
  mock.timers.tick(5000);
  assert.equal(feature.getAwaitedSttStep(key), 'key', 'the first timer was replaced');
});

test('Add engine → GigaAM when it is not installed: confirm screen, then Install hands the SAME message to the job; at the end the message is the local card and the engine is first', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  createFeature();
  await tap('ad');
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('GigaAM (local)|stt_an_gg_')), 'offered although it is not installed');
  await tap('an', ['gg']);
  assert.match(lastEdit().text, /400 MB/);
  assert.match(lastEdit().text, /up to about 0\.9 GB for long ones/);
  assert.match(lastEdit().text, /Russian only/);
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('⬇️ Install|stt_ei_')));
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['q1'], 'asking changes nothing');

  await tap('ei');
  await settle();
  assert.equal(installRuns.length, 1);
  const installEdits = edits.filter((edit) => edit.id === messageId);
  assert.ok(installEdits.some((edit) => edit.text.includes('Downloading the model 1/216 MB')), installEdits.map((edit) => edit.text).join(' | '));
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['g', 'q1'], 'the local engine joins first');
  assert.ok(ownerCalls.includes('applySettingsChange'));
  assert.equal(lastEdit().id, messageId, 'the same message');
  assertLocalCardOpened(lastEdit(), 'Local recognition is ready');
  assert.equal(storedInstallMessage, null, 'the install message is forgotten once it ended');
  assert.ok(sent.length === 0, 'no extra message: the install lives in the one the user tapped');
});

/** The message is GigaAM's card: its title, status, RAM line and its own controls next to the common ones. */
function assertLocalCardOpened(edit: { text: string; buttons: string[] }, notice: string): void {
  assert.ok(edit.text.includes(notice), edit.text);
  assert.match(edit.text, /GigaAM v3 — local, Russian only\nStatus: ready · stopped/);
  assert.match(edit.text, /up to ~0\.9 GB on a long voice note/);
  for (const prefix of ['⏱ Timeout: 10s+25%|stt_tm_g_', '⏱ Exit after idle: 60 min|stt_im_g_', '⚙️ Workers: 4|stt_wm_g_', 'Remove from list|stt_ra_g_', '🗑 Remove model files|stt_fa_g_', '⬅️ Back|stt_bk_']) {
    assert.ok(edit.buttons.some((button) => button.startsWith(prefix)), `${prefix} in ${edit.buttons.join(' / ')}`);
  }
}

test('Add engine → GigaAM when it is already installed: it joins first at once and its card opens', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  writeInstalledMarker(dataDir);
  createFeature();
  await tap('ad');
  const { answers } = await tap('an', ['gg']);
  assert.deepEqual(answers, ['Local engine added first.']);
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['g', 'q1']);
  assert.equal(installRuns.length, 0, 'nothing to install');
  assertLocalCardOpened(lastEdit(), '');
  assert.ok(ownerCalls.includes('applySettingsChange'));
});

test('GigaAM listed but its files are missing: the card offers Install, the confirmation\'s Cancel returns to that card', async () => {
  writeConfig({ engines: [{ id: 'g', kind: 'gigaam' }, { id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  createFeature();
  await tap('oe', ['g']);
  assert.match(lastEdit().text, /Status: not installed/);
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('⬇️ Install|stt_ec_g_')), lastEdit().buttons.join(' | '));
  assert.ok(!lastEdit().buttons.some((button) => button.includes('Remove model files')), 'no files to remove');

  await tap('ec', ['g']);
  assert.match(lastEdit().text, /400 MB/);
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('Cancel|stt_oe_g_')), 'Cancel goes back to the card it came from');
  await tap('oe', ['g']);
  assert.match(lastEdit().text, /^🖥 GigaAM v3/);
  assert.equal(installRuns.length, 0, 'cancelling starts nothing');
});

test('Remove model files refused because an install started in the meantime: nothing is deleted and the local card is shown again', async () => {
  writeConfig({ engines: [{ id: 'g', kind: 'gigaam' }, { id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  writeInstalledMarker(dataDir);
  // The install takes its lock while the engine is being stopped — after the tap passed its check, before the files go.
  createFeature({
    owner: {
      getStatus: async () => ({ state: 'notRunning' as const }),
      stop: async () => { holdInstallLock(dataDir); },
      applySettingsChange: async () => {},
      resetSpawnGuard: () => {},
    },
  });
  await tap('oe', ['g']);
  const { answers } = await tap('fd', ['g']);
  assert.deepEqual(answers, ['The install is still running.']);
  assert.ok(fs.existsSync(getSttPaths(dataDir).markerFile), 'the files are still there');
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['g', 'q1'], 'the row stays');
  assert.match(lastEdit().text, /^🖥 GigaAM v3/, 'the card, not the main screen');
});

test('Add engine → GigaAM while an install is already running attaches to it instead of starting another', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  holdInstallLock(dataDir);
  createFeature();
  await tap('an', ['gg']);
  await settle();
  assert.equal(installRuns.length, 1, 'the job was attached to, through the same message');
  assert.ok(edits.some((edit) => edit.id === messageId && edit.text.includes('Downloading the model')));
});

test('a failed install shows the error and the log tail with Retry, and leaves the list alone', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  installOutcome = { phase: 'failed', detail: '', bytesDownloaded: 0, error: 'the model check failed', logTail: ['boom'] };
  createFeature();
  await tap('ei');
  await settle();
  const finalEdit = lastEdit();
  assert.match(finalEdit.text, /could not be installed: the model check failed/);
  assert.match(finalEdit.text, /boom/);
  assert.ok(finalEdit.buttons.some((button) => button.startsWith('🔁 Retry|stt_er_')));
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['q1']);
  assert.equal(storedInstallMessage, null, 'a failed install is forgotten too');
});

test('an install started from /stt remembers its message WITH the enable flag while it runs, and forgets it at the end', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  let rememberedWhileRunning: SttInstallProgressMessage | null = null;
  createFeature({
    installJobs: {
      start: async ({ reportTo }: SttInstallJobOptions) => {
        rememberedWhileRunning = storedInstallMessage;
        await reportTo({ phase: 'checking', detail: '', bytesDownloaded: 0 });
        writeInstalledMarker(dataDir);
        return installOutcome;
      },
    },
  });
  await tap('ei');
  await settle();
  assert.deepEqual(rememberedWhileRunning, { threadKey: keyToString(key), messageId, shouldEnableOnDone: true });
  assert.equal(storedInstallMessage, null);
});

test('a finished install into a FULL engine list says so instead of "ready", and leaves the list alone', async () => {
  const sixEngines = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'].map((id) => ({ id, kind: 'groq' as const, apiKey: sampleKey }));
  writeConfig({ engines: sixEngines });
  createFeature();
  await tap('ei');
  await settle();
  assert.match(lastEdit().text, /not in the engine list: the list is full \(6 engines\)/);
  assert.doesNotMatch(lastEdit().text, /is ready/);
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('⚙️ Settings|stt_bk_')));
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['q1', 'q2', 'q3', 'q4', 'q5', 'q6']);
  assert.equal(storedInstallMessage, null);
});

test('a finished install whose settings file cannot be written names the file instead of "ready"', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  createFeature();
  // From here on the settings directory is a plain file: the next write fails (ENOTDIR).
  fs.rmSync(path.dirname(configPath), { recursive: true, force: true });
  fs.writeFileSync(path.dirname(configPath), 'not a directory');
  await tap('ei', [], computeSttRevision(createEmptySttConfig()));
  await settle();
  assert.match(lastEdit().text, new RegExp(`could not be written \\(${configPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
  assert.doesNotMatch(lastEdit().text, /is ready/);
});

const rememberedHere = (shouldEnableOnDone: boolean | undefined): SttInstallProgressMessage => ({
  threadKey: keyToString(key),
  messageId: 321,
  ...(shouldEnableOnDone === undefined ? {} : { shouldEnableOnDone }),
});

test('boot, the install job still runs (a reload mid-install): the remembered message is continued and, at the end, the engine joins the list', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  holdInstallLock(dataDir);
  storedInstallMessage = rememberedHere(true);
  const feature = createFeature();
  await feature.resumeSttInstallAtBoot();

  assert.equal(installRuns.length, 1, 'attached to the job');
  const ownEdits = edits.filter((edit) => edit.id === 321);
  assert.ok(ownEdits.some((edit) => edit.text.includes('Downloading the model 1/216 MB')), ownEdits.map((edit) => edit.text).join(' | '));
  assert.equal(lastEdit().id, 321);
  assert.match(lastEdit().text, /Local recognition is ready/);
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('⬅️ Back|stt_bk_')), 'the re-attached message keeps its buttons');
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['g', 'q1'], 'the local engine joined although this is not the process that started the install');
  assert.equal(storedInstallMessage, null);
  assert.equal(sent.length, 0);
});

test('boot, the install job failed while the bot was running before the reload: the same message ends with the error and Retry', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  holdInstallLock(dataDir);
  storedInstallMessage = rememberedHere(true);
  installOutcome = { phase: 'failed', detail: '', bytesDownloaded: 0, error: 'the model check failed', logTail: ['boom'] };
  await createFeature().resumeSttInstallAtBoot();
  assert.equal(lastEdit().id, 321);
  assert.match(lastEdit().text, /could not be installed: the model check failed/);
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('🔁 Retry|stt_er_')));
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['q1']);
  assert.equal(storedInstallMessage, null);
});

test('boot, the install FINISHED while the bot was down: the frozen message becomes "ready" with its buttons and the engine joins the list', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  writeInstalledMarker(dataDir);
  appendInstallProgress(dataDir, { phase: 'done', detail: '', bytesDownloaded: 0 });
  storedInstallMessage = rememberedHere(true);
  await createFeature().resumeSttInstallAtBoot();

  assert.equal(installRuns.length, 0, 'no job is started for an install that already ended');
  assert.equal(lastEdit().id, 321);
  assert.match(lastEdit().text, /Local recognition is ready/);
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('⬅️ Back|stt_bk_')));
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['g', 'q1']);
  assert.equal(storedInstallMessage, null);
});

test('boot, an install started by stt.json (no flag) that finished while down leaves the engine list as the file has it', async () => {
  writeConfig({ engines: [{ id: 'g', kind: 'gigaam', isDisabled: true }] });
  writeInstalledMarker(dataDir);
  appendInstallProgress(dataDir, { phase: 'done', detail: '', bytesDownloaded: 0 });
  storedInstallMessage = rememberedHere(undefined);
  await createFeature().resumeSttInstallAtBoot();
  assert.match(lastEdit().text, /Local recognition is ready/);
  assert.equal(readConfig().engines[0].isDisabled, true, 'a switched-off local engine is not switched on behind the operator\'s back');
  assert.equal(storedInstallMessage, null);
});

test('boot, the install job died while the bot was down: the message says it ended without a result, with Retry', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  storedInstallMessage = rememberedHere(true);
  await createFeature().resumeSttInstallAtBoot();
  assert.equal(installRuns.length, 0);
  assert.match(lastEdit().text, /could not be installed: the install job ended without a result/);
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('🔁 Retry|stt_er_')));
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['q1']);
  assert.equal(storedInstallMessage, null);
});

test('boot, a "done" line whose files are gone is not trusted: it is reported as ended without a result', async () => {
  writeConfig({});
  appendInstallProgress(dataDir, { phase: 'done', detail: '', bytesDownloaded: 0 });
  storedInstallMessage = rememberedHere(true);
  await createFeature().resumeSttInstallAtBoot();
  assert.match(lastEdit().text, /ended without a result/);
  assert.deepEqual(readConfig().engines, []);
});

test('boot, a job that failed while the bot was down shows ITS error and log tail', async () => {
  writeConfig({});
  appendInstallProgress(dataDir, { phase: 'failed', detail: '', bytesDownloaded: 0, error: 'no space left', logTail: ['write failed'] });
  storedInstallMessage = rememberedHere(true);
  await createFeature().resumeSttInstallAtBoot();
  assert.match(lastEdit().text, /no space left/);
  assert.match(lastEdit().text, /write failed/);
});

test('boot, a remembered message that was deleted gets a fresh one with the outcome', async () => {
  writeConfig({});
  writeInstalledMarker(dataDir);
  appendInstallProgress(dataDir, { phase: 'done', detail: '', bytesDownloaded: 0 });
  storedInstallMessage = rememberedHere(true);
  await createFeature({ editThreadMessage: async () => false }).resumeSttInstallAtBoot();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Local recognition is ready/);
  assert.ok(sent[0].buttons.some((button) => button.startsWith('⬅️ Back|stt_bk_')));
  assert.equal(storedInstallMessage, null);
});

test('boot, a remembered message with an unreadable topic key is dropped without a crash', async () => {
  writeConfig({});
  storedInstallMessage = { threadKey: 'not a key', messageId: 5 };
  await createFeature().resumeSttInstallAtBoot();
  assert.equal(storedInstallMessage, null);
  assert.equal(edits.length + sent.length, 0);
});

test('boot, stt.json names the local engine before it is installed: the install reports into General and enables nothing', async () => {
  writeConfig({ engines: [{ id: 'g', kind: 'gigaam' }] });
  await createFeature().resumeSttInstallAtBoot();
  assert.equal(installRuns.length, 1);
  assert.equal(sent.length, 1, 'one message in General');
  assert.match(sent[0].text, /Downloading the model 1\/216 MB/);
  assert.match(lastEdit().text, /Local recognition is ready/);
  assert.equal(lastEdit().id, sent[0].id, 'the same message is edited into the outcome');
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('⬅️ Back|stt_bk_')));
  assert.deepEqual(readConfig().engines, [{ id: 'g', kind: 'gigaam' }]);
  assert.equal(storedInstallMessage, null);
});

test('boot, with no group paired the auto-install reports as log lines only', async () => {
  writeConfig({ engines: [{ id: 'g', kind: 'gigaam' }] });
  pairedGeneralKey = null;
  const logLines: string[] = [];
  mock.method(console, 'log', (line: string) => { logLines.push(line); });
  await createFeature().resumeSttInstallAtBoot();
  assert.equal(sent.length + edits.length, 0);
  assert.ok(logLines.includes('[STT] install: downloadingModel 1/216 MB'), logLines.join('\n'));
  assert.ok(logLines.includes('[STT] install finished: the local engine starts with the next voice note'), logLines.join('\n'));
});

test('boot, nothing to resume: no message, no running job, a settings file that needs nothing — nothing happens', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  await createFeature().resumeSttInstallAtBoot();
  assert.equal(installRuns.length, 0);
  assert.equal(sent.length + edits.length, 0);
});

test('an auto-install does not start a second reporter while a message already owns the running install', async () => {
  writeConfig({ engines: [{ id: 'g', kind: 'gigaam' }] });
  holdInstallLock(dataDir);
  storedInstallMessage = rememberedHere(true);
  await createFeature().startSttAutoInstall();
  assert.equal(installRuns.length, 0);
  assert.equal(sent.length + edits.length, 0);
});

test('the install button is refused once the engine is installed (a stale screen)', async () => {
  writeConfig({});
  writeInstalledMarker(dataDir);
  createFeature();
  const { answers } = await tap('ei');
  assert.deepEqual(answers, ['The settings changed — refreshed.']);
  assert.equal(installRuns.length, 0);
});

test('Remove model files (on the local card): asks first and Cancel returns to the card; then it stops the sidecar, deletes the files and drops the row', async () => {
  writeConfig({ engines: [{ id: 'g', kind: 'gigaam' }, { id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  writeInstalledMarker(dataDir);
  createFeature();
  await tap('oe', ['g']);
  await tap('fa', ['g']);
  assert.match(lastEdit().text, /Remove the model files/);
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('Cancel|stt_oe_g_')), 'Cancel goes back to the card');
  assert.ok(fs.existsSync(getSttPaths(dataDir).markerFile), 'asking removes nothing');

  await tap('oe', ['g']);
  assert.match(lastEdit().text, /^🖥 GigaAM v3/);
  const { answers } = await tap('fd', ['g']);
  assert.deepEqual(answers, ['Local engine files removed.']);
  assert.deepEqual(ownerCalls.slice(0, 1), ['stop']);
  assert.equal(fs.existsSync(getSttPaths(dataDir).markerFile), false);
  assert.equal(fs.existsSync(getSttPaths(dataDir).venvDir), false);
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['q1']);
  assert.match(lastEdit().text, /Voice recognition/, 'the main screen, without the row');
});

test('Remove from list keeps the files; the engine comes back through Add engine without another install', async () => {
  writeConfig({ engines: [{ id: 'g', kind: 'gigaam' }, { id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  writeInstalledMarker(dataDir);
  createFeature();
  await tap('ra', ['g']);
  assert.match(lastEdit().text, /Its files stay on disk/);
  await tap('rd', ['g']);
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['q1']);
  assert.ok(fs.existsSync(getSttPaths(dataDir).markerFile), 'the files stay');
  assert.deepEqual(
    lastEdit().buttons.map((button) => button.replace(/_[0-9a-f]{6}$/, '')),
    ['1. Groq · 10s+25% · ✓|stt_oe_q1', '➕ Add engine|stt_ad', '🌐 Language: auto|stt_lg', '✖️ Close|stt_cl'],
    'installed but not listed: nothing local on the main screen',
  );

  await tap('ad');
  await tap('an', ['gg']);
  assert.deepEqual(readConfig().engines.map((engine) => engine.id), ['g', 'q1']);
  assert.equal(installRuns.length, 0);
});

test('"Try again now" (on the local card) lifts the spawn-storm guard and stays on the card; idle and workers pickers save and return to it; Close deletes the screen', async () => {
  writeConfig({ engines: [{ id: 'g', kind: 'gigaam' }] });
  writeInstalledMarker(dataDir);
  createFeature();

  await tap('rt', ['g']);
  assert.ok(ownerCalls.includes('resetSpawnGuard'));
  assert.match(lastEdit().text, /^🖥 GigaAM v3/);

  await tap('ls', ['ru']);
  assert.equal(readConfig().language, 'ru');
  await tap('im', ['g']);
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('5 min|stt_is_g_5_')));
  await tap('is', ['g', 0]);
  assert.equal(readConfig().gigaam.idleMinutes, 0);
  assert.match(lastEdit().text, /^🖥 GigaAM v3/, 'back on the card');
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('⏱ Exit after idle: never|stt_im_g_')));
  await tap('ws', ['g', 8]);
  assert.equal(readConfig().gigaam.workers, 8);
  assert.ok(lastEdit().buttons.some((button) => button.startsWith('⚙️ Workers: 8|stt_wm_g_')));

  await tap('cl');
  assert.deepEqual(deleted, [messageId]);
});

test('a cloud engine\'s card has no idle, workers or file controls — those exist only on the local card', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }, { id: 'g', kind: 'gigaam' }] });
  writeInstalledMarker(dataDir);
  createFeature();
  await tap('oe', ['q1']);
  assert.deepEqual(
    lastEdit().buttons.map((button) => button.replace(/_[0-9a-f]{6}$/, '')),
    ['⬇️ Down|stt_dn_q1', '🚫 Don\'t use|stt_us_q1', '⏱ Timeout: 10s+25%|stt_tm_q1', '🔑 Change key|stt_ky_q1', '🗑 Remove|stt_ra_q1', '⬅️ Back|stt_bk'],
  );
  for (const action of ['im', 'wm'] as const) {
    const { answers } = await tap(action, ['q1']);
    assert.deepEqual(answers, ['The settings changed — refreshed.'], `${action} on a cloud engine is refused`);
  }
});

test('an unwritable stt.json answers "could not write", changes nothing and does not touch the process', async () => {
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  createFeature();
  const before = fs.readFileSync(configPath, 'utf8');
  fs.mkdirSync(`${configPath}.${process.pid}.tmp`); // the temp file of the atomic write cannot be created
  const editsBefore = edits.length;
  const { answers } = await tap('us', ['q1']);
  assert.deepEqual(answers, [`❌ Could not write the settings file ${configPath} — see the bot log.`], 'the toast names the file');
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
  assert.equal(edits.length, editsBefore, 'the screen is not re-rendered as if it had worked');
  assert.ok(!ownerCalls.includes('applySettingsChange'));
});

test('a path too long for a toast is told whole as a message in the topic; the toast carries its start', async () => {
  configPath = path.join(dataDir, 'a-very-long-directory-name-'.repeat(8), 'stt.json');
  writeConfig({ engines: [{ id: 'q1', kind: 'groq', apiKey: sampleKey }] });
  createFeature();
  fs.mkdirSync(`${configPath}.${process.pid}.tmp`);
  const { answers } = await tap('us', ['q1']);
  assert.equal(answers.length, 1, 'the tap is answered once');
  const toast = answers[0] ?? '';
  assert.ok(toast.length <= 200 && toast.endsWith('…'), `the toast is the start of the notice, cut to fit: ${toast.length} characters`);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes(configPath), 'the whole path is in the message');
  assert.ok(sent[0].text.startsWith(toast.slice(0, -1)), 'the toast is the start of that message');
});

test('a key that cannot be saved is still deleted from the topic, and the screen names the file', async () => {
  writeConfig({});
  const feature = createFeature();
  await tap('an', ['gq']);
  fs.rmSync(path.dirname(configPath), { recursive: true, force: true });
  fs.writeFileSync(path.dirname(configPath), 'not a directory');
  await feature.submitSttInput(key, sampleKey, 801);
  assert.deepEqual(deleted, [801], 'the pasted key leaves the topic first');
  assert.ok(lastEdit().text.includes(configPath), lastEdit().text);
  assert.ok(![...sent, ...edits].some((message) => message.text.includes(sampleKey)), 'the key is shown nowhere');
});
