import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Translate } from '../i18n';
import type { ContainerRuntime } from '../configDirFile';
import type { UpdateStatus } from '../selfUpdate/updateEngine';
import type { ResolvedSttSettings } from '../stt/sttSettings';
import { getSttEngineName } from '../stt/sttScreenPlan';
import type { AgentPluginState } from '../types';
import type { CliVersionDisplay } from './cliVersionRead';
import type { HostSystem } from './hostSystem';
import { formatAgo } from './updateScreenPlan';
import type { VoiceOutcomeRecord } from './voiceOutcome';

/** One line of the `/doctor` report. */
export interface DoctorLine {
  status: 'ok' | 'warn' | 'fail';
  label: string;
  hint?: string;
}

/**
 * @description Word one `/doctor` line. A warning with no hint is the label alone — the `label — hint` template would
 * leave a dangling dash after it.
 */
export function formatDoctorLine(line: DoctorLine, translate: Translate): string {
  if (line.status === 'ok') return translate('doctor.ok', { label: line.label });
  if (line.status === 'warn') {
    return line.hint
      ? translate('doctor.warn', { label: line.label, hint: line.hint })
      : translate('doctor.warnWithoutHint', { label: line.label });
  }
  return translate('doctor.fail', { label: line.label, hint: line.hint ?? '' });
}

/**
 * @description The privacy-mode line of `/doctor`, or none. Telegram sends a group ADMIN every message whatever the privacy
 * mode says (core.telegram.org/bots/features#privacy-mode), so for an admin bot the flag decides nothing and the greeting does
 * not ask for it — a line that failed on it would contradict the greeting. A bot that is not (known to be) an admin needs the
 * mode off to read free text, so the flag `getMe` reports (`can_read_all_group_messages`, true = privacy mode off) is checked.
 */
export function getPrivacyDoctorLine(
  facts: { isBotAdmin: boolean; canReadAllGroupMessages: boolean | undefined },
  translate: Translate,
): DoctorLine | null {
  if (facts.isBotAdmin) return null;
  return {
    status: facts.canReadAllGroupMessages ? 'ok' : 'fail',
    label: translate('doctor.privacy_off'),
    hint: translate('doctor.privacy_hint'),
  };
}

