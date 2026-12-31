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
import { siteBaseUrl } from '../site/siteFacts';
import { docsDir, listDocsFiles } from '../site/siteSources';
import { createCanonicalLink, createGuideText, createSources } from './siteKit';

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

/** The licence's page is a frozen legal text: a browser finds its icon at `/favicon.ico` by itself. */
const frozenPage = 'license/1.0.0/index.html';
const readIconLinks = (html: string): string[] => [...html.matchAll(/<link rel="icon" href="([^"]*)"/g)].map(([, href]) => href);

test('every page names the site\'s icon, by a path that fits its depth', () => {
  for (const file of listDocsFiles().filter((path) => path.endsWith('.html') && path !== frozenPage)) {
    const prefix = '../'.repeat(file.split('/').length - 1);
    assert.deepEqual(readIconLinks(fs.readFileSync(path.join(docsDir, file), 'utf8')), [`${prefix}favicon.ico`, `${prefix}favicon.svg`], file);
  }
  const { pages } = planSite(createSources());
  assert.deepEqual(readIconLinks(pages.get('changelog/index.html') ?? ''), ['../favicon.ico', '../favicon.svg']);
  assert.deepEqual(readIconLinks(pages.get('changelog/4.2.0/index.html') ?? ''), ['../../favicon.ico', '../../favicon.svg']);
});

