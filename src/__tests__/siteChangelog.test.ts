/**
 * @description The Changelog of the site (`src/site/`): which versions get a page, the entries' addresses and groups, links of old
 * entries, and the repository's own CHANGELOG as it builds. Rows of the site plan's VERIFICATION table.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { getChangelogEntries } from '../changelogEntries';
import { createEntryLinkResolver } from '../site/changelogPages';
import { findVersionsWithoutPage } from '../site/checkSite';
import { createChangelogRelease } from '../release/releasePlan';
import { planSite } from '../site/planSite';
import { createEntryGroups, createReleases, getReleaseEntries, parseChangelog, parseReleaseRecords } from '../site/releases';
import { readSiteSources } from '../site/siteSources';
import { createSources } from './siteKit';

const headingLinePattern = /^#{1,6}\s/m;
const releasedSectionsPattern = /^## (?!Unreleased)/m;

/** `n` one-line entries under `heading`. */
function createEntries(count: number, heading = ''): string {
  return `${heading}\n\n${Array.from({ length: count }, (_, index) => `**Change number ${index}.** Text.`).join('\n\n')}`;
}

function getVersionPage(changelog: string, version: string, releaseRecords = '{}'): string {
  const page = planSite(createSources({ changelog, releaseRecords })).pages.get(`changelog/${version}/index.html`);
  assert.ok(page, `no page of ${version}`);
  return page;
}

