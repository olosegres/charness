/**
 * @description The output folder of a site build (`src/site/writeSite.ts`): an earlier build is replaced, anything else is left alone.
 * Everything happens in a folder the test makes.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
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
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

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

  test('the docs, the repository and a folder that holds it are no output folders', () => {
    for (const output of ['repo/docs', 'repo/docs/out', 'repo', '.']) assert.throws(() => build(output), /no folder to build into/);
  });
});
