/**
 * @description The site's gates (`src/site/`): links resolved at the site's own address, what counts as a command, repeated
 * values, picture headers, identifiers in names and summaries, the sitemap's dates, the README's example and the bounded reads.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { findUncuratedVersions, findUnknownCommands, getExternalLinks } from '../site/checkSite';
import { parseGuide } from '../site/guides';
import { askForPage, mapWithLimit, readLimitedText } from '../site/network';
import { planSite, type SiteSources } from '../site/planSite';
import { parseChangelog, parseReleaseRecords } from '../site/releases';
import { siteBaseUrl } from '../site/siteFacts';
import { findBrokenLinks } from '../site/siteLinks';
import { getPngSize } from '../site/siteSources';
import { createCanonicalLink, createGuideText, createSources, createSourcesWithGuide } from './siteKit';

const replaced = (from: string, to: string): string => createGuideText().replace(from, to);
const parse = (text: string) => parseGuide('ask-general', text, 'docs/guides/ask-general/index.md');
const build = (text: string, overrides: Partial<SiteSources> = {}) => planSite(createSourcesWithGuide(text, overrides));
/** Ten digits no placeholder is made of, composed here: no line of this public repository holds an id's shape. */
const madeUpNumber = Array.from({ length: 10 }, (_, index) => (index * 3) % 10).join('');

