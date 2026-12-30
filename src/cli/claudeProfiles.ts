/**
 * @description `charness claude-profiles [--best] [--model <name> | --role <role>] [--current <name> [--stopped-by-limit] [--last-run-ended-at <ISO>]] [--resume-session <session-id>] [--json]` — the
 * command-line twin of the `claude_profiles` MCP tool, for a worker that has no MCP (a shell script, a child started by
 * hand): which Claude account profile a process should run on — one the `/limits_autoswitch` list holds; a new one goes to
 * an API-credit account of the list first, then to the account whose weekly limit resets soonest. It reads the bot's cache off `DATA_DIR/state.json` (`utils/claudeUsage.ts`; the bot polls every profile's usage
 * on a timer, so the figures are at most a poll old) and never opens the `StateStore` (that would migrate and lock a live
 * bot's file) nor the network — so `--stopped-by-limit` can only leave the account out, not re-read its usage. It also reads
 * `DATA_DIR/account-load.json` (the bot's occupancy snapshot, `accountLoad/snapshot.ts`) besides `state.json`: fresh → the places per
 * account and both caps, counted by the bot's own function (`accountLoad/occupancy.ts`); missing or older than 60 s → limits only, one
 * stderr line. The asker is the conversation whose mark (`CHARNESS_CONVERSATION_ID`) its own environment carries; the CLI reserves nothing.
 *
 *   --best         print ONLY the config directory the next process starts under (the recommended profile's; a hand-over's new worker's) — an EMPTY line for the default
 *                  profile (set nothing) — so `CLAUDE_CONFIG_DIR="$(charness claude-profiles --best)"`
 *                  works as is; exit 1 when no profile is usable (stderr then says which frees up first). A HAND-OVER
 *                  (see `--last-run-ended-at`) exits {@link handOverExitCode} — stdout is still the directory the pick names, for
 *                  information; do not launch from it: ask again for the NEW worker; stderr the `hand over: …` line — so a script
 *                  that resumes the old session under that directory (`set -e`, an `|| …`, a status check) is stopped instead of
 *                  dragging the worker onto another account. This conversation's workers busy (`workersBusy`) → exit 1, stderr: do
 *                  this part yourself in this process; launch nothing. Every account busy (`accountsBusy`) → exit 1, stderr: all
 *                  accounts busy (every place in use) → launch nothing; do this part yourself in this process
 *   --model <name> the model the child will run (`fable` → the Fable weekly window counts besides the shared ones), or
 *                  `<provider>/<model>` (an OpenCode worker: `--best` exits {@link openCodeRoleBestExitCode})
 *   --role <role>  the worker's role, when nothing it follows names its model: the answer leads with the operator's default CLI,
 *                  model and effort for it (`/workers`, `settings.json` `workerRoles`; `worker` in `--json`). It opens no connection,
 *                  so it never calls an OpenCode role unavailable; `--best` with an OpenCode role exits {@link openCodeRoleBestExitCode}
 *                  (there is no Claude account to pick). Not with `--model`.
 *   --current <name>  the profile the session being RESUMED last ran on: it stays there while it can run and is warm (see `--last-run-ended-at`)
 *   --stopped-by-limit  that session broke off on a usage limit: leave `--current` out of the answer
 *   --resume-session <session-id>  the session id of the worker being resumed (a Claude UUID, an OpenCode `ses_…`): it is left
 *                  out of the count its resume takes over
 *   --last-run-ended-at <ISO>  when that worker's last run ended (the last write of its log; absent = cold): the answer then says
 *                  whether to RESUME it or to hand its work to a NEW worker on another account (`resume` in `--json`; a
 *                  `hand over: …` line on stdout, on stderr with `--best`)
 *   --json         the full report as JSON (the MCP tool's shape)
 *
 *   credit <profile> <remainingUsd> [--of <grantUsd>] [--expires YYYY-MM-DD] | credit <profile> --clear
 *                  give the bot the bonus API credit figure of an account billed to API credits (`claudeProfilesCredit.ts`)
 *
 * Every profile folder it lists is repaired first (the entries Claude Code loads as user config are links into `~/.claude` again; a
 * planted replacement is moved aside) — the one thing this command writes besides `credit`.
 *
 * Without a flag: one human line per profile, one line per OpenCode account (every provider: OpenCode's own login of
 * each, `default/<provider>`, and every named login),  with the environment a worker on it runs with — `openCodeAccounts` in `--json` —, then the verdict as the last line. `DATA_DIR` comes from the environment the bot itself reads
 * (`~/.config/charness/.env`, `$PWD/.env`, or `ENV_FILE`).
 */

