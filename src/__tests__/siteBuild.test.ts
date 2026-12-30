/**
 * @description The site as published (`src/site/`): what is in `docs/` works as it stands, the copies get the whole menu, the old
 * addresses keep their files.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { planSite } from '../site/planSite';
import { findBrokenLinks } from '../site/siteLinks';
import { readSiteSources } from '../site/siteSources';
import { createSources } from './siteKit';

const sources = readSiteSources();

test('every link inside the HTML of docs/ as it stands in git leads to a file of docs/', () => {
  const pages = new Map(sources.docsFiles.filter((path) => path.endsWith('.html')).map((path) => [path, sources.readDocsFile(path)]));
  assert.deepEqual(findBrokenLinks(pages, new Set(sources.docsFiles)), []);
});

test('every old address keeps its file, the licence page byte for byte; home and commercial get the new menu', () => {
  const plan = planSite(sources);
  const published = new Set([...plan.pages.keys(), ...plan.copiedFiles]);
  const old = sources.docsFiles.filter((path) => path !== 'changelog/releases.json');
  assert.deepEqual(old.filter((path) => !published.has(path)), []);
  assert.ok(plan.copiedFiles.includes('license/1.0.0/index.html'));
  const home = plan.pages.get('index.html') ?? '';
  assert.match(home, /<a href="index\.html" aria-current="page">Home<\/a><\/li>\s*<li><a href="guides\/">Guides<\/a><\/li>\s*<li><a href="changelog\/">Changelog/);
  assert.match(home, /<h2>Links<\/h2>\s*<ul>\s*<li><a href="guides\/">Guides<\/a> \(one task each/);
  const licensing = plan.pages.get('commercial/index.html') ?? '';
  assert.match(licensing, /<a href="\.\.\/commercial\/index\.html" aria-current="page">Licensing<\/a>/);
  assert.match(licensing, /<a href="\.\.\/changelog\/">Changelog<\/a>/);
});

test('a link or an anchor that leads nowhere is found, an outside one is not asked about', () => {
  const pages = new Map([
    ['index.html', '<a href="a/">ok</a> <a href="a/#there">ok</a> <a href="https://example.com/">out</a> <a href="a/#gone">no</a>'],
    ['a/index.html', '<p id="there"></p><a href="../missing.html">no</a>'],
  ]);
  assert.deepEqual(findBrokenLinks(pages, new Set(pages.keys())).map((link) => link.href), ['a/#gone', '../missing.html']);
});

test('a page of docs/ without the menu to patch stops the build', () => {
  assert.throws(() => planSite(createSources({ docs: { 'other.html': '<p></p>' } })), /docs\/other\.html: no menu/);
});
