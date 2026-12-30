/**
 * @description The output folder of a site build (`src/site/writeSite.ts`): an earlier build is replaced, anything else is left alone.
 * Everything happens in a folder the test makes.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SitePlan } from '../site/planSite';
import { buildManifestFileName, writeSite } from '../site/writeSite';

describe('the output folder of a build', () => {
  let root = '';
  const inRoot = (...parts: string[]): string => path.join(root, ...parts);
  const put = (file: string, text = 'kept'): void => {
    fs.mkdirSync(path.dirname(inRoot(file)), { recursive: true });
    fs.writeFileSync(inRoot(file), text);
  };
  const createPlan = (pages: string[]): SitePlan => ({
    releases: [],
    records: {},
    guides: [],
    pages: new Map(pages.map((page) => [page, `<p>${page}</p>`])),
    copiedFiles: ['site.css'],
  });
  const build = (output: string, pages = ['index.html', 'changelog/4.0.0/index.html', 'sitemap.xml']): void =>
    writeSite(createPlan(pages), { outputDir: inRoot(output), repositoryRoot: inRoot('repo'), docsDir: inRoot('repo', 'docs') });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'site-write-'));
    put('repo/docs/site.css', 'css');
  });
  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('a second build replaces the first: a page that is gone leaves no file and no empty folder', () => {
    build('out');
    build('out', ['index.html']);
    assert.deepEqual(fs.readdirSync(inRoot('out')).sort(), [buildManifestFileName, 'index.html', 'site.css']);
  });

  test('another site, which has a sitemap too, is not touched', () => {
    put('other/sitemap.xml');
    put('other/sources/page.md');
    assert.throws(() => build('other'), /no earlier build/);
    assert.equal(fs.readFileSync(inRoot('other/sitemap.xml'), 'utf8'), 'kept');
    assert.equal(fs.readFileSync(inRoot('other/sources/page.md'), 'utf8'), 'kept');
  });

  test('an earlier build with a file of someone else\'s in it is refused whole', () => {
    build('out');
    put('out/notes.txt');
    assert.throws(() => build('out'), /holds what no build wrote \(notes\.txt\)/);
    assert.ok(fs.existsSync(inRoot('out/index.html')) && fs.existsSync(inRoot('out/notes.txt')));
  });

  test('a folder of the build turned into a link to another place is refused, and that place keeps its file', () => {
    build('out');
    put('elsewhere/4.0.0/index.html');
    fs.rmSync(inRoot('out/changelog'), { recursive: true });
    fs.symlinkSync(inRoot('elsewhere'), inRoot('out/changelog'));
    assert.throws(() => build('out'), /holds what no build wrote \(changelog\)/);
    assert.equal(fs.readFileSync(inRoot('elsewhere/4.0.0/index.html'), 'utf8'), 'kept');
  });

  test('a build that stopped half-way is built over', () => {
    build('out');
    fs.rmSync(inRoot('out/index.html'));
    assert.doesNotThrow(() => build('out'));
  });

  test('a link on the way does not lead a build into the docs or over the repository, existing or not', () => {
    fs.symlinkSync(inRoot('repo', 'docs'), inRoot('to-docs'));
    fs.symlinkSync(inRoot('repo'), inRoot('to-repo'));
    for (const output of ['to-docs', 'to-docs/generated', 'to-docs/a/b', 'to-repo', 'to-repo/docs/out']) assert.throws(() => build(output), /no folder to build into/, output);
    assert.deepEqual(fs.readdirSync(inRoot('repo', 'docs')), ['site.css'], 'nothing was written into the sources');
    assert.doesNotThrow(() => build('to-repo/_site'), 'the usual output folder, reached through the same link');
  });

  test('a repository reached through a link is still no output folder', () => {
    fs.symlinkSync(inRoot('repo'), inRoot('checkout'));
    const options = { outputDir: inRoot('repo', 'docs', 'out'), repositoryRoot: inRoot('checkout'), docsDir: inRoot('checkout', 'docs') };
    assert.throws(() => writeSite(createPlan(['index.html']), options), /no folder to build into/);
  });

  test('a link that leads nowhere and a file are no output folders', () => {
    fs.symlinkSync(inRoot('repo', 'docs', 'not-there'), inRoot('dangling'));
    put('a-file');
    assert.throws(() => build('dangling'), /a link that leads nowhere/);
    assert.throws(() => build('dangling/out'), /a link that leads nowhere/);
    assert.throws(() => build('a-file'), /is no folder to build into/);
    assert.throws(() => build('a-file/out'), /is no folder to build into/);
  });

  test('a marker that is no plain file is refused without being read', () => {
    const marker = (output: string): string => inRoot(output, buildManifestFileName);
    for (const output of ['pipe', 'linked', 'folder']) fs.mkdirSync(inRoot(output));
    // A pipe with no writer would hold a read for ever: the test ends only because it is never opened.
    execFileSync('mkfifo', [marker('pipe')], { timeout: 10_000 });
    put('a-manifest', JSON.stringify({ files: ['index.html'] }));
    fs.symlinkSync(inRoot('a-manifest'), marker('linked'));
    put('linked/index.html');
    fs.mkdirSync(marker('folder'));
    for (const output of ['pipe', 'linked', 'folder']) assert.throws(() => build(output), /is not a file a build wrote/, output);
    assert.equal(fs.readFileSync(inRoot('linked/index.html'), 'utf8'), 'kept');
  });

  test('a pipe where the build had written a page is refused and left there', () => {
    build('out');
    fs.rmSync(inRoot('out/index.html'));
    execFileSync('mkfifo', [inRoot('out/index.html')], { timeout: 10_000 });
    assert.throws(() => build('out'), /holds what no build wrote \(index\.html\)/);
  });

  /** A filesystem that takes `DOCS` and `docs` for one folder: macOS by default. */
  const checkIsCaseBlind = (): boolean => fs.existsSync(inRoot('REPO'));

  /**
   * On a filesystem that tells the two apart, `alias` is made a folder of its own that reports `folder`'s device and inode, which is
   * what a case-blind one answers for another spelling: the path stays as written, the folder is the same.
   */
  const spellAs = (folder: string, alias: string): void => {
    if (checkIsCaseBlind()) return;
    fs.mkdirSync(inRoot(alias), { recursive: true });
    // The module's own object: an import of it holds getters, which `mock` cannot replace.
    const nodeFs: typeof fs = require('node:fs');
    const readStats = nodeFs.statSync;
    mock.method(nodeFs, 'statSync', (target: fs.PathLike, options?: fs.StatSyncOptions) => readStats(target === inRoot(alias) ? inRoot(folder) : target, options));
  };

  test('another spelling of the docs, of a folder inside them or of the repository is the same folder', () => {
    spellAs('repo/docs', 'repo/DOCS');
    for (const output of ['repo/DOCS', 'repo/DOCS/generated', 'repo/DOCS/a/b']) assert.throws(() => build(output), /no folder to build into/, output);
    assert.deepEqual(fs.readdirSync(inRoot('repo', 'docs')), ['site.css'], 'nothing was written into the sources');
    mock.restoreAll();
    spellAs('repo', 'REPO');
    assert.throws(() => build('REPO'), /no folder to build into/);
  });

  test('a folder of its own that is only named alike is an output folder', (context) => {
    if (checkIsCaseBlind()) return context.skip('this filesystem cannot hold both «docs» and «DOCS»');
    assert.doesNotThrow(() => build('repo/DOCS/generated'));
    assert.deepEqual(fs.readdirSync(inRoot('repo', 'docs')), ['site.css']);
  });

  test('the docs, the repository and a folder that holds it are no output folders', () => {
    for (const output of ['repo/docs', 'repo/docs/out', 'repo', '.']) assert.throws(() => build(output), /no folder to build into/);
  });
});