describe('a link is resolved at the address the site has', () => {
  const pages = (href: string): Map<string, string> => new Map([
    ['guides/a/index.html', `<a href="${href}">x</a>`],
    ['guides/index.html', '<p id="start"></p>'],
    ['index.html', ''],
  ]);
  const checkIsBroken = (href: string): boolean => {
    const all = pages(href);
    return findBrokenLinks(all, new Set(all.keys())).length > 0;
  };

  test('the site stands at its domain\'s root: a root path is a path of the site, and the old project folder is in it no more', () => {
    assert.equal(siteBaseUrl, 'https://charness.app/', 'a site under a folder again needs the link check to know which paths leave it');
    for (const href of ['/', '/guides/', '/guides/#start', '../../guides/#start', '../../../guides/', '../', '../../index.html']) assert.equal(checkIsBroken(href), false, href);
    for (const href of ['/charness/', '/charness/guides/', '/gone/', '/guides/#gone', '../gone/']) assert.equal(checkIsBroken(href), true, href);
  });

  test('the site\'s own full address is followed; another host of the web is left alone, the old address included', () => {
    assert.equal(checkIsBroken('https://charness.app/gone/'), true);
    assert.equal(checkIsBroken('https://charness.app/guides/#start'), false);
    for (const href of ['https://olosegres.github.io/charness/gone/', 'https://example.com/guides/', 'mailto:a@example.com']) assert.equal(checkIsBroken(href), false, href);
  });

  test('a web address that is none does not stop the build: check names it', async () => {
    const badAddresses = ['https://example.com:bad/docs', 'https://[half/docs', 'https://charness.app:bad/'];
    for (const address of badAddresses) {
      const inNext = build(replaced('https://example.com/commands', address));
      const inText = build(replaced('Ask once, in General.', `Ask [once](${address}).`));
      assert.ok(getExternalLinks(inNext.guides[0]).includes(address) && getExternalLinks(inText.guides[0]).includes(address), address);
      const answer = await askForPage(address, () => assert.fail('no request is made for it'));
      assert.deepEqual(answer, { state: 'missing', reason: 'is no valid address' });
    }
    const changelog = '## 4.2.0 — 2026-11-20\n\n**General is now a chat with an agent too.** [Docs](https://example.com:bad/x).';
    assert.doesNotThrow(() => build(createGuideText(), { changelog }));
  });

  // Every shape a browser and `check` take for a web address, one slash or none included: only a guide's text can hold these.
  const looseAddresses = [
    'http:/example.com:bad/docs',
    'https:/example.com:bad/docs',
    'HTTPS:\\\\example.com:bad/docs',
    'http:example.com:bad',
    '< https://example.com:bad/docs>',
    'https:',
  ];

  test('a loosely written web address that is none does not stop the build either: check is asked about it', async () => {
    for (const written of looseAddresses) {
      const plan = build(replaced('Ask once, in General.', `Ask [once](${written}).`));
      const [address] = getExternalLinks(plan.guides[0]).filter((link) => link !== 'https://example.com/commands');
      assert.ok(address, `check looks at «${written}»`);
      const answer = await askForPage(address, () => assert.fail('no request is made for it'));
      assert.deepEqual(answer, { state: 'missing', reason: 'is no valid address' }, written);
    }
  });

  test('a loosely written web address that is one is linked as the address check asks for, not as a path of the site', () => {
    const changelog = '## 4.2.0 — 2026-11-20\n\n**General is now a chat with an agent too.** [Docs](https:/example.com/x) and [more](https:/example.com:bad/y).';
    for (const [written, address] of [['https:/example.com/docs', 'https://example.com/docs'], ['http:example.com/docs', 'http://example.com/docs']]) {
      const plan = build(replaced('Ask once, in General.', `Ask [once](${written}).`), { changelog });
      assert.ok((plan.pages.get('guides/ask-general/index.html') ?? '').includes(`<a href="${address}">once</a>`), written);
      assert.match(plan.pages.get('changelog/4.2.0/index.html') ?? '', /<a href="https:\/\/example\.com\/x">Docs<\/a>/);
    }
  });

  test('a script address is no link, also behind a space or a tab', () => {
    for (const written of ['javascript:alert`1`', '< javascript:alert`1`>', '<java\tscript:alert`1`>', '<\tJavaScript:alert`1`>']) {
      const page = build(replaced('Ask once, in General.', `Ask [once](${written}).`)).pages.get('guides/ask-general/index.html') ?? '';
      assert.match(page, /Ask once\./, written);
    }
  });

  test('a link of the site that is no address stops the build at its line, also one the page escapes', () => {
    assert.equal(checkIsBroken('//[half/'), true);
    assert.equal(checkIsBroken('\\\\[half'), true);
    assert.throws(() => build(replaced('Ask once, in General.', 'Ask [once](../gone&more/).')), /index\.md:15: the link «\.\.\/gone&more\/» leads nowhere/);
  });

  test('a broken link is named where it is written, whatever spelling the page gives it', () => {
    const spellings = [
      '[all](https:/charness.app/gone/)',
      '[all](HTTPS:charness.app/gone/)',
      '[all](< https:/charness.app/gone/>)',
      '[all](<https:/charness.app/gone away/>)',
      '[all](https://CHARNESS.app/gone/)',
      '[all](https:/charness.app/gone/?a=1&b=2)',
      '**[all](../gone/)**',
    ];
    const atLine = /docs\/guides\/ask-general\/index\.md:15: the link «.*gone.*» leads nowhere/;
    for (const link of spellings) assert.throws(() => build(replaced('Ask once, in General.', `Ask once: ${link}.`)), atLine, link);
    const byReference = `${replaced('Ask once, in General.', 'Ask once: [all][ref].')}\n[ref]: https:/charness.app/gone/\n`;
    assert.throws(() => build(byReference), atLine);
    const shownBefore = replaced('Sunday evening, eight projects.', 'Sunday evening, eight projects: `[all](https:/charness.app/gone/)`.')
      .replace('Ask once, in General.', 'Ask once: [all](https:/charness.app/gone/).');
    assert.throws(() => build(shownBefore), atLine);
    const inStep = replaced('send `/claude`.', 'send `/claude`, see\n   [all](https:/charness.app/gone/).');
    assert.throws(() => build(inStep), /index\.md:22: the link/);
    assert.throws(() => build(replaced('https://example.com/commands', 'https://CHARNESS.app/gone/')), /index\.md:11: the link/, 'in «next»');
  });

  /** The lines a build names as holding a broken link, in the order it names them. */
  const getNamedLines = (run: () => unknown): string[] => {
    try {
      run();
    } catch (error) {
      return String(error).split('\n').map((line) => /([\w./-]+:\d+): the link/.exec(line)?.[1] ?? line);
    }
    return [];
  };
  const link = '[all](https:/charness.app/gone/)';
  const guideLine = (line: number): string => `docs/guides/ask-general/index.md:${line}`;
  const getGuideLines = (text: string): string[] => getNamedLines(() => build(text));
  const withOpening = (lines: string): string => replaced('Ask once, in General.', lines);

  test('each broken link of a guide is named at its own line, an example of it in code never', () => {
    assert.deepEqual(getGuideLines(withOpening(`Example: \`${link}\`.\nFollow ${link}.`)), [guideLine(16)]);
    assert.deepEqual(getGuideLines(withOpening(`Follow ${link}.\nAnd ${link} again.`)), [guideLine(15), guideLine(16)]);
    assert.deepEqual(getGuideLines(withOpening(`Twice: ${link}, ${link}.`)), [guideLine(15), guideLine(15)]);
    assert.deepEqual(getGuideLines(withOpening(`[see \`${link}\` here](../there/)\nand ${link}.`)), [guideLine(15), guideLine(16)]);
    assert.deepEqual(getGuideLines(withOpening(`[all][ref] first,\n\`[all][ref]\` is code,\n[all][ref] second.\n\n[ref]: https:/charness.app/gone/`)), [guideLine(15), guideLine(17)]);
    assert.deepEqual(getGuideLines(withOpening(`Ask once.\n\n> Quoted: \`${link}\`\n> and ${link}.\n\n| a |\n|---|\n| ${link} |`)), [guideLine(18), guideLine(22)]);
    assert.deepEqual(getGuideLines(replaced('send `/claude`.', `send \`/claude\`.\n\n   \`\`\`\n   ${link}\n   \`\`\`\n\n   Then ${link}.`)), [guideLine(27)]);
  });

  test('a broken link in the text and the same one in «next» are each named', () => {
    const next = replaced('https://example.com/commands', 'https://charness.app/gone/');
    const text = next
      .replace('Ask once, in General.', 'Ask [all](https://charness.app/gone/).')
      .replace('description: Eight projects,', 'description: About https://charness.app/gone/ and eight projects,');
    assert.deepEqual(getGuideLines(text), [guideLine(15), guideLine(11)]);
  });

  test('two «next» links to one missing page are each named at their own line', () => {
    const two = replaced(
      '  - [All commands](https://example.com/commands)',
      '  - [One](https://charness.app/gone/)\n  - [Another](https://charness.app/gone/)',
    );
    assert.deepEqual(getGuideLines(two), [guideLine(11), guideLine(12)]);
  });

  test('what the front matter names is refused at its own line, also when another line says it first', () => {
    const described = (words: string): string => replaced('description: Eight projects,', `description: ${words} and eight projects,`);
    assert.throws(() => build(described('since: long').replace('\nsince: 4.2.0', '\nsince: 4.1.0')), /index\.md:7: «since: 4\.1\.0»/);
    assert.throws(() => build(described('4.2.0#gone').replace('  - 4.2.0#general-is-now-a-chat-with-an-agent', '  - 4.2.0#gone')), /index\.md:9: no entry/);
    assert.throws(() => build(described('- no-such-guide').replace('  - [All commands](https://example.com/commands)', '  - no-such-guide')), /index\.md:11: no guide/);
  });

  test('an anchor inside a <template> is no target, on the same page or another', () => {
    const pages = new Map([
      ['index.html', '<a href="#inert">a</a> <a href="other.html#inert">b</a> <a href="other.html#live">c</a> <a href="other.html#nested">d</a>'],
      ['other.html', '<template><p id="inert"></p><template></template><p id="nested"></p></template><p id="live"></p>'],
    ]);
    assert.deepEqual(findBrokenLinks(pages, new Set(pages.keys())).map((broken) => broken.href), ['#inert', 'other.html#inert', 'other.html#nested']);
  });

  test('each broken link of a release is named at its own line, inside its own section', () => {
    const changelog = `## 4.2.0 — 2026-11-20

**General is now a chat with an agent too.** Code: \`${link}\`.
First ${link}.

**Second change.** Again ${link}.

### Upgrading

**Do this.** ${link}

## 4.0.0 — 2026-11-16

**First.** ${link}
`;
    const lines = getNamedLines(() => build(createGuideText(), { changelog }));
    assert.deepEqual([...lines].sort(), ['CHANGELOG.md:10', 'CHANGELOG.md:14', 'CHANGELOG.md:4', 'CHANGELOG.md:6']);
    assert.equal(lines.at(-1), 'CHANGELOG.md:14', 'the older version is named with its own section\'s line');
  });

  test('each broken link of a page of docs/ is named at its own line, however the tag is written; text that looks like one is none', () => {
    const page = [
      createCanonicalLink('commercial/refunds.html'),
      '<nav class="site-nav">\n<ul></ul></nav>',
      '<!-- <a href="commented.html">x</a> -->',
      '<a href="gone.html">x</a>',
      '<a href=\'gone.html\'>x</a> <template><a href="inert.html">x</a></template>',
      '<p>href="text.html" and href=\'text.html\'</p>',
      '<a HREF=gone.html>x</a>',
      '<img srcset="../images/hero-v2.png 1x, none.png 2x">',
      '<img srcset="../images/hero-v2.png 1x,none.png 2x"> <img srcset="../images/hero-v2.png, none.png">',
      '<footer class="site-footer">\n<ul></ul></footer>',
    ].join('\n');
    const lines = getNamedLines(() => planSite(createSources({ docs: { 'commercial/refunds.html': page } })));
    const named = (line: number): string => `docs/commercial/refunds.html:${line}`;
    assert.deepEqual(lines, [named(5), named(6), named(8), named(9), named(10), named(10)]);
  });

  test('a release whose text shows a quoted attribute is not taken to hold a link', () => {
    const changelog = `## 4.2.0 — 2026-11-20\n\n**General is now a chat with an agent too.** Write \`<a href='nowhere/'>\` or <b href='nowhere/'>.`;
    assert.doesNotThrow(() => build(createGuideText(), { changelog }));
  });

  test('a broken link of a release or of a page of docs/ is named in its own file', () => {
    const changelog = '## 4.2.0 — 2026-11-20\n\n**General is now a chat with an agent too.**\nSee [all](https:/charness.app/gone/).\n\n## 4.0.0 — 2026-11-16\n\n**First.** [all](https:/charness.app/gone/)';
    assert.throws(() => build(createGuideText(), { changelog }), /CHANGELOG\.md:4: the link «https:\/\/charness\.app\/gone\/» leads nowhere\nCHANGELOG\.md:8:/);
    const page = `${createCanonicalLink('commercial/refunds.html')}\n<nav class="site-nav">\n<ul></ul></nav>\n<a href="gone.html?a=1&amp;b=2">x</a><footer class="site-footer">\n<ul></ul></footer>`;
    assert.throws(() => planSite(createSources({ docs: { 'commercial/refunds.html': page } })), /docs\/commercial\/refunds\.html:4: the link «gone\.html\?a=1&b=2» leads nowhere/);
  });

  test('a guide\'s root-relative link stops the build at its line', () => {
    assert.throws(() => build(replaced('Ask once, in General.', 'Ask once: [all](/charness/guides/).')), /index\.md:15: the link «\/charness\/guides\/» leads nowhere/);
    assert.doesNotThrow(() => build(replaced('Ask once, in General.', 'Ask once: [all](/guides/).')));
  });
});

