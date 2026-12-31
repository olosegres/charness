/**
 * @description The built site walked in a browser, served under the path it has on GitHub Pages: a guide → the version it needs →
 * back to the guide → the version's list, and a folded entry opened by a tap; then how the pages are laid out on a phone with the
 * site's own styles. The guides and versions are made up, the home and commercial pages are the real ones; nothing leaves the machine.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, type Browser, type Locator, type Page } from 'playwright-core';
import { planSite } from '../site/planSite';
import { siteBaseUrl } from '../site/siteFacts';
import { docsDir as realDocsDir, listDocsFiles } from '../site/siteSources';
import { writeSite } from '../site/writeSite';
import { skipWithoutBrowser } from './browserForTests';
import { createSources, createGuideText, sampleChangelog } from './siteKit';

const basePath = new URL(siteBaseUrl).pathname;
const foldedEntries = Array.from({ length: 11 }, (_, index) => `**Change number ${index}.** Body of change ${index}.`).join('\n\n');
const plainEntries = `### Upgrading

**Do this first.** Text.

- An old entry. More of it.
- Another old entry.

### Fixed

- A fix with no bold sentence.`;
const guideWithCommands = createGuideText().replace('send `/claude`.', `send \`npm install -g charness\`:

   \`\`\`bash
   mkdir -p ~/.config/systemd/user
   nano ~/.config/systemd/user/charness-of-a-long-name.service
   \`\`\`

   \`\`\`
   Where do the website and the mobile app handle the sign-in callback? Don't edit anything.
   \`\`\``);
/** The site's two stylesheets and the pages kept in `docs/`, as they are published. */
const keptPages = listDocsFiles().filter((file) => file.endsWith('.html') && !file.startsWith('license/'));
const realFiles = Object.fromEntries(['site.css', 'commercial/commercial.css', ...keptPages].map((file) => [file, fs.readFileSync(path.join(realDocsDir, file), 'utf8')]));
const generatedAddresses = ['changelog/', 'changelog/4.1.0/', 'guides/', 'guides/ask-general/'];
const phone = { width: 390, height: 844 };
const computer = { width: 1280, height: 900 };
const doubledTextPx = 32;
/** Where a line breaks depends on the machine's fonts: over these widths each command meets the end of a line with any of them. */
const quickStartWidths = Array.from({ length: 9 }, (_, index) => 360 + index * 10);

interface CodeBlockLayout {
  /** How many lines the text takes on the screen. */
  lineCount: number;
  isScrolled: boolean;
}

// Run in the page, so written as text: the project is compiled without the browser's types.
const measureCodeBlocks = `[...document.querySelectorAll('main pre')].map((block) => ({
  lineCount: Math.round(block.querySelector('code').getBoundingClientRect().height / parseFloat(getComputedStyle(block).lineHeight)),
  isScrolled: block.scrollWidth > block.clientWidth,
}))`;
const measureSidewaysOverflow = 'document.documentElement.scrollWidth - window.innerWidth';
const readTextSize = 'getComputedStyle(document.body).fontSize';
const measureShortCommand = `document.querySelector('#quick-start + ol li:last-child code:last-of-type').getBoundingClientRect().width`;
const readFrame = `(() => {
  const footer = document.querySelector('.site-footer');
  const main = document.querySelector('main');
  const codeStyle = getComputedStyle(main.querySelector('code') ?? main.appendChild(document.createElement('code')));
  return {
    menuTop: document.querySelector('.site-nav').getBoundingClientRect().top,
    footerOpacity: getComputedStyle(footer).opacity,
    codeSize: codeStyle.fontSize,
    codeFont: codeStyle.fontFamily,
  };
})()`;
const readFirstRowRule = `getComputedStyle(document.querySelector('.group-end + .fold')).borderTopWidth`;
const contentTypes: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css' };

/** What every page of the site has in common, so that nothing jumps from one to the next. */
interface PageFrame {
  menuTop: number;
  footerOpacity: string;
  codeSize: string;
  codeFont: string;
}

