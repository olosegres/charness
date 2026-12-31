/**
 * @description The Guides of the site (`src/site/`): what stops a build and where it says so, what `yarn site check` finds, the pages
 * and the list. Rows of the site plan's VERIFICATION table.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { findUnknownCommands, getExternalLinks, getSlashCommands } from '../site/checkSite';
import { parseGuide } from '../site/guides';
import { renderGuideIndex } from '../site/guidePages';
import { planSite } from '../site/planSite';
import { createGuideText, createSources, createSourcesWithGuide } from './siteKit';

const fileName = 'docs/guides/ask-general/index.md';
const parse = (text: string) => parseGuide('ask-general', text, fileName);
const build = (text: string) => planSite(createSourcesWithGuide(text));
const refuses = (text: string, message: RegExp): void => assert.throws(() => build(text), message);
const replaced = (from: string, to: string): string => createGuideText().replace(from, to);

describe('a build stops and names the file and the line', () => {
  test('on a part of the structure that is missing', () => {
    refuses(replaced('Ask once, in General.\n\n', ''), /index\.md:13: the guide opens with two paragraphs/);
    refuses(replaced('![The bot answers](general.png)\n', ''), /index\.md:13: the opening has a picture/);
    refuses(replaced('1. Open **General** and send `/claude`.', 'Open General.'), /the steps are a numbered list/);
    refuses(replaced('## Watch for\n\n- It can change every project.', ''), /index\.md:19: the guide ends with «## Watch for»/);
    refuses(replaced('- It can change every project.', '- a\n- b\n- c\n- d'), /list of 1 to 3 limits/);
    refuses(replaced('next:\n  - [All commands](https://example.com/commands)', ''), /«next» names 1 or 2 links/);
    refuses(createGuideText().replace('## Watch for', '## Read next\n\n- x\n\n## Watch for'), /«Read next» is written from/);
  });

  test('on a group, a date, a «since» or a link that does not exist', () => {
    refuses(replaced('group: Many projects at once', 'group: Elsewhere'), /index\.md:4: unknown group «Elsewhere»/);
    refuses(replaced('updated: 2026-12-28', 'updated: yesterday'), /index\.md:6: «updated» is a date/);
    refuses(replaced('since: 4.2.0', 'since: 4.1.0'), /index\.md:7: «since: 4\.1\.0» is no published version/);
    refuses(replaced('4.2.0#general-is-now', '4.2.0#general-was'), /index\.md:9: no entry «4\.2\.0#general-was/);
    refuses(replaced('  - [All commands](https://example.com/commands)', '  - no-such-guide'), /index\.md:11: no guide «no-such-guide»/);
    refuses(replaced('Ask once, in General.', 'Ask once: [here](../no-such-guide/).'), /index\.md:15: the link «\.\.\/no-such-guide\/» leads nowhere/);
  });

  test('on a picture without a description or a size', () => {
    refuses(replaced('![The bot answers]', '![]'), /index\.md:17: the picture general\.png has no description/);
    const noSize = createSourcesWithGuide(createGuideText(), { readPictureSize: () => null });
    assert.throws(() => planSite(noSize), /index\.md:17: the picture general\.png is missing or is no PNG/);
  });

  test('on an account path or a real-looking id, not on a made-up one', () => {
    // Composed here: the repository is public, and no line of it may hold what the privacy gate refuses.
    const accountPath = ['', 'home', 'someone', 'work'].join('/');
    const chatId = `-100${Array.from({ length: 10 }, (_, index) => (index * 3) % 10).join('')}`;
    const privateChatLink = ['t.me', 'c', '123456', '1'].join('/');
    refuses(replaced('eight projects.', `eight projects in ${accountPath}.`), /index\.md:13: a path into an account's folder/);
    refuses(replaced('eight projects.', `eight projects, chat ${chatId}.`), /index\.md:13: a real-looking chat or user id/);
    refuses(replaced('eight projects.', `eight projects, ${privateChatLink}.`), /a real-looking/);
    assert.doesNotThrow(() => build(replaced('eight projects.', 'eight projects, chat -1001111111111, /home/user/work.')));
  });
});

describe('a guide on the built site', () => {
  const plan = build(createGuideText());
  const page = plan.pages.get('guides/ask-general/index.html') ?? '';

  test('shows since, date, its picture at half its pixels, «Read next» and the install line', () => {
    assert.match(page, /Since <a href="\.\.\/\.\.\/changelog\/4\.2\.0\/">4\.2\.0<\/a> · updated 28 December 2026/);
    assert.match(page, /<img class="shot" src="general\.png" alt="The bot answers" width="390" height="200" \/>/);
    assert.match(page, /<h2>Read next<\/h2>\n<ul><li><a href="https:\/\/example\.com\/commands">All commands<\/a>/);
    assert.match(page, /npm install -g charness/);
    assert.match(page, /"@type":"TechArticle"/);
  });

  test('is linked from the entry it is about, in the list row of that version, with the picture and without its source', () => {
    assert.match(plan.pages.get('changelog/4.2.0/index.html') ?? '', /<a href="\.\.\/\.\.\/guides\/ask-general\/">Guide: Ask about all your projects at once/);
    assert.match(plan.pages.get('changelog/index.html') ?? '', /<a href="\.\.\/guides\/ask-general\/">Guide:/);
    assert.ok(plan.copiedFiles.includes('guides/ask-general/general.png'));
    assert.ok(!plan.copiedFiles.includes('guides/ask-general/index.md'));
  });

  test('keeps its menu item bold and a link; a section list has it as plain bold', () => {
    assert.match(page, /<a href="\.\.\/\.\.\/guides\/" aria-current="true">Guides<\/a>/);
    assert.match(plan.pages.get('guides/index.html') ?? '', /<a href="\.\.\/guides\/" aria-current="page">Guides<\/a>/);
    assert.match(plan.pages.get('changelog/4.2.0/index.html') ?? '', /<a href="\.\.\/\.\.\/changelog\/" aria-current="true">Changelog<\/a>/);
  });
});

test('a guide with no «since» opens its date line with a capital', () => {
  const page = build(replaced('since: 4.2.0\n', '')).pages.get('guides/ask-general/index.html') ?? '';
  assert.match(page, /<p class="meta">Updated 28 December 2026<\/p>/);
});

test('the guide of a folded entry is linked in plain view, under its headline', () => {
  const others = Array.from({ length: 10 }, (_, index) => `**Change number ${index}.** Text.`).join('\n\n');
  const changelog = `## 4.2.0 — 2026-11-20\n\n**General is now a chat with an agent too.** It starts there.\n\n${others}`;
  const page = planSite(createSourcesWithGuide(createGuideText(), { changelog })).pages.get('changelog/4.2.0/index.html') ?? '';
  assert.match(page, /<details class="fold with-guide" id="general-is-now-a-chat-with-an-agent"><summary>[^<]*<\/summary><p>It starts there\.<\/p>\s*<\/details><div class="fold-guides"><p class="guide-link"><a [^>]*>Guide: Ask about/);
  assert.equal(page.split('class="fold with-guide"').length, 2, 'the others have none');
});

test('a command in a sentence breaks across lines at its spaces only', () => {
  const page = build(replaced('send `/claude`.', 'send `journalctl --user -u charness -f`, `charness-orchestration`, `/bind .` or `/claude`.')).pages.get('guides/ask-general/index.html') ?? '';
  assert.match(page, /<code>journalctl <span class="unbroken">--user<\/span> <span class="unbroken">-u<\/span> charness <span class="unbroken">-f<\/span><\/code>/);
  assert.match(page, /<code class="unbroken">charness-orchestration<\/code>, <code class="unbroken">\/bind \.<\/code> or <code>\/claude<\/code>/);
});

test('«since» is the version the guide says, whatever versions its entries come from', () => {
  const guide = parse(replaced('  - 4.2.0#general-is-now-a-chat-with-an-agent', '  - 4.2.0#general-is-now-a-chat-with-an-agent\n  - 4.0.0#first'));
  assert.equal(guide.since, '4.2.0');
  assert.equal(parse(replaced('since: 4.2.0\n', '')).since, null);
});

describe('what check names', () => {
  const commands = '## `/claude`\n\nAlso `/bind <folder>` and `/license` of nothing.';

  test('a command the newest published version does not have, and not a path or an address', () => {
    const guide = parse(replaced('send `/claude`.', 'send `/claude` and `/newthing .`, see `/license/1.0.0/` and `src/data/x`.'));
    assert.deepEqual(findUnknownCommands(guide, commands), ['/newthing']);
    assert.deepEqual([...getSlashCommands('```\n/bind .\n```')], ['/bind']);
  });

  test('the web addresses of a guide, «Read next» included', () => {
    const guide = parse(replaced('Ask once, in General.', 'Ask [once](https://example.com/once).'));
    assert.deepEqual(getExternalLinks(guide), ['https://example.com/once', 'https://example.com/commands']);
  });
});

test('seventy guides show their groups as links on top; a few do not; the rows are the list\'s own', () => {
  const guides = Array.from({ length: 70 }, (_, index) => ({ ...parse(createGuideText()), slug: `guide-${index}`, group: index % 2 === 0 ? 'Start here' as const : 'On a schedule' as const }));
  const many = renderGuideIndex(guides);
  assert.match(many, /<ul class="jump"><li><a href="#start-here">Start here<\/a><\/li><li><a href="#on-a-schedule">/);
  assert.equal(many.split('<div class="item">').length, 71);
  assert.doesNotMatch(renderGuideIndex(guides.slice(0, 15)), /class="jump"/);
});

test('a site with no guide still builds its lists', () => {
  assert.match(planSite(createSources()).pages.get('guides/index.html') ?? '', /<h1>Guides<\/h1>/);
});
