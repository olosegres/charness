/**
 * @description The copy of the OpenCode 2 plugin in the data dir: `index.js` is written after every helper (that write is
 * what makes OpenCode reload), a build the folder holds already writes nothing, a cut-off install is done again.
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildMarkerFileName, getBuildMarker, getPluginVersion } from '../opencodePlugin/buildMarker';
import { getBuildHash } from '../opencodePlugin/buildHash';
import { installOpenCodePlugin } from '../utils/installOpenCodePlugin';

describe('installing the OpenCode plugin', () => {
  let root: string;
  let source: string;
  let target: string;

  const write = (directory: string, name: string, text: string) => fs.writeFileSync(path.join(directory, name), text);
  const read = (name: string) => fs.readFileSync(path.join(target, name), 'utf8');
  const getWriteTime = (name: string) => fs.statSync(path.join(target, name), { bigint: true }).mtimeNs;
  const install = () => installOpenCodePlugin({ sourceDirectory: source, targetDirectory: target });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-'));
    // The layout of a package: `<package>/dist/opencodePlugin`, with the version two folders up.
    source = path.join(root, 'package', 'dist', 'opencodePlugin');
    target = path.join(root, 'data', 'opencode2', 'plugin');
    fs.mkdirSync(source, { recursive: true });
    write(path.join(root, 'package'), 'package.json', JSON.stringify({ version: '9.8.7' }));
    write(source, 'index.js', 'exports.loader = 1;');
    write(source, 'plugin.js', 'exports.build = 1;');
    write(source, 'plugin.js.map', '{}');
    write(source, 'old.js', 'exports.old = 1;');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('the modules are copied, index.js last, with the marker after it', () => {
    const installed = install();
    assert.equal(installed.isWritten, true);
    assert.equal(installed.buildHash, getBuildHash(source));
    assert.equal(getBuildHash(target), installed.buildHash);
    assert.deepEqual(fs.readdirSync(target).sort(), [buildMarkerFileName, 'index.js', 'old.js', 'plugin.js']);
    for (const helper of ['old.js', 'plugin.js']) assert.ok(getWriteTime(helper) <= getWriteTime('index.js'), helper);
    assert.deepEqual(getBuildMarker(target), { version: '9.8.7', buildHash: installed.buildHash });
    assert.equal(getPluginVersion(target), '9.8.7');
    assert.equal(getPluginVersion(source), '9.8.7');
  });

  test('the same build writes nothing', () => {
    install();
    const before = getWriteTime('index.js');
    assert.equal(install().isWritten, false);
    assert.equal(getWriteTime('index.js'), before);
  });

  test('a new build rewrites index.js too, though it did not change, and drops what is no longer shipped', () => {
    install();
    const before = getWriteTime('index.js');
    write(source, 'plugin.js', 'exports.build = 2;');
    fs.rmSync(path.join(source, 'old.js'));
    const installed = install();
    assert.equal(installed.isWritten, true);
    assert.ok(getWriteTime('index.js') > before);
    assert.equal(read('plugin.js'), 'exports.build = 2;');
    assert.equal(fs.existsSync(path.join(target, 'old.js')), false);
  });

  test('an install cut off before its marker is done again, so OpenCode still sees index.js written', () => {
    install();
    fs.rmSync(path.join(target, buildMarkerFileName));
    const before = getWriteTime('index.js');
    assert.equal(install().isWritten, true);
    assert.ok(getWriteTime('index.js') > before);
  });

  test('a changed file in the copy is put right', () => {
    install();
    write(target, 'plugin.js', 'exports.build = "someone else";');
    assert.equal(install().isWritten, true);
    assert.equal(read('plugin.js'), 'exports.build = 1;');
  });

  test('a package that was not built is an error that says so', () => {
    fs.rmSync(path.join(source, 'index.js'));
    assert.throws(install, /no built OpenCode plugin .*yarn build/);
    assert.equal(fs.existsSync(target), false);
  });
});
