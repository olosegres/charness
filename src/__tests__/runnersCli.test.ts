/**
 * @description `runners/runnersCli.ts` + `runnersList.ts` + `machineView.ts`: `charness runners` — the machines (the headless twin of `/runners`) and
 * the way into the job verbs. Pairing prints the one line and registers the code; `--wait` follows it to «paired» or «expired»; `ls` is ONE live view of
 * every runner (hand-made and paired) with the codes still open; `remove`, `pause`, `resume`, `jobs-at-once` and `short-name` act on the registry by a
 * runner's name or short name; an unknown word is a usage error with a «did you mean», never a job; bad input is a usage error, not a stack trace.
 * The job verbs themselves run in the flows (`remoteRunCommandsE2e.test.ts` and the `remoteRun*E2e` files).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { parseProbeOutput, type RunnerReport } from '../remoteRun/probe';
import { getRunnersConfigPath, resetRunnersConfigCache } from '../remoteRun/runnersConfig';
import { probeRunners } from '../remoteRun/runners';
import { resetPairedRunnersCache } from '../remoteRun/pairedRunners';
import { extractManagedBlock } from '../runners/authorizedKeys';
import { getHubFilePaths } from '../runners/hubPaths';
import { cancelPairing, redeemPairing } from '../runners/hubPairing';
import type { RunnerGroupsOutcome } from '../runners/runnerGroups';
import { pairingLifetimeMs } from '../runners/pairingTiming';
import { readPairedFile, readPendingFile, type PairedRunner } from '../runners/hubRegistry';
import { getCurrentServiceKind } from '../runners/runnerServiceKind';
import { adminLineTrustSentence, createRunnersCliDeps, describeUnknownVerb, runRunnersCli, type RunnersCliDeps } from '../runners/runnersCli';
import { getRemoteRunCacheDir } from '../remoteRun/ssh';
import { formatMachineView } from '../runners/runnersList';
import { loadShortNames, resetShortNamesCache } from '../runners/shortNames';
import { writeLocalJobRecord } from '../remoteRun/jobRecords';
import { generateEd25519KeyPair } from '../runners/sshKeys';
import { createHubFixture, createRedeemFixture, type HubFixture } from './runnersTestKit';

const startMs = Date.UTC(2026, 10, 1, 12, 0, 0);
const hubHostKey = generateEd25519KeyPair('hub-host').publicKey;

let fixture: HubFixture;
let nowMs = startMs;
/** What the runner stand-in was told to apply (the runner's name and the number its registry entry held), and how it answers. */
let appliedGroups: Array<{ name: string; jobsAtOnce: number | undefined }> = [];
let applyOutcome: RunnerGroupsOutcome = 'applied';

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

function createDeps(overrides: Partial<RunnersCliDeps> = {}): RunnersCliDeps {
  return {
    ctx: fixture.ctx,
    // The real probe: a paired runner whose link is down is reported offline from its link alone, with no ssh call.
    probe: probeRunners,
    probeDeadlineMs: 5000,
    scanHostKey: async () => hubHostKey,
    applyGroups: async (_ctx, runner) => {
      appliedGroups.push({ name: runner.name, jobsAtOnce: runner.jobsAtOnce });
      return applyOutcome;
    },
    now: () => nowMs,
    sleep: async () => undefined,
    sshUser: 'hubuser',
    ...overrides,
  };
}

async function runCli(argv: string[], deps: RunnersCliDeps = createDeps(), env: NodeJS.ProcessEnv = {}): Promise<CliRun> {
  let stdout = '';
  let stderr = '';
  const code = await runRunnersCli(argv, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; }, cwd: fixture.root, env, homeDir: fixture.root }, deps);
  return { code, stdout, stderr };
}

async function pairMachine(suggestedName: string): Promise<string> {
  await runCli(['pair', '--host', 'host.example']);
  const pairing = readPendingFile(fixture.ctx.dir).pending.at(-1);
  if (pairing === undefined) throw new Error('no pairing');
  const reply = await redeemPairing(fixture.ctx, pairing.pairId, createRedeemFixture({ suggestedName }).request, nowMs);
  if (!reply.ok) throw new Error(reply.reason);
  return reply.name;
}