/** The official Bot API host: a `TELEGRAM_API_ROOT` that names it is still the official server. */
const officialBotApiHost = 'api.telegram.org';
const systemIcon = '🖥';
const installIcon = '📦';
const botApiIcon = '📡';
const voiceIcon = '🎙';
const partSeparator = ', ';
const installPartSeparator = ' · ';
/** A product name, the same in every language. */
const openCodeLabel = 'OpenCode';
const voiceEngineSeparator = ' → ';
/** What legacy Markdown reads as markup outside an entity (core.telegram.org/bots/api#markdown-style): `_`, `*`, backtick, `[`. */
const legacyMarkdownMarkupRe = /[_*`[]/g;

/**
 * @description A value read from the machine or a file (a distribution's name, an error text) as `/doctor`'s legacy-Markdown
 * reply shows it: `my_distro` would otherwise open an italic run, and an unclosed one makes Telegram refuse the whole reply.
 */
export function escapeDoctorText(text: string): string {
  return text.replace(legacyMarkdownMarkupRe, (character) => `\\${character}`);
}

/** The home folder as a `/doctor` path shows it. */
const homeMark = '~';
/** POSIX's and Windows' separators: a path inside the home continues with one of them. */
const pathSeparators = ['/', '\\'];
const trailingSeparatorsRe = /[\\/]+$/;
/** A Windows drive's root (`C:`) left of a home trimmed of its separator: no home to hide. */
const windowsDriveRootRe = /^[A-Za-z]:$/;
/**
 * The Windows home as WSL sees it (`/mnt/c/Users/John`): a WORK_ROOT there is common, and the Linux home (`/home/<user>`) does not
 * cover it. Windows names are case-blind, so `users` matches too.
 */
const wslWindowsHomeRe = /^\/mnt\/[a-z]\/users\/[^/]+(?=\/|$)/i;
/** The Windows home as `/doctor` shows a WSL path into it. */
const windowsHomeMark = '<Windows home>';

/**
 * @name DoctorHome
 * @description The home folder as `/doctor` looks for it: its spellings (`os.homedir()` and, when a link leads to it, the real
 * folder — a WORK_ROOT taken from the current folder is the resolved one) and whether paths are Windows' (any slash, any case).
 */
export interface DoctorHome {
  folders: readonly string[];
  isWindows: boolean;
}

/** @description This process's home: `os.homedir()` and its real path when a link leads to it. */
export function readDoctorHome(): DoctorHome {
  const home = os.homedir();
  let realHome = home;
  try {
    realHome = fs.realpathSync(home);
  } catch {
    // A home that cannot be resolved is matched as it is spelled.
  }
  return { folders: realHome === home ? [home] : [home, realHome], isWindows: process.platform === 'win32' };
}

/** @description What follows `homeFolder` in `fullPath` (`/projects`, `''` for the home itself), or `null` outside it. */
function getPathAfterHome(fullPath: string, homeFolder: string, isWindows: boolean): string | null {
  const candidate = isWindows ? path.win32.normalize(fullPath) : fullPath;
  const home = (isWindows ? path.win32.normalize(homeFolder) : homeFolder).replace(trailingSeparatorsRe, '');
  if (home === '' || windowsDriveRootRe.test(home)) return null;
  const head = candidate.slice(0, home.length);
  const isSameHead = isWindows ? head.toLowerCase() === home.toLowerCase() : head === home;
  if (!isSameHead) return null;
  const rest = candidate.slice(home.length);
  return rest === '' || pathSeparators.includes(rest[0]) ? rest : null;
}

/**
 * @description A path as `/doctor` shows it: the home folder as `~` (`~/projects`), since a reply pasted into a bug report would
 * otherwise carry the OS user's name — also when the path names the home through the link's target, or on Windows with other
 * slashes or letter case (`C:/users/john/x` → `~\x`). A home of `/` or a drive's root (or none) is left as it is. Off Windows, a
 * path into the Windows home through WSL's mounts reads `<Windows home>/projects`. `home` is read once per reply ({@link readDoctorHome}).
 */
export function formatDoctorPath(fullPath: string, home: DoctorHome): string {
  for (const folder of home.folders) {
    const rest = getPathAfterHome(fullPath, folder, home.isWindows);
    if (rest !== null) return `${homeMark}${rest}`;
  }
  return home.isWindows ? fullPath : fullPath.replace(wslWindowsHomeRe, windowsHomeMark);
}

/**
 * @description A CLI's line of `/doctor` from the bot's own read of the binary it launches (`binary`): its version when it told
 * one; a warning that says why otherwise — not found (auto-install offers itself on the first start), still being read (a busy
 * machine), or there but silent about its version, with the read's reason and the command to try (that binary, which need not be
 * the one on the operator's PATH). The label names only the CLI, so no state contradicts it.
 */
export function getCliDoctorLine(display: CliVersionDisplay, cli: { label: string; binary: string }, translate: Translate): DoctorLine {
  const { label, binary } = cli;
  if (display.kind === 'read') return { status: 'ok', label: `${label} ${escapeDoctorText(display.version)}` };
  if (display.kind === 'reading') return { status: 'warn', label, hint: translate('doctor.cli_version_reading') };
  if (display.kind === 'missing') return { status: 'warn', label, hint: translate('doctor.cli_missing') };
  return { status: 'warn', label, hint: translate('doctor.cli_version_unreadable', { reason: display.failureReason, binary }) };
}

const pluginStateKeys = {
  loaded: 'doctor.openCodePluginLoaded',
  notLoaded: 'doctor.openCodePluginNotLoaded',
  serverDown: 'doctor.openCodeServerNotRunning',
  serverSilent: 'doctor.openCodeServerSilent',
  unknown: null,
} as const satisfies Record<AgentPluginState, string | null>;

function getOpenCodeV2ServerLine({ version, pluginState, place }: { version: string; pluginState: AgentPluginState; place: string }, translate: Translate): DoctorLine {
  const pluginKey = pluginStateKeys[pluginState];
  const parts = [`${openCodeLabel} ${escapeDoctorText(version)}`, ...(pluginKey === null ? [] : [translate(pluginKey)]), `\`${place}\``];
  return { status: pluginState === 'notLoaded' || pluginState === 'serverSilent' ? 'warn' : 'ok', label: parts.join(installPartSeparator) };
}

/**
 * @description OpenCode 2's line of `/doctor`: the version of the bot's own binary, whether the Charness plugin works in its server
 * (`/doctor` starts none to know it), and where the binary is.
 */
