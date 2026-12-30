/**
 * @description `/doctor` line wording: a warning without a hint is the label alone, not `label — `; the CLI lines name only the
 * CLI, so no state contradicts the label; the facts block (system, install, Bot API server, voice) and its escaping for the
 * legacy-Markdown reply. The same lines in the running bot: `telegramCommandsE2e.test.ts` › its first step and the voice steps.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { t, checkKeyInAllLangs, localeCodes, getKeyInLang } from '../i18n';
import {
  escapeDoctorText,
  formatDoctorLine,
  formatDoctorPath,
  readDoctorHome,
  getCliDoctorLine,
  getDoctorBotApiLine,
  getDoctorInstallLine,
  getDoctorSystemLine,
  getDoctorVoiceLines,
  getExternalOpenCodeDoctorLine,
  getOpenCodeV2DoctorLine,
  getPrivacyDoctorLine,
  type DoctorInstallStatus,
} from '../utils/doctorLine';
import { enDict } from '../i18n/en';
import { getOpenCodeServerCheckLine } from '../openCodeV2/serverCheck';
import type { AgentPluginState } from '../types';
import type { CliVersionDisplay } from '../utils/cliVersionRead';
import type { ResolvedSttSettings, SttEngineSetting, UnavailableSttEngine } from '../stt/sttSettings';

test('an ok line is the label behind a check mark', () => {
  assert.equal(formatDoctorLine({ status: 'ok', label: 'tmux found' }, t), '✅ tmux found');
});

test('a warning with a hint reads label — hint', () => {
  assert.equal(formatDoctorLine({ status: 'warn', label: 'claude CLI installed', hint: 'not found' }, t), '⚠️ claude CLI installed — not found');
});

test('a warning without a hint is the label alone — no dangling dash', () => {
  assert.equal(formatDoctorLine({ status: 'warn', label: 'previous state was corrupted' }, t), '⚠️ previous state was corrupted');
  assert.equal(formatDoctorLine({ status: 'warn', label: 'previous state was corrupted', hint: '' }, t), '⚠️ previous state was corrupted');
});

test('a failure reads label — hint', () => {
  assert.equal(formatDoctorLine({ status: 'fail', label: 'can_manage_topics granted', hint: 'grant it' }, t), '❌ can_manage_topics granted — grant it');
});

test('doctor.warnWithoutHint exists in every locale and keeps the {label} placeholder', () => {
  assert.ok(checkKeyInAllLangs('doctor.warnWithoutHint'));
  for (const locale of localeCodes) {
    assert.ok(getKeyInLang(locale, 'doctor.warnWithoutHint')?.includes('{label}'), `doctor.warnWithoutHint in ${locale} lost the {label} placeholder`);
  }
});

test('an admin bot gets no privacy line: Telegram sends a group admin every message, so the flag decides nothing', () => {
  assert.equal(getPrivacyDoctorLine({ isBotAdmin: true, canReadAllGroupMessages: false }, t), null);
  assert.equal(getPrivacyDoctorLine({ isBotAdmin: true, canReadAllGroupMessages: true }, t), null);
});

test('a bot that is not an admin is checked on the privacy flag: off is fine, on fails with the BotFather hint', () => {
  const hint = t('doctor.privacy_hint');
  assert.deepEqual(getPrivacyDoctorLine({ isBotAdmin: false, canReadAllGroupMessages: true }, t), { status: 'ok', label: t('doctor.privacy_off'), hint });
  assert.deepEqual(getPrivacyDoctorLine({ isBotAdmin: false, canReadAllGroupMessages: false }, t), { status: 'fail', label: t('doctor.privacy_off'), hint });
  assert.equal(getPrivacyDoctorLine({ isBotAdmin: false, canReadAllGroupMessages: undefined }, t)?.status, 'fail', 'a flag Telegram did not report is not taken as «off»');
});

test('the privacy hint offers making the bot an admin first, BotFather second — in every locale', () => {
  assert.ok(enDict['doctor.privacy_hint'].startsWith('Make the bot a group admin — or @BotFather'));
  for (const locale of localeCodes) {
    const hint = getKeyInLang(locale, 'doctor.privacy_hint');
    assert.ok(hint?.includes('/setprivacy'), `doctor.privacy_hint in ${locale} still names the BotFather route`);
    assert.ok(locale === 'en' || hint !== enDict['doctor.privacy_hint'], `doctor.privacy_hint in ${locale} is translated`);
    assert.ok(!hint?.startsWith('@BotFather'), `doctor.privacy_hint in ${locale} puts the admin advice before the BotFather route`);
  }
});

test('a CLI line names the CLI and its version when it told one; otherwise a warning that says why — not found, still being read, or there but silent', () => {
  const cli = { label: enDict['doctor.claudeCliLabel'], binary: '/opt/tools/claude' };
  assert.equal(formatDoctorLine(getCliDoctorLine({ kind: 'read', version: '2.1.310 (Claude Code)' }, cli, t), t), '✅ claude CLI 2.1.310 (Claude Code)');
  assert.deepEqual(getCliDoctorLine({ kind: 'reading' }, cli, t), { status: 'warn', label: 'claude CLI', hint: enDict['doctor.cli_version_reading'] });
  assert.equal(
    formatDoctorLine(getCliDoctorLine({ kind: 'missing' }, cli, t), t),
    '⚠️ claude CLI — not found in PATH (auto-install will run on /claude or /opencode)',
    'a missing CLI is not called «installed» in the same line',
  );
  assert.equal(
    formatDoctorLine(getCliDoctorLine({ kind: 'unreadable', failureReason: 'printed nothing' }, cli, t), t),
    '⚠️ claude CLI — installed, but it gave no version (printed nothing); check that `/opt/tools/claude --version` runs',
    'one sentence behind the label: «installed» and «no version» once each, the command names the binary the bot runs',
  );
});

test('the opencode line of a slow binary that timed out says it is installed, never «not found»', () => {
  const line = formatDoctorLine(getCliDoctorLine({ kind: 'unreadable', failureReason: 'timed out after 5000 ms' }, { label: enDict['doctor.opencodeCliLabel'], binary: 'opencode' }, t), t);
  assert.equal(line, '⚠️ opencode CLI — installed, but it gave no version (timed out after 5000 ms); check that `opencode --version` runs');
  assert.ok(!line.includes(enDict['doctor.cli_missing']));
});

test('a version with Markdown characters is escaped, so the legacy-Markdown reply is not refused', () => {
  const line = getCliDoctorLine({ kind: 'read', version: '1.2.3_dev*' }, { label: 'opencode CLI', binary: 'opencode' }, t);
  assert.equal(line.label, 'opencode CLI 1.2.3\\_dev\\*');
  assert.equal(escapeDoctorText('a_b*c`d[e]'), 'a\\_b\\*c\\`d\\[e]', 'the four characters legacy Markdown reads, nothing else');
});

test('the CLI labels and the silent-CLI hint in every locale: the hint keeps {reason} and {binary}, the labels name the CLI only', () => {
  for (const key of ['doctor.cli_version_unreadable', 'doctor.claudeCliLabel', 'doctor.opencodeCliLabel']) assert.ok(checkKeyInAllLangs(key), key);
  for (const locale of localeCodes) {
    const hint = getKeyInLang(locale, 'doctor.cli_version_unreadable') ?? '';
    assert.ok(hint.includes('{reason}') && hint.includes('{binary}'), `doctor.cli_version_unreadable in ${locale} lost a placeholder`);
    assert.equal(getKeyInLang(locale, 'doctor.claudeCliLabel'), 'claude CLI', `${locale}: the label says nothing a state could contradict`);
    assert.equal(getKeyInLang(locale, 'doctor.opencodeCliLabel'), 'opencode CLI', locale);
  }
});

test('a path shows the home folder as ~, so a pasted reply carries no user name; a path outside the home stays as it is', () => {
  const posixHome = (...folders: string[]) => ({ folders, isWindows: false });
  assert.equal(formatDoctorPath('/home/john/projects', posixHome('/home/john')), '~/projects');
  assert.equal(formatDoctorPath('/home/john', posixHome('/home/john/')), '~');
  assert.equal(formatDoctorPath('/home/johnny/projects', posixHome('/home/john')), '/home/johnny/projects', 'another folder that starts with the same letters');
  assert.equal(formatDoctorPath('/srv/charness/data', posixHome('/home/john')), '/srv/charness/data');
  assert.equal(formatDoctorPath('/Home/John/x', posixHome('/home/john')), '/Home/John/x', 'POSIX paths keep their case');
  assert.equal(formatDoctorPath('/root/x', posixHome('/')), '/root/x', 'a home of / is no home to hide');
  assert.equal(formatDoctorPath('opencode', posixHome('/home/john')), 'opencode', 'a bare command');
});

test('a home behind a link: the path through its real folder (a WORK_ROOT from the resolved current folder) is ~ too', () => {
  const linkedHome = { folders: ['/home/john', '/data/home/john'], isWindows: false };
  assert.equal(formatDoctorPath('/data/home/john/projects', linkedHome), '~/projects');
  assert.equal(formatDoctorPath('/home/john/projects', linkedHome), '~/projects');
});

test('WSL: a path into the Windows home through /mnt reads <Windows home>, whoever the Linux user is', () => {
  const linuxHome = { folders: ['/home/dev'], isWindows: false };
  assert.equal(formatDoctorPath('/mnt/c/Users/John Smith/projects', linuxHome), '<Windows home>/projects');
  assert.equal(formatDoctorPath('/mnt/d/users/john', linuxHome), '<Windows home>', 'another drive, another case, the home itself');
  assert.equal(formatDoctorPath('/mnt/c/Program Files/tool', linuxHome), '/mnt/c/Program Files/tool', 'outside the Users folder');
  assert.equal(formatDoctorPath('/mnt/c/Users', linuxHome), '/mnt/c/Users', 'the Users folder itself names nobody');
  assert.equal(formatDoctorPath('/home/dev/mnt/c/Users/x', linuxHome), '~/mnt/c/Users/x', 'only at the start of the path');
});

test('readDoctorHome: the home as HOME names it and, behind a link, its real folder too; Windows paths only on Windows', { skip: process.platform === 'win32' && 'POSIX HOME' }, () => {
  const savedHome = process.env.HOME;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'charness-doctor-home-')));
  const realHome = path.join(root, 'data', 'john');
  const linkedHome = path.join(root, 'home-john');
  fs.mkdirSync(realHome, { recursive: true });
  fs.symlinkSync(realHome, linkedHome);
  try {
    process.env.HOME = linkedHome;
    assert.deepEqual(readDoctorHome(), { folders: [linkedHome, realHome], isWindows: false });
    assert.equal(formatDoctorPath(path.join(realHome, 'projects'), readDoctorHome()), '~/projects', 'a WORK_ROOT from the resolved current folder');
    process.env.HOME = realHome;
    assert.deepEqual(readDoctorHome(), { folders: [realHome], isWindows: false }, 'no link: one spelling');
    process.env.HOME = path.join(root, 'missing');
    assert.deepEqual(readDoctorHome(), { folders: [path.join(root, 'missing')], isWindows: false }, 'an unresolvable home is matched as spelled');
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('on Windows the home matches with any slash and any letter case', () => {
  const windowsHome = { folders: ['C:\\Users\\John Smith'], isWindows: true };
  assert.equal(formatDoctorPath('C:\\Users\\John Smith\\.charness', windowsHome), '~\\.charness');
  assert.equal(formatDoctorPath('C:/Users/John Smith/projects', windowsHome), '~\\projects', 'WORK_ROOT typed with forward slashes');
  assert.equal(formatDoctorPath('c:\\users\\john smith\\projects', windowsHome), '~\\projects', 'another letter case');
  assert.equal(formatDoctorPath('C:\\Users\\John Smithson\\x', windowsHome), 'C:\\Users\\John Smithson\\x');
  assert.equal(formatDoctorPath('D:\\work', { folders: ['C:\\'], isWindows: true }), 'D:\\work', 'a drive root is no home to hide');
  assert.equal(formatDoctorPath('C:\\work', { folders: ['C:\\'], isWindows: true }), 'C:\\work');
});

test('the silent-CLI hint names the binary with its home as ~', () => {
  const line = getCliDoctorLine({ kind: 'unreadable', failureReason: 'exit 1' }, { label: 'claude CLI', binary: formatDoctorPath('/home/john/.npm-global/bin/claude', { folders: ['/home/john'], isWindows: false }) }, t);
  assert.equal(formatDoctorLine(line, t), '⚠️ claude CLI — installed, but it gave no version (exit 1); check that `~/.npm-global/bin/claude --version` runs');
});

// ── the facts block ─────────────────────────────────────────────────────

test('the system line tells native Windows from Windows via WSL, and names macOS and Linux with their version and the CPU', () => {
  assert.equal(getDoctorSystemLine({ kind: 'windowsNative', name: 'Windows 11', release: '10.0.22631', arch: 'x64' }, t), '🖥 Windows 11, build 10.0.22631 (native, without WSL), x64');
  assert.equal(
    getDoctorSystemLine({ kind: 'wsl', wslVersion: 2, distro: 'Ubuntu-22.04', kernel: '5.15.167.4-microsoft-standard-WSL2', arch: 'x64' }, t),
    '🖥 Windows via WSL 2, Ubuntu-22.04, Linux 5.15.167.4-microsoft-standard-WSL2, x64',
  );
  assert.equal(getDoctorSystemLine({ kind: 'wsl', wslVersion: null, distro: null, kernel: '6.6.0-custom', arch: 'x64' }, t), '🖥 Windows via WSL, Linux 6.6.0-custom, x64');
  assert.equal(getDoctorSystemLine({ kind: 'linux', distro: 'Ubuntu 24.04.1 LTS', kernel: '6.8.0-48-generic', arch: 'x64' }, t), '🖥 Ubuntu 24.04.1 LTS, Linux 6.8.0-48-generic, x64');
  assert.equal(getDoctorSystemLine({ kind: 'linux', distro: null, kernel: '6.8.0', arch: 'arm64' }, t), '🖥 Linux 6.8.0, arm64');
  assert.equal(getDoctorSystemLine({ kind: 'macos', version: '15.1', darwinRelease: '24.1.0', arch: 'arm64' }, t), '🖥 macOS 15.1, arm64');
  assert.equal(getDoctorSystemLine({ kind: 'macos', version: null, darwinRelease: '24.1.0', arch: 'arm64' }, t), '🖥 macOS (Darwin 24.1.0), arm64');
  assert.equal(getDoctorSystemLine({ kind: 'other', name: 'FreeBSD', release: '14.1-RELEASE', arch: 'x64' }, t), '🖥 FreeBSD 14.1-RELEASE, x64');
  assert.equal(getDoctorSystemLine({ kind: 'wsl', wslVersion: 1, distro: 'my_distro', kernel: '4.4.0-19041-Microsoft', arch: 'x64' }, t), '🖥 Windows via WSL 1, my\\_distro, Linux 4.4.0-19041-Microsoft, x64');
});

function createInstallStatus(installKind: DoctorInstallStatus['installKind'], overrides: Partial<DoctorInstallStatus> = {}): DoctorInstallStatus {
  return { running: { version: '3.4.1', commit: '63df326' }, installKind, isHotMode: false, ...overrides };
}

test('the install line: the version, how it is installed, hot mode, the container and Node — no install folder', () => {
  const node = 'v22.23.3';
  assert.equal(
    getDoctorInstallLine({ status: createInstallStatus({ kind: 'checkout', root: '/home/user/charness' }, { isHotMode: true }), containerRuntime: 'Docker', nodeVersion: node }, t),
    '📦 Charness 3.4.1 · git 63df326 · hot · Docker · Node v22.23.3',
  );
  const npmLine = getDoctorInstallLine({ status: createInstallStatus({ kind: 'npmGlobal', prefix: '/home/user/.npm-global' }), containerRuntime: null, nodeVersion: node }, t);
  assert.equal(npmLine, '📦 Charness 3.4.1 · npm · Node v22.23.3');
  assert.ok(!npmLine.includes('/home/user'), 'the npm prefix (a home folder) is not shown');
  assert.equal(getDoctorInstallLine({ status: createInstallStatus({ kind: 'ephemeral' }), containerRuntime: 'Podman', nodeVersion: node }, t), '📦 Charness 3.4.1 · npx · Podman · Node v22.23.3');
  const pnpm = createInstallStatus({ kind: 'notifyOnly', reason: 'packageManager', manualCommand: 'pnpm add -g charness@latest', isCheckout: false });
  assert.equal(getDoctorInstallLine({ status: pnpm, containerRuntime: null, nodeVersion: node }, t), '📦 Charness 3.4.1 · pnpm · Node v22.23.3');
  const local = createInstallStatus({ kind: 'notifyOnly', reason: 'localInstall', manualCommand: 'npm install charness@latest', isCheckout: false });
  assert.equal(getDoctorInstallLine({ status: local, containerRuntime: null, nodeVersion: node }, t), '📦 Charness 3.4.1 · npm, inside a project · Node v22.23.3');
  const readOnlyCheckout = createInstallStatus({ kind: 'notifyOnly', reason: 'readOnlyCheckout', manualCommand: 'x', isCheckout: true }, { running: { version: '3.4.1', commit: null } });
  assert.equal(getDoctorInstallLine({ status: readOnlyCheckout, containerRuntime: null, nodeVersion: node }, t), '📦 Charness 3.4.1 · git · Node v22.23.3');
  const noExecveNpm = createInstallStatus({ kind: 'notifyOnly', reason: 'noExecve', manualCommand: 'npm install -g charness@latest', isCheckout: false });
  assert.equal(getDoctorInstallLine({ status: noExecveNpm, containerRuntime: null, nodeVersion: node }, t), '📦 Charness 3.4.1 · npm · Node v22.23.3');
  assert.equal(getDoctorInstallLine({ status: null, containerRuntime: null, nodeVersion: node }, t), `📦 Charness ${enDict['version.unknown']} · Node v22.23.3`, 'before the updater knows the install');
});

test('the Bot API line: official when no root is set or it names api.telegram.org; a custom server by its host and port only', () => {
  assert.equal(getDoctorBotApiLine(undefined, t), '📡 Telegram Bot API: official server');
  assert.equal(getDoctorBotApiLine('  ', t), '📡 Telegram Bot API: official server');
  assert.equal(getDoctorBotApiLine('https://api.telegram.org', t), '📡 Telegram Bot API: official server');
  const custom = getDoctorBotApiLine('http://user:secret@127.0.0.1:8081/bot123456789:AAHsecretsecretsecretsecretsecret/?token=abc', t);
  assert.equal(custom, '📡 Telegram Bot API: custom server (127.0.0.1:8081)');
  for (const secret of ['secret', 'user', '123456789', 'token']) assert.ok(!custom.includes(secret), `no ${secret} from the address`);
  assert.equal(getDoctorBotApiLine('not a url', t), '📡 Telegram Bot API: custom server (address unreadable)');
  assert.equal(getDoctorBotApiLine('file:///var/lib/bot-api', t), '📡 Telegram Bot API: custom server (address unreadable)', 'an address with no host');
  assert.equal(getDoctorBotApiLine('https://bot_api.example.com', t), '📡 Telegram Bot API: custom server (bot\\_api.example.com)');
});

const groqEngine: SttEngineSetting = { id: 'q1', kind: 'groq', apiKey: 'gsk_secret' };
const localEngine: SttEngineSetting = { id: 'g', kind: 'gigaam' };
const customEngine: SttEngineSetting = { id: 'u1', kind: 'url', url: 'https://stt.example.com/v1/audio/transcriptions?key=secret' };
const missingKeyEngine: SttEngineSetting = { id: 'o1', kind: 'openai' };

function createResolvedStt(engines: SttEngineSetting[], unavailable: UnavailableSttEngine[], overrides: Partial<ResolvedSttSettings> = {}): ResolvedSttSettings {
  return {
    settings: { engines, language: null, gigaam: { idleMinutes: 60, workers: 4 } },
    source: 'ok',
    engines: [],
    unavailable,
    needsAutoInstall: false,
    errors: [],
    ...overrides,
  };
}

const minuteMs = 60_000;
const now = 1_765_000_000_000;

test('the voice line lists the engines in the order a voice note tries them, each skipped one with why — never a key or a URL path', () => {
  const resolved = createResolvedStt([localEngine, groqEngine, customEngine, missingKeyEngine], [
    { id: 'g', kind: 'gigaam', reason: 'notInstalled' },
    { id: 'o1', kind: 'openai', reason: 'missingKey' },
  ]);
  const [line] = getDoctorVoiceLines({ resolved, lastOutcome: undefined, now }, t);
  assert.equal(line, '🎙 Voice recognition: GigaAM (local) (not installed) → Groq → stt.example.com → OpenAI (no API key)');
  assert.deepEqual(getDoctorVoiceLines({ resolved, lastOutcome: undefined, now }, t).length, 1, 'no voice note recorded: no line about it');
});

test('every reason an engine is skipped has its short word in every locale', () => {
  for (const reason of ['disabled', 'notInstalled', 'installing', 'unhealthy', 'languageNotSupported', 'noOwnerContext', 'missingKey', 'missingUrl']) {
    assert.ok(checkKeyInAllLangs(`doctor.about.voiceSkip.${reason}`), reason);
  }
});

test('the voice line with none set up, with an invalid file, and with the last good settings kept', () => {
  assert.deepEqual(getDoctorVoiceLines({ resolved: createResolvedStt([], []), lastOutcome: undefined, now }, t), ['🎙 Voice recognition: no engines set up']);
  const invalid = createResolvedStt([], [], { source: 'invalid', errors: ['stt.json engines.1.api_key: unknown key'] });
  assert.deepEqual(getDoctorVoiceLines({ resolved: invalid, lastOutcome: undefined, now }, t), ['⚠️ Voice recognition is off: the settings file is invalid (stt.json engines.1.api\\_key: unknown key)']);
  const lastGood = createResolvedStt([groqEngine], [], { source: 'lastGood', errors: ['stt.json language: must be a two-letter ISO-639-1 code like ru'] });
  assert.deepEqual(getDoctorVoiceLines({ resolved: lastGood, lastOutcome: undefined, now }, t), [
    '🎙 Voice recognition: Groq',
    '⚠️ The voice settings file is invalid (stt.json language: must be a two-letter ISO-639-1 code like ru); the last good settings stay in force',
  ]);
});

test('the last voice note: recognised by which engine, or failed (in which engine) with its error — a failure as a warning', () => {
  const resolved = createResolvedStt([localEngine, groqEngine], []);
  const lines = (lastOutcome: Parameters<typeof getDoctorVoiceLines>[0]['lastOutcome']) => getDoctorVoiceLines({ resolved, lastOutcome, now }, t)[1];
  assert.equal(lines({ at: now - 5 * minuteMs, isRecognised: true, engineId: 'q1' }), '🎙 Last voice note, 5 min ago: recognised by Groq');
  assert.equal(lines({ at: now - 30_000, isRecognised: true, engineId: 'gone' }), '🎙 Last voice note, just now: recognised', 'an engine removed since is not named');
  assert.equal(
    lines({ at: now - 3 * 60 * minuteMs, isRecognised: false, engineId: 'g', error: 'HTTP 503: model_loading' }),
    '⚠️ Last voice note, 3 h ago: failed in GigaAM (local) — HTTP 503: model\\_loading',
  );
  assert.equal(lines({ at: now - 2 * minuteMs, isRecognised: false, error: 'download failed: socket hang up' }), '⚠️ Last voice note, 2 min ago: failed — download failed: socket hang up');
  assert.equal(lines({ at: now + minuteMs, isRecognised: true }), '🎙 Last voice note, just now: recognised', 'a clock that went back reads «just now»');
});

describe('OpenCode 2\'s line of /doctor', () => {
  const binary = '~/.charness/tools/opencode/2.5.1/opencode';
  const read = { kind: 'read', version: '2.5.1' } as const;
  const getText = (facts: { display: CliVersionDisplay; pluginState: AgentPluginState }) => formatDoctorLine(getOpenCodeV2DoctorLine({ ...facts, binary }, t), t);

  test('names the version, whether the Charness plugin works, and the binary in use', () => {
    assert.equal(getText({ display: read, pluginState: 'loaded' }), `✅ OpenCode 2.5.1 · Charness plugin loaded · \`${binary}\``);
    assert.equal(getText({ display: read, pluginState: 'notLoaded' }), `⚠️ OpenCode 2.5.1 · Charness plugin not loaded · \`${binary}\``);
  });

  test('says that the server does not run instead of a plugin it did not ask', () => {
    assert.equal(getText({ display: read, pluginState: 'serverDown' }), `✅ OpenCode 2.5.1 · the server is not running · \`${binary}\``);
  });

  test('a server that runs and gives no answer is not called stopped, and nothing is said of a plugin nobody could ask for', () => {
    assert.equal(getText({ display: read, pluginState: 'serverSilent' }), `⚠️ OpenCode 2.5.1 · the server does not answer · \`${binary}\``);
    assert.equal(getText({ display: read, pluginState: 'unknown' }), `✅ OpenCode 2.5.1 · \`${binary}\``);
  });

  test('a server the operator runs is named by its address, never by a binary that need not be there', () => {
    const address = 'http://127.0.0.1:4096';
    const getServerText = (server: Parameters<typeof getExternalOpenCodeDoctorLine>[0]): string => formatDoctorLine(getExternalOpenCodeDoctorLine(server, t), t);
    assert.equal(getServerText({ address, version: '2.5.1', pluginState: 'loaded' }), `✅ OpenCode 2.5.1 · Charness plugin loaded · \`${address}\``);
    assert.equal(getServerText({ address, version: null, refusal: null }), `⚠️ OpenCode — the server does not answer · \`${address}\``);
    assert.equal(
      getServerText({ address, version: null, refusal: getOpenCodeServerCheckLine({ kind: 'unauthorized' }) }),
      `⚠️ OpenCode — The OpenCode server refused the bot's password. \`${address}\``,
    );
  });

  test('a binary that is gone or silent is named with where it should be, not with the PATH the bot never looks in', () => {
    assert.equal(getText({ display: { kind: 'missing' }, pluginState: 'serverDown' }), `⚠️ OpenCode — not found: \`${binary}\``);
    assert.equal(
      getText({ display: { kind: 'unreadable', failureReason: 'exit 1' }, pluginState: 'loaded' }),
      `⚠️ OpenCode — installed, but it gave no version (exit 1); check that \`${binary} --version\` runs`,
    );
  });
});
