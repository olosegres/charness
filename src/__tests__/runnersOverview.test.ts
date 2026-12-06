/**
 * @description `runners/runnersOverview.ts`: what the `/runners` screen and `charness runners` know of a paired machine without asking it — its link (online,
 * where it comes from, a lid that is closed), its last report, its short name — and the screen's probe, which does not ask a Mac whose lid is closed.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getHandMadeRunnersPath, getRunnerLinkPaths } from '../runners/hubPaths';
import { resetRunnersConfigCache } from '../remoteRun/runnersConfig';
import { writePairedFile } from '../runners/hubRegistry';
import { writeLidState, writeLinkState } from '../runners/linkControl';
import { formatMachineView } from '../runners/runnersList';
import { probeRunnersOverview, readRunnersOverview } from '../runners/runnersOverview';
import { getShortNamesPath } from '../runners/shortNames';
import { createPairedRunnerFixture } from './remoteRunPairedKit';
import { createHubFixture, type HubFixture } from './runnersTestKit';

const linkStartMs = Date.UTC(2026, 10, 3, 12, 0, 0);
const nowMs = linkStartMs + 60 * 60 * 1000;
const secondRunnerId = 'b1b2c3d4e5f6';
const byHandReport = 'os_name=macOS\nservice=foreground';

let hub: HubFixture;
let cacheDir: string;
const servers: net.Server[] = [];

function saveReport(name: string, seenAtMs: number, text: string): void {
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, `${name}.probe.json`), JSON.stringify({ seenAtMs, text }));
}

/** The machine's link is up since `sinceMs`: its socket accepts and its status file says when it began. */
async function putLinkUp(runnerId: string, sinceMs: number): Promise<void> {
  const paths = getRunnerLinkPaths(hub.ctx.dir, runnerId);
  fs.mkdirSync(path.dirname(paths.socket), { recursive: true });
  const server = net.createServer((connection) => connection.destroy());
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(paths.socket, resolve); });
  writeLinkState(hub.ctx.dir, runnerId, { pid: process.pid, sinceMs, lastBeatMs: nowMs, endedAtMs: null });
}

function pairBoth(): void {
  writePairedFile(hub.ctx.dir, {
    rev: 2,
    runners: [createPairedRunnerFixture({ name: 'mac', serviceKind: 'foreground' }), createPairedRunnerFixture({ id: secondRunnerId, name: 'box', serviceKind: 'foreground', pairId: '1123456789ab' })],
  });
}

beforeEach(() => {
  hub = createHubFixture();
  cacheDir = path.join(hub.root, 'c');
  servers.length = 0;
});
afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); })));
  hub.cleanup();
});