describe('a command is looked for in all a reader sees', () => {
  const reference = 'Commands: `/claude`, `/bind .` — and /proseonly is named in prose.';
  const find = (text: string): string[] => findUnknownCommands(parse(text), reference);

  test('in a step\'s prose, the title, the description and «Read next», not only in code', () => {
    assert.deepEqual(find(replaced('send `/claude`.', 'send /newthing.')), ['/newthing']);
    assert.deepEqual(find(replaced('title: Ask about', 'title: Use /intitle to ask about')), ['/intitle']);
    assert.deepEqual(find(replaced('description: Eight', 'description: With /indescription, eight')), ['/indescription']);
    assert.deepEqual(find(replaced('[All commands]', '[All of /innext]')), ['/innext']);
    assert.deepEqual(find(replaced('It can change every project.', '**Bold /inbold** and ![see /inalt](general.png)')).sort(), ['/inalt', '/inbold']);
  });

  test('not in an address or a path', () => {
    const text = replaced('Ask once, in General.', 'Ask [once](https://example.com/once) at https://example.com/bare, and/or 24/7 in /home/user/work.');
    assert.deepEqual(find(text), []);
  });

  test('is a matter for check, not for the build', () => {
    assert.doesNotThrow(() => build(replaced('send `/claude`.', 'send /newthing.')));
  });
});

