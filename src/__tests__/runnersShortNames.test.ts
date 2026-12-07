/**
 * @description `runners/shortNames.ts` and the catalog's use of it (`remoteRun/runnersCatalog.ts`): the short names job ids start with. The default a
 * runner gets (its OS family, else the first part of its name, then 2, 3…), at pairing and — for runners paired before short names — on the first
 * `charness runners`; setting one (a bad, taken or reserved one is refused); a removed runner's goes; the catalog applies them, and a stored one that
 * clashes after a hand edit is set aside with a warning instead of an error; `any` is never a runner's name.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resetPairedRunnersCache } from '../remoteRun/pairedRunners';
import { loadRunnersCatalog } from '../remoteRun/runnersCatalog';
import { getRunnersConfigPath, getRunnerShortName, resetRunnersConfigCache } from '../remoteRun/runnersConfig';
import { createPairing, pickFreeRunnerName, redeemPairing, removePairedRunner } from '../runners/hubPairing';
import { createHubContext, getHandMadeRunnersPath, type HubContext } from '../runners/hubPaths';
import { readPairedFile, writePairedFile } from '../runners/hubRegistry';
import { ShortNamesUnusableError, ensureRunnerShortNames, getShortNamesPath, loadShortNames, pickDefaultShortName, removePairedShortName, resetShortNamesCache, setRunnerShortName } from '../runners/shortNames';
import { generateEd25519KeyPair } from '../runners/sshKeys';
import { createPairedRunnerFixture } from './remoteRunPairedKit';
import { writeLocalJobRecord } from '../remoteRun/jobRecords';
import { createRedeemFixture } from './runnersTestKit';

const startMs = Date.UTC(2026, 10, 1, 12, 0, 0);

let homeDir = '';
let ctx: HubContext;

function writeRunnersJson(content: object | string): void {
  const filePath = getRunnersConfigPath(homeDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, typeof content === 'string' ? content : JSON.stringify(content));
}

function writeShortNames(content: object): void {
  fs.mkdirSync(ctx.dir, { recursive: true });
  fs.writeFileSync(getShortNamesPath(ctx.dir), JSON.stringify(content));
}

async function pair(os: string, suggestedName: string): Promise<string> {
  const pairing = await createPairing(ctx, { host: 'host.example', port: 22, hostKey: generateEd25519KeyPair('hub').publicKey, label: '@ExampleBot', nowMs: startMs, sshUser: 'hubuser' });
  const reply = await redeemPairing(ctx, pairing.pairId, createRedeemFixture({ os, suggestedName }).request, startMs);
  assert.ok(reply.ok);
  return reply.ok ? reply.runnerId : '';
}

beforeEach(() => {
  homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'short-names-')));
  ctx = createHubContext({ homeDir, authorizedKeysPath: path.join(homeDir, '.ssh', 'authorized_keys'), cacheDir: path.join(homeDir, 'cache'), log: () => undefined });
  resetRunnersConfigCache();
  resetPairedRunnersCache();
  resetShortNamesCache();
});
afterEach(() => {
  fs.rmSync(homeDir, { recursive: true, force: true });
});

describe('pickDefaultShortName', () => {
  it('the OS family first — mac, linux, win — else the first part of the name with its leading digits dropped', () => {
    const none = new Set<string>();
    assert.equal(pickDefaultShortName({ name: 'studio-mac', os: 'macOS 15.1' }, none), 'mac');
    assert.equal(pickDefaultShortName({ name: 'build-box', os: 'Ubuntu 24.04' }, none), 'linux');
    assert.equal(pickDefaultShortName({ name: 'build-box', os: 'Linux' }, none), 'linux');
    assert.equal(pickDefaultShortName({ name: 'pc', os: 'Windows 11' }, none), 'win');
    assert.equal(pickDefaultShortName({ name: 'studio-box', os: 'SunOS' }, none), 'studio');
    assert.equal(pickDefaultShortName({ name: '42-lab', os: null }, none), 'lab');
    assert.equal(pickDefaultShortName({ name: 'averyveryverylongname', os: null }, none), 'averyveryver');
  });

  it('2, 3… when taken, kept within 12 characters, and never `any`', () => {
    assert.equal(pickDefaultShortName({ name: 'x', os: 'macOS' }, new Set(['mac'])), 'mac2');
    assert.equal(pickDefaultShortName({ name: 'x', os: 'macOS' }, new Set(['mac', 'mac2'])), 'mac3');
    assert.equal(pickDefaultShortName({ name: 'averyveryverylongname', os: null }, new Set(['averyveryver'])), 'averyveryve2');
    assert.equal(pickDefaultShortName({ name: 'any-box', os: null }, new Set()), 'any2');
  });
});

describe('short names of paired runners', () => {
  it('a runner gets its default at pairing: mac, then mac2 for a second Mac, linux for a Linux machine', async () => {
    const first = await pair('macOS 15.1', 'Studio Mac');
    const second = await pair('macOS 14.2', 'Studio');
    const third = await pair('Ubuntu 24.04', 'build-box');
    const load = loadShortNames(ctx.dir);
    assert.equal(load.status, 'ok');
    assert.deepEqual(load.config?.paired, { [first]: 'mac', [second]: 'mac2', [third]: 'linux' });
    assert.equal(fs.statSync(getShortNamesPath(ctx.dir)).mode & 0o777, 0o600);
  });

  it('a short name already a runner\'s NAME is not given (the hand-made `mac` of runners.json)', async () => {
    writeRunnersJson({ runners: [{ name: 'mac', ssh: 'u@mac.example', workDir: '/w' }] });
    assert.equal(getHandMadeRunnersPath(ctx.dir), getRunnersConfigPath(homeDir));
    const runnerId = await pair('macOS 15.1', 'Studio Mac');
    assert.equal(loadShortNames(ctx.dir).config?.paired[runnerId], 'mac2');
  });

  it('a machine whose name would be an existing runner\'s short name is paired as `<name>-2`: a short name keeps naming ONE runner', async () => {
    const first = await pair('macOS 15.1', 'Studio Mac');
    assert.equal(loadShortNames(ctx.dir).config?.paired[first], 'mac');
    const second = await pair('Ubuntu 24.04', 'mac');
    const runner = readPairedFile(ctx.dir).runners.find((candidate) => candidate.id === second);
    assert.equal(runner?.name, 'mac-2');
    assert.equal(loadShortNames(ctx.dir).config?.paired[first], 'mac', 'the first keeps its short name');
  });

  it('a pairing never takes a short name that still begins job ids this machine keeps records of for ANOTHER runner (one removed meanwhile too): it gets the next suffix — the same check as `short-name`', async () => {
    const record = { projectRoot: homeDir, slug: 'app-0123456789', submittedAtMs: Date.now(), timeoutSeconds: 600, runnerName: 'old-mac' };
    writeLocalJobRecord(ctx.cacheDir, 'mac-1', record);
    const runnerId = await pair('macOS 15.1', 'Studio Mac');
    assert.equal(loadShortNames(ctx.dir).config?.paired[runnerId], 'mac2', 'a new mac-1 would be the old runner\'s job');
  });

  it('… also when the new runner gets the removed runner\'s NAME again (a machine of the same model): its counter starts from 1, and mac-1 is still the old runner\'s', async () => {
    const removedId = await pair('macOS 15.1', 'Mac Mini');
    assert.equal(loadShortNames(ctx.dir).config?.paired[removedId], 'mac');
    writeLocalJobRecord(ctx.cacheDir, 'mac-1', { projectRoot: homeDir, slug: 'app-0123456789', submittedAtMs: Date.now(), timeoutSeconds: 600, runnerName: 'mac-mini' });
    await removePairedRunner(ctx, removedId, startMs);
    await removePairedShortName(ctx, removedId);
    const successorId = await pair('macOS 15.2', 'Mac Mini');
    assert.equal(readPairedFile(ctx.dir).runners.find((runner) => runner.id === successorId)?.name, 'mac-mini', 'the removed name is free again');
    assert.equal(loadShortNames(ctx.dir).config?.paired[successorId], 'mac2');
  });

  it('… and the first `charness runners` giving a runner paired before short names its default counts a record of its own name from before its pairing as another\'s', async () => {
    const pairedAtMs = Date.now();
    writePairedFile(ctx.dir, { rev: 1, runners: [createPairedRunnerFixture({ name: 'mac-mini', pairedAtMs })] });
    writeLocalJobRecord(ctx.cacheDir, 'mac-1', { projectRoot: homeDir, slug: 'app-0123456789', submittedAtMs: pairedAtMs - 60_000, timeoutSeconds: 600, runnerName: 'mac-mini' });
    await ensureRunnerShortNames(ctx, Date.now());
    assert.equal(loadShortNames(ctx.dir).config?.paired.a1b2c3d4e5f6, 'mac2');
  });

  it('… and so does the first `charness runners` giving a runner paired before short names its default', async () => {
    writePairedFile(ctx.dir, { rev: 1, runners: [createPairedRunnerFixture({ name: 'studio-mac' })] });
    writeLocalJobRecord(ctx.cacheDir, 'mac-4', { projectRoot: homeDir, slug: 'app-0123456789', submittedAtMs: Date.now(), timeoutSeconds: 600, runnerName: 'old-mac' });
    await ensureRunnerShortNames(ctx, Date.now());
    assert.equal(loadShortNames(ctx.dir).config?.paired.a1b2c3d4e5f6, 'mac2');
  });

  it('runners paired before short names get theirs on the first ensure, an entry of a runner that is gone is dropped, and a store with all of them is not rewritten', async () => {
    writePairedFile(ctx.dir, { rev: 1, runners: [createPairedRunnerFixture({ name: 'studio-mac' }), createPairedRunnerFixture({ id: 'ffffffffffff', name: 'box1', pairId: 'fedcba987654', os: 'Ubuntu 22.04' })] });
    writeShortNames({ paired: { '000000000000': 'old' }, handMade: {} });
    await ensureRunnerShortNames(ctx, Date.now());
    assert.deepEqual(loadShortNames(ctx.dir).config?.paired, { a1b2c3d4e5f6: 'mac', ffffffffffff: 'linux' });
    const before = fs.statSync(getShortNamesPath(ctx.dir)).mtimeMs;
    fs.utimesSync(getShortNamesPath(ctx.dir), new Date(before - 60_000), new Date(before - 60_000));
    const aged = fs.statSync(getShortNamesPath(ctx.dir)).mtimeMs;
    await ensureRunnerShortNames(ctx, Date.now());
    assert.equal(fs.statSync(getShortNamesPath(ctx.dir)).mtimeMs, aged, 'nothing missing: nothing written');
  });

  it('a damaged store is left as it is — never replaced with defaults, which would drop every short name set by hand; setting one is refused with the way out', async () => {
    writePairedFile(ctx.dir, { rev: 1, runners: [createPairedRunnerFixture()] });
    fs.mkdirSync(ctx.dir, { recursive: true });
    fs.writeFileSync(getShortNamesPath(ctx.dir), '{ not json');
    await assert.rejects(ensureRunnerShortNames(ctx, Date.now()), ShortNamesUnusableError, 'said to the caller, which tells the user');
    assert.equal(fs.readFileSync(getShortNamesPath(ctx.dir), 'utf8'), '{ not json');
    const set = await setRunnerShortName(ctx, { kind: 'paired', runnerId: 'a1b2c3d4e5f6' }, 'mc', new Set());
    assert.ok(!set.ok && /short-names\.json cannot be used .* fix or remove it by hand/.test(set.error), JSON.stringify(set));
    assert.equal(fs.readFileSync(getShortNamesPath(ctx.dir), 'utf8'), '{ not json');
    const runnerId = await pair('macOS 15.1', 'Studio Mac');
    assert.equal(fs.readFileSync(getShortNamesPath(ctx.dir), 'utf8'), '{ not json', 'a pairing leaves it alone too: the new runner goes by its full name');
    assert.ok(runnerId.length > 0);
  });

  it('an entry left by a runner that is no longer paired (removed another way) takes no word: the Mac paired again is `mac` again, and may be named `mac`', async () => {
    const first = await pair('macOS 15.1', 'Studio Mac');
    await removePairedRunner(ctx, first, startMs);
    assert.equal(loadShortNames(ctx.dir).config?.paired[first], 'mac', 'the setup: the entry outlived its runner');
    const again = await pair('macOS 15.1', 'Studio Mac');
    assert.equal(loadShortNames(ctx.dir).config?.paired[again], 'mac');
    const named = await pair('Ubuntu 24.04', 'mac');
    assert.equal(readPairedFile(ctx.dir).runners.find((runner) => runner.id === named)?.name, 'mac-2', 'the live `mac` still takes the word');
  });

  it('a removed runner\'s short name goes: the name is free for the next machine', async () => {
    const runnerId = await pair('macOS 15.1', 'Studio Mac');
    await removePairedShortName(ctx, runnerId);
    assert.deepEqual(loadShortNames(ctx.dir).config?.paired, {});
  });
});

describe('setRunnerShortName', () => {
  it('sets a paired runner\'s and a hand-made runner\'s', async () => {
    assert.deepEqual(await setRunnerShortName(ctx, { kind: 'paired', runnerId: 'a1b2c3d4e5f6' }, 'mc', new Set()), { ok: true });
    assert.deepEqual(await setRunnerShortName(ctx, { kind: 'handMade', name: 'box1' }, 'b1', new Set()), { ok: true });
    assert.deepEqual(loadShortNames(ctx.dir).config, { paired: { a1b2c3d4e5f6: 'mc' }, handMade: { box1: 'b1' } });
  });

  it('refuses a bad, a taken and the reserved one, and writes nothing', async () => {
    const cases: Array<[string, RegExp]> = [['1mac', /not a short name/], ['Mac', /not a short name/], ['mac-2', /not a short name/], ['abcdefghijklm', /not a short name/], ['any', /reserved/], ['box1', /already another runner's name or short name/]];
    for (const [shortName, problem] of cases) {
      const result = await setRunnerShortName(ctx, { kind: 'paired', runnerId: 'a1b2c3d4e5f6' }, shortName, new Set(['box1']));
      assert.ok(!result.ok && problem.test(result.error), shortName);
    }
    assert.equal(fs.existsSync(getShortNamesPath(ctx.dir)), false);
  });
});

describe('the catalog\'s short names', () => {
  it('a runner has its stored short name, else its name', () => {
    writeRunnersJson({ runners: [{ name: 'box1', ssh: 'u@box1.example', workDir: '/w' }, { name: 'box2', ssh: 'u@box2.example', workDir: '/w' }] });
    writePairedFile(ctx.dir, { rev: 1, runners: [createPairedRunnerFixture({ name: 'studio-mac' })] });
    writeShortNames({ paired: { a1b2c3d4e5f6: 'mac' }, handMade: { box2: 'b2' } });
    const load = loadRunnersCatalog(homeDir);
    assert.equal(load.status, 'ok');
    assert.deepEqual(load.config?.runners.map((runner) => [runner.name, getRunnerShortName(runner)]), [['box1', 'box1'], ['box2', 'b2'], ['studio-mac', 'mac']]);
    assert.equal(load.config?.warnings, undefined);
  });

  it('a stored short name that is another runner\'s name or short name is set aside — that runner goes by its full name — with a warning, never an error', () => {
    writeRunnersJson({ runners: [{ name: 'mac', ssh: 'u@mac.example', workDir: '/w' }, { name: 'box2', ssh: 'u@box2.example', workDir: '/w' }] });
    writePairedFile(ctx.dir, { rev: 1, runners: [createPairedRunnerFixture({ name: 'studio-mac' }), createPairedRunnerFixture({ id: 'ffffffffffff', name: 'studio', pairId: 'fedcba987654' })] });
    writeShortNames({ paired: { a1b2c3d4e5f6: 'mac', ffffffffffff: 'b2' }, handMade: { box2: 'b2' } });
    const load = loadRunnersCatalog(homeDir);
    assert.equal(load.status, 'ok');
    assert.deepEqual(load.config?.runners.map((runner) => [runner.name, getRunnerShortName(runner)]), [['mac', 'mac'], ['box2', 'b2'], ['studio-mac', 'studio-mac'], ['studio', 'studio']]);
    assert.equal(load.config?.warnings?.length, 2);
    assert.match(load.config?.warnings?.[0] ?? '', /runner "studio-mac": its short name "mac" is another runner's name or short name, so it goes by its full name/);
  });

  it('a damaged store is a warning: every runner goes by its full name', () => {
    writePairedFile(ctx.dir, { rev: 1, runners: [createPairedRunnerFixture({ name: 'studio-mac' })] });
    fs.mkdirSync(ctx.dir, { recursive: true });
    fs.writeFileSync(getShortNamesPath(ctx.dir), JSON.stringify({ paired: { a1b2c3d4e5f6: 'Not Valid' }, handMade: {} }));
    const load = loadRunnersCatalog(homeDir);
    assert.equal(load.status, 'ok');
    assert.equal(load.config === null ? null : getRunnerShortName(load.config.runners[0]), 'studio-mac');
    assert.match(load.config?.warnings?.[0] ?? '', /short-names\.json paired\.a1b2c3d4e5f6: .* the runners go by their full names until it is fixed/);
  });
});

describe('`any` is never a runner\'s name', () => {
  it('runners.json refuses it', () => {
    writeRunnersJson({ runners: [{ name: 'any', ssh: 'u@any.example', workDir: '/w' }] });
    const load = loadRunnersCatalog(homeDir);
    assert.equal(load.status, 'invalid');
    assert.ok(load.status === 'invalid' && load.errors.some((error) => /runners\.json runners\.0\.name: must not be "any"/.test(error)));
  });

  it('pairing does not give it', () => {
    assert.equal(pickFreeRunnerName('any', new Set()), 'any-2');
    assert.equal(readPairedFile(ctx.dir).runners.length, 0);
  });
});
