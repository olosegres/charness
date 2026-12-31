/** The sources of a made-up site for the tests of `src/site/`: a CHANGELOG, records and guides, no repository. */
import type { SiteSources } from '../site/planSite';

export const pictureSize = { width: 780, height: 400 };

/** The `<link>` by which the page `docs/<file>` names its own address. */
export function createCanonicalLink(file: string): string {
  return `<link rel="canonical" href="https://charness.app/${file.replace(/(^|\/)index\.html$/, '$1')}" />`;
}

export const sampleChangelog = `# Changelog

## Unreleased

**Not released yet.** Secret word zeta.

## 4.2.0 — 2026-11-20

**General is now a chat with an agent too.** \`/claude\` starts it.

**Second change.** Text.

## 4.0.0 — 2026-11-16

**First.** Text.
`;

export function createGuideText(overrides: { frontMatter?: string; body?: string } = {}): string {
  const frontMatter = overrides.frontMatter ?? `title: Ask about all your projects at once
description: Eight projects, one question.
group: Many projects at once
published: 2026-12-28
updated: 2026-12-28
since: 4.2.0
features:
  - 4.2.0#general-is-now-a-chat-with-an-agent
next:
  - [All commands](https://example.com/commands)`;
  const body = overrides.body ?? `Sunday evening, eight projects.

Ask once, in General.

![The bot answers](general.png)

## Ask your first question

1. Open **General** and send \`/claude\`.

## Watch for

- It can change every project.`;
  return `---\n${frontMatter}\n---\n${body}\n`;
}

export function createSources(overrides: Partial<SiteSources> & { docs?: Record<string, string> } = {}): SiteSources {
  const docs: Record<string, string> = {
    'index.html': createCanonicalLink('index.html') + '<nav class="site-nav" aria-label="Site">\n<ul>\n<li><a href="index.html" aria-current="page">Home</a></li>\n</ul>\n</nav>\n<main><h2 id="quick-start">Quick start</h2><h2>Links</h2>\n  <ul>\n  </ul></main>\n<footer class="site-footer">\n<ul>\n<li><a href="index.html">Home</a></li>\n</ul>\n</footer>',
    'commercial/index.html': createCanonicalLink('commercial/index.html') + '<nav class="site-nav">\n<ul><li><a href="index.html" aria-current="page">Licensing</a></li>\n</ul></nav><footer class="site-footer">\n<ul></ul></footer>',
    'commercial/refunds.html': createCanonicalLink('commercial/refunds.html') + '<nav class="site-nav">\n<ul></ul></nav><footer class="site-footer">\n<ul></ul></footer>',
    'commercial/privacy.html': createCanonicalLink('commercial/privacy.html') + '<nav class="site-nav">\n<ul></ul></nav><footer class="site-footer">\n<ul></ul></footer>',
    'commercial/commercial.css': '',
    CNAME: 'charness.app\n',
    'license/1.0.0/index.html': '<p>The licence, frozen.</p>',
    'images/hero-v2.png': '',
    'favicon.ico': '',
    'favicon.svg': '',
    'site.css': '',
    'changelog/releases.json': '{}',
    ...overrides.docs,
  };
  return {
    changelog: sampleChangelog,
    releaseRecords: '{}',
    docsFiles: Object.keys(docs),
    readDocsFile: (path) => docs[path],
    readPictureSize: () => pictureSize,
    getFileAnchors: () => null,
    ...overrides,
  };
}

/** A site with one guide, `ask-general`. */
export function createSourcesWithGuide(text: string = createGuideText(), overrides: Partial<SiteSources> = {}): SiteSources {
  return createSources({ docs: { 'guides/ask-general/index.md': text, 'guides/ask-general/general.png': '' }, ...overrides });
}