let root = '';
let server: http.Server;
let browser: Browser;
let page: Page;
let origin = '';

/** As GitHub Pages serves a project site: under its path, a folder by its `index.html`. */
function serve(siteDir: string): http.Server {
  return http.createServer((request, response) => {
    const requested = new URL(request.url ?? '/', 'http://localhost').pathname;
    const relative = requested.startsWith(basePath) ? requested.slice(basePath.length) : null;
    const file = relative === null ? null : path.join(siteDir, relative === '' || relative.endsWith('/') ? `${relative}index.html` : relative);
    if (file === null || !file.startsWith(siteDir) || !fs.existsSync(file)) {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.setHeader('content-type', contentTypes[path.extname(file)] ?? 'application/octet-stream');
    response.end(fs.readFileSync(file));
  });
}

describe('walking the built site', { skip: skipWithoutBrowser }, () => {
  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'site-walk-'));
    const docsDir = path.join(root, 'repo', 'docs');
    const siteDir = path.join(root, 'site');
    const changelog = sampleChangelog.replace('## 4.0.0', `## 4.1.0 — 2026-11-18\n\n${foldedEntries}\n\n${plainEntries}\n\n## 4.0.0`);
    const guide = guideWithCommands.replace('  - 4.2.0#general', '  - 4.1.0#change-number-3\n  - 4.2.0#general');
    const sources = createSources({ changelog, docs: { ...realFiles, 'images/hero-v2.webp': '', 'guides/ask-general/index.md': guide, 'guides/ask-general/general.png': '' } });
    const plan = planSite(sources);
    for (const file of plan.copiedFiles) {
      fs.mkdirSync(path.dirname(path.join(docsDir, file)), { recursive: true });
      fs.writeFileSync(path.join(docsDir, file), sources.readDocsFile(file));
    }
    writeSite(plan, { outputDir: siteDir, repositoryRoot: path.join(root, 'repo'), docsDir });
    server = serve(siteDir);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address !== 'string');
    origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true, chromiumSandbox: false });
    page = await browser.newPage();
    // The visit counter is another host's: not asked from a test.
    await page.route((url) => url.origin !== origin, (route) => route.abort());
  });

  after(async () => {
    await browser?.close();
    server?.closeAllConnections();
    server?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const getPath = (): string => new URL(page.url()).pathname;
  const follow = async (name: string | RegExp, scope = 'main'): Promise<void> => {
    await page.locator(scope).getByRole('link', { name }).first().click();
    await page.waitForLoadState('load');
  };

  it('a guide leads to the version it needs, which leads back to the guide and to the list', async () => {
    await page.goto(`${origin}${basePath}guides/`);
    await follow('Ask about all your projects at once');
    assert.equal(getPath(), `${basePath}guides/ask-general/`);
    await follow('4.2.0');
    assert.equal(getPath(), `${basePath}changelog/4.2.0/`);
    await follow(/^Guide: Ask about/);
    assert.equal(getPath(), `${basePath}guides/ask-general/`);
    await follow('4.2.0');
    await follow('Changelog', '.site-nav');
    assert.equal(getPath(), `${basePath}changelog/`);
  });

  it('a folded entry opens its text with a tap', async () => {
    await page.goto(`${origin}${basePath}changelog/4.1.0/`);
    const body = page.getByText('Body of change 3.');
    const isVisibleFolded = await body.isVisible();
    assert.equal(isVisibleFolded, false);
    await page.getByText('Change number 3.').click();
    const isVisibleOpened = await body.isVisible();
    assert.equal(isVisibleOpened, true);
  });

  it('the menu, the commands and the footer look the same on every page', async () => {
    await page.setViewportSize(computer);
    const [sample, ...others] = [...generatedAddresses, ...keptPages];
    const readPageFrame = async (address: string): Promise<PageFrame> => {
      await page.goto(`${origin}${basePath}${address}`);
      return page.evaluate<PageFrame>(readFrame);
    };
    const expected = await readPageFrame(sample);
    assert.deepEqual([expected.menuTop, expected.footerOpacity, expected.codeSize], [24, '1', '14.4px']);
    assert.match(expected.codeFont, /monospace/);
    for (const address of others) {
      const frame = await readPageFrame(address);
      assert.deepEqual(frame, expected, address);
    }
  });

  it('Quick start keeps a command and its arguments together when they fit on a fresh line', async () => {
    await page.goto(`${origin}${basePath}`);
    // Measure the text itself: a single box can hold several lines.
    const readSplitCommands = `[...document.querySelectorAll('#quick-start + ol code')].filter(code => {
      const range = document.createRange();
      range.selectNodeContents(code);
      // The full stop of the sentence stays with the command.
      if (code.nextSibling?.textContent.startsWith('.')) range.setEnd(code.nextSibling, 1);
      const tops = [...range.getClientRects()].map(rect => rect.top);
      return !tops.length || Math.max(...tops) - Math.min(...tops) > parseFloat(getComputedStyle(code.closest('li')).lineHeight) / 2;
    }).map(code => code.textContent)`;
    const commands = await page.locator('#quick-start + ol code').allTextContents();
    assert.ok(commands.includes('/bind <subfolder>') && commands.includes('cd ~/projects && charness'));
    for (const width of quickStartWidths) {
      await page.setViewportSize({ ...phone, width });
      const splitCommands = await page.evaluate<string[]>(readSplitCommands);
      assert.deepEqual(splitCommands, [], `Quick start at ${width}px: ${splitCommands.join(', ')}`);
    }
  });

  describe('on a phone', () => {
    const getBox = async (locator: Locator): Promise<{ top: number; bottom: number }> => {
      const box = await locator.boundingBox();
      assert.ok(box, 'the element is on the page');
      return { top: box.y, bottom: box.y + box.height };
    };
    const getGap = async (upper: Locator, lower: Locator): Promise<number> => {
      const upperBox = await getBox(upper);
      const lowerBox = await getBox(lower);
      return Math.round(lowerBox.top - upperBox.bottom);
    };

    before(async () => {
      await page.setViewportSize(phone);
    });

    it('a block of commands scrolls inside its box, a line for each command; a prompt wraps', async () => {
      await page.goto(`${origin}${basePath}guides/ask-general/`);
      const [commands, prompt] = await page.evaluate<CodeBlockLayout[]>(measureCodeBlocks);
      assert.equal(commands.isScrolled, true);
      assert.ok(commands.lineCount <= 2, `two commands stand on ${commands.lineCount} lines`);
      assert.equal(prompt.isScrolled, false);
    });

    it('the guide of a folded entry is seen before and after a tap, as close to the text above it as elsewhere', async () => {
      await page.goto(`${origin}${basePath}changelog/4.1.0/`);
      const row = page.locator('#change-number-3');
      const guideLink = page.getByRole('link', { name: /^Guide: Ask about/ });
      const isVisibleFolded = await guideLink.isVisible();
      assert.equal(isVisibleFolded, true);
      const foldedGap = await getGap(row.locator('summary'), guideLink.locator('..'));
      await row.locator('summary').click();
      const openedGap = await getGap(row.locator('p').last(), guideLink.locator('..'));
      await page.goto(`${origin}${basePath}changelog/4.2.0/`);
      const plainGap = await getGap(page.locator('.entry + p').first(), guideLink.locator('..'));
      assert.deepEqual([foldedGap, openedGap], [plainGap, plainGap]);
    });

    it('one rule separates the entries under no title from «Upgrading», and entries without a bold sentence stand as far apart as the others', async () => {
      await page.goto(`${origin}${basePath}changelog/4.1.0/`);
      const firstRowRule = await page.evaluate<string>(readFirstRowRule);
      assert.equal(firstRowRule, '0px');
      const plain = page.locator('.entry-plain');
      const afterBoldEntry = await getGap(page.locator('.entry + p').first(), plain.nth(0));
      const betweenPlain = await getGap(plain.nth(0), plain.nth(1));
      assert.equal(afterBoldEntry, 24);
      assert.equal(betweenPlain, 24);
      const groups = page.locator('.group');
      const belowTitle = await Promise.all([getGap(groups.nth(0), page.locator('.group + .entry')), getGap(groups.nth(1), plain.nth(2))]);
      assert.deepEqual(belowTitle, [12, 12]);
    });

    it('the Quick start list stands as far from the text around it as the other lists', async () => {
      await page.goto(`${origin}${basePath}`);
      const belowHeading = await getGap(page.locator('#quick-start'), page.locator('#quick-start + ol > li').first());
      const belowOtherHeading = await getGap(page.locator('h2:has(+ ul)'), page.locator('h2 + ul > li').first());
      const aboveText = await getGap(page.locator('#quick-start + ol > li').last(), page.locator('#quick-start + ol + p'));
      const aboveOtherText = await getGap(page.locator('.lead + ul > li').last(), page.locator('.lead + ul + p'));
      assert.deepEqual([belowHeading, aboveText], [belowOtherHeading, aboveOtherText]);
    });

    it('Home does not scroll sideways when only its text is enlarged', async () => {
      // `text-size-adjust`, which works on a phone only, enlarges the text and leaves the page's own units (rem) as they are.
      const mobilePage = await browser.newPage({ viewport: phone, isMobile: true });
      try {
        await mobilePage.route((url) => url.origin !== origin, (route) => route.abort());
        await mobilePage.goto(`${origin}${basePath}`);
        const usualWidth = await mobilePage.evaluate<number>(measureShortCommand);
        await mobilePage.addStyleTag({ content: 'body { text-size-adjust: 200%; }' });
        const enlargedWidth = await mobilePage.evaluate<number>(measureShortCommand);
        assert.ok(enlargedWidth > usualWidth * 1.5, `the text really was enlarged: ${usualWidth} → ${enlargedWidth}`);
        // The mobile viewport grows with a page that is too wide, so it is measured against the screen.
        const pageWidth = await mobilePage.evaluate<number>('document.documentElement.scrollWidth');
        assert.equal(pageWidth, phone.width);
      } finally {
        await mobilePage.close();
      }
    });

    it('no page scrolls sideways, with the text at its size or twice as large', async () => {
      const largeText = await chromium.launch({ headless: true, chromiumSandbox: false, args: [`--blink-settings=defaultFontSize=${doubledTextPx}`] });
      try {
        const largePage = await largeText.newPage({ viewport: phone });
        await largePage.route((url) => url.origin !== origin, (route) => route.abort());
        for (const target of [page, largePage]) {
          for (const address of [...generatedAddresses, ...keptPages]) {
            await target.goto(`${origin}${basePath}${address}`);
            const overflow = await target.evaluate<number>(measureSidewaysOverflow);
            assert.equal(overflow, 0, `${address} ${target === largePage ? 'with doubled text' : ''}`);
          }
        }
        const textSize = await largePage.evaluate<string>(readTextSize);
        assert.equal(textSize, `${doubledTextPx}px`, 'the text really was doubled');
        // Just above the full-width button layout, the mail link has to shrink as a flex item.
        await largePage.setViewportSize({ ...phone, width: 481 });
        await largePage.goto(`${origin}${basePath}commercial/`);
        const buttons = largePage.locator('.buttons');
        const row = await buttons.boundingBox();
        const mail = await buttons.locator('a[href^="mailto:"]').boundingBox();
        assert.ok(row && mail);
        assert.ok(mail.x >= row.x && mail.x + mail.width <= row.x + row.width, 'the mail button fits its row');
        const overflow = await largePage.evaluate<number>(measureSidewaysOverflow);
        assert.equal(overflow, 0, 'Licensing above the phone breakpoint');
      } finally {
        await largeText.close();
      }
    });
  });
});
