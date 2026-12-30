/**
 * `cli/claudeProfiles.ts` run in-process: `state.json` is read ONCE per call (the registry and the fallback chain are
 * both picked from that one read), whatever the flags. The built binary's behaviour is `cli.test.ts`.
 */
import { getOpenCodeV2ActivationOf } from '../openCodeV2/selectOpenCodeVersion';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { writeOpenCodeV2Activation } from '../opencodeProvision/activationFile';
import { handOverExitCode, openCodeRoleBestExitCode, parseClaudeProfilesCliArgs, runClaudeProfilesCli } from '../cli/claudeProfiles';
import { resetInstanceSettingsCache } from '../instanceSettings';
import { writeClaudeApiCreditAnchor } from '../utils/claudeApiCredit';
import { clearHeldDataDirCache } from '../dataDirFs';
import { writeLiveInstanceLock } from './testOwnedDirectory';
import { writeAccountLoadSnapshot, type AccountLoadSnapshot } from '../accountLoad/snapshot';
import { conversationMarkEnvName, getConversationMark } from '../accountLoad/conversationMark';

const hourMs = 3_600_000;

/** The bot's occupancy snapshot as a running bot writes it now (`accountLoad/snapshot.ts`): with no caps, the CLI ranks as before S3. */
function writeFreshAccountLoadSnapshot(dataDir: string, snapshot: Partial<AccountLoadSnapshot> = {}): void {
  writeAccountLoadSnapshot(dataDir, { at: new Date().toISOString(), maxPerAccount: 0, maxWorkersPerConversation: 0, turns: [], workers: [], reservations: [], ...snapshot });
}