import * as fs from 'node:fs';
import { loadEnvFiles } from './envLoader';
import { readFlagValue } from './flagValue';
import { runClaudeProfilesCreditCli } from './claudeProfilesCredit';
import { checkIsOpenCodeV2ActivationUnreadableOf, getOpenCodeV2ActivationOf } from '../openCodeV2/selectOpenCodeVersion';
import { resolveDataDir } from '../state';
import { checkIsSameClaudeConfigDir, repairClaudeProfileFolderForLaunch } from '../utils/claudeProfiles';
import { readStateFileObject } from '../stateFile';
import { checkIsRecord } from '../utils/checkIsRecord';
import { setClaudeAccountRecordReader } from '../utils/claudeAgentAccounts';
import { createOpenCodeWorkerAccounts, getOpenCodeDefaultDataHome, type OpenCodeAccountUsageRecord, type OpenCodeWorkerAccount } from '../utils/openCodeProfiles';
import { readOpenCodeLoginRefusal, type OpenCodeProviderUsageRecord } from '../utils/openCodeUsage';
import { getClaudeLaunchChainScope, normaliseFallbackChain } from '../utils/fallbackChain';
import { countOccupancy } from '../accountLoad/occupancy';
import { readAccountLoadSnapshot } from '../accountLoad/snapshot';
import { readConversationMark } from '../accountLoad/conversationMark';
import { composeClaudeProfilesAnswer, getClaudeProfilesAskKind, getClaudeProfilesAskLoad, getClaudeResumeInputs, type ClaudeProfilesAskLoad } from '../accountLoad/claudeProfilesAsk';
import { formatUsd } from '../utils/claudeApiSpend';
import { readClaudeApiCreditAnchors } from '../utils/claudeApiCredit';
import { claudeAuthRefusalWords } from '../utils/claudeAuthRefusal';
import { buildClaudeProfilesCreditReport, buildClaudeProfileUsageViews, getClaudeViewsForAsker } from '../utils/claudeProfileUsageViews';
import { buildClaudeProfilesVerdict, describeOpenCodeSubscription, describeUsedUpWorkerProvider, formatClaudeLaunchLines, formatClaudeUsageWindows, formatOpenCodeUsageWindows, getRecommendedClaudeConfigDir, openCodeV2AccountsHeader } from '../utils/claudeProfilesAnswer';
import { buildClaudeWorkerLaunch } from '../utils/claudeAccountSettings';
import { createWorkerRolesSettingsReader, getInstanceSettingsPath, readOpenCodeWorkerRoot } from '../instanceSettings';
import {
  buildWorkerRoleReportForQuery,
  checkIsWorkerRoleId,
  describeWorkerRole,
  describeWorkerRoleVerdict,
  getWorkerRolePickModel,
  workerRoleIds,
  type WorkerRoleId,
} from '../utils/workerRoles';
import {
  claudeChainExclusionWords,
  describeClaudeChainExclusions,
  claudeSignInOutOfReachWords,
  describeClaudeLaunchOutcome,
  describeClaudeResumeHandOver,
  getClaudeProfileRecordsFromState,
  readStoredClaudeUsageSnapshot,
  type ClaudeProfileReportEntry,
} from '../utils/claudeUsage';

export interface ClaudeProfilesCliArgs {
  isBest: boolean;
  isJson: boolean;
  model: string | null;
  /** The worker's role (`--role`); exclusive with `model`. */
  role: WorkerRoleId | null;
  currentProfile: string | null;
  isStoppedByLimit: boolean;
  /** When the resumed worker's last run ended (epoch ms); `null` = not given. */
  lastRunEndedAtMs: number | null;
  /** The session id of the worker being resumed (`--resume-session`); `null` = a new worker. */
  resumeSessionId: string | null;
}