describe('a value given twice stops the build', () => {
  test('an entry named twice in «new», and two records of one version', () => {
    const changelog = '## 4.0.0 — 2026-11-16\n\n**One.**';
    const plan = (releaseRecords: string) => planSite(createSources({ changelog, releaseRecords }));
    assert.throws(() => plan('{"4.0.0":{"new":["one","one"]}}'), /4\.0\.0 names «one» twice in «new»/);
    assert.throws(() => plan('{"4.0.0":{"summary":"a"},"4.0.0":{"new":[]}}'), /4\.0\.0 has two records/);
    assert.doesNotThrow(() => plan('{"4.0.0":{"summary":"It quotes \\"4.0.0\\": fine.","new":["one"]}}'));
  });

  test('a feature or a «next» link twice in a guide; a value in quotes', () => {
    const feature = '  - 4.2.0#general-is-now-a-chat-with-an-agent';
    assert.throws(() => build(replaced(feature, `${feature}\n${feature}`)), /index\.md:10: .* is listed twice/);
    const next = '  - [All commands](https://example.com/commands)';
    assert.throws(() => build(replaced(next, `${next}\n${next}`)), /is listed twice/);
    assert.throws(() => build(replaced('title: Ask about all your projects at once', 'title: "Ask"')), /index\.md:2: write «title» without quotes/);
  });
});

