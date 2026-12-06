/**
 * @description `charness claude-profiles [--best] [--model <name> | --role <role>] [--current <name> [--stopped-by-limit] [--last-run-ended-at <ISO>]] [--json]` — the
 * command-line twin of the `claude_profiles` MCP tool, for a worker that has no MCP (a shell script, a child started by
 * hand): which Claude account profile a process should run on — one the `/limits_autoswitch` list holds; a new one goes to
 * an API-credit account of the list first, then to the account whose weekly limit resets soonest. It reads the bot's cache off `DATA_DIR/state.json` (`utils/claudeUsage.ts`; the bot polls every profile's usage
 * on a timer, so the figures are at most a poll old) and never opens the `StateStore` (that would migrate and lock a live
 * bot's file) nor the network — so `--stopped-by-limit` can only leave the account out, not re-read its usage.
 *
 *   --best         print ONLY the config directory the next process starts under (the recommended profile's; a hand-over's new worker's) — an EMPTY line for the default
 *                  profile (set nothing) — so `CLAUDE_CONFIG_DIR="$(charness claude-profiles --best)"`
 *                  works as is; exit 1 when no profile is usable (stderr then says which frees up first). A HAND-OVER
 *                  (see `--last-run-ended-at`) exits {@link handOverExitCode} — stdout is still the NEW worker's directory, stderr
 *                  the `hand over: …` line — so a script that resumes the old session under that directory (`set -e`, an
 *                  `|| …`, a status check) is stopped instead of dragging the worker onto another account
 *   --model <name> the model the child will run (`fable` → the Fable weekly window counts besides the shared ones)
 *   --role <role>  the worker's role, when nothing it follows names its model: the answer leads with the operator's default CLI,
 *                  model and effort for it (`/workers`, `settings.json` `workerRoles`; `worker` in `--json`). It opens no connection,
 *                  so it never calls an OpenCode role unavailable; `--best` with an OpenCode role exits {@link openCodeRoleBestExitCode}
 *                  (there is no Claude account to pick). Not with `--model`.
 *   --current <name>  the profile the session being RESUMED last ran on: it stays there while it can run and is warm (see `--last-run-ended-at`)
 *   --stopped-by-limit  that session broke off on a usage limit: leave `--current` out of the answer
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
import { resolveDataDir } from '../state';
import { repairClaudeProfileFolderForLaunch } from '../utils/claudeProfiles';
import { readStateFileObject } from '../stateFile';
import { checkIsRecord } from '../utils/checkIsRecord';
import { getOpenCodeStoreDataHome } from '../utils/openCodeAuthLogin';
import { createOpenCodeWorkerAccounts, type OpenCodeAccountUsageRecord, type OpenCodeWorkerAccount } from '../utils/openCodeProfiles';
import type { OpenCodeProviderUsageRecord } from '../utils/openCodeUsage';
import { getClaudeLaunchChainScope, normaliseFallbackChain } from '../utils/fallbackChain';
import { formatUsd } from '../utils/claudeApiSpend';
import { readClaudeApiCreditAnchors } from '../utils/claudeApiCredit';
import { claudeAuthRefusalWords } from '../utils/claudeAuthRefusal';
import { buildClaudeProfilesCreditReport, buildClaudeProfileUsageViews } from '../utils/claudeProfileUsageViews';
import { createWorkerRolesSettingsReader, getInstanceSettingsPath } from '../instanceSettings';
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
  describeClaudeLaunchOutcome,
  describeClaudeResumeHandOver,
  formatClaudeUsageBucket,
  getClaudeProfileRecordsFromState,
  readStoredClaudeUsageSnapshot,
  type ClaudeProfileReportEntry,
  type ClaudeUsageBucket,
  type ClaudeUsageBucketKind,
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
}

/**
 * The exit code of `--best` (and `--json` with it) when the answer is a hand-over: the old worker must NOT be resumed on another
 * account, its work goes to a NEW worker on the directory printed. Distinct from 1 (nothing usable) and 2 (a refused flag).
 */
export const handOverExitCode = 3;

/** The exit code of `--best --role <role>` when the role's default is an OpenCode model: there is no Claude account to pick. */
export const openCodeRoleBestExitCode = 4;

/** The length of `YYYY-MM-DD`, the day part of an ISO instant. */
const isoDayLength = 10;

const usageLine = 'Usage: charness claude-profiles [--best] [--model <name> | --role <role>] [--current <name> [--stopped-by-limit] [--last-run-ended-at <ISO>]] [--json]\n'
  + '       charness claude-profiles credit <profile> <remainingUsd> [--of <grantUsd>] [--expires YYYY-MM-DD] | <profile> --clear';

/** The first argument that turns the command into the one that gives the bot a profile's API credit figure. */
const creditSubcommand = 'credit';