describe('where a machine\'s link comes from', () => {
  it('the overview carries what is worth telling about it — read from the link\'s own status — and nothing for a link that never changed address', async () => {
    pairBoth();
    await putLinkUp('a1b2c3d4e5f6', linkStartMs);
    await putLinkUp(secondRunnerId, linkStartMs);
    writeLinkState(hub.ctx.dir, 'a1b2c3d4e5f6', {
      pid: process.pid,
      sinceMs: linkStartMs,
      lastBeatMs: nowMs,
      endedAtMs: null,
      source: '203.0.113.9',
      sourceChanges: [{ fromSource: '198.51.100.7', toSource: '203.0.113.9', atMs: nowMs - 60 * 1000, isLiveReplacement: true }],
    });
    writeLinkState(hub.ctx.dir, secondRunnerId, { pid: process.pid, sinceMs: linkStartMs, lastBeatMs: nowMs, endedAtMs: null, source: '198.51.100.7', sourceChanges: [] });
    const overview = await readRunnersOverview(hub.ctx, cacheDir, nowMs);
    assert.deepEqual(overview.entries.map((entry) => entry.linkConcern), [
      { kind: 'sourceChanged', fromSource: '198.51.100.7', toSource: '203.0.113.9', atMs: nowMs - 60 * 1000, isLiveReplacement: true },
      null,
    ]);
    const offline = (name: string) => ({ name, status: 'offline' as const, reason: 'not connected', lastSeenAtMs: null, lastProbe: null, groupLimits: {}, isPausedByHub: false });
    const text = formatMachineView({
      runners: overview.entries.map((entry) => ({ runner: { name: entry.runner.name, ssh: 'x', workDir: '/w' }, report: offline(entry.runner.name), paired: entry })),
      leftOut: [],
      pending: [],
      warnings: [],
      nowMs,
    });
    const [macBlock, boxBlock] = text.split('\n\n');
    assert.match(macBlock, /\n {2}\(its link now comes from 203\.0\.113\.9, before from 198\.51\.100\.7, [\d-]+ [\d:]+, taking the place of a link that was still up/);
    assert.doesNotMatch(boxBlock, /its link now comes from/);
  });
});

describe('a machine whose Mac has its lid closed', () => {
  const closed = { isClosed: true, reportedAtMs: nowMs - 1000 };

  it('the overview says so from the link\'s own record — with no ssh call — for a machine that is online, and for no other: an offline machine is offline, whatever it said last', async () => {
    pairBoth();
    await putLinkUp('a1b2c3d4e5f6', linkStartMs);
    writeLidState(hub.ctx.dir, 'a1b2c3d4e5f6', closed);
    writeLidState(hub.ctx.dir, secondRunnerId, closed);
    const overview = await readRunnersOverview(hub.ctx, cacheDir, nowMs);
    assert.deepEqual(overview.entries.map((entry) => [entry.runner.name, entry.isOnline, entry.isLidClosed]), [['mac', true, true], ['box', false, false]]);
  });

  it('a machine that said its lid is open again is just online', async () => {
    pairBoth();
    await putLinkUp('a1b2c3d4e5f6', linkStartMs);
    writeLidState(hub.ctx.dir, 'a1b2c3d4e5f6', closed);
    writeLidState(hub.ctx.dir, 'a1b2c3d4e5f6', { isClosed: false, reportedAtMs: nowMs });
    assert.equal((await readRunnersOverview(hub.ctx, cacheDir, nowMs)).entries[0].isLidClosed, false);
  });

  it('the screen\'s probe does not ask it (the report is «lid closed», no ssh call) and keeps the snapshot the entry holds — a fresh read of the same file would pass for an answer', async () => {
    pairBoth();
    await putLinkUp('a1b2c3d4e5f6', linkStartMs);
    saveReport('mac', linkStartMs + 1, byHandReport);
    writeLidState(hub.ctx.dir, 'a1b2c3d4e5f6', closed);
    const overview = await readRunnersOverview(hub.ctx, cacheDir, nowMs);
    const probed = await probeRunnersOverview(hub.ctx, overview, cacheDir, nowMs, 5000);
    assert.equal(probed.entries[0].isOnline, true);
    assert.equal(probed.entries[0].isLidClosed, true);
    assert.equal(probed.entries[0].probe, overview.entries[0].probe, 'the snapshot the entry held, not a new reading of it');
    assert.equal(probed.entries[0].probe?.serviceKind, 'foreground');
  });
});

describe('a machine\'s short name', () => {
  it('the overview carries the short name its job ids start with — its name when it has none, or the store cannot be read', async () => {
    pairBoth();
    fs.writeFileSync(getShortNamesPath(hub.ctx.dir), JSON.stringify({ paired: { a1b2c3d4e5f6: 'mc' }, handMade: {} }));
    assert.deepEqual((await readRunnersOverview(hub.ctx, cacheDir, nowMs)).entries.map((entry) => entry.shortName), ['mc', 'box']);
    fs.writeFileSync(getShortNamesPath(hub.ctx.dir), '{ not json');
    assert.deepEqual((await readRunnersOverview(hub.ctx, cacheDir, nowMs)).entries.map((entry) => entry.shortName), ['mac', 'box']);
  });

  it('by the catalog\'s rule: a stored short name that is another runner\'s name is set aside, as `charness runners` does — the screen never heads two machines with one word', async () => {
    pairBoth();
    fs.writeFileSync(getShortNamesPath(hub.ctx.dir), JSON.stringify({ paired: { a1b2c3d4e5f6: 'ci' }, handMade: {} }));
    fs.writeFileSync(getHandMadeRunnersPath(hub.ctx.dir), JSON.stringify({ runners: [{ name: 'ci', ssh: 'u@ci.example', workDir: '/w' }] }));
    resetRunnersConfigCache();
    assert.deepEqual((await readRunnersOverview(hub.ctx, cacheDir, nowMs)).entries.map((entry) => entry.shortName), ['mac', 'box']);
  });
});