/**
 * The exit code of `--best` (and `--json` with it) when the answer is a hand-over: the old worker must NOT be resumed on another
 * account, its work goes to a NEW worker on the directory printed. Distinct from 1 (nothing usable) and 2 (a refused flag).
 */
export const handOverExitCode = 3;

/** The exit code of `--best` for an OpenCode worker — a role whose default is an OpenCode model, or `--model <provider>/<model>`: there is no Claude account to pick. */
export const openCodeRoleBestExitCode = 4;

/** The length of `YYYY-MM-DD`, the day part of an ISO instant. */
const isoDayLength = 10;

const usageLine = 'Usage: charness claude-profiles [--best] [--model <name> | --role <role>] [--current <name> [--stopped-by-limit] [--last-run-ended-at <ISO>]] [--resume-session <session-id>] [--json]\n'
  + '       charness claude-profiles credit <profile> <remainingUsd> [--of <grantUsd>] [--expires YYYY-MM-DD] | <profile> --clear';

/** The first argument that turns the command into the one that gives the bot a profile's API credit figure. */
const creditSubcommand = 'credit';

/** Parse the subcommand's flags; `null` with a message for anything unknown. */
export function parseClaudeProfilesCliArgs(argv: readonly string[]): { ok: true; args: ClaudeProfilesCliArgs } | { ok: false; error: string } {
  const args: ClaudeProfilesCliArgs = { isBest: false, isJson: false, model: null, role: null, currentProfile: null, isStoppedByLimit: false, lastRunEndedAtMs: null, resumeSessionId: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const model = readFlagValue(argv, i, '--model');
    const current = readFlagValue(argv, i, '--current');
    const lastRun = readFlagValue(argv, i, '--last-run-ended-at');
    const role = readFlagValue(argv, i, '--role');
    const resumeSession = readFlagValue(argv, i, '--resume-session');
    if (arg === '--best') args.isBest = true;
    else if (arg === '--json') args.isJson = true;
    else if (arg === '--stopped-by-limit') args.isStoppedByLimit = true;
    else if (model !== null) {
      if (model.value === undefined || model.value.trim() === '') return { ok: false, error: '--model needs a value' };
      args.model = model.value;
      i += model.consumed;
    } else if (role !== null) {
      if (role.value === undefined || !checkIsWorkerRoleId(role.value)) return { ok: false, error: `--role needs one of: ${workerRoleIds.join(', ')}` };
      args.role = role.value;
      i += role.consumed;
    } else if (current !== null) {
      if (current.value === undefined || current.value.trim() === '') return { ok: false, error: '--current needs a profile name' };
      args.currentProfile = current.value;
      i += current.consumed;
    } else if (resumeSession !== null) {
      if (resumeSession.value === undefined || resumeSession.value.trim() === '') return { ok: false, error: '--resume-session needs the session id of the worker you resume' };
      args.resumeSessionId = resumeSession.value.trim();
      i += resumeSession.consumed;
    } else if (lastRun !== null) {
      const instantMs = lastRun.value === undefined ? Number.NaN : Date.parse(lastRun.value);
      if (Number.isNaN(instantMs)) return { ok: false, error: '--last-run-ended-at needs an ISO 8601 instant, e.g. 2026-11-21T12:30:00Z' };
      args.lastRunEndedAtMs = instantMs;
      i += lastRun.consumed;
    } else return { ok: false, error: `unknown option: ${arg}` };
  }
  if (args.role !== null && args.model !== null) return { ok: false, error: '--model or --role, not both: --model when the user or a general delegate skill names the worker\'s model, --role when nothing does' };
  if (args.isStoppedByLimit && args.currentProfile === null) return { ok: false, error: '--stopped-by-limit needs --current <name>' };
  if (args.lastRunEndedAtMs !== null && args.currentProfile === null) return { ok: false, error: '--last-run-ended-at needs --current <name>' };
  return { ok: true, args };
}