test('a link to the home page is shown with its title, text and picture', () => {
  const home = fs.readFileSync(path.join(docsDir, 'index.html'), 'utf8');
  const getMeta = (key: string): string | undefined => new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`).exec(home)?.[1];
  assert.equal(getMeta('og:title'), /<title>([^<]*)<\/title>/.exec(home)?.[1]);
  assert.equal(getMeta('og:description'), getMeta('description'));
  assert.equal(getMeta('og:url'), siteBaseUrl);
  assert.equal(getMeta('og:type'), 'website');
  const picture = getMeta('og:image') ?? '';
  assert.ok(picture.startsWith(siteBaseUrl) && fs.existsSync(path.join(docsDir, picture.slice(siteBaseUrl.length))), picture);
});

test('the build publishes every old file, and a guide as its page and picture without its source', () => {
  const samples = createSources();
  const createOldFile = (file: string): string => (file.endsWith('.html') ? `${createCanonicalLink(file)}${emptyPage}` : '');
  const oldDocs = Object.fromEntries(legacyFiles.filter((file) => !samples.docsFiles.includes(file)).map((file) => [file, createOldFile(file)]));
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
  assert.throws(() => planSite(createSources({ docs: { 'other.html': createCanonicalLink('other.html') } })), /docs\/other\.html: no menu/);
});

describe('the site\'s address', () => {
  const site = 'https://charness.app/';
  const old = 'https://olosegres.github.io/charness/';
  const refunds = 'commercial/refunds.html';
  const address = `${site}${refunds}`;
  const plan = (docs: Record<string, string>) => planSite(createSources({ docs }));
  const planRefunds = (head: string) => plan({ [refunds]: `<head>${head}</head>\n${emptyPage}` });
  const refusal = /docs\/commercial\/refunds\.html names .* as its own address, it takes exactly https:\/\/charness\.app\/commercial\/refunds\.html/;

  test('the built site keeps the domain file and tells crawlers where the sitemap is', () => {
    const built = plan({});
    assert.ok(built.copiedFiles.includes('CNAME'));
    assert.match(built.pages.get('robots.txt') ?? '', /^User-agent: \*\nAllow: \/\n\nSitemap: https:\/\/charness\.app\/sitemap\.xml\n$/);
    assert.match(built.pages.get('sitemap.xml') ?? '', /<loc>https:\/\/charness\.app\/commercial\/<\/loc>/);
    assert.match(built.pages.get('changelog/4.2.0/index.html') ?? '', /<link rel="canonical" href="https:\/\/charness\.app\/changelog\/4\.2\.0\/" \/>[\s\S]*og:url" content="https:\/\/charness\.app\/changelog\/4\.2\.0\/"/);
  });

  test('a domain file that is missing or names another host stops the build', () => {
    const sources = createSources();
    assert.throws(() => planSite({ ...sources, docsFiles: sources.docsFiles.filter((file) => file !== 'CNAME') }), /docs\/CNAME is missing/);
    for (const domain of ['example.com', 'www.charness.app', 'https://charness.app', 'charness.app\nexample.com', '']) {
      assert.throws(() => plan({ CNAME: domain }), /docs\/CNAME names .*, the site is built for charness\.app/, domain);
    }
    assert.doesNotThrow(() => plan({ CNAME: 'Charness.App\r\n' }));
  });

  test('a page states its address exactly once, however the tag is written', () => {
    const written = [
      `<link rel="canonical" href="${address}">`,
      `<link href="${address}" rel="canonical">`,
      `<LINK data-x="a>b" HREF='${address}' REL='Canonical' />`,
      `<link\n  href=${address}\n  rel=canonical>`,
      `<!-- <link rel="canonical" href="${old}"> --><link rel="canonical" href="${address}"><link rel="stylesheet" href="commercial.css">`,
    ];
    for (const head of written) assert.doesNotThrow(() => planRefunds(head), head);
  });

  test('a stale, a second, a relative or no address at all stops the build; the frozen licence page keeps its own', () => {
    const good = createCanonicalLink(refunds);
    const stale = `${old}${refunds}`;
    const wrong = [
      '',
      `<!-- ${good} -->`,
      `<link rel="canonical" href="${stale}">`,
      `<link href="${stale}" rel="canonical">`,
      `<link href='${stale}' rel='alternate canonical'>`,
      `${good}<link rel="canonical" href="${stale}">`,
      `${good}${good}`,
      `<link rel="canonical" href="/${refunds}">`,
      `<link rel="canonical" href="${site}commercial/">`,
      '<link rel="canonical">',
    ];
    for (const head of wrong) assert.throws(() => planRefunds(head), refusal, head);
    assert.doesNotThrow(() => plan({ 'license/1.0.0/index.html': `<link rel="canonical" href="${old}license/1.0.0/" />` }));
  });

  test('only a link a browser keeps in the head counts', () => {
    const good = createCanonicalLink(refunds);
    const stale = `<link rel="canonical" href="${old}${refunds}">`;
    const counted = [
      `<template>${stale}<template></template>${stale}</template>${good}`,
      `<noscript>${stale}</noscript><script>document.write('${stale}')</script><style>/* ${stale} */</style><title>${stale}</title>${good}`,
      `<!--> ${good}`,
      `<meta content="${stale.replaceAll('"', "'")}">${good}`,
      `${good}</head>`,
      `</head> ${good}`,
      `${good}</head><body>${stale}`,
      `${good}<div></div>${stale}`,
    ];
    for (const head of counted) assert.doesNotThrow(() => planRefunds(head), head);
    const none = [
      `<template>${good}</template>`,
      `<noscript>${good}</noscript>`,
      `<script>const tag = '${good}';</script>`,
      `<body>${good}`,
      `<p>text</p>${good}`,
      `text ${good}`,
      `<!-- ${good}`,
    ];
    for (const head of none) assert.throws(() => planRefunds(head), refusal, head);
  });

  test('attributes are read as a browser decodes them; a relation that cannot be read stops the build', () => {
    const good = createCanonicalLink(refunds);
    const encoded = address.replace(':', '&#58').replace('.', '&#x2E;');
    assert.doesNotThrow(() => planRefunds(`<link rel="canonic&#97;l" href="${encoded}">`));
    assert.throws(() => planRefunds(`${good}<link rel="canonic&#97;l" href="https://example.com/">`), refusal);
    assert.throws(() => planRefunds(`${good}<link rel="&#x43;ANONICAL" href="https://example.com/">`), refusal);
    assert.throws(() => planRefunds(`${good}<link rel="alternate&#9;canonical" href="https://example.com/">`), refusal);
    for (const rel of ['canonical&Tab;x', 'canon&iacute;cal']) {
      assert.throws(() => planRefunds(`${good}<link rel="${rel}" href="https://example.com/">`), /docs\/commercial\/refunds\.html: the «rel» of a <link> holds a character reference/, rel);
    }
  });
});