/** Parse the subcommand's flags; `null` with a message for anything unknown. */
export function parseClaudeProfilesCliArgs(argv: readonly string[]): { ok: true; args: ClaudeProfilesCliArgs } | { ok: false; error: string } {
  const args: ClaudeProfilesCliArgs = { isBest: false, isJson: false, model: null, role: null, currentProfile: null, isStoppedByLimit: false, lastRunEndedAtMs: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const model = readFlagValue(argv, i, '--model');
    const current = readFlagValue(argv, i, '--current');
    const lastRun = readFlagValue(argv, i, '--last-run-ended-at');
    const role = readFlagValue(argv, i, '--role');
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

/** The usage windows on one line — `5h 12% 🔄 in 2h · week 40% 🔄 in 2d 1h[ · Fable 3% …][ (stale)]` — or that none was read yet. */
function formatUsageWindows(buckets: readonly ClaudeUsageBucket[], isStale: boolean, nowMs: number): string {
  if (buckets.length === 0) return 'usage not read yet';
  const find = (kind: ClaudeUsageBucketKind) => buckets.find((bucket) => bucket.kind === kind) ?? null;
  const read = (kind: ClaudeUsageBucketKind) => formatClaudeUsageBucket(find(kind), nowMs, { fallbackBucket: kind === 'session' ? find('weekly_all') : null });
  return `${[
    `5h ${read('session')}`,
    `week ${read('weekly_all')}`,
    ...(find('weekly_scoped') === null ? [] : [`Fable ${read('weekly_scoped')}`]),
  ].join(' · ')}${isStale ? ' (stale)' : ''}`;
}

/**
 * @description One human line per OpenCode account: `• default/openrouter «Team»  XDG_DATA_HOME=/…  API key  unset OPENROUTER_API_KEY OPENCODE_AUTH_CONTENT OPENCODE_DB`
 * — `(id, provider)`, the name when it differs from the id, the environment a worker on it runs with, how it is signed in (a ChatGPT
 * login's plan, email and usage); `✗` for a named login that is not signed in.
 */
export function formatOpenCodeAccountCliLine(account: OpenCodeWorkerAccount, nowMs: number): string {
  const label = account.label === account.id ? '' : ` «${account.label}»`;
  const signIn = !account.loggedIn
    ? 'not signed in'
    : account.authKind === 'subscription'
      ? [`ChatGPT ${account.plan ?? 'subscription'}`, account.email, formatUsageWindows(account.usage?.buckets ?? [], account.usage?.isStale === true, nowMs)].filter(Boolean).join('  ')
      : account.authKind === 'apiKey' ? 'API key (pay per use)' : 'enabled by OpenCode';
  return `${account.loggedIn ? '•' : '✗'} ${account.id}/${account.provider}${label}  XDG_DATA_HOME=${account.env.XDG_DATA_HOME}  ${signIn}  unset ${account.unsetEnv.join(' ')}`;
}

/** The bot's OpenCode accounts off `state.json` and the disk, as `claude_profiles` lists them (no catalog here: no connection). */
function readOpenCodeWorkerAccounts(dataDir: string, stateFile: Readonly<Record<string, unknown>>): OpenCodeWorkerAccount[] {
  const readMap = (value: unknown): Record<string, unknown> => (checkIsRecord(value) ? value : {});
  const storeLabels = Object.fromEntries(Object.entries(readMap(stateFile.openCodeDefaultLabels)).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  // The records are the bot's own writes, read field by field: one without a known sign-in kind is left out, a usage that is not one dropped.
  const readUsageRecord = (record: unknown): OpenCodeProviderUsageRecord | undefined => {
    if (!checkIsRecord(record) || (record.authKind !== 'subscription' && record.authKind !== 'apiKey' && record.authKind !== 'unknown')) return undefined;
    const usage = readStoredClaudeUsageSnapshot(record.usage);
    return { authKind: record.authKind, ...(usage === undefined ? {} : { usage }) };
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
  return createOpenCodeWorkerAccounts({
    getDataDir: () => dataDir,
    getDefaultEnv: () => ({ XDG_DATA_HOME: getOpenCodeStoreDataHome() }),
    getStoreUsage: (provider) => storeUsage.get(provider),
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
    ? 'not signed in'
    : isApi
      ? `${entry.email ?? 'API key'} API billing (pay per use; offered to agents only when the /limits list holds it)`
      : entry.loggedIn === null && entry.email === null
        ? 'not probed yet (open /account once)'
        : `${entry.email ?? '?'} ${entry.kind} ${entry.subscriptionType ?? '?'}`;
  // An account billed to API credits has no windows; its limit is the balance.
  const usage = isApi ? `no windows${formatApiCreditParts(entry)}` : formatUsageWindows(entry.buckets, entry.isUsageStale, nowMs);
  const limited = entry.limitedUntil && Date.parse(entry.limitedUntil) > nowMs ? `  LIMITED until ${entry.limitedUntil}` : '';
  const notOffered = entry.chainExclusion === null ? '' : `  NOT OFFERED: ${claudeChainExclusionWords[entry.chainExclusion]}`;
  const label = entry.label === entry.name ? '' : ` «${entry.label}»`;
  return `${marker} ${entry.name}${label}  ${entry.configDir ?? '(default: no CLAUDE_CONFIG_DIR)'}  ${account}  ${usage}${limited}${notOffered}`;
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
  loadEnvFiles();
  const dataDir = resolveDataDir();
  const nowMs = (io.now ?? Date.now)();
  const stateFile = readStateFileObject(dataDir);
  const records = getClaudeProfileRecordsFromState(stateFile);
  // A role reads the operator's default from settings.json (beside the env file just loaded); a broken file says so on stderr.
  const workerRoles = args.role === null ? {} : createWorkerRolesSettingsReader(() => getInstanceSettingsPath(), (line) => stderr(`${line}\n`))();
  const pickModel = getWorkerRolePickModel(workerRoles, args.role, args.model);
  const accountReport = buildClaudeProfilesCreditReport(buildClaudeProfileUsageViews({ dataDir, records, creditAnchors: readClaudeApiCreditAnchors(dataDir) }), pickModel, nowMs, {
    currentProfile: args.currentProfile,
    isStoppedByLimit: args.isStoppedByLimit,
    lastRunEndedAtMs: args.lastRunEndedAtMs,
    chainScope: getClaudeLaunchChainScope(normaliseFallbackChain(stateFile.fallbackChain)),
  });
  // No OpenCode catalog here (no connection): an OpenCode role is never called unavailable by the CLI.
  const worker = buildWorkerRoleReportForQuery(workerRoles, args.role, accountReport.profiles, null);
  const report = { ...accountReport, ...(worker === null ? {} : { worker }), openCodeAccounts: readOpenCodeWorkerAccounts(dataDir, stateFile) };
  // A worker is started under whichever folder this names (`CLAUDE_CONFIG_DIR="$(charness claude-profiles --best)"`): every folder it
  // lists is put right first — the layout only, anything moved aside is said on stderr (`utils/claudeProfiles.ts`).
  // Agents run this with the running bot's DATA_DIR on purpose: the repair writes with node:fs, past the data-dir guard (`dataDirFs`).
  for (const entry of report.profiles) repairClaudeProfileFolderForLaunch({ dataDir, configDir: entry.configDir, log: (line) => stderr(`${line}\n`), writeOps: fs });
  const outcome = describeClaudeLaunchOutcome(report, args.currentProfile);
  const exclusions = describeClaudeChainExclusions(report);
  const handOver = describeClaudeResumeHandOver(report, args.currentProfile);
  if (args.isBest && worker?.cli === 'opencode') {
    stderr(`${describeWorkerRole(worker)} — no Claude account to pick\n`);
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
      stderr(`no usable Claude profile: ${outcome}${exclusions === null ? '' : ` (${exclusions})`}\n`);
      return 1;
    }
    // The account the NEXT process starts under: a hand-over names the NEW worker's (a cold worker's own account stays `recommended`).
    const entry = report.profiles.find((profile) => profile.name === (report.resume?.profile ?? report.recommended));
    // stdout stays the one config directory a script takes as is; a hand-over says why on stderr AND exits with its own code, so
    // `$(…)` under `set -e` cannot resume the old session under the new worker's directory by accident.
    if (handOver !== null) stderr(`${handOver}\n`);
    stdout(`${entry?.configDir ?? ''}\n`);
    return handOver === null ? 0 : handOverExitCode;
  }
  // A hand-over IS the verdict: the `recommended` line would name the old worker's own account (the launch rule's warm pick).
  const pickedName = handOver === null ? undefined : report.resume?.profile;
  stdout(`${report.profiles.map((entry) => formatClaudeProfileCliLine(entry, nowMs, pickedName)).join('\n')}\n`);
  // Every OpenCode account, for a worker on OpenCode: choose by provider, launch it with that environment. The verdict stays the last line.
  const openCodeAccounts = report.openCodeAccounts ?? [];
  if (openCodeAccounts.length > 0) stdout(`OpenCode accounts (choose by provider; --model <provider>/<model>):\n${openCodeAccounts.map((account) => formatOpenCodeAccountCliLine(account, nowMs)).join('\n')}\n`);
  const accountLine = handOver ?? `recommended for ${pickModel ?? 'any model'}: ${report.recommended ?? 'none'} (${outcome})`;
  stdout(`${worker === null ? accountLine : describeWorkerRoleVerdict(worker, accountLine)}\n`);
  return 0;
}