/** What the bot can tell of an API account's credit, each part after two spaces (the bot's own estimate: see `utils/claudeApiCredit.ts`). */
function formatApiCreditParts(entry: ClaudeProfileReportEntry): string {
  const parts: string[] = [];
  if (entry.probablyUsedUp) parts.push('CREDITS PROBABLY USED UP');
  if (entry.spentUsd !== null) parts.push(`${formatUsd(entry.spentUsd)} spent via the bot`);
  if (entry.remainingEstimateUsd !== null) parts.push(`≈ ${formatUsd(entry.remainingEstimateUsd)} left`);
  if (entry.expiresOn !== null) parts.push(`expires ${entry.expiresOn}`);
  if (entry.renewedAt !== null) parts.push(`renewed ≈ ${entry.renewedAt.slice(0, isoDayLength)}`);
  return parts.map((part) => `  ${part}`).join('');
}

/**
 * @description One human line per OpenCode account: `• default/openrouter «Team»  XDG_DATA_HOME=/…  API key  unset OPENROUTER_API_KEY OPENCODE_AUTH_CONTENT OPENCODE_DB`
 * — `(id, provider)`, the name when it differs from the id, the environment a worker on it runs with, how it is signed in (a ChatGPT
 * login's plan, email and usage); `✗` for a named login that is not signed in and an account that is used up.
 */
export function formatOpenCodeAccountCliLine(account: OpenCodeWorkerAccount, nowMs: number): string {
  const label = account.label === account.id ? '' : ` «${account.label}»`;
  const signIn = !account.loggedIn
    ? 'not signed in'
    : account.authKind === 'subscription'
      ? [describeOpenCodeSubscription(account), account.email, formatOpenCodeUsageWindows(account.usage, nowMs)].filter(Boolean).join('  ')
      : account.authKind === 'apiKey' ? 'API key (pay per use)' : 'enabled by OpenCode';
  const limited = account.limitedUntil === undefined ? '' : `  LIMITED until ${account.limitedUntil}`;
  const name = `${account.loggedIn && limited === '' ? '•' : '✗'} ${account.id}/${account.provider}${label}${limited}`;
  // OpenCode 2 gives no launch environment, so there is nothing to unset either.
  return account.env === undefined ? `${name}  ${signIn}` : `${name}  XDG_DATA_HOME=${account.env.XDG_DATA_HOME}  ${signIn}  unset ${account.unsetEnv.join(' ')}`;
}