describe('charness runners', () => {
  beforeEach(() => {
    fixture = createHubFixture({ isHomeLayout: true });
    resetRunnersConfigCache();
    resetPairedRunnersCache();
    resetShortNamesCache();
    nowMs = startMs;
    appliedGroups = [];
    applyOutcome = 'applied';
  });
  afterEach(() => {
    fixture.cleanup();
  });

  it('lists nothing yet and says how to pair', async () => {
    const run = await runCli([]);
    assert.equal(run.code, 0);
    assert.equal(run.stdout, 'No runners yet. `charness runners pair --host <address>` makes a pairing line; a machine reached by plain ssh goes\ninto ~/.config/charness/runners.json (docs/remote-run.md).\n');
  });

  it('pair prints ONE line — the one that works with sudo for an admin account and without it for the runner account itself — with the words that say which word to change, writes the gate, and registers a code that is good for 10 minutes', async () => {
    const run = await runCli(['pair', '--host', 'host.example:2222', '--label', '@ExampleBot']);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /valid 10 minutes, single use/);
    const textLines = run.stdout.split('\n');
    const lines = textLines.filter((line) => line.includes("sh -c '"));
    assert.equal(lines.length, 1, 'one line, not two');
    const [line] = lines;
    assert.ok(line.startsWith("sudo sh -c '") && line.endsWith(' runner'), 'the account is the last word, «runner» by default');
    // The CLI is the other place the line is offered (the one agents use): it says what the line does to the machine, as the Telegram message does.
    assert.equal(adminLineTrustSentence, 'It runs code from this charness host as root on that machine');
    assert.match(textLines[textLines.indexOf(line) - 2], /^From an admin account of the runner machine; it pairs "runner" and keeps it running\. It runs code from this charness host as root on that machine:$/);
    // …and, below it, which word to change and how to pair without admin rights.
    const below = textLines.slice(textLines.indexOf(line) + 1).join('\n');
    assert.match(below, /The last word, "runner", is the account the runner and the agents' code run as: change it if the account is named otherwise\. It must be an existing standard \(non-admin\) account, not your main one\./);
    assert.match(below, /Without admin rights: run the same line in the terminal of that account itself, without the leading "sudo"/);
    assert.match(below, /Anyone with the line can attach a machine to this charness until it is used or expires\./);
    const pending = readPendingFile(fixture.ctx.dir).pending;
    assert.equal(pending.length, 1);
    assert.deepEqual({ host: pending[0].host, port: pending[0].port, label: pending[0].label, expiresAtMs: pending[0].expiresAtMs }, { host: 'host.example', port: 2222, label: '@ExampleBot', expiresAtMs: startMs + pairingLifetimeMs });
    assert.ok(line.includes('u="hubuser"') && line.includes('h="host.example"') && line.includes('p="2222"'), 'the runner logs in as the hub\'s account, at the address given');
    assert.match(fs.readFileSync(getHubFilePaths(fixture.ctx.dir).gate, 'utf8'), /runner-gate "\$@"/);
    assert.equal(extractManagedBlock(fs.readFileSync(fixture.ctx.authorizedKeysPath, 'utf8')).length, 1);
  });

  it('pair --account puts the named account at the end of the admin line, and refuses a name that is not a plain account name', async () => {
    const run = await runCli(['pair', '--host', 'host.example', '--account', 'ci.runner-2']);
    assert.equal(run.code, 0, run.stderr);
    assert.ok(run.stdout.split('\n').some((line) => line.startsWith("sudo sh -c '") && line.endsWith(" ci.runner-2")));
    assert.match(run.stdout, /it pairs "ci\.runner-2"/);
    assert.match(run.stdout, /The last word, "ci\.runner-2", is the account/);
    const before = readPendingFile(fixture.ctx.dir).pending.length;
    for (const bad of ['-n', 'a b', 'x;y', '$(id)', '']) {
      const refused = await runCli(['pair', '--host', 'host.example', '--account', bad]);
      assert.equal(refused.code, 2, bad);
      assert.match(refused.stderr, /--account must be a plain account name/);
    }
    assert.equal((await runCli(['pair', '--host', 'host.example', '--account'])).code, 2);
    assert.equal(readPendingFile(fixture.ctx.dir).pending.length, before, 'a refused name makes no code');
  });

  it('pair honours the test seam that shortens a code (a flow cannot wait ten minutes)', async () => {
    const run = await runCli(['pair', '--host', 'host.example'], createDeps(), { CHARNESS_TEST_TIMINGS: JSON.stringify({ pairingLifetimeMs: 5000 }) });
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /valid 5 seconds, single use/);
    assert.equal(readPendingFile(fixture.ctx.dir).pending[0].expiresAtMs, startMs + 5000);
  });

  it('pair needs an address, and says so as a usage error', async () => {
    const missing = await runCli(['pair']);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /--host/);
    assert.equal((await runCli(['pair', '--host'])).code, 2);
    assert.equal((await runCli(['pair', '--host', 'two words'])).code, 2);
    assert.equal((await runCli(['pair', '--host', 'host.example', '--bogus'])).code, 2);
    assert.equal(readPendingFile(fixture.ctx.dir).pending.length, 0);
  });

  it('pair refuses an address that does not answer with this machine\'s ssh key, and makes no code', async () => {
    const run = await runCli(['pair', '--host', 'host.example'], createDeps({ scanHostKey: async () => null }));
    assert.equal(run.code, 1);
    assert.match(run.stderr, /nothing answers/);
    assert.equal(readPendingFile(fixture.ctx.dir).pending.length, 0);
    assert.equal(fs.existsSync(fixture.ctx.authorizedKeysPath), false);
  });

  it('pair --wait ends with «paired» when the line is used', async () => {
    let sleeps = 0;
    const deps = createDeps({
      sleep: async () => {
        sleeps += 1;
        const pairing = readPendingFile(fixture.ctx.dir).pending[0];
        if (sleeps === 2) await redeemPairing(fixture.ctx, pairing.pairId, createRedeemFixture({ suggestedName: 'Mac' }).request, nowMs);
      },
    });
    const run = await runCli(['pair', '--host', 'host.example', '--wait'], deps);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /Runner "mac" paired/);
  });

  it('pair --wait ends with exit 0 when the line was pasted for a machine that was already paired (its code is closed, not used): nothing new was paired, and it is no failure', async () => {
    let sleeps = 0;
    const deps = createDeps({
      sleep: async () => {
        sleeps += 1;
        const pairing = readPendingFile(fixture.ctx.dir).pending[0];
        if (sleeps === 2) assert.equal(await cancelPairing(fixture.ctx, pairing.pairId, nowMs), true);
      },
    });
    const run = await runCli(['pair', '--host', 'host.example', '--wait'], deps);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stderr, '');
    assert.match(run.stdout, /The pairing line was used on a machine that was already paired: nothing new was paired\.\n$/);
    assert.equal(readPairedFile(fixture.ctx.dir).runners.length, 0);
    assert.equal(readPendingFile(fixture.ctx.dir).pending.length, 0);
  });

  it('pair --wait with a closed.json that cannot be used says so ONCE on stderr and ends like an expiry (exit 1): the code is gone and nothing says it was closed', async () => {
    let sleeps = 0;
    const deps = createDeps({
      sleep: async () => {
        sleeps += 1;
        const pairing = readPendingFile(fixture.ctx.dir).pending[0];
        if (sleeps === 2) {
          assert.equal(await cancelPairing(fixture.ctx, pairing.pairId, nowMs), true);
          fs.writeFileSync(getHubFilePaths(fixture.ctx.dir).closed, '{ not json');
        }
      },
    });
    const run = await runCli(['pair', '--host', 'host.example', '--wait'], deps);
    assert.equal(run.code, 1);
    assert.equal(run.stderr.split('closed.json is not valid JSON').length, 2, run.stderr);
    assert.match(run.stderr, /expired unused/);
    assert.doesNotMatch(run.stdout, /already paired/);
  });

  it('pair --wait ends with «expired» when the line is not used in time, and the code is gone', async () => {
    const deps = createDeps({ sleep: async () => { nowMs += pairingLifetimeMs; } });
    const run = await runCli(['pair', '--host', 'host.example', '--wait'], deps);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /expired unused/);
    assert.equal(readPendingFile(fixture.ctx.dir).pending.length, 0);
    assert.deepEqual(extractManagedBlock(fs.readFileSync(fixture.ctx.authorizedKeysPath, 'utf8')), []);
  });

  it('ls shows a paired runner that never connected as it reported at pairing, with its short name, when it was paired, and a code that is still open', async () => {
    await pairMachine('Mac Mini');
    await runCli(['pair', '--host', 'host.example']);
    const run = await runCli(['ls']);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /^mac-mini \(mac\) — offline \(the runner is not connected\) · never seen\n {2}macOS 15\.1 \(arm64\) · run by hand · charness-runner 3\.7\.0 \(as it reported at pairing\) · jobs at once: 1\n {2}paired \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/m);
    assert.match(run.stdout, /\n\nPairing code open until .* \(host\.example:22\)\n$/);
  });

  it('ls says how a runner is kept running as the machine last reported it — its last snapshot — and, for a machine that is not online, makes no ssh call', async () => {
    const name = await pairMachine('Mac Mini');
    const deps = createDeps();
    fs.mkdirSync(deps.ctx.cacheDir, { recursive: true });
    fs.writeFileSync(path.join(deps.ctx.cacheDir, `${name}.probe.json`), JSON.stringify({ seenAtMs: nowMs + 1, text: 'os_name=macOS\nos_version=15.1\npueue=4.0.4\nrunner_version=3.7.0\nservice=user-service' }));
    const run = await runCli(['ls'], deps);
    assert.match(run.stdout, /^mac-mini \(mac\) — offline \(the runner is not connected\) · last seen [\d-]+ [\d:]+ UTC — as it was then: macOS 15\.1/m);
    assert.match(run.stdout, /^ {2}charness-runner 3\.7\.0 · user service$/m);
    assert.doesNotMatch(run.stdout, /run by hand|as it reported at pairing/);
  });

  it('ls is ONE view of the hand-made runners and the paired ones, each as its live probe answers, headed `name (short)` where they differ', async () => {
    await pairMachine('Mac Mini');
    fs.writeFileSync(getRunnersConfigPath(fixture.root), JSON.stringify({ runners: [{ name: 'box1', ssh: 'u@box1.example', workDir: '/w' }] }));
    const probed: string[] = [];
    const online = parseProbeOutput('os=Linux\nos_name=Ubuntu\nos_version=24.04\npueue=4.0.4\ncap_android=yes\ncap_ios=no\ncap_docker=no\ncap_playwright=no\n');
    const probe: RunnersCliDeps['probe'] = async (clients) => clients.map((client): RunnerReport => {
      probed.push(client.runner.name);
      return { name: client.runner.name, status: 'online', probe: online, groupLimits: client.runner.groups ?? {}, isPausedByHub: false };
    });
    const run = await runCli(['ls'], createDeps({ probe }));
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(probed, ['box1', 'mac-mini'], 'every runner, hand-made first');
    assert.match(run.stdout, /^box1 — online · Ubuntu 24\.04/m);
    assert.match(run.stdout, /^mac-mini \(mac\) — online · Ubuntu 24\.04/m);
    assert.match(run.stdout, /^ {2}paired \d{4}-/m);
  });

  it('ls keeps every registry entry: a paired runner whose name is also in runners.json is listed with why it is not used, and the jobs at once it would run', async () => {
    await pairMachine('Mac Mini');
    await runCli(['jobs-at-once', 'mac-mini', '3']);
    fs.writeFileSync(getRunnersConfigPath(fixture.root), JSON.stringify({ runners: [{ name: 'mac-mini', ssh: 'u@mini.example', workDir: '/w' }] }));
    const offline: RunnersCliDeps['probe'] = async (clients) => clients.map((client): RunnerReport => ({ name: client.runner.name, status: 'offline', reason: 'test', lastSeenAtMs: null, lastProbe: null, groupLimits: {}, isPausedByHub: false }));
    const run = await runCli(['ls'], createDeps({ probe: offline }));
    assert.equal(run.code, 1, 'the clash is an error of the catalog');
    assert.match(run.stdout, /^mac-mini — offline \(test\)/m, 'the runners.json entry, as probed');
    assert.match(run.stdout, /^mac-mini — not used: its name is also an entry of runners\.json, which is used instead — rename that entry \(or remove the pairing\)\n {2}macOS 15\.1 \(arm64\) · run by hand · charness-runner 3\.7\.0 \(as it reported at pairing\) · jobs at once: 3\n {2}paired /m);
    assert.match(run.stderr, /runner "mac-mini" is in runners\.json and also paired/);
  });

  it('ls with a damaged short-names store leaves it as it is and says so: the runners go by their full names until it is fixed', async () => {
    const name = await pairMachine('Mac Mini');
    fs.writeFileSync(path.join(fixture.ctx.dir, 'short-names.json'), JSON.stringify({ paired: { x: 'Mc' }, handMade: {} }));
    resetShortNamesCache();
    const run = await runCli(['ls']);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`^${name} — offline`, 'm'), 'its full name');
    assert.match(run.stdout, /^warning: short-names\.json .* the runners go by their full names until it is fixed$/m);
    assert.equal(fs.readFileSync(path.join(fixture.ctx.dir, 'short-names.json'), 'utf8'), JSON.stringify({ paired: { x: 'Mc' }, handMade: {} }));
  });

  it('every other verb says a damaged short-names store once on stderr, so an agent whose short name stopped working is told why — the view says it in its own lines only', async () => {
    const name = await pairMachine('Mac Mini');
    fs.writeFileSync(path.join(fixture.ctx.dir, 'short-names.json'), '{ not json');
    resetShortNamesCache();
    const paused = await runCli(['pause', name]);
    assert.equal(paused.code, 0, paused.stderr);
    assert.equal(paused.stderr.split('short-names.json cannot be used').length, 2, paused.stderr);
    assert.match(paused.stderr, /^runners: short-names\.json cannot be used \(.*\) — fix or remove it by hand; the runners go by their full names meanwhile\n$/);
    const shortName = await runCli(['short-name', name, 'mm']);
    assert.equal(shortName.code, 2);
    assert.equal(shortName.stderr.split('short-names.json cannot be used').length, 2, `short-name says it in its own refusal, once: ${shortName.stderr}`);
    // …also when another refusal would have come first (an unknown runner, a word held by job records, a wrong count of words).
    for (const argv of [['short-name', 'nobody', 'mm'], ['short-name', name]]) {
      const refused = await runCli(argv);
      assert.equal(refused.code, 2, argv.join(' '));
      assert.equal(refused.stderr.split('short-names.json cannot be used').length, 2, `${argv.join(' ')}: ${refused.stderr}`);
    }
    const view = await runCli(['ls']);
    assert.doesNotMatch(view.stderr, /short-names\.json/);
    assert.match(view.stdout, /^warning: short-names\.json /m);
  });

  it('ls gives a runner paired before short names its default, and says a short name that clashes instead of failing', async () => {
    const name = await pairMachine('Mac Mini');
    fs.rmSync(path.join(fixture.ctx.dir, 'short-names.json'));
    resetShortNamesCache();
    assert.match((await runCli(['ls'])).stdout, /^mac-mini \(mac\) — /m);
    const runnerId = readPairedFile(fixture.ctx.dir).runners[0].id;
    assert.equal(loadShortNames(fixture.ctx.dir).config?.paired[runnerId], 'mac');
    fs.writeFileSync(getRunnersConfigPath(fixture.root), JSON.stringify({ runners: [{ name: 'mac', ssh: 'u@mac.example', workDir: '/w' }] }));
    const offline: RunnersCliDeps['probe'] = async (clients) => clients.map((client): RunnerReport => ({ name: client.runner.name, status: 'offline', reason: 'test', lastSeenAtMs: null, lastProbe: null, groupLimits: {}, isPausedByHub: false }));
    const run = await runCli(['ls'], createDeps({ probe: offline }));
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`^${name} — offline`, 'm'), 'it goes by its full name');
    assert.match(run.stdout, /^warning: runner "mac-mini": its short name "mac" is another runner's name or short name, so it goes by its full name/m);
  });

  it('ls forgets a code that has expired', async () => {
    await runCli(['pair', '--host', 'host.example']);
    nowMs += pairingLifetimeMs + 1;
    const run = await runCli(['ls']);
    assert.doesNotMatch(run.stdout, /Pairing code open/);
    assert.equal(readPendingFile(fixture.ctx.dir).pending.length, 0);
  });

  it('pause and resume change the runner and say so; remove detaches it', async () => {
    const name = await pairMachine('Mac');
    const paused = await runCli(['pause', name]);
    assert.equal(paused.code, 0);
    assert.match(paused.stdout, /paused/);
    assert.equal(readPairedFile(fixture.ctx.dir).runners[0].isPaused, true);
    assert.match((await runCli(['ls'])).stdout, /· paused from the hub ·/);
    assert.match((await runCli(['resume', name])).stdout, /resumed/);
    assert.equal(readPairedFile(fixture.ctx.dir).runners[0].isPaused, false);
    const removed = await runCli(['remove', name]);
    assert.equal(removed.code, 0);
    assert.equal(readPairedFile(fixture.ctx.dir).runners.length, 0);
    assert.deepEqual(extractManagedBlock(fs.readFileSync(fixture.ctx.authorizedKeysPath, 'utf8')), []);
  });

  describe('an always-on service', () => {
    const systemWorkDir = '/Users/runner/.charness-runner/work';
    const daemonCommands = [
      /sudo launchctl bootout system\/com\.charness\.runner\.[0-9a-f]{8}\n/,
      /sudo launchctl bootout system\/com\.charness\.runner\.pueued\.[0-9a-f]{8}\n/,
      /sudo rm \/Library\/LaunchDaemons\/com\.charness\.runner\.[0-9a-f]{8}\.plist \/Library\/LaunchDaemons\/com\.charness\.runner\.pueued\.[0-9a-f]{8}\.plist\n/,
    ];

    async function pairWith(overrides: Parameters<typeof createRedeemFixture>[0]): Promise<string> {
      await runCli(['pair', '--host', 'host.example']);
      const pairing = readPendingFile(fixture.ctx.dir).pending.at(-1);
      if (pairing === undefined) throw new Error('no pairing');
      const reply = await redeemPairing(fixture.ctx, pairing.pairId, createRedeemFixture({ suggestedName: 'Mac Mini', workDir: systemWorkDir, ...overrides }).request, nowMs);
      if (!reply.ok) throw new Error(reply.reason);
      return reply.name;
    }

    it('`remove` of a machine that runs as an always-on service says it keeps running there until an admin removes it, with the commands — made by this hub', async () => {
      const name = await pairWith({ serviceKind: 'system-service' });
      const removed = await runCli(['remove', name]);
      assert.equal(removed.code, 0);
      assert.match(removed.stdout, /^Runner "mac-mini" removed: its key is deleted and its link cut; /);
      assert.match(removed.stdout, /\n"mac-mini" runs as an always-on service on that machine \(two LaunchDaemons\), which only an admin there can stop — nothing of charness runs as root\. As an admin on that machine, run:\n/);
      for (const command of daemonCommands) assert.match(removed.stdout, command);
      assert.match(removed.stdout, /These commands come from this charness host, not from the machine itself\.\n$/);
    });

    it('`remove` goes by what the machine last REPORTED: «run by hand» in the registry, an always-on service in its last report', async () => {
      const name = await pairWith({ serviceKind: 'foreground' });
      const deps = createDeps();
      fs.mkdirSync(deps.ctx.cacheDir, { recursive: true });
      fs.writeFileSync(path.join(deps.ctx.cacheDir, `${name}.probe.json`), JSON.stringify({ seenAtMs: nowMs, text: 'os_name=macOS\nservice=system-service' }));
      const removed = await runCli(['remove', name], deps);
      assert.match(removed.stdout, /runs as an always-on service on that machine/);
    });

    it('`remove` of any other machine says nothing about a service', async () => {
      for (const serviceKind of ['foreground', 'user-service'] as const) {
        const name = await pairWith({ serviceKind, suggestedName: serviceKind });
        const removed = await runCli(['remove', name]);
        assert.equal(removed.code, 0);
        assert.doesNotMatch(removed.stdout, /always-on|launchctl/, serviceKind);
      }
    });

    it('`service-removal <name>` prints the commands without removing anything', async () => {
      const name = await pairWith({ serviceKind: 'system-service' });
      const shown = await runCli(['service-removal', name]);
      assert.equal(shown.code, 0);
      for (const command of daemonCommands) assert.match(shown.stdout, command);
      assert.equal(readPairedFile(fixture.ctx.dir).runners.length, 1, 'the runner is still paired');
    });

    it('`service-removal` of a machine that is not an always-on service says there is nothing to remove; of an unknown runner it fails; of one whose folder the hub cannot place it says how to look on the machine', async () => {
      const byHand = await pairWith({ serviceKind: 'foreground', suggestedName: 'by hand' });
      const none = await runCli(['service-removal', byHand]);
      assert.equal(none.code, 0);
      assert.match(none.stdout, /^Runner "by-hand" does not run as an always-on service \(run by hand\): there is nothing for an admin to remove\.\n$/);
      const unknown = await runCli(['service-removal', 'nobody']);
      assert.equal(unknown.code, 1);
      assert.match(unknown.stderr, /no runner named "nobody"/);
      const odd = await pairWith({ serviceKind: 'system-service', suggestedName: 'odd', workDir: '/srv/runner-work' });
      const unplaced = await runCli(['service-removal', odd]);
      assert.equal(unplaced.code, 0);
      assert.match(unplaced.stdout, /cannot say which daemons are its/);
      assert.equal((await runCli(['service-removal'])).code, 2);
      assert.match((await runCli(['help'])).stdout, /charness runners service-removal <runner> {4}the admin's commands that remove a runner's always-on service/);
    });
  });

  it('`pair --jobs-at-once <n>` makes a code whose runner will run n jobs at once; without it the runner has none recorded (it reads as 1)', async () => {
    await runCli(['pair', '--host', 'host.example', '--jobs-at-once', '3']);
    assert.equal(readPendingFile(fixture.ctx.dir).pending[0].jobsAtOnce, 3);
    const pairing = readPendingFile(fixture.ctx.dir).pending[0];
    const reply = await redeemPairing(fixture.ctx, pairing.pairId, createRedeemFixture({ suggestedName: 'mac' }).request, nowMs);
    assert.ok(reply.ok);
    assert.equal(readPairedFile(fixture.ctx.dir).runners[0].jobsAtOnce, 3);
    await runCli(['pair', '--host', 'host.example']);
    assert.equal(readPendingFile(fixture.ctx.dir).pending[0].jobsAtOnce, undefined);
  });

  it('`pair --jobs-at-once` refuses a missing value and anything but a whole number from 1 to 8 — a usage error that names the range, and no code is made', async () => {
    for (const bad of ['0', '9', '-1', '2.5', 'two', '', '08x']) {
      const run = await runCli(['pair', '--host', 'host.example', '--jobs-at-once', bad]);
      assert.equal(run.code, 2, bad);
      assert.match(run.stderr, /--jobs-at-once: the number of jobs at once must be a whole number from 1 to 8/, bad);
    }
    const missing = await runCli(['pair', '--host', 'host.example', '--jobs-at-once']);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /--jobs-at-once needs a value/);
    assert.deepEqual(readPendingFile(fixture.ctx.dir).pending, []);
  });

  it('`jobs-at-once <name> <n>` sets the number, tells the runner now, says so — and `ls` shows it', async () => {
    const name = await pairMachine('Mac');
    const run = await runCli(['jobs-at-once', name, '2']);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, `Runner "${name}" runs 2 jobs at once (told to the runner now). A job that runs is never stopped by a lower number.\n`);
    assert.equal(readPairedFile(fixture.ctx.dir).runners[0].jobsAtOnce, 2);
    assert.deepEqual(appliedGroups, [{ name, jobsAtOnce: 2 }], 'the runner is told what the registry now holds');
    const back = await runCli(['jobs-at-once', name, '1']);
    assert.match(back.stdout, /runs 1 job at once/);
    assert.equal(readPairedFile(fixture.ctx.dir).runners[0].jobsAtOnce, 1);
  });

  it('`jobs-at-once` says what became of the call to the runner: it is offline (takes the number at its next job), or it did not take it now', async () => {
    const name = await pairMachine('Mac');
    applyOutcome = 'offline';
    const offline = await runCli(['jobs-at-once', name, '3']);
    assert.equal(offline.code, 0);
    assert.match(offline.stdout, /runs 3 jobs at once \(the runner is offline: it takes the number at its next job\)/);
    applyOutcome = 'failed';
    const failed = await runCli(['jobs-at-once', name, '4']);
    assert.equal(failed.code, 0, 'the number is saved; only telling the runner failed');
    assert.match(failed.stdout, /runs 4 jobs at once \(the runner did not take it now \(see above\): it takes the number at its next job\)/);
    assert.equal(readPairedFile(fixture.ctx.dir).runners[0].jobsAtOnce, 4);
  });

  it('`jobs-at-once` of an unknown runner fails, a bad number or a wrong count of words is a usage error — and nothing is changed or applied', async () => {
    const name = await pairMachine('Mac');
    const unknown = await runCli(['jobs-at-once', 'nobody', '2']);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /no runner named "nobody"/);
    for (const bad of ['0', '9', 'x', '1.5']) {
      const run = await runCli(['jobs-at-once', name, bad]);
      assert.equal(run.code, 2, bad);
      assert.match(run.stderr, /must be a whole number from 1 to 8/, bad);
    }
    for (const args of [[], [name], [name, '2', 'extra']]) {
      const run = await runCli(['jobs-at-once', ...args]);
      assert.equal(run.code, 2, args.join(' '));
      assert.match(run.stderr, /jobs-at-once needs a runner name and a number/);
    }
    assert.equal(readPairedFile(fixture.ctx.dir).runners[0].jobsAtOnce, undefined);
    assert.deepEqual(appliedGroups, []);
  });

  it('the usage names the option, the command, and the rule that a lower number never stops a job', async () => {
    const usage = (await runCli(['help'])).stdout;
    assert.match(usage, /--jobs-at-once <n>\] \[--wait\]/);
    assert.match(usage, /charness runners jobs-at-once <runner> <n>/);
    assert.match(usage, /A job that runs is never stopped by a lower number/);
  });

  it('the machine verbs reach a paired runner by its id too (the registry, when the catalog knows no such word) — and one whose name is also in runners.json by that name', async () => {
    const name = await pairMachine('Mac Mini');
    const runnerId = readPairedFile(fixture.ctx.dir).runners[0].id;
    assert.match((await runCli(['pause', runnerId])).stdout, new RegExp(`Runner "${name}" paused`));
    assert.match((await runCli(['resume', runnerId])).stdout, new RegExp(`Runner "${name}" resumed`));
    const second = await pairMachine('Studio');
    fs.writeFileSync(getRunnersConfigPath(fixture.root), JSON.stringify({ runners: [{ name: second, ssh: 'u@studio.example', workDir: '/w' }] }));
    const removed = await runCli(['remove', second]);
    assert.equal(removed.code, 0, removed.stderr);
    assert.deepEqual(readPairedFile(fixture.ctx.dir).runners.map((runner) => runner.name), [name]);
  });

  it('remove, pause, resume, service-removal and jobs-at-once of an unknown runner fail naming the runners there are; a wrong number of names is a usage error', async () => {
    await pairMachine('Mac Mini');
    for (const command of ['remove', 'pause', 'resume', 'service-removal']) {
      const unknown = await runCli([command, 'nobody']);
      assert.equal(unknown.code, 1, command);
      assert.equal(unknown.stderr, 'runners: no runner named "nobody" — the runners: mac (mac-mini)\n', command);
    }
    assert.equal((await runCli(['jobs-at-once', 'nobody', '2'])).stderr, 'runners: no runner named "nobody" — the runners: mac (mac-mini)\n');
    for (const command of ['remove', 'pause', 'resume']) {
      assert.equal((await runCli([command])).code, 2, command);
      assert.equal((await runCli([command, 'a', 'b'])).code, 2, command);
    }
  });

  it('an unknown word is a usage error that says how to run a command — never a job; help prints the usage', async () => {
    const unknown = await runCli(['frobnicate']);
    assert.equal(unknown.code, 2);
    assert.equal(unknown.stderr, 'runners: unknown command "frobnicate"\nTo run it as a command on a runner: charness runners run any frobnicate\n');
    const help = await runCli(['help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /charness runners pair --host/);
    assert.match(help.stdout, /^ {2}charness runners run <runner\|any> \[options\] <command…>$/m);
    assert.match(help.stdout, /`charness remote-run …` is the old form/);
  });

  it('pause, resume and jobs-at-once take a runner\'s short name as well as its name', async () => {
    const name = await pairMachine('Mac Mini');
    assert.match((await runCli(['pause', 'mac'])).stdout, new RegExp(`Runner "${name}" paused`));
    assert.match((await runCli(['resume', 'mac'])).stdout, new RegExp(`Runner "${name}" resumed`));
    assert.match((await runCli(['jobs-at-once', 'mac', '2'])).stdout, new RegExp(`Runner "${name}" runs 2 jobs at once`));
  });

  it('short-name refuses a word that still begins job ids of ANOTHER runner this machine keeps records of — a new job could get one of their ids — and says when it frees', async () => {
    await pairMachine('Mac Mini');
    await pairMachine('Studio');
    const deps = createDeps();
    assert.equal((await runCli(['short-name', 'mac-mini', 'mm'], deps)).code, 0, 'mac is free as a word now');
    const record = { projectRoot: fixture.root, slug: 'app-0123456789', submittedAtMs: nowMs, timeoutSeconds: 600, runnerName: 'mac-mini' };
    writeLocalJobRecord(deps.ctx.cacheDir, 'mac-1', record, nowMs);
    writeLocalJobRecord(deps.ctx.cacheDir, 'mac-2', record, nowMs);
    const refused = await runCli(['short-name', 'studio', 'mac'], deps);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /^runners: "mac" still begins the ids of 2 jobs of runner "mac-mini" that this machine keeps records of: a job of "studio" could get one of their ids\. It is free once their records expire \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}\) — or choose another short name\.\n$/);
    assert.equal(loadShortNames(fixture.ctx.dir).config?.paired[readPairedFile(fixture.ctx.dir).runners[1].id], 'mac2', 'nothing written');
    assert.equal((await runCli(['short-name', 'mac-mini', 'mac'], deps)).code, 0, 'the runner that owns those jobs may take it back');
    writeLocalJobRecord(deps.ctx.cacheDir, 'mac-3', { ...record, runnerName: 'gone-mac' }, nowMs);
    assert.match((await runCli(['short-name', 'studio', 'mac'], deps)).stderr, / of 3 jobs of runners "mac-mini", "gone-mac" that /, 'several runners: the plural');
  });

  it('short-name counts a record of the runner\'s own NAME from before its pairing as another runner\'s (a removed one whose name it got again)', async () => {
    const name = await pairMachine('Mac Mini');
    const deps = createDeps();
    writeLocalJobRecord(deps.ctx.cacheDir, 'old-1', { projectRoot: fixture.root, slug: 'app-0123456789', submittedAtMs: nowMs - 60_000, timeoutSeconds: 600, runnerName: name }, nowMs);
    const refused = await runCli(['short-name', name, 'old'], deps);
    assert.equal(refused.code, 2, refused.stdout);
    assert.match(refused.stderr, /^runners: "old" still begins the ids of 1 job of an earlier runner also named "mac-mini" \(removed before this one was paired\) that this machine keeps records of: a job of "mac-mini" could get one of their ids\./);
    writeLocalJobRecord(deps.ctx.cacheDir, 'old-2', { projectRoot: fixture.root, slug: 'app-0123456789', submittedAtMs: nowMs, timeoutSeconds: 600, runnerName: 'gone-mac' }, nowMs);
    assert.match((await runCli(['short-name', name, 'old'], deps)).stderr, / of 2 jobs of runner "gone-mac" and an earlier runner also named "mac-mini" \(removed before this one was paired\) that /, 'both kinds of owner');
  });

  it('createRunnersCliDeps places the cache by the CLI\'s own environment, as its job commands do — one source for the records they write and the machine verbs read', () => {
    const deps = createRunnersCliDeps({ homeDir: fixture.root, env: { XDG_CACHE_HOME: path.join(fixture.root, 'xdg-cache') } });
    assert.equal(deps.ctx.cacheDir, getRemoteRunCacheDir({ XDG_CACHE_HOME: path.join(fixture.root, 'xdg-cache') }, fixture.root));
    assert.equal(deps.ctx.cacheDir, path.join(fixture.root, 'xdg-cache', 'charness', 'remote-run'));
  });

  it('short-name sets one — the next job ids start with it — and refuses a bad, a taken or the reserved one, and an unknown runner', async () => {
    const name = await pairMachine('Mac Mini');
    await pairMachine('Studio');
    const set = await runCli(['short-name', name, 'mc']);
    assert.equal(set.code, 0, set.stderr);
    assert.equal(set.stdout, `Runner "${name}" now has the short name "mc": new job ids look like mc-<number> (jobs started before keep their ids).\n`);
    assert.equal(loadShortNames(fixture.ctx.dir).config?.paired[readPairedFile(fixture.ctx.dir).runners[0].id], 'mc');
    for (const [args, problem] of [[['short-name', 'mc', 'Bad'], /not a short name/], [['short-name', 'mc', 'any'], /reserved/], [['short-name', 'mc', 'mac2'], /already another runner's name or short name/], [['short-name', 'nobody', 'x'], /no runner named "nobody" — the runners: mc \(mac-mini\), mac2 \(studio\)$/m], [['short-name', 'mc'], /short-name needs a runner and the short name/]] as const) {
      const run = await runCli([...args]);
      assert.equal(run.code, 2, args.join(' '));
      assert.match(run.stderr, problem, args.join(' '));
    }
  });

  it('a broken registry is reported by name, not as a crash', async () => {
    fs.mkdirSync(fixture.ctx.dir, { recursive: true });
    fs.writeFileSync(getHubFilePaths(fixture.ctx.dir).paired, '{broken');
    const run = await runCli(['ls']);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /paired\.json is not valid JSON/);
  });
});