describe('the repository\'s own CHANGELOG', () => {
  const sources = readSiteSources();
  const plan = planSite(sources);
  const released = sources.changelog.slice(sources.changelog.search(releasedSectionsPattern));

  test('shows every released entry once and nothing of Unreleased', () => {
    const expected = released.split(/^(?=## )/m).reduce((sum, section) => sum + getChangelogEntries(section.replace(/^## .*\n/, '')).length, 0);
    const shown = plan.releases.reduce((sum, release) => sum + release.entries.length, 0);
    assert.equal(shown, expected);
    for (const release of plan.releases) {
      const page = plan.pages.get(`changelog/${release.version}/index.html`) ?? '';
      for (const entry of release.entries) {
        assert.equal(page.split(`id="${entry.address}"`).length, 2, `${release.version} #${entry.address} stands once`);
        assert.doesNotMatch(entry.body, headingLinePattern);
      }
    }
  });

  test('3.1.0, which the CHANGELOG lacks, is in the list, the site map and its neighbours\' previous / next links', () => {
    const versions = plan.releases.map((release) => release.version);
    const index = versions.indexOf('3.1.0');
    assert.deepEqual([versions[index - 1], versions[index + 1]], ['3.2.0', '3.0.0']);
    assert.match(plan.pages.get('changelog/index.html') ?? '', /href="3\.1\.0\/"/);
    assert.match(plan.pages.get('sitemap.xml') ?? '', /changelog\/3\.1\.0\/<\/loc><\/url>/);
    assert.match(plan.pages.get('changelog/3.2.0/index.html') ?? '', /href="\.\.\/3\.1\.0\/">← 3\.1\.0/);
    assert.match(plan.pages.get('changelog/3.0.0/index.html') ?? '', /href="\.\.\/3\.1\.0\/">3\.1\.0 →/);
    const page = plan.pages.get('changelog/3.1.0/index.html') ?? '';
    assert.match(page, /The CHANGELOG has no section for this version\..*compare\/v3\.0\.0\.\.\.v3\.1\.0/s);
    assert.match(page, /15 October 2026/);
  });

  test('has a page for 2.0.x, with no date and no npm link, and links npm and GitHub from 3.0.0 on', () => {
    const earlier = plan.pages.get('changelog/2.0.x/index.html') ?? '';
    assert.match(earlier, /<h1>Earlier changes, shipped in the 2\.0\.x packages<\/h1>/);
    assert.doesNotMatch(earlier, /npmjs\.com\/package\/charness\/v\//);
    assert.doesNotMatch(plan.pages.get('changelog/2.1.0/index.html') ?? '', /releases\/tag\//);
    assert.match(plan.pages.get('changelog/3.0.0/index.html') ?? '', /releases\/tag\/v3\.0\.0/);
  });
});

describe('the section a release writes gets its page from the CHANGELOG alone, with no record', () => {
  const release = (unreleased: string) => createChangelogRelease(
    `# Changelog\n\n## Unreleased\n${unreleased}\n## 4.0.0 — 2026-11-16\n\n**First.**\n`,
    '4.1.0',
    '2026-11-20',
    { added: ['**A thing from a commit.**'], fixed: [] },
  ).changelog;

  for (const [kind, unreleased, shown] of [['hand-written', '\n**A thing by hand.** Text.\n', 'A thing by hand.'], ['listed from the commits', '', 'A thing from a commit.']]) {
    test(`entries ${kind}`, () => {
      assert.ok(getVersionPage(release(unreleased), '4.1.0').includes(shown));
    });
  }
});

test('a version on npm without a page is named, a prerelease is not', () => {
  const releases = parseChangelog('## 4.0.0 — 2026-11-16\n\n**One.**', 'CHANGELOG.md');
  assert.deepEqual(findVersionsWithoutPage(['0.0.0-stage', '4.0.0', '4.0.1'], releases), ['4.0.1']);
});

test('headlines whose first eight words repeat get different addresses', () => {
  const entries = getReleaseEntries(['one', 'two', 'three'].map((tail) => `**The bot now keeps your place after a restart ${tail}.**`).join('\n\n'));
  const address = 'the-bot-now-keeps-your-place-after-a';
  assert.deepEqual(entries.map((entry) => entry.address), [address, `${address}-2`, `${address}-3`]);
});

test('an address drops marks and apostrophes', () => {
  const [entry] = getReleaseEntries('**`/bind` now takes the agent\'s folder — and `.`.**');
  assert.equal(entry.address, 'bind-now-takes-the-agents-folder-and');
});

describe('the groups of a version page', () => {
  const mixed = getReleaseEntries(`**Plain one.**

**Plain two.**

### Upgrading

**Do this.**

### Added

**A new thing.**

### Fixed

**A fix.**`);
  const describeGroups = (newAddresses: string[]): string[] =>
    createEntryGroups(mixed, newAddresses, 10).map((group) => `${group.title}:${group.entries.map((entry) => entry.address).join(',')}`);

  test('without a record: Upgrading first, the entries under no heading untitled, then the CHANGELOG\'s headings', () => {
    assert.deepEqual(describeGroups([]), ['Upgrading:do-this', 'null:plain-one,plain-two', 'Added:a-new-thing', 'Fixed:a-fix']);
  });

  test('«New» takes its entries from any group but Upgrading, and no entry is shown twice', () => {
    assert.deepEqual(describeGroups(['a-new-thing', 'plain-two', 'do-this']), [
      'Upgrading:do-this',
      'New:a-new-thing,plain-two',
      'Improved and fixed:plain-one',
      'Fixed:a-fix',
    ]);
  });

  test('a record changes no address', () => {
    const changelog = `## 3.3.0 — 2026-10-23\n\n**Plain one.**\n\n### Added\n\n**A new thing.**`;
    const getAddresses = (records: string): string[] => [...getVersionPage(changelog, '3.3.0', records).matchAll(/ id="([^"]+)"/g)].map((match) => match[1]).sort();
    assert.deepEqual(getAddresses('{"3.3.0":{"new":["a-new-thing"]}}'), getAddresses('{}'));
  });

  test('a group of more than ten folds to headlines, ten do not, and Upgrading never does', () => {
    assert.doesNotMatch(getVersionPage(`## 4.0.0 — 2026-11-16${createEntries(10)}`, '4.0.0'), /<details/);
    const folded = getVersionPage(`## 4.0.0 — 2026-11-16${createEntries(11)}`, '4.0.0');
    assert.equal(folded.split('<details class="fold"').length, 12);
    const upgrading = getVersionPage(`## 4.0.0 — 2026-11-16\n\n${createEntries(11, '### Upgrading')}`, '4.0.0');
    assert.doesNotMatch(upgrading, /<details/);
  });
});

describe('old entries', () => {
  const changelog = `## 2.0.0 — 2026-05-12

- Path traversal protection — names are checked.
  - nested \`one\`
  - nested two
- **Voice**: transcription is retried. <script>alert(1)</script> and a <name>.

\`\`\`
code as written
\`\`\``;

  test('with no bold sentence are shown as written: nested lists, code, raw HTML as text', () => {
    const page = getVersionPage(changelog, '2.0.0');
    assert.match(page, /<ul>\s*<li>nested <code>one<\/code><\/li>/);
    assert.match(page, /<pre><code>code as written/);
    assert.match(page, /<strong>Voice<\/strong>: transcription is retried/);
    assert.match(page, /&lt;script&gt;alert\(1\)&lt;\/script&gt; and a &lt;name&gt;/);
    assert.doesNotMatch(page, /<script>alert/);
  });
});

test('a pointer at an internal plan is left out of the page, the rest of the entry kept', () => {
  const changelog = '## 2.1.0 — 2026-05-13\n\n**Audit fixes release.** Closed in 20 commits. See `agent/tasks/actual/audit.md` for\nthe full plan; highlights below.\n\nSee `docs/commands.md` for the commands.';
  const page = getVersionPage(changelog, '2.1.0');
  assert.match(page, /Closed in 20 commits\.<\/p>/);
  assert.doesNotMatch(page, /agent\/tasks|highlights below/);
  assert.match(page, /See <code>docs\/commands\.md<\/code> for the commands\./);
});

test('a relative link goes to the file at the version\'s tag; before the tags to main, without an anchor that is gone', () => {
  const anchors = new Set(['access']);
  const resolveTagged = createEntryLinkResolver('3.3.0', () => anchors);
  assert.equal(resolveTagged('docs/commands.md#gone'), 'https://github.com/olosegres/charness/blob/v3.3.0/docs/commands.md#gone');
  const resolveOld = createEntryLinkResolver('2.1.0', () => anchors);
  assert.equal(resolveOld('docs/commands.md#access'), 'https://github.com/olosegres/charness/blob/main/docs/commands.md#access');
  assert.equal(resolveOld('docs/commands.md#gone'), 'https://github.com/olosegres/charness/blob/main/docs/commands.md');
  assert.equal(resolveOld('https://example.com/x'), 'https://example.com/x');
  assert.equal(resolveOld('javascript:alert(1)'), null);
});

describe('releases.json', () => {
  const changelogReleases = parseChangelog('## 4.0.0 — 2026-11-16\n\n**One.**', 'CHANGELOG.md');
  const create = (records: string): unknown => createReleases(changelogReleases, parseReleaseRecords(records, 'releases.json'), 'releases.json');

  test('a record of an unknown version, an unknown entry or an unknown field stops the build', () => {
    assert.throws(() => create('{"4.0.1":{"summary":"x"}}'), /4\.0\.1 is in no section/);
    assert.throws(() => create('{"4.0.0":{"new":["two"]}}'), /no entry «two»/);
    assert.throws(() => create('{"4.0.0":{"sumary":"x"}}'), /releases\.json/);
    assert.throws(() => create('{"4.0.0":{"released":"2026-11-16"}}'), /takes no «released» date/);
  });
});

test('a section heading in another form stops the build at its line', () => {
  assert.throws(() => parseChangelog('# Changelog\n\n## Version 4\n\n**x.**', 'CHANGELOG.md'), /CHANGELOG\.md:3:/);
});