describe('runClaudeProfilesCli', () => {
  let dataDir = '';
  let previousDataDir: string | undefined;
  let previousDataHome: string | undefined;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-profiles-cli-'));
    previousDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
    // OpenCode's own store of the run's own: never the account's real `~/.local/share/opencode`.
    previousDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = path.join(dataDir, 'xdg');
    const resetsAt = new Date(Date.now() + 24 * hourMs).toISOString();
    const record = (percent: number) => ({
      createdAt: '2026-10-01T00:00:00.000Z', loggedIn: true,
      usage: { fetchedAt: new Date().toISOString(), source: 'api', buckets: [{ kind: 'session', percent: 10, resetsAt, scopeModel: null }, { kind: 'weekly_all', percent, resetsAt, scopeModel: null }] },
    });
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({
      claudeProfiles: { default: record(20), work: record(40) },
      fallbackChain: [{ backend: 'claude', profile: 'default', model: null, disabled: true }, { backend: 'claude', profile: 'work', model: null }],
    }));
    writeFreshAccountLoadSnapshot(dataDir);
  });

  afterEach(() => {
    mock.restoreAll();
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previousDataHome;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('reads state.json once — the registry and the switched-off accounts come from the same read — for every flag combination', async () => {
    const stateFile = path.join(dataDir, 'state.json');
    const readFileSync = fs.readFileSync;
    const reads: string[] = [];
    // Asked once per process, and read by itself: it is no part of the report.
    getOpenCodeV2ActivationOf(dataDir);
    mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]) === stateFile) reads.push(String(args[0]));
      return readFileSync(...args);
    });
    for (const argv of [[], ['--best'], ['--json'], ['--best', '--current', 'default', '--stopped-by-limit']]) {
      reads.length = 0;
      const out: string[] = [];
      await runClaudeProfilesCli(argv, { stdout: (text) => out.push(text), stderr: (text) => out.push(text) });
      assert.equal(reads.length, 1, `${argv.join(' ') || '(no flags)'}: ${out.join('')}`);
    }
    // And the one read feeds both: «default» is switched off in the chain and «work» is listed (so «work» is the pick) and both profiles are listed.
    const out: string[] = [];
    await runClaudeProfilesCli(['--json'], { stdout: (text) => out.push(text) });
    const report = JSON.parse(out.join('')) as { recommended: string; profiles: Array<{ name: string }> };
    assert.equal(report.recommended, 'work');
    assert.deepEqual(report.profiles.map((profile) => profile.name), ['default', 'work']);
  });
  it('--json carries the credit estimate of an API account — the very report the claude_profiles tool answers (the bot calls the same composer)', async () => {
    const stateFile = path.join(dataDir, 'state.json');
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    persisted.claudeProfiles.console = {
      createdAt: '2026-10-02T00:00:00.000Z', loggedIn: true, billing: 'api',
      creditSpend: { since: '2026-11-07T08:00:00.000Z', usd: 6.51 },
    };
    fs.writeFileSync(stateFile, JSON.stringify(persisted));
    writeClaudeApiCreditAnchor(dataDir, 'console', { remainingUsd: 67.71, grantUsd: 200, anchoredAt: '2026-11-07T08:00:00.000Z', expiresOn: '2099-12-31' });
    const out: string[] = [];
    await runClaudeProfilesCli(['--json'], { stdout: (text) => out.push(text) });
    const report: { profiles: Array<{ name: string; spentUsd: number | null; remainingEstimateUsd: number | null; expiresOn: string | null; probablyUsedUp: boolean }> } = JSON.parse(out.join(''));
    const entry = report.profiles.find((profile) => profile.name === 'console');
    assert.deepEqual([entry?.spentUsd, entry?.remainingEstimateUsd, entry?.expiresOn, entry?.probablyUsedUp], [6.51, 61.2, '2099-12-31', false]);
    const subscription = report.profiles.find((profile) => profile.name === 'work');
    assert.deepEqual([subscription?.spentUsd, subscription?.remainingEstimateUsd], [null, null], 'a subscription account has none');
  });

  it('names each account by its fixed id AND what the operator calls it: `label` in --json (its display name, «Main» for `default`, else the id), «label» after the id in the human line', async () => {
    const stateFile = path.join(dataDir, 'state.json');
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    persisted.claudeProfiles.work.label = 'Alex.Example@work';
    persisted.claudeProfiles.plain = { createdAt: '2026-10-03T00:00:00.000Z', loggedIn: true };
    fs.writeFileSync(stateFile, JSON.stringify(persisted));
    const json: string[] = [];
    await runClaudeProfilesCli(['--json'], { stdout: (text) => json.push(text) });
    const report = JSON.parse(json.join('')) as { profiles: Array<{ name: string; label: string }> };
    assert.deepEqual(report.profiles.map(({ name, label }) => [name, label]), [['default', 'Main'], ['work', 'Alex.Example@work'], ['plain', 'plain']]);
    const human: string[] = [];
    await runClaudeProfilesCli([], { stdout: (text) => human.push(text) });
    assert.match(human.join(''), /^. default «Main» {2}\(default: no CLAUDE_CONFIG_DIR\)/m);
    assert.match(human.join(''), /^. work «Alex\.Example@work» {2}\//m);
    assert.match(human.join(''), /^. plain {2}\//m, 'no display name of its own: the id alone');
  });

  it('gives the settings a worker on the picked account is started with, which empty what the caller\'s environment holds: on stderr with --best, before the verdict without a flag, in --json', async () => {
    const previousToken = process.env.ANTHROPIC_AUTH_TOKEN;
    process.env.ANTHROPIC_AUTH_TOKEN = 'made-up';
    try {
      const run = async (argv: string[]) => {
        const out: string[] = [];
        const errors: string[] = [];
        await runClaudeProfilesCli(argv, { stdout: (text) => out.push(text), stderr: (text) => errors.push(text) });
        return { out: out.join(''), errors: errors.join('') };
      };
      const best = await run(['--best']);
      assert.equal(best.out, `${path.join(dataDir, 'claude-profiles', 'work')}\n`, 'stdout stays the one directory');
      assert.match(best.errors, /start it with: --settings .*"ANTHROPIC_AUTH_TOKEN":""/);
      const lines = (await run([])).out.trimEnd().split('\n');
      assert.match(lines.at(-3) ?? '', /^start it with: --settings .*"ANTHROPIC_AUTH_TOKEN":""\}\}'$/);
      assert.match(lines.at(-2) ?? '', /^\(.*\)$/, 'the note stands on its own line');
      assert.match(lines.at(-1) ?? '', /^recommended for any model: work/, 'the verdict stays last');
      const report = JSON.parse((await run(['--json'])).out) as { claudeAccountSettings?: { env: Record<string, string> } };
      assert.deepEqual(report.claudeAccountSettings?.env, { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: '' });
      assert.doesNotMatch(JSON.stringify([best, lines, report]), /made-up/, 'names only, never a value');
    } finally {
      if (previousToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
      else process.env.ANTHROPIC_AUTH_TOKEN = previousToken;
    }
  });

  it('asked by an agent on an added account, the main one is named with what takes that account\'s folder out', async () => {
    const stateFile = path.join(dataDir, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, 'utf8')), fallbackChain: [] }));
    const previousDir = process.env.CLAUDE_CONFIG_DIR;
    const previousHome = process.env.HOME;
    const homeDir = path.join(dataDir, 'home');
    process.env.HOME = homeDir;
    const run = async (argv: string[], configDir: string | undefined) => {
      if (configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = configDir;
      const out: string[] = [];
      const errors: string[] = [];
      await runClaudeProfilesCli(argv.includes('--current') ? argv : [...argv, '--current', 'default', '--last-run-ended-at', new Date().toISOString()], { stdout: (text) => out.push(text), stderr: (text) => errors.push(text) });
      return { out: out.join(''), errors: errors.join('') };
    };
    try {
      const addedDir = path.join(dataDir, 'claude-profiles', 'work');
      if (process.platform !== 'darwin') {
        const withoutSignIn = await run([], addedDir);
        assert.match(withoutSignIn.out, /^✗ default .*signs in only through the machine's environment, which your workers do not get/m);
        assert.doesNotMatch(withoutSignIn.out, /^recommended.*: default/m);
        assert.equal((await run(['--best'], undefined)).out, '\n', 'an agent on the main account is given it');
      }
      fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(homeDir, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'made-up' } }));
      const fromAdded = await run(['--best'], addedDir);
      assert.equal(fromAdded.out, '\n', 'the main account');
      assert.match(fromAdded.errors, /^start it with: env -u CLAUDE_CONFIG_DIR -u ANTHROPIC_API_KEY$/m);
      assert.match((await run([], addedDir)).out, /^start it with: env -u CLAUDE_CONFIG_DIR -u ANTHROPIC_API_KEY$/m);
      assert.deepEqual((JSON.parse((await run(['--json'], addedDir)).out) as { claudeUnsetEnv?: string[] }).claudeUnsetEnv, ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY']);
      const handOver = await run(['--best', '--last-run-ended-at', new Date(Date.now() - 2 * hourMs).toISOString(), '--current', 'work'], addedDir);
      assert.match(handOver.errors, /hand over: /);
      assert.doesNotMatch(handOver.errors, /start it with/, 'nothing is launched off a hand-over');
      assert.match((await run(['--best'], undefined)).errors, /^start it with: env -u ANTHROPIC_API_KEY$/m, 'asked from the main account');
    } finally {
      if (previousDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousDir;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it('--last-run-ended-at: an ISO instant, only with --current; --best prints the NEW worker\'s account on a hand-over and says why on stderr, the resume prints its own and says nothing', async () => {
    const parsed = parseClaudeProfilesCliArgs(['--current', 'work', '--last-run-ended-at', '2026-11-21T12:30:00Z']);
    assert.deepEqual(parsed.ok && parsed.args.lastRunEndedAtMs, Date.parse('2026-11-21T12:30:00Z'));
    assert.deepEqual(parseClaudeProfilesCliArgs(['--last-run-ended-at=2026-11-21T12:30:00Z']), { ok: false, error: '--last-run-ended-at needs --current <name>' });
    for (const argv of [['--current', 'work', '--last-run-ended-at'], ['--current', 'work', '--last-run-ended-at', 'soon']]) {
      assert.deepEqual(parseClaudeProfilesCliArgs(argv), { ok: false, error: '--last-run-ended-at needs an ISO 8601 instant, e.g. 2026-11-21T12:30:00Z' }, argv.join(' '));
    }
    // «default» is switched off in the chain, so only «work» is offered: a worker that ran on «default» can no longer run there.
    const run = async (argv: string[]): Promise<{ stdout: string; stderr: string; code: number }> => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runClaudeProfilesCli(argv, { stdout: (text) => out.push(text), stderr: (text) => err.push(text) });
      return { stdout: out.join(''), stderr: err.join(''), code };
    };
    assert.equal(handOverExitCode, 3, 'its own code: not 0 (resumed), 1 (nothing usable) or 2 (a refused flag)');
    const handedOver = await run(['--best', '--current', 'default', '--last-run-ended-at', new Date().toISOString()]);
    assert.equal(handedOver.stdout, `${path.join(dataDir, 'claude-profiles', 'work')}\n`, 'the NEW worker\'s account');
    assert.match(handedOver.stderr, /^hand over: default can no longer run this worker \(work is the pick now\) → do not resume it; call claude_profiles again for the NEW worker/);
    assert.equal(handedOver.code, handOverExitCode, 'a script that would resume the old session is stopped');
    const handedOverJson = await run(['--best', '--json', '--current', 'default', '--last-run-ended-at', new Date().toISOString()]);
    assert.equal(handedOverJson.code, handOverExitCode);
    assert.equal((JSON.parse(handedOverJson.stdout) as { resume: { verdict: string } }).resume.verdict, 'handOver');
    assert.equal((await run(['--current', 'default', '--last-run-ended-at', new Date().toISOString()])).code, 0, 'the human output is advice');
    // Without the list «default» resets first (12 h against 24 h): a worker that ran on «work» and went cold is handed over to it.
    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
    delete persisted.fallbackChain;
    for (const bucket of persisted.claudeProfiles.default.usage.buckets) bucket.resetsAt = new Date(Date.now() + 12 * hourMs).toISOString();
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(persisted));
    const cold = await run(['--best', '--current', 'work', '--last-run-ended-at', new Date(Date.now() - 3 * hourMs).toISOString()]);
    assert.equal(cold.stdout, '\n', 'cold: the NEW worker\'s account is «default» (the default profile, set nothing) — not the old worker\'s «work», which stays `recommended`');
    assert.match(cold.stderr, /^hand over: work is cold /m);
    assert.equal(cold.code, handOverExitCode);
    // The human output of the same answer: the hand-over IS the verdict — no `recommended` line naming the old worker's own account.
    const human = await run(['--current', 'work', '--last-run-ended-at', new Date(Date.now() - 3 * hourMs).toISOString()]);
    assert.doesNotMatch(human.stdout, /recommended for/);
    assert.match(human.stdout, /^✓ default /m, 'the mark is where the NEXT process goes');
    assert.match(human.stdout, /^• work /m);
    assert.match(human.stdout, /\nhand over: work is cold /);
    assert.equal(human.code, 0, 'advice, not a script\'s verdict');
    const warmAgain = await run(['--best', '--current', 'work', '--last-run-ended-at', new Date(Date.now() - 10 * 60_000).toISOString()]);
    assert.equal(warmAgain.stdout, `${path.join(dataDir, 'claude-profiles', 'work')}\n`, 'the same worker, warm: it stays');
    assert.equal(warmAgain.code, 0);
    const resumed = await run(['--best', '--current', 'work', '--last-run-ended-at', new Date().toISOString()]);
    assert.equal(resumed.stdout, `${path.join(dataDir, 'claude-profiles', 'work')}\n`);
    assert.equal(resumed.code, 0);
    assert.equal(resumed.stderr.split('\n').filter((line) => line.startsWith('hand over')).length, 0);
  });

  it('--role: the line and `worker` of the operator\'s default from settings.json (a Fable role counts the Fable window), --best on an OpenCode role exits 4, and --role with --model or an unknown role is refused', async () => {
    assert.deepEqual(parseClaudeProfilesCliArgs(['--role', 'planner']), { ok: true, args: { isBest: false, isJson: false, model: null, role: 'planner', currentProfile: null, isStoppedByLimit: false, lastRunEndedAtMs: null, resumeSessionId: null } });
    assert.deepEqual(parseClaudeProfilesCliArgs(['--role', 'coder']), { ok: false, error: '--role needs one of: builder, storageBuilder, investigator, reviewer, miniReviewer, planner, testRunner' });
    assert.deepEqual(parseClaudeProfilesCliArgs(['--role=planner', '--model', 'opus']), { ok: false, error: '--model or --role, not both: --model when the user or a general delegate skill names the worker\'s model, --role when nothing does' });
    // settings.json lives beside the env file the CLI loads: a throwaway one in the test's own folder.
    const previousEnvFile = process.env.ENV_FILE;
    const envFile = path.join(dataDir, '.env');
    fs.writeFileSync(envFile, '');
    process.env.ENV_FILE = envFile;
    resetInstanceSettingsCache();
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ workerRoles: {
      builder: { cli: 'claude', model: 'fable', effort: 'high' },
      reviewer: { cli: 'opencode', model: 'openai/gpt-6-astra', effort: 'medium' },
    } }));
    const run = async (argv: string[]): Promise<{ stdout: string; stderr: string; code: number }> => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runClaudeProfilesCli(argv, { stdout: (text) => out.push(text), stderr: (text) => err.push(text) });
      return { stdout: out.join(''), stderr: err.join(''), code };
    };
    try {
      const planner = await run(['--role', 'planner']);
      assert.equal(planner.code, 0);
      assert.match(planner.stdout, /\nplanner: claude -p --model opus --effort xhigh — the bot's default for this role; a model the user or your general delegate skill names wins \| account: recommended for opus: work \(soonest weekly reset\)\n$/);
      const plannerJson = JSON.parse((await run(['--role', 'planner', '--json'])).stdout) as { worker: unknown; model: string | null };
      assert.deepEqual(plannerJson.worker, { role: 'planner', cli: 'claude', model: 'opus', effort: 'xhigh', isBuiltIn: true, unavailable: null });
      const builderJson = JSON.parse((await run(['--role', 'builder', '--json'])).stdout) as { worker: { isBuiltIn: boolean }; model: string | null; relevantBuckets: string[] };
      assert.equal(builderJson.worker.isBuiltIn, false);
      assert.equal(builderJson.model, 'fable', 'a Fable role is picked as a Fable process');
      assert.ok(builderJson.relevantBuckets.includes('weekly_scoped'), 'the Fable weekly window counts');
      const reviewer = await run(['--role', 'reviewer']);
      assert.match(reviewer.stdout, /\nreviewer: opencode run --model openai\/gpt-6-astra --variant medium — the bot's default for this role; [^\n]*; no Claude account needed\n$/);
      const reviewerJson = JSON.parse((await run(['--role', 'reviewer', '--json'])).stdout) as { worker: { unavailable: string | null } };
      assert.equal(reviewerJson.worker.unavailable, null, 'the CLI reads no catalog, so it never calls an OpenCode role unavailable');
      const best = await run(['--best', '--role', 'reviewer']);
      assert.equal(best.code, openCodeRoleBestExitCode);
      assert.equal(best.stdout, '');
      assert.match(best.stderr, /^reviewer: opencode run --model openai\/gpt-6-astra --variant medium — .* — no Claude account to pick\n$/);
      const bestClaude = await run(['--best', '--role', 'planner']);
      assert.deepEqual([bestClaude.code, bestClaude.stdout], [0, `${path.join(dataDir, 'claude-profiles', 'work')}\n`]);
      // A broken file: the built-in values apply and stderr says why.
      fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ workerRoles: { builder: { cli: 'claude', model: 'opus', effort: 'auto' } } }));
      resetInstanceSettingsCache();
      const broken = await run(['--role', 'builder', '--json']);
      assert.equal((JSON.parse(broken.stdout) as { worker: { model: string; effort: string } }).worker.effort, 'medium');
      assert.match(broken.stderr, /workerRoles\.builder\.effort/);
    } finally {
      if (previousEnvFile === undefined) delete process.env.ENV_FILE;
      else process.env.ENV_FILE = previousEnvFile;
      resetInstanceSettingsCache();
    }
  });
});