export function getOpenCodeV2DoctorLine(facts: { display: CliVersionDisplay; pluginState: AgentPluginState; binary: string }, translate: Translate): DoctorLine {
  const { display, pluginState, binary } = facts;
  if (display.kind === 'missing') return { status: 'warn', label: openCodeLabel, hint: translate('doctor.openCodeBinaryMissing', { binary }) };
  if (display.kind !== 'read') return getCliDoctorLine(display, { label: openCodeLabel, binary }, translate);
  return getOpenCodeV2ServerLine({ version: display.version, pluginState, place: binary }, translate);
}

/**
 * @description The same line for a server the operator runs (`externalUrl` of `ACTIVE.json`): what it says of itself and its address,
 * not a binary that the bot does not use. `refusal`: why the bot cannot work with it, as the topics are told; `null`: no answer.
 */
export function getExternalOpenCodeDoctorLine(
  server: { address: string } & ({ version: string; pluginState: AgentPluginState } | { version: null; refusal: string | null }),
  translate: Translate,
): DoctorLine {
  const { address } = server;
  if (server.version !== null) return getOpenCodeV2ServerLine({ version: server.version, pluginState: server.pluginState, place: address }, translate);
  const reason = server.refusal === null
    ? `${translate('doctor.openCodeServerSilent')}${installPartSeparator}`
    // The topics are sent to `/doctor` for more: this is it.
    : `${escapeDoctorText(server.refusal.replace(/\s*\/doctor$/, ''))} `;
  return { status: 'warn', label: openCodeLabel, hint: `${reason}\`${address}\`` };
}

/** @description The machine's name as the system line words it, its parts joined by commas. */
function getHostSystemParts(system: HostSystem, translate: Translate): string[] {
  switch (system.kind) {
    case 'windowsNative':
      return [translate('doctor.about.windowsNative', { windows: system.name, release: system.release })];
    case 'wsl':
      return [
        system.wslVersion === null ? translate('doctor.about.wslUnknownVersion') : translate('doctor.about.wsl', { version: system.wslVersion }),
        ...(system.distro === null ? [] : [system.distro]),
        `Linux ${system.kernel}`,
      ];
    case 'linux':
      return [...(system.distro === null ? [] : [system.distro]), `Linux ${system.kernel}`];
    case 'macos':
      return [system.version === null ? `macOS (Darwin ${system.darwinRelease})` : `macOS ${system.version}`];
    case 'other':
      return [`${system.name} ${system.release}`];
  }
}

/**
 * @description The system line: Windows itself («native, without WSL»), Windows through WSL (its version and distribution when
 * known), macOS or Linux, with the version and the CPU architecture — `🖥 Windows via WSL 2, Ubuntu-22.04, Linux 5.15…, x64`.
 */
export function getDoctorSystemLine(system: HostSystem, translate: Translate): string {
  const text = [...getHostSystemParts(system, translate), system.arch].join(partSeparator);
  return `${systemIcon} ${escapeDoctorText(text)}`;
}

/** The parts of {@link UpdateStatus} the install line reads. */
export type DoctorInstallStatus = Pick<UpdateStatus, 'running' | 'installKind' | 'isHotMode'>;

/** @description How this charness was installed, in a word or two: `npm`, `git 63df326`, `npx`, `pnpm`, a project-local npm. */
function getInstallWord(status: DoctorInstallStatus, translate: Translate): string {
  const { installKind, running } = status;
  const gitWord = running.commit === null ? 'git' : `git ${running.commit}`;
  switch (installKind.kind) {
    case 'npmGlobal':
      return 'npm';
    case 'checkout':
      return gitWord;
    case 'ephemeral':
      return 'npx';
    case 'notifyOnly':
      if (installKind.isCheckout) return gitWord;
      if (installKind.reason === 'packageManager') return installKind.manualCommand.split(' ')[0];
      return installKind.reason === 'localInstall' ? translate('doctor.about.installLocalNpm') : 'npm';
  }
}

/**
 * @description The install line: the version this process started as, how it is installed (`/update` holds the details), hot
 * mode, the container runtime, and Node — `📦 Charness 3.4.1 · git 63df326 · hot · Docker · Node v22.23.3`. Before the updater
 * knows the install (`status` null) the version reads «unknown» and the install part is left out.
 */