/** The bot's OpenCode accounts off `state.json` and the disk, as `claude_profiles` lists them (no catalog here: no connection). */
function readOpenCodeWorkerAccounts(dataDir: string, stateFile: Readonly<Record<string, unknown>>): OpenCodeWorkerAccount[] {
  const readMap = (value: unknown): Record<string, unknown> => (checkIsRecord(value) ? value : {});
  const storeLabels = Object.fromEntries(Object.entries(readMap(stateFile.openCodeDefaultLabels)).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  // The records are the bot's own writes, read field by field: one without a known sign-in kind is left out, a usage that is not one dropped.
  const readUsageRecord = (record: unknown): OpenCodeProviderUsageRecord | undefined => {
    if (!checkIsRecord(record) || (record.authKind !== 'subscription' && record.authKind !== 'apiKey' && record.authKind !== 'unknown')) return undefined;
    const usage = readStoredClaudeUsageSnapshot(record.usage);
    const rejectedWorkerTokenHash = typeof record.rejectedWorkerTokenHash === 'string' ? record.rejectedWorkerTokenHash : undefined;
    const refusal = readOpenCodeLoginRefusal(record.refusal);
    return { authKind: record.authKind, ...(usage === undefined ? {} : { usage }), ...(refusal === undefined ? {} : { refusal }), rejectedWorkerTokenHash };
  };
  const storeUsage = new Map<string, OpenCodeProviderUsageRecord>();
  for (const [provider, record] of Object.entries(readMap(stateFile.openCodeProviderUsage))) {
    const read = readUsageRecord(record);
    if (read !== undefined) storeUsage.set(provider, read);
  }
  const accountUsage: Record<string, OpenCodeAccountUsageRecord> = {};
  for (const [id, record] of Object.entries(readMap(stateFile.openCodeAccountUsage))) {
    const read = readUsageRecord(record);
    if (read !== undefined && checkIsRecord(record) && typeof record.loginKey === 'string') accountUsage[id] = { ...read, loginKey: record.loginKey };
  }
  const claudeRecords = getClaudeProfileRecordsFromState(stateFile);
  setClaudeAccountRecordReader((name) => claudeRecords[name]);
  return createOpenCodeWorkerAccounts({
    getWorkerRoot: readOpenCodeWorkerRoot,
    getDataDir: () => dataDir,
    getDefaultEnv: () => ({ XDG_DATA_HOME: getOpenCodeDefaultDataHome(dataDir) }),
    getStoreUsage: (provider) => storeUsage.get(provider),
    saveStoreUsage: () => undefined,
    getStoreLabels: () => storeLabels,
    getEnv: () => process.env,
    // Read only: this command never polls, so nothing is saved or dropped.
    usageStore: { getAll: () => accountUsage, save: () => undefined, remove: () => undefined },
  }).getAccounts(null);
}

/**
 * One human line (`✓` marks the account the next process goes to): `✓ work «Work (team)»  /data/…/work  mail@example.com personal max  5h 12% 🔄 in 2h · week 40% 🔄 in 2d 1h · Fable 3% 🔄 in 2d 1h`
 * — the id, then the display name when it differs (no Fable part for an account without that window; an account billed to API credits says so and has no windows).
 */
export function formatClaudeProfileCliLine(entry: ClaudeProfileReportEntry, nowMs: number, pickedName?: string): string {
  // `pickedName`: where the NEXT process goes when that is not the report's `recommended` (a hand-over's new worker).
  const marker = (pickedName === undefined ? entry.isRecommended : entry.name === pickedName) ? '✓' : entry.isEligible ? '•' : '✗';
  const isApi = entry.billing === 'api';
  const account = entry.authRefusal !== null
    ? `sign-in refused at ${entry.authRefusal.at}: ${claudeAuthRefusalWords[entry.authRefusal.reason]}`
    : entry.loggedIn === false
    ? entry.isSignInOutOfReach ? claudeSignInOutOfReachWords : 'not signed in'
    : isApi
      ? `${entry.email ?? 'API key'} API billing (pay per use; offered to agents only when the /limits list holds it)`
      : entry.loggedIn === null && entry.email === null
        ? 'not probed yet (open /account once)'
        : `${entry.email ?? '?'} ${entry.kind} ${entry.subscriptionType ?? '?'}`;
  // An account billed to API credits has no windows; its limit is the balance.
  const usage = isApi ? `no windows${formatApiCreditParts(entry)}` : formatClaudeUsageWindows(entry.buckets, entry.isUsageStale, nowMs);
  const limited = entry.limitedUntil && Date.parse(entry.limitedUntil) > nowMs ? `  LIMITED until ${entry.limitedUntil}` : '';
  const notOffered = entry.chainExclusion === null ? '' : `  NOT OFFERED: ${claudeChainExclusionWords[entry.chainExclusion]}`;
  const label = entry.label === entry.name ? '' : ` «${entry.label}»`;
  return `${marker} ${entry.name}${label}  ${entry.configDir ?? '(default: no CLAUDE_CONFIG_DIR)'}  ${account}  ${usage}${limited}${notOffered}`;
}

/**
 * @description The places and the asker's workers as the CLI sees them (`accountLoad/claudeProfilesAsk.ts`, as the MCP tool): off the
 * bot's fresh occupancy snapshot (`account-load.json`), counted with the bot's own function — the worker `--resume-session` names and a
 * reservation that replaces it left out; the asker is the conversation whose mark this process's environment carries (none: no cap; a
 * worker or a shell, not a bot turn, so no turn is left out); an OpenCode ask ranks without places. A snapshot missing or older than
 * 60 s → limits only, one line to `warn`.
 */
export function readCliAccountLoad(
  dataDir: string,
  nowMs: number,
  ask: { resumeSessionId: string | null; isOpenCodeAsk: boolean },
  warn: (line: string) => void,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeProfilesAskLoad {
  const reading = readAccountLoadSnapshot(dataDir, nowMs);
  if (reading.kind !== 'fresh') {
    warn(reading.kind === 'stale'
      ? `the bot's occupancy snapshot is from ${reading.at} (the bot looks stopped): ranked by limits only, no places or worker caps`
      : 'no occupancy snapshot of the bot (account-load.json): ranked by limits only, no places or worker caps');
    return { places: null, workers: null };
  }
  const { snapshot } = reading;
  return getClaudeProfilesAskLoad({
    settings: snapshot,
    occupancy: countOccupancy(snapshot, { resumeSessionId: ask.resumeSessionId }),
    mark: readConversationMark(env),
    isOpenCodeAsk: ask.isOpenCodeAsk,
  });
}

/**
 * @description Run the subcommand; returns the exit code. Output goes to stdout, a refusal to stderr.
 * `readRecords` / `now` are injectable for the unit test; the CLI test drives the built binary instead.
 */
export async function runClaudeProfilesCli(
  argv: readonly string[],
  io: {
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    now?: () => number;
  } = {},
): Promise<number> {
  if (argv[0] === creditSubcommand) return runClaudeProfilesCreditCli(argv.slice(1), io);
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const parsed = parseClaudeProfilesCliArgs(argv);
  if (!parsed.ok) {
    stderr(`${parsed.error}\n${usageLine}\n`);
    return 2;
  }
  const { args } = parsed;
  // The worker inherits what the caller has, not what the bot's env file adds to this process.
  const callerEnvironment = { ...process.env };
  loadEnvFiles();
  const dataDir = resolveDataDir();
  const nowMs = (io.now ?? Date.now)();
  const stateFile = readStateFileObject(dataDir);
  const records = getClaudeProfileRecordsFromState(stateFile);
  // A role reads the operator's default from settings.json (beside the env file just loaded); a broken file says so on stderr.
  const workerRoles = args.role === null ? {} : createWorkerRolesSettingsReader(() => getInstanceSettingsPath(), (line) => stderr(`${line}\n`))();
  // An OpenCode ask (a role whose default is an OpenCode model, or `--model <provider>/<model>`) needs no Claude account: no places, no
  // Claude pick model, the Claude-only resume flags ignored.
  const askKind = getClaudeProfilesAskKind(workerRoles, args.role, args.model);
  const pickModel = getWorkerRolePickModel(workerRoles, args.role, askKind.openCodeModel === null ? args.model : null);
  const load = readCliAccountLoad(dataDir, nowMs, { resumeSessionId: args.resumeSessionId, isOpenCodeAsk: askKind.isOpenCodeAsk }, (line) => stderr(`${line}\n`));
  const views = buildClaudeProfileUsageViews({ dataDir, records, creditAnchors: readClaudeApiCreditAnchors(dataDir) });
  const callerConfigDir = callerEnvironment.CLAUDE_CONFIG_DIR ?? null;
  const caller = views.find(({ configDir }) => configDir !== null && checkIsSameClaudeConfigDir(configDir, callerConfigDir));
  const callerPlace = { askerConfigDir: caller?.configDir ?? null, workDir: process.cwd() };
  const accountReport = buildClaudeProfilesCreditReport(getClaudeViewsForAsker(views, callerPlace), pickModel, nowMs, {
    ...getClaudeResumeInputs(args, askKind),
    chainScope: getClaudeLaunchChainScope(normaliseFallbackChain(stateFile.fallbackChain)),
    places: load.places,
    workers: load.workers,
  });
  // The CLI names no mark (the worker it starts inherits the caller's own environment, the mark included).
  const askAnswer = { mark: null, openCodeModel: askKind.openCodeModel };
  // This conversation runs as many workers as it may: nothing launches, of either CLI — checked before the OpenCode branch.
  if (accountReport.pickReason === 'workersBusy') {
    if (args.isJson) stdout(`${JSON.stringify(composeClaudeProfilesAnswer(accountReport, askAnswer), null, 2)}\n`);
    stderr(`${describeClaudeLaunchOutcome(accountReport, args.currentProfile, 'cli')}\n`);
    return args.isBest ? 1 : 0;
  }
  // As the bot answers: while the activation file cannot be read no OpenCode server starts either.
  const isWithoutOpenCodeWorkers = getOpenCodeV2ActivationOf(dataDir) !== null || checkIsOpenCodeV2ActivationUnreadableOf(dataDir);
  // No OpenCode catalog here (no connection): an OpenCode role is never called unavailable by the CLI for its model.
  const worker = buildWorkerRoleReportForQuery(workerRoles, args.role, accountReport.profiles, { catalog: null, isWithoutWorkers: isWithoutOpenCodeWorkers });
  const report = composeClaudeProfilesAnswer(accountReport, {
    ...askAnswer,
    worker,
    isWithoutOpenCodeWorkers,
    openCodeAccounts: readOpenCodeWorkerAccounts(dataDir, stateFile),
    claudeLaunch: buildClaudeWorkerLaunch({
      configDir: getRecommendedClaudeConfigDir(accountReport),
      ...callerPlace,
      environment: callerEnvironment,
    }),
  });
  const launchText = formatClaudeLaunchLines(report).map((line) => `${line}\n`).join('');
  // A worker is started under whichever folder this names (`CLAUDE_CONFIG_DIR="$(charness claude-profiles --best)"`): every folder it
  // lists is put right first — the layout only, anything moved aside is said on stderr (`utils/claudeProfiles.ts`).
  // Agents run this with the running bot's DATA_DIR on purpose: the repair writes with node:fs, past the data-dir guard (`dataDirFs`).
  for (const entry of report.profiles) repairClaudeProfileFolderForLaunch({ dataDir, configDir: entry.configDir, log: (line) => stderr(`${line}\n`), writeOps: fs });
  const outcome = describeClaudeLaunchOutcome(report, args.currentProfile, 'cli');
  const exclusions = describeClaudeChainExclusions(report);
  const handOver = describeClaudeResumeHandOver(report, args.currentProfile);
  if (args.isBest && askKind.isOpenCodeAsk) {
    stderr(isWithoutOpenCodeWorkers || describeUsedUpWorkerProvider(report) !== null ? `${buildClaudeProfilesVerdict(report, null)}\n` : `${worker === null ? `OpenCode worker (${args.model ?? '?'})` : describeWorkerRole(worker)} — no Claude account to pick\n`);
    if (args.isJson) stdout(`${JSON.stringify(report, null, 2)}\n`);
    return openCodeRoleBestExitCode;
  }
  if (args.isJson) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
    if (!args.isBest) return 0;
    return report.recommended === null ? 1 : handOver === null ? 0 : handOverExitCode;
  }
  if (args.isBest) {
    if (report.recommended === null) {
      // A busy answer says what to do instead, alone; the nothing-usable one names what frees up first.
      stderr(report.pickReason === 'accountsBusy' ? `${outcome}\n` : `no usable Claude profile: ${outcome}${exclusions === null ? '' : ` (${exclusions})`}\n`);
      return 1;
    }
    // The account the pick names: a hand-over's is for information only — the NEW worker is asked for again.
    const entry = report.profiles.find((profile) => profile.name === (report.resume?.profile ?? report.recommended));
    // stdout stays the one config directory a script takes as is; a hand-over says why on stderr AND exits with its own code, so
    // `$(…)` under `set -e` cannot resume the old session under another directory by accident.
    if (handOver !== null) stderr(`${handOver}\n`);
    if (launchText !== '') stderr(launchText);
    stdout(`${entry?.configDir ?? ''}\n`);
    return handOver === null ? 0 : handOverExitCode;
  }
  // A hand-over IS the verdict: the `recommended` line would name the old worker's own account (the launch rule's warm pick).
  const pickedName = handOver === null ? undefined : report.resume?.profile;
  stdout(`${report.profiles.map((entry) => formatClaudeProfileCliLine(entry, nowMs, pickedName)).join('\n')}\n`);
  // Every OpenCode account, for a worker on OpenCode: choose by provider, launch it with that environment. The verdict stays the last line.
  const openCodeAccounts = report.openCodeAccounts ?? [];
  if (openCodeAccounts.length > 0) stdout(`${isWithoutOpenCodeWorkers ? openCodeV2AccountsHeader : 'OpenCode accounts (choose by provider; --model <provider>/<model>):'}\n${openCodeAccounts.map((account) => formatOpenCodeAccountCliLine(account, nowMs)).join('\n')}\n`);
  if (launchText !== '') stdout(launchText);
  const accountLine = handOver ?? `recommended for ${pickModel ?? 'any model'}: ${report.recommended ?? 'none'} (${outcome})`;
  stdout(`${worker === null ? accountLine : describeWorkerRoleVerdict(worker, accountLine, describeUsedUpWorkerProvider(report))}\n`);
  return 0;
}