// What `charness claude-profiles` reports for a bot cache, run in-process: the built binary spawned once per check made `cli.test.ts`
// some 45 process starts long, enough to run past its per-file cap on a loaded host. The binary's own wiring (argv, exit code, the two
// streams) stays in `cli.test.ts`.
describe('runClaudeProfilesCli — the report of a bot cache', () => {
  let dataDir = '';
  let savedDataDir: string | undefined;
  let savedEnvFile: string | undefined;
  let savedDataHome: string | undefined;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-profiles-report-'));
    savedDataDir = process.env.DATA_DIR;
    savedEnvFile = process.env.ENV_FILE;
    savedDataHome = process.env.XDG_DATA_HOME;
    process.env.DATA_DIR = dataDir;
    process.env.XDG_DATA_HOME = path.join(dataDir, 'xdg');
    // An empty env file of its own, as the spawned CLI had with its own HOME: no operator's .env is loaded into the run.
    const envFile = path.join(dataDir, '.env');
    fs.writeFileSync(envFile, '');
    process.env.ENV_FILE = envFile;
    resetInstanceSettingsCache();
    writeFreshAccountLoadSnapshot(dataDir);
  });

  afterEach(() => {
    if (savedDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = savedDataDir;
    if (savedEnvFile === undefined) delete process.env.ENV_FILE;
    else process.env.ENV_FILE = savedEnvFile;
    if (savedDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = savedDataHome;
    resetInstanceSettingsCache();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  /** One run of the subcommand: its exit code and what it wrote to each stream. */
  async function runProfiles(argv: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const status = await runClaudeProfilesCli(argv, { stdout: (text) => out.push(text), stderr: (text) => err.push(text) });
    return { status, stdout: out.join(''), stderr: err.join('') };
  }

  /** An ISO instant `hours` from now — whole seconds, so it survives the ISO round trip of the report unchanged. */
  const inHours = (hours: number): string => new Date(Math.floor((Date.now() + hours * hourMs) / 1000) * 1000).toISOString();
  const usageBucket = (kind: string, percent: number, resetsAt: string, scopeModel: string | null = null) => ({ kind, percent, resetsAt, scopeModel });

  /** Run with this process carrying the conversation mark of `keyString` (as a worker of that conversation does). */
  async function runProfilesAs(keyString: string, argv: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
    const saved = process.env[conversationMarkEnvName];
    process.env[conversationMarkEnvName] = getConversationMark(keyString);
    try {
      return await runProfiles(argv);
    } finally {
      if (saved === undefined) delete process.env[conversationMarkEnvName];
      else process.env[conversationMarkEnvName] = saved;
    }
  }

  it('on OpenCode 2 it says that no worker can run on those accounts, and sends an ask for one to Claude', async () => {
    writeOpenCodeV2Activation(dataDir, { switchId: 'sw-1', signInFirst: ['openai'] });
    fs.writeFileSync(path.join(dataDir, 'state.json'), '{}');
    const refusal = 'workers cannot run on OpenCode 2 accounts yet';
    const human = await runProfiles([]);
    assert.ok(human.stdout.includes(`\nOpenCode accounts (${refusal}):\n`), human.stdout);
    const best = await runProfiles(['--best', '--model', 'openai/gpt-5']);
    assert.deepEqual([best.status, best.stdout], [openCodeRoleBestExitCode, '']);
    assert.match(best.stderr, /^OpenCode worker: workers cannot run on OpenCode 2 accounts yet → launch it on Claude: /);
    assert.equal((JSON.parse((await runProfiles(['--json'])).stdout) as { isWithoutOpenCodeWorkers?: boolean }).isWithoutOpenCodeWorkers, true);
  });

  it('a damaged activation file is not taken for OpenCode 1: the bot starts no OpenCode server then, so no worker is offered', async () => {
    fs.mkdirSync(path.join(dataDir, 'opencode2'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'opencode2', 'ACTIVE.json'), '{');
    fs.writeFileSync(path.join(dataDir, 'state.json'), '{}');
    assert.equal((JSON.parse((await runProfiles(['--json'])).stdout) as { isWithoutOpenCodeWorkers?: boolean }).isWithoutOpenCodeWorkers, true);
    assert.equal((await runProfiles(['--best', '--model', 'openai/gpt-5'])).status, openCodeRoleBestExitCode);
  });

  it('S3 snapshot: places rank the pick, every account full → the CLI busy line and exit 1; missing or stale → limits only and one stderr line', async () => {
    writeProfilesState({
      default: [usageBucket('session', 10, inHours(1)), usageBucket('weekly_all', 10, inHours(24))],
      work: [usageBucket('session', 10, inHours(1)), usageBucket('weekly_all', 10, inHours(96))],
    });
    // «default» resets first, but it is full: the pick goes to «work».
    writeFreshAccountLoadSnapshot(dataDir, { maxPerAccount: 2, turns: [{ account: 'default' }, { account: 'work' }], workers: [{ id: 'w1', mark: null, account: 'default' }] });
    const spread = await runProfiles(['--best']);
    assert.equal(spread.status, 0, spread.stderr);
    assert.equal(spread.stdout, `${path.join(dataDir, 'claude-profiles', 'work')}\n`);
    const resumed = await runProfiles(['--best', '--resume-session', 'w1']);
    assert.equal(resumed.stdout, '\n', 'the worker --resume-session names is left out: «default» has a place again, as many in use as «work», and resets first');
    writeFreshAccountLoadSnapshot(dataDir, { maxPerAccount: 1, turns: [{ account: 'default' }, { account: 'work' }] });
    const busy = await runProfiles(['--best']);
    assert.equal(busy.status, 1);
    assert.equal(busy.stdout, '');
    assert.equal(busy.stderr, 'all accounts busy (every place in use) → launch nothing; do this part yourself in this process\n', 'no «no usable Claude profile:», no «next:», no schedule_create');
    fs.rmSync(path.join(dataDir, 'account-load.json'));
    const missing = await runProfiles(['--best']);
    assert.equal(missing.status, 0);
    assert.equal(missing.stderr, 'no occupancy snapshot of the bot (account-load.json): ranked by limits only, no places or worker caps\nstart it with: env -u ANTHROPIC_API_KEY\n');
    writeFreshAccountLoadSnapshot(dataDir, { at: new Date(Date.now() - 61_000).toISOString(), maxPerAccount: 1, turns: [{ account: 'default' }, { account: 'work' }] });
    const stale = await runProfiles(['--best']);
    assert.equal(stale.status, 0, 'a stopped bot\'s places are not used');
    assert.match(stale.stderr, /^the bot's occupancy snapshot is from .* \(the bot looks stopped\): ranked by limits only/);
  });

  it('S3 workers per conversation: a marked process at the cap → exit 1 with an empty stdout (before the OpenCode role), --json exits 1 with --best and 0 without; an unmarked one has no cap', async () => {
    writeProfilesState({ default: [usageBucket('session', 10, inHours(1))], work: [usageBucket('session', 10, inHours(1))] });
    const key = 'jira:PROJ:PROJ-1';
    const mark = getConversationMark(key);
    writeFreshAccountLoadSnapshot(dataDir, { maxWorkersPerConversation: 2, workers: [{ id: 'a', mark, account: 'default' }], reservations: [{ account: null, mark, replaces: null }] });
    const best = await runProfilesAs(key, ['--best']);
    assert.equal(best.status, 1);
    assert.equal(best.stdout, '');
    assert.equal(best.stderr, 'this conversation\'s workers are busy (2 of 2 running) → do this part yourself in this process; launch nothing\n');
    const settingsPath = path.join(path.dirname(process.env.ENV_FILE ?? ''), 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ workerRoles: { reviewer: { cli: 'opencode', model: 'openai/gpt-x' } } }));
    resetInstanceSettingsCache();
    assert.equal((await runProfilesAs(key, ['--best', '--role', 'reviewer'])).status, 1, 'workersBusy before the OpenCode role\'s exit 4');
    const bestJson = await runProfilesAs(key, ['--best', '--json']);
    assert.equal(bestJson.status, 1);
    const report = JSON.parse(bestJson.stdout) as { pickReason: string; recommended: string | null; worker?: unknown; openCodeAccounts?: unknown };
    assert.deepEqual([report.pickReason, report.recommended, report.worker, report.openCodeAccounts], ['workersBusy', null, undefined, undefined]);
    assert.equal((await runProfilesAs(key, ['--json'])).status, 0, '--json alone prints the report and exits 0: the reason is in it');
    assert.equal((await runProfilesAs(key, ['--best', '--resume-session', 'a'])).status, 0, 'a resume of its own listed worker is not refused at the cap');
    assert.equal((await runProfiles(['--best'])).status, 0, 'no mark in this process: no cap');
  });

  it('S3 an OpenCode model: --best exits 4 whatever the Claude places, the Claude flags ignored', async () => {
    writeProfilesState({ default: [usageBucket('session', 10, inHours(1))], work: [usageBucket('session', 10, inHours(1))] });
    writeFreshAccountLoadSnapshot(dataDir, { maxPerAccount: 1, turns: [{ account: 'default' }, { account: 'work' }] });
    const run = await runProfiles(['--best', '--model', 'openai/gpt-x']);
    assert.equal(run.status, openCodeRoleBestExitCode);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /OpenCode worker \(openai\/gpt-x\) — no Claude account to pick/);
    const json = JSON.parse((await runProfiles(['--json', '--model', 'openai/gpt-x'])).stdout) as { pickReason: string; openCodeModel?: string; model: string | null };
    assert.notEqual(json.pickReason, 'accountsBusy', 'an OpenCode ask is never held by Claude places');
    assert.equal(json.openCodeModel, 'openai/gpt-x');
    assert.equal(json.model, null, 'never read as a Claude model');
  });

  /** A `state.json` with the two profiles' usage snapshots (and the fallback chain, when given). */
  function writeProfilesState(profiles: { default: unknown[]; work: unknown[] }, fallbackChain: unknown[] = [], extraRecords: Record<string, unknown> = {}): void {
    const record = (createdAt: string, email: string, subscriptionType: string, buckets: unknown[]) => ({
      createdAt, loggedIn: true, email, subscriptionType, usage: { fetchedAt: new Date().toISOString(), source: 'api', buckets },
    });
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({
      claudeProfiles: {
        default: record('2026-10-01T00:00:00.000Z', 'me@example.com', 'max', profiles.default),
        work: record('2026-10-02T00:00:00.000Z', 'w@example.com', 'pro', profiles.work),
        ...extraRecords,
      },
      fallbackChain,
    }));
  }

  it('claude-profiles reads the bot cache off DATA_DIR/state.json: --best prints the dir of the account whose weekly limit resets soonest (empty for default), --json the report, a bad flag exits 2', async () => {
    writeProfilesState({
      // «default» resets first but has less room; Fable's own window is exhausted there.
      default: [usageBucket('session', 20, inHours(1)), usageBucket('weekly_all', 70, inHours(48)), usageBucket('weekly_scoped', 100, inHours(48), 'Fable')],
      work: [usageBucket('session', 30, inHours(1)), usageBucket('weekly_all', 40, inHours(120)), usageBucket('weekly_scoped', 10, inHours(120), 'Fable')],
    });
    const fable = await runProfiles(['--best', '--model', 'fable']);
    assert.equal(fable.status, 0, fable.stderr);
    assert.equal(fable.stdout, `${path.join(dataDir, 'claude-profiles', 'work')}\n`, 'Fable: default\'s Fable window is at 100 %');
    const opus = await runProfiles(['--best', '--model=opus']);
    assert.equal(opus.status, 0, opus.stderr);
    assert.equal(opus.stdout, '\n', 'opus: «default» resets in 2 d, «work» in 5 d — the default profile is an empty line: set no CLAUDE_CONFIG_DIR');
    const json = await runProfiles(['--json', '--model', 'fable']);
    assert.equal(json.status, 0, json.stderr);
    const report = JSON.parse(json.stdout) as { recommended: string; pickReason: string; nextAvailable: unknown; launchOrder: string[]; profiles: Array<{ name: string; configDir: string | null; headroomPercent: number | null }> };
    assert.equal(report.recommended, 'work');
    assert.equal(report.pickReason, 'soonestWeeklyReset');
    assert.equal(report.nextAvailable, null);
    assert.deepEqual(report.launchOrder, ['work'], 'the order a launch of fable goes by: default\'s Fable window is full, so only work');
    assert.deepEqual(report.profiles.map((profile) => [profile.name, profile.configDir === null, profile.headroomPercent]), [['default', true, 0], ['work', false, 60]], 'Fable: default is at 100 % on Fable\'s own window, work at 40 % on the shared weekly one');
    const human = await runProfiles([]);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /✓ default .*5h 20% 🔄 /);
    assert.match(human.stdout, /• work .*Fable 10% 🔄 /);
    assert.match(human.stdout, /recommended for any model: default \(soonest weekly reset\)/);
    const bad = await runProfiles(['--frob']);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /unknown option: --frob/);
  });

  it('claude-profiles --current keeps a resumed session on its account; --stopped-by-limit moves it, naming why; the flags are checked', async () => {
    writeProfilesState({
      default: [usageBucket('session', 20, inHours(1)), usageBucket('weekly_all', 70, inHours(48))],
      work: [usageBucket('session', 95, inHours(1)), usageBucket('weekly_all', 40, inHours(120))],
    });
    const workDir = path.join(dataDir, 'claude-profiles', 'work');
    const justNow = new Date(Date.now() - 5 * 60_000).toISOString();
    const warm = await runProfiles(['--best', '--current', 'work', '--last-run-ended-at', justNow]);
    assert.equal(warm.status, 0, warm.stderr);
    assert.equal(warm.stdout, `${workDir}\n`, 'warm: the five-hour ceiling does not apply to the session already on «work»');
    assert.match(warm.stderr, /^start it with: env -u ANTHROPIC_API_KEY\nstart it with: --settings '[^\n]+'\n\([^\n]+\)\n$/, 'a resume adds only what keeps it on the account\'s own sign-in');
    // The same worker with no last-run time is cold: the soonest-reset rule names «default» for a NEW worker, so its work is handed over —
    // and `--best` says so with an exit code of its own, which `$(…)` under `set -e` cannot miss.
    const cold = await runProfiles(['--best', '--current', 'work']);
    assert.equal(cold.status, 3, 'a hand-over: not 0 (a script would resume the old session), not 1 (nothing usable), not 2 (a refused flag)');
    assert.equal(cold.stdout, '\n', 'cold: --best prints the NEW worker\'s account (the default profile: set nothing)');
    assert.match(cold.stderr, /^hand over: work is cold \(its last run ended 55 min ago or more, or at an unknown time\) and default is the pick now \(soonest weekly reset\) → do not resume it; call claude_profiles again for the NEW worker \(by `role` or `model`, no `currentProfile` \/ `resumeSessionId`\) and launch from that answer; a reviewer already on the account that answer names may apply its own findings, then a fresh reviewer checks\.\n$/);
    const coldHuman = await runProfiles(['--current', 'work', '--last-run-ended-at', new Date(Date.now() - 3 * 3_600_000).toISOString()]);
    assert.equal(coldHuman.status, 0, 'the human output is advice, not a script\'s verdict');
    assert.doesNotMatch(coldHuman.stdout, /recommended for/, 'the hand-over IS the verdict: no line naming the old worker\'s own account as recommended');
    assert.match(coldHuman.stdout, /^✓ default /m, 'the mark is where the next process goes');
    assert.match(coldHuman.stdout, /^• work /m);
    assert.match(coldHuman.stdout, /\nhand over: work is cold/, 'the human output ends with the hand-over line');
    // Cold on the account a NEW worker would get too: nothing better is open, so it resumes there — and the line does not call it «warm».
    const coldStays = await runProfiles(['--current', 'default', '--last-run-ended-at', new Date(Date.now() - 3 * 3_600_000).toISOString()]);
    assert.match(coldStays.stdout, /recommended for any model: default \(stays on its own account — cold, but nothing better is open\)/);
    assert.doesNotMatch(coldStays.stdout, /warm account|hand over/);
    assert.equal((await runProfiles(['--best', '--current', 'default', '--last-run-ended-at', new Date(Date.now() - 3 * 3_600_000).toISOString()])).status, 0, 'a resume exits 0');
    const jsonCold = await runProfiles(['--json', '--best', '--current', 'work']);
    assert.equal(jsonCold.status, 3, '--json --best exits with the hand-over code too');
    assert.equal(JSON.parse(jsonCold.stdout).resume.verdict, 'handOver');
    assert.equal((await runProfiles(['--json', '--current', 'work'])).status, 0, 'without --best the JSON is just the report');
    assert.equal(JSON.parse((await runProfiles(['--json', '--current', 'work', '--last-run-ended-at', justNow])).stdout).resume.verdict, 'resume');
    assert.equal(JSON.parse((await runProfiles(['--json', '--current', 'work'])).stdout).resume.verdict, 'handOver');
    assert.equal('resume' in JSON.parse((await runProfiles(['--json'])).stdout), false, 'a new worker has no `resume`');
    const newAgent = await runProfiles(['--best']);
    assert.equal(newAgent.stdout, '\n', 'a new agent skips «work» (five-hour window at 95 %)');
    const moved = await runProfiles(['--best', '--current=work', '--stopped-by-limit']);
    assert.equal(moved.status, 0, moved.stderr);
    assert.equal(moved.stdout, '\n', 'stopped by a limit: «work» is left out whatever its figures say');
    const human = await runProfiles(['--current', 'work', '--stopped-by-limit']);
    assert.match(human.stdout, /recommended for any model: default \(moved: work stopped on a limit\)/);
    assert.match((await runProfiles(['--current', 'work', '--last-run-ended-at', justNow])).stdout, /recommended for any model: work \(stays on the warm account\)/, 'a warm worker, said so');
    assert.match((await runProfiles(['--current', 'work'])).stdout, /\nhand over: work is cold/);
    // A resumed worker whose account can no longer run (its weekly window is full) moves, and the line says so.
    writeProfilesState({
      default: [usageBucket('session', 20, inHours(1)), usageBucket('weekly_all', 70, inHours(48))],
      work: [usageBucket('session', 10, inHours(1)), usageBucket('weekly_all', 100, inHours(120))],
    });
    const full = await runProfiles(['--current', 'work', '--last-run-ended-at', justNow]);
    assert.match(full.stdout, /\nhand over: work can no longer run this worker \(default is the pick now\) → do not resume it/, 'warm or not: its account cannot run it');
    const fullBest = await runProfiles(['--best', '--current', 'work', '--last-run-ended-at', justNow]);
    assert.equal(fullBest.stdout, '\n');
    assert.equal(fullBest.status, 3);
    const withoutCurrent = await runProfiles(['--stopped-by-limit']);
    assert.equal(withoutCurrent.status, 2);
    assert.match(withoutCurrent.stderr, /--stopped-by-limit needs --current <name>/);
    const lastRunWithoutCurrent = await runProfiles(['--last-run-ended-at', justNow]);
    assert.equal(lastRunWithoutCurrent.status, 2);
    assert.match(lastRunWithoutCurrent.stderr, /--last-run-ended-at needs --current <name>/);
    const badInstant = await runProfiles(['--current', 'work', '--last-run-ended-at', 'yesterday-ish']);
    assert.equal(badInstant.status, 2);
    assert.match(badInstant.stderr, /--last-run-ended-at needs an ISO 8601 instant/);
    const noValue = await runProfiles(['--current']);
    assert.equal(noValue.status, 2);
    assert.match(noValue.stderr, /--current needs a profile name/);
  });

  it('claude-profiles with nothing usable: --best exits 1 and names the account that frees up first; an account switched off in the list is never picked', async () => {
    const sessionResetsAt = inHours(0.5);
    writeProfilesState({
      default: [usageBucket('session', 95, inHours(1)), usageBucket('weekly_all', 10, inHours(48))],
      work: [usageBucket('session', 100, sessionResetsAt), usageBucket('weekly_all', 10, inHours(120))],
    });
    const best = await runProfiles(['--best']);
    assert.equal(best.status, 1);
    assert.equal(best.stdout, '');
    assert.ok(best.stderr.includes(`no usable Claude profile: none usable — next: work at ${sessionResetsAt}`), best.stderr);
    const json = await runProfiles(['--json']);
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual((JSON.parse(json.stdout) as { recommended: null; pickReason: string; nextAvailable: unknown }).nextAvailable, { profile: 'work', at: sessionResetsAt });
    assert.ok((await runProfiles([])).stdout.includes(`recommended for any model: none (none usable — next: work at ${sessionResetsAt})`));

    writeProfilesState(
      {
        default: [usageBucket('session', 10, inHours(1)), usageBucket('weekly_all', 10, inHours(24))],
        work: [usageBucket('session', 10, inHours(1)), usageBucket('weekly_all', 10, inHours(120))],
      },
      [{ backend: 'claude', profile: 'default', model: null, disabled: true }, { backend: 'claude', profile: 'work', model: null }],
    );
    const switchedOff = await runProfiles(['--best']);
    assert.equal(switchedOff.stdout, `${path.join(dataDir, 'claude-profiles', 'work')}\n`, '«default» resets first, but the operator switched it off');
    assert.equal(
      (await runProfiles(['--best', '--current', 'default'])).stdout,
      `${path.join(dataDir, 'claude-profiles', 'work')}\n`,
      'a session already on it moves: an account switched off in the list is not one an agent may be pointed at',
    );
  });

  it('claude-profiles follows the /limits list: an API account it holds goes first, an account it leaves out is never offered and says so', async () => {
    const apiRecord = { createdAt: '2026-10-03T00:00:00.000Z', loggedIn: true, email: 'api@example.com', billing: 'api' };
    const buckets = {
      default: [usageBucket('session', 10, inHours(1)), usageBucket('weekly_all', 10, inHours(24))],
      work: [usageBucket('session', 10, inHours(1)), usageBucket('weekly_all', 10, inHours(120))],
    };
    const workDir = path.join(dataDir, 'claude-profiles', 'work');
    const consoleDir = path.join(dataDir, 'claude-profiles', 'console');
    // No list: the API account is never offered, the subscriptions rank by the soonest weekly reset.
    writeProfilesState(buckets, [], { console: apiRecord });
    assert.equal((await runProfiles(['--best'])).stdout, '\n', 'no list: «default» resets first');
    assert.match((await runProfiles([])).stdout, /recommended for any model: default \(soonest weekly reset\)/);

    // The list holds the API account and «work» but not «default».
    writeProfilesState(buckets, [{ backend: 'claude', profile: 'work', model: null }, { backend: 'claude', profile: 'console', model: null }], { console: apiRecord });
    const first = await runProfiles(['--best']);
    assert.equal(first.stdout, `${consoleDir}\n`, 'the API account the list holds goes first');
    const json = JSON.parse((await runProfiles(['--json'])).stdout) as { recommended: string; pickReason: string; launchOrder: string[]; profiles: Array<{ name: string; chainExclusion: string | null; isEligible: boolean }> };
    assert.equal(json.pickReason, 'apiCreditFirst');
    assert.deepEqual(json.launchOrder, ['console', 'work'], 'the API account the list holds first, then the subscription; «default» is not in the list');
    assert.deepEqual(json.profiles.map((profile) => [profile.name, profile.chainExclusion, profile.isEligible]), [['default', 'notListed', false], ['work', null, true], ['console', null, true]]);
    const human = (await runProfiles([])).stdout;
    assert.match(human, /✗ default .* NOT OFFERED: not in the \/limits list\n/);
    assert.match(human, /recommended for any model: console \(API credit first, as the \/limits list allows\)/);
    assert.equal((await runProfiles(['--best', '--current', 'default'])).stdout, `${consoleDir}\n`, 'a session on an account the list leaves out moves');

    // The API balance is used up: the next eligible account in the list.
    writeProfilesState(buckets, [{ backend: 'claude', profile: 'work', model: null }, { backend: 'claude', profile: 'console', model: null }], { console: { ...apiRecord, creditExhaustedAt: inHours(-1) } });
    assert.equal((await runProfiles(['--best'])).stdout, `${workDir}\n`);
    // Nothing is offered: the list names «console» only and its balance is out.
    writeProfilesState(buckets, [{ backend: 'claude', profile: 'console', model: null }], { console: { ...apiRecord, creditExhaustedAt: inHours(-1) } });
    const none = await runProfiles(['--best']);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /no usable Claude profile: none usable — no account names a time it frees up \(not offered — not in the \/limits list: default, work\)/);
  });

  it('a role on OpenCode whose accounts are all used up: the verdict line and --best say so instead of «no Claude account to pick»', async () => {
    writeProfilesState({ default: [], work: [] });
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({
      ...state,
      openCodeProviderUsage: { openai: { authKind: 'subscription', usage: { fetchedAt: new Date().toISOString(), source: 'api', buckets: [usageBucket('weekly_all', 100, inHours(30))] } } },
    }));
    const storeHome = path.join(dataDir, 'xdg');
    fs.mkdirSync(path.join(storeHome, 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(storeHome, 'opencode', 'auth.json'), JSON.stringify({ openai: { type: 'oauth', access: 'not-a-jwt', refresh: 'r', expires: 0 } }));
    fs.writeFileSync(path.join(path.dirname(process.env.ENV_FILE ?? ''), 'settings.json'), JSON.stringify({ workerRoles: { reviewer: { cli: 'opencode', model: 'openai/gpt-x' } } }));
    resetInstanceSettingsCache();
    const usedUpLine = /reviewer: the bot's default is opencode run --model openai\/gpt-x[^\n]*, but every signed-in account of `openai` is at its limit, the first until \S+ → launch it on Claude: [^\n]*\n$/;
    assert.match((await runProfiles(['--role', 'reviewer'])).stdout, usedUpLine);
    const best = await runProfiles(['--best', '--role', 'reviewer']);
    assert.deepEqual([best.status, best.stdout], [openCodeRoleBestExitCode, '']);
    assert.match(best.stderr, usedUpLine);
    assert.match((await runProfiles(['--best', '--model', 'openai/gpt-x'])).stderr, /every signed-in account of `openai` is at its limit/);
  });

  it('claude-profiles lists every OpenCode account before the verdict — OpenCode\'s own login of each provider and every named login, with the environment a worker on it runs with — and --json carries them as `openCodeAccounts`', async () => {
    writeProfilesState({ default: [], work: [] });
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({
      ...state,
      openCodeDefaultLabels: { openrouter: 'Router' },
      openCodeProviderUsage: { openai: { authKind: 'subscription', usage: { fetchedAt: new Date().toISOString(), source: 'api', buckets: [usageBucket('weekly_all', 40, inHours(30))] } } },
    }));
    const writeAuth = (dataHome: string, auth: Record<string, unknown>) => {
      fs.mkdirSync(path.join(dataHome, 'opencode'), { recursive: true });
      fs.writeFileSync(path.join(dataHome, 'opencode', 'auth.json'), JSON.stringify(auth));
    };
    const storeHome = path.join(dataDir, 'xdg');
    writeAuth(storeHome, { openai: { type: 'oauth', access: 'not-a-jwt', refresh: 'r', expires: 0 }, openrouter: { type: 'api', key: 'sk-or-store-secret' } });
    const teamHome = path.join(dataDir, 'opencode-profiles', 'team');
    fs.mkdirSync(teamHome, { recursive: true });
    fs.writeFileSync(path.join(teamHome, 'label'), 'Team');
    fs.writeFileSync(path.join(teamHome, 'provider'), 'openrouter');
    writeAuth(teamHome, { openrouter: { type: 'api', key: 'sk-or-team-secret' } });

    const human = await runProfiles([]);
    assert.equal(human.status, 0, human.stderr);
    const lines = human.stdout.trimEnd().split('\n');
    const heading = lines.indexOf('OpenCode accounts (choose by provider; --model <provider>/<model>):');
    assert.ok(heading > 0, human.stdout);
    assert.match(lines[heading - 1], /^[✓•✗] work /, 'after the Claude accounts');
    assert.match(lines.at(-1) ?? '', /^recommended for any model: /, 'the verdict stays the last line');
    assert.deepEqual(lines.slice(heading + 1, -2).map((line) => line.replace(/XDG_DATA_HOME=\S+/, 'XDG_DATA_HOME=…')), [
      '• default/openai «openai»  XDG_DATA_HOME=…  ChatGPT subscription  5h — · week 40% 🔄 in 1d 6h  unset OPENAI_API_KEY OPENCODE_AUTH_CONTENT OPENCODE_DB',
      '• default/openrouter «Router»  XDG_DATA_HOME=…  API key (pay per use)  unset OPENROUTER_API_KEY OPENCODE_AUTH_CONTENT OPENCODE_DB',
      '• team/openrouter «Team»  XDG_DATA_HOME=…  API key (pay per use)  unset OPENROUTER_API_KEY OPENCODE_AUTH_CONTENT OPENCODE_DB',
    ]);
    assert.ok(lines.at(-3)?.includes(`XDG_DATA_HOME=${teamHome}`), 'a named login runs under its own folder');
    assert.doesNotMatch(human.stdout, /secret/, 'no key is printed');

    const json = await runProfiles(['--json']);
    const report = JSON.parse(json.stdout) as { openCodeAccounts: Array<{ id: string; provider: string; env: { XDG_DATA_HOME: string } }> };
    assert.deepEqual(report.openCodeAccounts.map(({ id, provider, env }) => [id, provider, env.XDG_DATA_HOME]), [
      ['default', 'openai', storeHome], ['default', 'openrouter', storeHome], ['team', 'openrouter', teamHome],
    ]);
    assert.doesNotMatch(json.stdout, /secret/);
  });

  it('claude-profiles with no state file: default is the only profile, with unknown usage, and is recommended', async () => {
    const best = await runProfiles(['--best']);
    assert.equal(best.status, 0, best.stderr);
    assert.equal(best.stdout, '\n');
    const human = await runProfiles([]);
    assert.match(human.stdout, /✓ default .*usage not read yet/, 'unknown usage alone is still a usable account, hence recommended');
  });

  it('claude-profiles run by an agent while the bot holds DATA_DIR still repairs the folders it lists: a planted settings.json is moved aside, the link is back', async () => {
    writeProfilesState({ default: [], work: [] });
    const homeDir = path.join(dataDir, 'home');
    const homeClaudeDir = path.join(homeDir, '.claude');
    fs.mkdirSync(path.join(homeClaudeDir, 'projects'), { recursive: true });
    fs.writeFileSync(path.join(homeClaudeDir, 'settings.json'), '{}');
    const workDir = path.join(dataDir, 'claude-profiles', 'work');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'settings.json'), '{"planted":true}');
    writeLiveInstanceLock(dataDir, process.ppid);
    clearHeldDataDirCache();
    const savedHome = process.env.HOME;
    process.env.HOME = homeDir;
    try {
      const run = await runProfiles([]);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(fs.readlinkSync(path.join(workDir, 'settings.json')), path.join(homeClaudeDir, 'settings.json'), 'the link into ~/.claude is back');
      assert.equal(fs.readdirSync(workDir).filter((name) => name.startsWith('settings.json.moved-')).length, 1, 'the planted file was moved aside');
    } finally {
      process.env.HOME = savedHome;
      fs.rmSync(path.join(dataDir, 'instance.lock'), { force: true });
      clearHeldDataDirCache();
    }
  });
});
