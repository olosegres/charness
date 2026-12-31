/**
 * @description The site as published (`src/site/`): the addresses that existed before it keep their files, what is in `docs/` works
 * as it stands, the copies get the whole menu.
 *
 * This suite gates the npm release, so it builds made-up content only: what the repository's guides, records and CHANGELOG hold is
 * checked by the build the `Site` workflow runs, where a mistake stops the site and nothing else.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { planSite } from '../site/planSite';
import { findBrokenLinks } from '../site/siteLinks';
import { docsDir, listDocsFiles } from '../site/siteSources';
import { createGuideText, createSources } from './siteKit';

/** The files behind the addresses the site had before the generator: each must keep answering. A new page is not added here. */
const legacyFiles = [
  'index.html',
  'commercial/commercial.css',
  'commercial/index.html',
  'commercial/privacy.html',
  'commercial/refunds.html',
  'commercial/terms.html',
  'license/1.0.0/index.html',
  'images/01-botfather.png',
  'images/02-enable-topics.png',
  'images/03-promote-admin.png',
  'images/04-bind-and-run.png',
  'images/hero-v2.png',
  'images/hero-v2.webp',
  'commands.md',
  'backends.md',
  'remote-run.md',
  'troubleshooting.md',
];
const emptyPage = '<nav class="site-nav">\n<ul></ul></nav><footer class="site-footer">\n<ul></ul></footer>';

test('every address the site had keeps its file in docs/', () => {
  assert.deepEqual(legacyFiles.filter((file) => !fs.existsSync(path.join(docsDir, file))), []);
});

test('every link inside the HTML of docs/ as it stands in git leads to a file of docs/', () => {
  const files = listDocsFiles();
  const pages = new Map(files.filter((file) => file.endsWith('.html')).map((file) => [file, fs.readFileSync(path.join(docsDir, file), 'utf8')]));
  assert.deepEqual(findBrokenLinks(pages, new Set(files)), []);
});

test('the build publishes every old file, and a guide as its page and picture without its source', () => {
  const samples = createSources();
  const oldDocs = Object.fromEntries(legacyFiles.filter((file) => !samples.docsFiles.includes(file)).map((file) => [file, file.endsWith('.html') ? emptyPage : '']));
  const sources = createSources({ docs: { ...oldDocs, 'guides/ask-general/index.md': createGuideText(), 'guides/ask-general/general.png': '' } });
  const plan = planSite(sources);
  const published = new Set([...plan.pages.keys(), ...plan.copiedFiles]);
  assert.deepEqual(legacyFiles.filter((file) => !published.has(file)), []);
  assert.ok(published.has('guides/ask-general/index.html') && published.has('guides/ask-general/general.png'));
  assert.ok(!published.has('guides/ask-general/index.md'));
  assert.ok(plan.copiedFiles.includes('license/1.0.0/index.html'), 'the licence page is copied as it is, never patched');
});

test('the home and commercial pages get the whole menu, the home page two more lines in «Links»', () => {
  const plan = planSite(createSources());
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

describe('the site\'s address', () => {
  const createPage = (canonical: string): string => `<head><link rel="canonical" href="${canonical}" /></head>\n${emptyPage}`;
  const plan = (docs: Record<string, string>) => planSite(createSources({ docs }));

  test('the built site keeps the domain file and tells crawlers where the sitemap is', () => {
    const built = plan({ CNAME: 'charness.app\n' });
    assert.ok(built.copiedFiles.includes('CNAME'));
    assert.match(built.pages.get('robots.txt') ?? '', /^User-agent: \*\nAllow: \/\n\nSitemap: https:\/\/charness\.app\/sitemap\.xml\n$/);
    assert.match(built.pages.get('sitemap.xml') ?? '', /<loc>https:\/\/charness\.app\/commercial\/<\/loc>/);
    assert.match(built.pages.get('changelog/4.2.0/index.html') ?? '', /<link rel="canonical" href="https:\/\/charness\.app\/changelog\/4\.2\.0\/" \/>[\s\S]*og:url" content="https:\/\/charness\.app\/changelog\/4\.2\.0\/"/);
  });

  test('a domain file that names another host stops the build', () => {
    assert.throws(() => plan({ CNAME: 'example.com\n' }), /docs\/CNAME names example\.com, the site is built for charness\.app/);
  });

  test('a page of docs/ that names another address as its own stops the build; the frozen licence page keeps its', () => {
    const old = 'https://olosegres.github.io/charness/';
    assert.throws(() => plan({ 'commercial/refunds.html': createPage(`${old}commercial/refunds.html`) }), /docs\/commercial\/refunds\.html names .* as its address, it is https:\/\/charness\.app\/commercial\/refunds\.html/);
    assert.throws(() => plan({ 'commercial/terms.html': createPage('https://charness.app/commercial/') }), /commercial\/terms\.html/);
    assert.doesNotThrow(() => plan({
      'commercial/terms.html': createPage('https://charness.app/commercial/terms.html'),
      'license/1.0.0/index.html': createPage(`${old}license/1.0.0/`),
    }));
  });
});