export function getDoctorInstallLine(
  input: { status: DoctorInstallStatus | null; containerRuntime: ContainerRuntime | null; nodeVersion: string },
  translate: Translate,
): string {
  const { status, containerRuntime, nodeVersion } = input;
  const parts = [`Charness ${status?.running.version ?? translate('version.unknown')}`];
  if (status !== null) parts.push(getInstallWord(status, translate));
  if (status?.isHotMode) parts.push('hot');
  if (containerRuntime !== null) parts.push(containerRuntime);
  parts.push(`Node ${nodeVersion}`);
  return `${installIcon} ${escapeDoctorText(parts.join(installPartSeparator))}`;
}

/**
 * @description Which Telegram Bot API server the bot talks to: the official one (no `TELEGRAM_API_ROOT`, or one naming
 * api.telegram.org), else a custom one by its host and port only — never its path, query or login, where a token could sit.
 */
export function getDoctorBotApiLine(apiRoot: string | undefined, translate: Translate): string {
  const root = apiRoot?.trim() ?? '';
  if (root === '') return `${botApiIcon} ${translate('doctor.about.botApiOfficial')}`;
  let host: string;
  try {
    host = new URL(root).host;
  } catch {
    return `${botApiIcon} ${translate('doctor.about.botApiCustomUnreadable')}`;
  }
  if (host === '') return `${botApiIcon} ${translate('doctor.about.botApiCustomUnreadable')}`;
  if (host === officialBotApiHost) return `${botApiIcon} ${translate('doctor.about.botApiOfficial')}`;
  return `${botApiIcon} ${translate('doctor.about.botApiCustom', { host: escapeDoctorText(host) })}`;
}

/** @description The voice engines in the order a voice note tries them, each that is skipped with the short reason why. */
function getVoiceEngineList(resolved: ResolvedSttSettings, translate: Translate): string {
  return resolved.settings.engines.map((engine) => {
    const name = escapeDoctorText(getSttEngineName(engine, translate));
    const skipped = resolved.unavailable.find((candidate) => candidate.id === engine.id);
    return skipped === undefined ? name : `${name} (${translate(`doctor.about.voiceSkip.${skipped.reason}`)})`;
  }).join(voiceEngineSeparator);
}

/** @description The last voice note's line: when, and recognised (by which engine) or failed (in which engine, with the error). */
function getLastVoiceLine(resolved: ResolvedSttSettings, outcome: VoiceOutcomeRecord, now: number, translate: Translate): string {
  const ago = formatAgo(Math.max(0, now - outcome.at), translate);
  const engine = resolved.settings.engines.find((candidate) => candidate.id === outcome.engineId);
  const engineName = engine === undefined ? null : escapeDoctorText(getSttEngineName(engine, translate));
  if (outcome.isRecognised) {
    const text = engineName === null
      ? translate('doctor.about.lastVoiceRecognised', { ago })
      : translate('doctor.about.lastVoiceRecognisedBy', { ago, engine: engineName });
    return `${voiceIcon} ${text}`;
  }
  const error = escapeDoctorText(outcome.error ?? '');
  const text = engineName === null
    ? translate('doctor.about.lastVoiceFailed', { ago, error })
    : translate('doctor.about.lastVoiceFailedIn', { ago, engine: engineName, error });
  return translate('doctor.warnWithoutHint', { label: text });
}

/**
 * @description The voice lines: the engines set up, in order (each skipped one with why), or that none is or the settings file is
 * invalid; then how the last voice note ended, when one was recorded — a failure as a warning, with its cleaned error.
 */
export function getDoctorVoiceLines(
  input: { resolved: ResolvedSttSettings; lastOutcome: VoiceOutcomeRecord | undefined; now: number },
  translate: Translate,
): string[] {
  const { resolved, lastOutcome, now } = input;
  const firstError = escapeDoctorText(resolved.errors[0] ?? '');
  const lines: string[] = [];
  if (resolved.source === 'invalid') {
    lines.push(translate('doctor.warnWithoutHint', { label: translate('doctor.about.voiceInvalid', { error: firstError }) }));
  } else if (resolved.settings.engines.length === 0) {
    lines.push(`${voiceIcon} ${translate('doctor.about.voiceNone')}`);
  } else {
    lines.push(`${voiceIcon} ${translate('doctor.about.voiceEngines', { engines: getVoiceEngineList(resolved, translate) })}`);
    if (resolved.source === 'lastGood') lines.push(translate('doctor.warnWithoutHint', { label: translate('doctor.about.voiceLastGood', { error: firstError }) }));
  }
  if (lastOutcome !== undefined) lines.push(getLastVoiceLine(resolved, lastOutcome, now, translate));
  return lines;
}