describe('the machine view text', () => {
  const runner: PairedRunner = {
    id: 'abcdef012345',
    name: 'box1',
    publicKey: generateEd25519KeyPair('k').publicKey,
    keyFingerprint: 'SHA256:x',
    hostKey: generateEd25519KeyPair('h').publicKey,
    workDir: '/w',
    os: 'Ubuntu 24.04',
    arch: 'x86_64',
    version: '3.7.0',
    serviceKind: 'system-service',
    pairedAtMs: startMs,
    pairId: '0123456789ab',
    label: '@ExampleBot',
    host: 'host.example',
    port: 22,
    isPaused: false,
  };
  const neverSeen: RunnerReport = { name: 'box1', status: 'offline', reason: 'not connected', lastSeenAtMs: null, lastProbe: null, groupLimits: {}, isPausedByHub: false };
  const catalogEntry = { name: 'box1', shortName: 'linux', ssh: 'x', workDir: '/w' };

  it('a paired runner\'s block carries its link\'s trouble under it — and nothing when the link is as it was', () => {
    const base = { runner, isOnline: true, lastSeenMs: startMs, probe: null };
    const changed = formatMachineView({ runners: [{ runner: catalogEntry, report: neverSeen, paired: { ...base, linkConcern: { kind: 'sourceChanged', fromSource: '198.51.100.7', toSource: '203.0.113.9', atMs: startMs, isLiveReplacement: false } } }], leftOut: [], pending: [], warnings: [], nowMs: startMs });
    assert.match(changed, /^box1 \(linux\) — offline/);
    assert.match(changed, /\n {2}\(its link now comes from 203\.0\.113\.9, before from 198\.51\.100\.7, \d{4}-\d{2}-\d{2} \d{2}:\d{2}\)\n$/);
    const fight = formatMachineView({ runners: [{ runner: catalogEntry, report: neverSeen, paired: { ...base, linkConcern: { kind: 'fighting', sources: ['198.51.100.7', '203.0.113.9'], changeCount: 3, atMs: startMs } } }], leftOut: [], pending: [], warnings: [], nowMs: startMs });
    assert.match(fight, / {2}\(links from 198\.51\.100\.7, 203\.0\.113\.9 keep replacing each other: 3 switches in 10 minutes — two machines may be using this runner's key;/);
    assert.ok(!formatMachineView({ runners: [{ runner: catalogEntry, report: neverSeen, paired: base }], leftOut: [], pending: [], warnings: [], nowMs: startMs }).includes('(its link'), 'nothing to say');
  });

  it('a hand-made runner has no pairing lines, and its heading is its name alone when its short name is the same', () => {
    const text = formatMachineView({ runners: [{ runner: { ...catalogEntry, shortName: 'box1' }, report: neverSeen, paired: null }], leftOut: [], pending: [], warnings: [], nowMs: startMs });
    assert.equal(text, 'box1 — offline (not connected) · never seen\n');
  });

  it('how it is kept running: the latest probe first (live, or the last snapshot of a machine that is off), the registry only where the probe has none', () => {
    const registryByHand = { ...runner, serviceKind: 'foreground' } as const;
    assert.equal(getCurrentServiceKind(registryByHand, parseProbeOutput('service=user-service')), 'user-service');
    assert.equal(getCurrentServiceKind(registryByHand, parseProbeOutput('service=system-service')), 'system-service');
    assert.equal(getCurrentServiceKind(registryByHand, parseProbeOutput('os_name=Ubuntu')), 'foreground', 'a probe with no word on it leaves the registry\'s');
    assert.equal(getCurrentServiceKind(registryByHand, null), 'foreground', 'never probed');
  });

  it('a paired runner the catalog does not offer is still a block, with why, under the others', () => {
    const text = formatMachineView({ runners: [], leftOut: [{ entry: { runner, isOnline: false, lastSeenMs: null, probe: null }, reason: 'this machine cannot reach it: the path of the hub key holds a quote' }], pending: [], warnings: [], nowMs: startMs });
    assert.match(text, /^box1 — not used: this machine cannot reach it: the path of the hub key holds a quote\n {2}Ubuntu 24\.04 \(x86_64\) · system service · charness-runner 3\.7\.0 \(as it reported at pairing\) · jobs at once: 1\n {2}paired /);
  });

  it('lists only the codes that are still open', () => {
    const open = { pairId: 'a', publicKey: runner.publicKey, keyFingerprint: 'x', expiresAtMs: startMs + 1000, host: 'host.example', port: 22, label: 'l', messageRef: null };
    const text = formatMachineView({ runners: [], leftOut: [], pending: [open, { ...open, expiresAtMs: startMs - 1 }], warnings: [], nowMs: startMs });
    assert.equal(text.match(/Pairing code open/g)?.length, 1);
  });
});

describe('an unknown word after `charness runners`', () => {
  const named = { runners: [{ name: 'studio-mac', shortName: 'mac', ssh: 'x', workDir: '/w' }] };

  it('says what it most likely meant — a synonym, or a verb within two edits (a swapped pair is one) — and the words as a ready `run` line', () => {
    assert.match(describeUnknownVerb(['runners'], named), /did you mean `charness runners` \(the machines\)\?/, 'the old `remote-run runners`');
    assert.equal(describeUnknownVerb(['list'], named), 'runners: unknown command "list" — did you mean `charness runners jobs` (the jobs) or `charness runners` (the machines)?\nTo run it as a command on a runner: charness runners run any list\n');
    assert.match(describeUnknownVerb(['cancel', 'mac-3'], named), /did you mean `charness runners kill <job id>`\?/);
    assert.match(describeUnknownVerb(['tail'], named), /did you mean `charness runners logs <job id>`\?/);
    assert.match(describeUnknownVerb(['stauts'], named), /did you mean `charness runners status <job id>`\?/);
    assert.match(describeUnknownVerb(['jbos'], named), /did you mean `charness runners jobs` \(the jobs\)\?/);
    assert.match(describeUnknownVerb(['rm'], named), /`charness runners remove <runner>` \(a runner\) or `charness runners clean` \(a project's copy\)/);
  });

  it('a forgotten `run`: a runner word first puts it after `run`, anything else runs on any', () => {
    assert.equal(describeUnknownVerb(['mac'], named), 'runners: unknown command "mac"\nThe runners: charness runners · to run a command on mac: charness runners run mac <command…>\n', 'a runner word alone');
    assert.equal(describeUnknownVerb(['mac', 'yarn', 'test'], named), 'runners: unknown command "mac"\nTo run it on mac: charness runners run mac yarn test\n');
    assert.equal(describeUnknownVerb(['studio-mac', 'echo', 'a b'], named).split('\n')[1], "To run it on studio-mac: charness runners run studio-mac echo 'a b'");
    assert.equal(describeUnknownVerb(['yarn', 'test'], named), 'runners: unknown command "yarn"\nTo run it as a command on a runner: charness runners run any yarn test\n');
  });
});