test('a version is curated once it has a summary and a «new» list, an empty one too', () => {
  const releases = parseChangelog('## 4.0.1 — 2026-11-17\n\n**Two.**\n\n## 4.0.0 — 2026-11-16\n\n**One.**', 'CHANGELOG.md');
  const records = parseReleaseRecords('{"4.0.1":{"summary":"A fix."},"4.0.0":{"summary":"First.","new":[]}}', 'releases.json');
  assert.deepEqual(findUncuratedVersions(releases, records), ['4.0.1']);
});

test('a PNG states its size in an IHDR chunk, both sides above zero', () => {
  const createPng = (width: number, height: number, chunk = 'IHDR'): Buffer => {
    const bytes = Buffer.from('89504e470d0a1a0a0000000d000000000000000000000000', 'hex');
    bytes.write(chunk, 12, 'latin1');
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  };
  assert.deepEqual(getPngSize(createPng(780, 400)), { width: 780, height: 400 });
  for (const bytes of [createPng(0, 400), createPng(780, 0), createPng(780, 400, 'IDAT'), createPng(780, 400).subarray(0, 20), Buffer.from('not a picture, at all!!!')]) {
    assert.equal(getPngSize(bytes), null);
  }
});

describe('identifiers are refused in every name and text the site publishes', () => {
  test('a number in a picture\'s name, a guide\'s slug or a summary', () => {
    const picture = `chat-${madeUpNumber}.png`;
    assert.throws(() => planSite(createSources({ docs: { 'guides/ask-general/index.md': createGuideText(), [`guides/ask-general/${picture}`]: '' } })), /a real-looking chat or user id/);
    assert.throws(() => planSite(createSources({ docs: { [`guides/talk-${madeUpNumber}/index.md`]: createGuideText() } })), /a real-looking/);
    assert.throws(() => planSite(createSources({ releaseRecords: `{"4.0.0":{"summary":"Chat ${madeUpNumber} works."}}` })), /releases\.json:1: a real-looking/);
  });

  test('a number right after a hyphen in the text; a placeholder is none', () => {
    assert.throws(() => build(replaced('eight projects.', `eight projects, see run-${madeUpNumber}.`)), /a real-looking/);
    assert.doesNotThrow(() => build(replaced('eight projects.', 'eight projects, run-111111111.')));
  });
});

test('only a guide\'s page has a day in the sitemap', () => {
  const sitemap = build(createGuideText()).pages.get('sitemap.xml') ?? '';
  assert.equal(sitemap.split('<lastmod>').length, 2);
  assert.match(sitemap, /guides\/ask-general\/<\/loc><lastmod>2026-12-28</);
});

test('the README\'s example guide is one the build takes', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'site', 'README.md'), 'utf8');
  const example = /^```markdown\n([\s\S]*?)^```$/m.exec(readme)?.[1];
  assert.ok(example, 'the README holds a markdown example');
  const sources = createSources({ docs: { 'guides/example/index.md': example, 'guides/example/picture.png': '' } });
  assert.doesNotThrow(() => planSite(sources));
});

describe('reads from outside', () => {
  const answering = (statuses: Record<string, number>): typeof fetch => async (_url, init) => {
    const status = statuses[init?.method ?? 'GET'];
    if (status === 0) throw new Error('the network is down');
    return new Response(init?.method === 'HEAD' ? null : 'body', { status });
  };

  test('a 404 is a missing page; an error of the server or the network says nothing about it', async () => {
    const ask = async (head: number, get = head): Promise<string> => {
      const answer = await askForPage('https://example.com/', answering({ HEAD: head, GET: get }));
      return answer.state;
    };
    // The status of HEAD, then of GET; 0 is a lost network.
    const cases: [number, number, string][] = [[200, 200, 'live'], [405, 200, 'live'], [404, 404, 'missing'], [503, 503, 'unknown'], [429, 429, 'unknown'], [0, 0, 'unknown']];
    const states = await Promise.all(cases.map(([head, get]) => ask(head, get)));
    assert.deepEqual(states, cases.map(([, , state]) => state));
  });

  test('no more than the limit run at once, the results in order', async () => {
    let running = 0;
    let most = 0;
    const results = await mapWithLimit([5, 1, 3, 2, 4], 2, async (delayMs) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      running -= 1;
      return delayMs * 10;
    });
    assert.deepEqual(results, [50, 10, 30, 20, 40]);
    assert.equal(most, 2);
  });

  test('a body over its limit is refused', async () => {
    const whole = await readLimitedText(new Response('abcd'), 4);
    assert.equal(whole, 'abcd');
    await assert.rejects(readLimitedText(new Response('abcde'), 4), /over 4 bytes/);
  });
});
