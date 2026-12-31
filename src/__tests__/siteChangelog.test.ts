/**
 * @description The Changelog of the site (`src/site/`): which versions get a page, the entries' addresses and groups, links of old
 * entries, all on made-up content (`siteBuild.test.ts` says why). Rows of the site plan's VERIFICATION table.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createEntryLinkResolver } from '../site/changelogPages';
import { findVersionsWithoutPage } from '../site/checkSite';
import { createChangelogRelease } from '../release/releasePlan';
import { planSite } from '../site/planSite';
import { createEntryGroups, createReleases, getReleaseEntries, parseChangelog, parseReleaseRecords } from '../site/releases';
import { createSources } from './siteKit';

/** `n` one-line entries under `heading`. */
function createEntries(count: number, heading = ''): string {
  return `${heading}\n\n${Array.from({ length: count }, (_, index) => `**Change number ${index}.** Text.`).join('\n\n')}`;
}

function getVersionPage(changelog: string, version: string, releaseRecords = '{}'): string {
  const page = planSite(createSources({ changelog, releaseRecords })).pages.get(`changelog/${version}/index.html`);
  assert.ok(page, `no page of ${version}`);
  return page;
}

describe('a CHANGELOG with every shape of section', () => {
  const changelog = `# Changelog

## Unreleased

**Not released yet.**

## 3.2.0 — 2026-10-16

**Plain one.** Text.

\`\`\`
# not a heading
\`\`\`

### Added

**A new thing.**
- A list entry.
  - nested

## 3.0.0 — 2026-10-07

**The first on npm.**

## Earlier changes, shipped in the 2.0.x packages

**An early change.**

## 2.1.0 — 2026-05-13

**Older.**
`;
  const plan = planSite(createSources({ changelog, releaseRecords: '{"3.1.0":{"released":"2026-10-15"}}' }));
  const getPage = (version: string): string => plan.pages.get(`changelog/${version}/index.html`) ?? '';

  test('shows every released entry once and nothing of Unreleased', () => {
    assert.deepEqual(plan.releases.map((release) => `${release.version}:${release.entries.length}`), ['3.2.0:3', '3.1.0:0', '3.0.0:1', '2.0.x:1', '2.1.0:1']);
    for (const release of plan.releases) {
      for (const entry of release.entries) assert.equal(getPage(release.version).split(`id="${entry.address}"`).length, 2, `${release.version} #${entry.address} stands once`);
    }
    assert.doesNotMatch([...plan.pages.values()].join(''), /Not released yet/);
    assert.match(getPage('3.2.0'), /<pre><code># not a heading/);
  });

  test('a version the CHANGELOG lacks, named by the records, is in the list, the site map and its neighbours\' links', () => {
    assert.match(plan.pages.get('changelog/index.html') ?? '', /href="3\.1\.0\/"/);
    assert.match(plan.pages.get('sitemap.xml') ?? '', /changelog\/3\.1\.0\/<\/loc><\/url>/);
    assert.match(getPage('3.2.0'), /href="\.\.\/3\.1\.0\/">← 3\.1\.0/);
    assert.match(getPage('3.0.0'), /href="\.\.\/3\.1\.0\/">3\.1\.0 →/);
    assert.match(getPage('3.1.0'), /The CHANGELOG has no section for this version\..*compare\/v3\.0\.0\.\.\.v3\.1\.0/s);
    assert.match(getPage('3.1.0'), /15 October 2026/);
  });

  test('has a page for 2.0.x, with no date and no npm link, and links npm and GitHub from 3.0.0 on', () => {
    assert.match(getPage('2.0.x'), /<h1>Earlier changes, shipped in the 2\.0\.x packages<\/h1>/);
    assert.doesNotMatch(getPage('2.0.x'), /npmjs\.com\/package\/charness\/v\//);
    assert.doesNotMatch(getPage('2.1.0'), /releases\/tag\//);
    assert.match(getPage('3.0.0'), /releases\/tag\/v3\.0\.0/);
  });

  test('2.0.x says when its packages came out, since it stands above the older 2.1.0', () => {
    assert.match(getPage('2.0.x'), /<p class="meta">These packages came out in September 2026, after 2\.1\.0\.<\/p>/);
    assert.doesNotMatch(getPage('2.1.0'), /came out in September/);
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

describe('old entries with no bold sentence, folded and in the list', () => {
  const longSentence = `**Persistent state** (\`src/state.ts\`) — ${'atomic writes and '.repeat(12)}\`corrupted file archival\` to a folder of its own.`;
  const entries = [
    '- `/new` routes through `applyBinding`, so\n  warnings reach the thread.',
    '- **`/verbosity` views**: Stream only, Answers only. In Answers only the agent is reminded.',
    '- Checked names (`/bind .` too):\n  - nested one',
    `- ${longSentence}`,
    '- See [the notes. All](https://example.com/notes) of them. More.',
  ];
  const changelog = `## 2.1.0 — 2026-05-13\n\n### Bugs\n${[...entries, ...Array.from({ length: 6 }, (_, index) => `- Small fix ${index}.`)].join('\n')}`;
  const plan = planSite(createSources({ changelog }));
  const page = plan.pages.get('changelog/2.1.0/index.html') ?? '';
  const list = (entriesOfVersion: string[]): string =>
    planSite(createSources({ changelog: `## 2.1.0 — 2026-05-13\n\n${entriesOfVersion.join('\n')}` })).pages.get('changelog/index.html') ?? '';

  test('one that is a single sentence has nothing to open, and keeps the look of its commands', () => {
    assert.match(page, /<p class="fold" id="new-routes-through-applybinding-so-warnings-reach-the"><code>\/new<\/code> routes through <code>applyBinding<\/code>, so\s+warnings reach the thread\.<\/p>/);
    assert.equal(page.split('<details').length - 1, 3, 'only the three with more to say open');
  });

  test('one with more to say opens the rest of it, never its first sentence again', () => {
    assert.match(page, /<summary><code>\/verbosity<\/code> views: Stream only, Answers only\.<\/summary><p>In Answers only the agent is reminded\.<\/p>/);
    assert.match(page, /<summary>Checked names \(<code class="unbroken">\/bind \.<\/code> too\):<\/summary><ul>\s*<li>nested one<\/li>/);
    assert.match(page, /<summary>See <a href="https:\/\/example\.com\/notes">the notes\. All<\/a> of them\.<\/summary><p>More\.<\/p>/);
  });

  test('a long first sentence stands whole on the page and is cut at a word in the list, never inside a command', () => {
    assert.match(page, /<p class="fold"[^>]*>Persistent state \(<code>src\/state\.ts<\/code>\) — .*<code[^>]*>corrupted file archival<\/code> to a folder of its own\.<\/p>/);
    assert.match(list([entries[3]]), /<p>Persistent state \(<code>src\/state\.ts<\/code>\) — (?:atomic writes and )*atomic writes and…<\/p>/);
    const commandAtTheCut = `- ${'word '.repeat(37)}\`a command of words\` and more.`;
    assert.match(list([commandAtTheCut]), /<p>(?:word )+word…<\/p>/);
    assert.match(list([entries[0], '- Another.']), /<li><code>\/new<\/code> routes through/);
  });
});

test('the row of an old entry never ends inside its bold words, and many of them without a full stop do not stall the build', () => {
  const manyBoldWords = Array.from({ length: 40 }, (_, index) => `**w${index}** t`).join(', ');
  const entries = ['**Foo. Bar** baz without an end', 'Text **one. two** then end. Rest.', 'Paths src/** and dist/* too.', '**A `src/**. x` command** in bold. More.', manyBoldWords];
  const [boldEnd, boldInside, stars, boldCommand, manyBold] = getReleaseEntries(entries.map((entry) => `- ${entry}`).join('\n'));
  assert.deepEqual([boldEnd.firstSentence, boldEnd.rest], ['Foo. Bar baz without an end', '']);
  assert.deepEqual([boldInside.firstSentence, boldInside.rest], ['Text one. two then end.', 'Rest.']);
  assert.deepEqual([stars.firstSentence, stars.rest], ['Paths src/** and dist/* too.', ''], 'stars that open no bold phrase stay as written');
  assert.deepEqual([boldCommand.firstSentence, boldCommand.rest], ['A `src/**. x` command in bold.', 'More.']);
  assert.deepEqual([manyBold.firstSentence, manyBold.rest], [manyBoldWords.replaceAll('**', ''), '']);
});

test('two stars that open no bold phrase are text of an old entry: they stay, and its row still ends at the first sentence', () => {
  const rows: [entry: string, row: string, opened: string][] = [
    ['Paths src/** and dist/* too. More text here. And more.', 'Paths src/** and dist/* too.', 'More text here. And more.'],
    ['Paths src/** are ignored. Also dist/** now. Rest.', 'Paths src/** are ignored.', 'Also dist/** now. Rest.'],
    ['Stars ** alone ** and **bold ** too. Rest.', 'Stars ** alone ** and **bold ** too.', 'Rest.'],
    ['Paths src/** and **bold. words** here. Rest.', 'Paths src/** and bold. words here.', 'Rest.'],
    ['**Voice** reads src/** too. Rest.', 'Voice reads src/** too.', 'Rest.'],
    ['An open ` mark and [no link] stay. Rest.', 'An open ` mark and [no link] stay.', 'Rest.'],
  ];
  const entries = getReleaseEntries(rows.map(([entry]) => `- ${entry}`).join('\n'));
  assert.deepEqual(entries.map(({ firstSentence, rest }) => [firstSentence, rest]), rows.map(([, row, opened]) => [row, opened]));
  assert.equal(entries[1].headline, 'Paths src/** are ignored.', 'the description of the page too');
});

test('a word or a sum the CHANGELOG breaks at the end of a line is whole on the page; a code block and a hanging hyphen stay as written', () => {
  const page = getVersionPage('## 2.1.0 — 2026-05-13\n\n- The two-\n  instance example; one-\n  and two-line notes.\n- Two instances: pet\n  + work, apart.\n\n**Block.**\n  ```\n  a-\n  b\n  ```', '2.1.0');
  assert.match(page, /The two-instance example; one-\s+and two-line notes\./);
  assert.match(page, /Two instances: pet \+ work, apart\./);
  assert.match(page, /<code> *a-\n *b/);
});

test('a pointer at an internal plan is left out of the page, the rest of the entry kept', () => {
  const changelog = '## 2.1.0 — 2026-05-13\n\n**Audit fixes release.** Closed in 20 commits. See `agent/tasks/actual/audit.md` for\nthe full plan; highlights below.\n\nSee `docs/commands.md` for the commands.';
  const page = getVersionPage(changelog, '2.1.0');
  assert.match(page, /Closed in 20 commits\.<\/p>/);
  assert.doesNotMatch(page, /agent\/tasks|highlights below/);
  assert.match(page, /See <code>docs\/commands\.md<\/code> for the commands\./);
});

test('an entry that is only such a pointer is not on the page, and the others keep their addresses', () => {
  const pointer = 'See `agent/tasks/actual/audit.md` for the full plan.';
  const entries = ['- First fix.', `- ${pointer}`, `- **${pointer}**`, `- ${pointer}\n  The rest stays.`, `- ${pointer}`, '- Last fix.'];
  const section = entries.join('\n');
  const shown = getReleaseEntries(section);
  assert.deepEqual(shown.map((entry) => entry.firstSentence), ['First fix.', 'The rest stays.', 'Last fix.']);
  assert.deepEqual(shown.map((entry) => entry.address), ['first-fix', 'see-agent-tasks-actual-audit-md-for-the-full-plan-3', 'last-fix']);
  const plan = planSite(createSources({ changelog: `## 2.1.0 — 2026-05-13\n\n${section}` }));
  assert.equal((plan.pages.get('changelog/2.1.0/index.html') ?? '').split('class="entry-plain"').length - 1, 3);
  assert.match(plan.pages.get('changelog/index.html') ?? '', /<ul><li>First fix\.<\/li><li>The rest stays\.<\/li><li>Last fix\.<\/li><\/ul>/);
});

describe('a pointer at an internal plan', () => {
  const plan = '`agent/tasks/x.md`';
  const pointers = [`**See ${plan} for the plan**.`, `**See ${plan} for the plan**`, `**See ${plan}** for the plan.`, `See ${plan}`, `See ${plan} for the **full** plan 2.1.`, `See ${plan} and \`agent/tasks/y.md\` for the plans.`, `(See ${plan} for the plan.)`, `(See ${plan} for the plan).`, `(See ${plan})`];
  const getBody = (entry: string): string => getReleaseEntries(entry)[0].body;

  test('is left out, bold or in brackets, with its full stop inside the marks, outside them or missing', () => {
    for (const pointer of pointers) assert.equal(getBody(`- Fixed the build. ${pointer}`), 'Fixed the build.');
    for (const pointer of pointers.filter((text) => /[.)]$/.test(text))) assert.equal(getBody(`- Fixed the build. ${pointer} The rest.`), 'Fixed the build. The rest.');
    assert.equal(getBody(`**Fixed the build.** (See ${plan} for the plan).`), '');
    for (const end of ['.', '']) assert.equal(getReleaseEntries(`- **Closed in May. See ${plan} for the plan${end}**`)[0].lead, 'Closed in May.');
    assert.equal(getReleaseEntries(`- See ${plan}. **Big change.** More.`)[0].headline, 'Big change.');
  });

  test('that ends a sentence of the entry leaves it its full stop', () => {
    assert.equal(getBody(`- Fixed the build (See ${plan} for the plan). The rest.`), 'Fixed the build. The rest.');
  });

  test('is no entry of its own, whatever marks are left of it', () => {
    assert.deepEqual(getReleaseEntries([...pointers, `**(See ${plan} for the plan.)**`].map((pointer) => `- ${pointer}`).join('\n')), []);
  });

  test('without a full stop ends with its paragraph, and stays when a list or a code block goes on with it', () => {
    assert.equal(getBody(`- Fixed the build. See ${plan} for the plan\n\n  A second paragraph.`), 'Fixed the build.\n\nA second paragraph.');
    for (const below of ['- one\n- two.', '* one\n* two.', '1. one\n2. two.', '1) one\n2) two.', '```\nyarn build.\n```']) {
      const text = `Fixed the build. See ${plan} for the steps of 2.1:\n${below}`;
      assert.equal(getBody(`- ${text.replaceAll('\n', '\n  ')}`), text);
    }
  });
});

test('the step numbers of 2.1.0 are left out of its page and list, and no address moves', () => {
  const section = `**Audit fixes release.**

- resume callback: the id is read from a map, not truncated (S4).
- Tests: placeholders (S19/#50), and the trigger parser (S19/#25), still skipped (R9/R10).
- **Two RCEs closed** in the adapter (S1).`;
  const plan = planSite(createSources({ changelog: `## 2.1.0 — 2026-05-13\n\n${section}\n` }));
  const page = plan.pages.get('changelog/2.1.0/index.html') ?? '';
  assert.doesNotMatch(page, /\(S\d/);
  assert.match(page, /not truncated\./);
  assert.match(page, /placeholders, and the trigger parser, still skipped \(R9\/R10\)\./);
  assert.doesNotMatch(plan.pages.get('changelog/index.html') ?? '', /\(S\d/);
  assert.deepEqual(plan.releases[0].entries.map((entry) => entry.address), getReleaseEntries(section).map((entry) => entry.address));
  assert.match(getVersionPage(`## 4.0.0 — 2026-11-16\n\n**Buckets (S3) are read.**`, '4.0.0'), /Buckets \(S3\) are read/);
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
