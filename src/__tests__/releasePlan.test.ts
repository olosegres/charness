/**
 * @description Coverage for `src/release/releasePlan.ts` — the pure decisions of the daily npm release:
 * the version rule, the skip rules, the breaking-change guard, what ships, the CHANGELOG rewrite and the
 * pack check. Each case is a row of the release plan's VERIFICATION table.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ReleaseError,
  checkHasShippedChange,
  checkIsShippedManifestChange,
  checkIsShippedPath,
  createChangelogRelease,
  createReleasePlan,
  getChangelogFallback,
  getChangelogFormatViolations,
  getInvalidBinPaths,
  getNextVersion,
  getPackViolations,
  getPublishDryRunProblems,
  getLicenseTagProblems,
  getLicenseTextTag,
  getReleaseBump,
  getReleaseDate,
  getReleaseNotes,
  getUnfinishedReleaseVersions,
  getUnpublishedPathViolations,
  getUnreleasedSection,
  mergeReleaseChangelog,
  requiredPackFiles,
  type ChangelogFallback,
  type PackListing,
  type ReleaseChangeSet,
  type ReleaseCommit,
  type ReleaseRequest,
} from '../release/releasePlan';

const lastTag = 'v3.2.0';
const autoRequest: ReleaseRequest = { bump: 'auto', force: false };
const noFallback: ChangelogFallback = { added: [], fixed: [] };
const shippedPaths = ['src/bot.ts'];
let commitCounter = 0;

function createCommit(subject: string, paths: string[] = shippedPaths, overrides: Partial<ReleaseCommit> = {}): ReleaseCommit {
  commitCounter += 1;
  return {
    hash: commitCounter.toString(16).padStart(40, '0'),
    subject,
    body: '',
    paths,
    changesShippedManifest: false,
    ...overrides,
  };
}

function createNetDiff(paths: string[], changesShippedManifest = false): ReleaseChangeSet {
  return { paths, changesShippedManifest };
}

function plan(commits: ReleaseCommit[], overrides: Partial<Parameters<typeof createReleasePlan>[0]> = {}) {
  return createReleasePlan({
    lastTag,
    commitsSinceTag: commits,
    netDiff: createNetDiff(commits.flatMap((commit) => commit.paths)),
    isHeadTagged: false,
    input: autoRequest,
    ...overrides,
  });
}

describe('what ships', () => {
  test('source, the STT sidecar, the agent skills and nothing else under the shipped roots', () => {
    assert.equal(checkIsShippedPath('src/bot.ts'), true);
    assert.equal(checkIsShippedPath('src/adapters/claudeCliAdapter.ts'), true);
    assert.equal(checkIsShippedPath('stt/gigaam_sidecar.py'), true);
    assert.equal(checkIsShippedPath('agent-plugin/skills/charness-orchestration/SKILL.md'), true, 'a skill-only change is a release change');
    assert.equal(checkIsShippedPath('agent-plugin/.claude-plugin/plugin.json'), true);
    assert.equal(checkIsShippedPath('LICENSE'), true, 'a change of the license is a release change');
    assert.equal(checkIsShippedPath('licensing.json'), true, 'the licence figures agents read ship with the license');
    assert.equal(checkIsShippedPath('docs/commercial/index.html'), false, 'the commercial pages are the site, not the package');
    assert.equal(checkIsShippedPath('src/site/planSite.ts'), false, 'the site generator is not the package');
    assert.equal(checkIsShippedPath('src/walkthrough/cli.ts'), false, 'the walkthrough tool is not the package');
    assert.equal(checkIsShippedPath('docs/license/1.0.0/index.html'), false);
    assert.equal(checkIsShippedPath('src/__tests__/bot.test.ts'), false);
    assert.equal(checkIsShippedPath('src/release/releasePlan.ts'), false);
    assert.equal(checkIsShippedPath('src/platform/README.md'), false);
    assert.equal(checkIsShippedPath('README.md'), false);
    assert.equal(checkIsShippedPath('SETUP.md'), false);
    assert.equal(checkIsShippedPath('CHANGELOG.md'), false);
    assert.equal(checkIsShippedPath('package.json'), false);
    assert.equal(checkIsShippedPath('scripts/self-update.sh'), false);
    assert.equal(checkIsShippedPath('.github/workflows/publish.yml'), false);
  });

  test('package.json ships only when dependencies, bin, engines, files, main or license differ', () => {
    const base = { dependencies: { zod: '^4.0.0' }, bin: { charness: './dist/cli.js' }, engines: { node: '>=22' }, files: ['dist/'], main: 'dist/cli.js', license: 'MIT' };
    assert.equal(checkIsShippedManifestChange(base, { ...base }), false);
    assert.equal(checkIsShippedManifestChange(base, { ...base, dependencies: { zod: '^4.1.0' } }), true);
    assert.equal(checkIsShippedManifestChange(base, { ...base, bin: { charness: './dist/other.js' } }), true);
    assert.equal(checkIsShippedManifestChange(base, { ...base, engines: { node: '>=24' } }), true);
    assert.equal(checkIsShippedManifestChange(base, { ...base, files: ['dist/', 'CHANGELOG.md'] }), true);
    assert.equal(checkIsShippedManifestChange(base, { ...base, main: 'dist/index.js' }), true);
    assert.equal(checkIsShippedManifestChange(base, { ...base, license: 'SEE LICENSE IN LICENSE' }), true, 'the terms of a copy are part of what an install gets');
    assert.equal(checkIsShippedManifestChange(base, { ...base, license: undefined }), true);
    assert.equal(checkIsShippedManifestChange(base, null), true);
  });

  test('a change set ships through a shipped path or a shipped manifest change', () => {
    assert.equal(checkHasShippedChange(createNetDiff(['README.md', 'src/__tests__/a.test.ts'])), false);
    assert.equal(checkHasShippedChange(createNetDiff(['README.md', 'src/bot.ts'])), true);
    assert.equal(checkHasShippedChange(createNetDiff(['package.json'], true)), true);
    assert.equal(checkHasShippedChange(createNetDiff(['package.json'], false)), false);
    assert.equal(checkHasShippedChange(createNetDiff(['README.md', 'LICENSE'])), true);
    assert.equal(checkHasShippedChange(createNetDiff(['licensing.json'])), true);
  });
});

describe('the version rule', () => {
  test('a feat that changes shipped code is a minor', () => {
    assert.deepEqual(getReleaseBump([createCommit('fix: a'), createCommit('feat(limits): b')]), { kind: 'bump', level: 'minor' });
  });

  test('fix, perf, refactor, revert and chore are a patch', () => {
    const commits = ['fix: a', 'perf: b', 'refactor(x): c', 'revert: d', 'chore: e', 'not conventional at all'].map((subject) => createCommit(subject));
    assert.deepEqual(getReleaseBump(commits), { kind: 'bump', level: 'patch' });
  });

  test('a feat that touches no shipped path does not make a minor', () => {
    assert.deepEqual(getReleaseBump([createCommit('feat(release): the workflow', ['.github/workflows/publish.yml', 'src/release/cli.ts'])]), {
      kind: 'bump',
      level: 'patch',
    });
  });

  test('a feat that changes the shipped manifest makes a minor', () => {
    const commit = createCommit('feat: a dependency', ['package.json'], { changesShippedManifest: true });
    assert.deepEqual(getReleaseBump([commit]), { kind: 'bump', level: 'minor' });
  });

  test('chore(release) commits never count — not as a feat, not as breaking', () => {
    const commits = [createCommit('chore(release): 3.3.0', ['package.json', 'CHANGELOG.md']), createCommit('chore(release)!: odd', [], { body: 'BREAKING CHANGE: x' })];
    assert.deepEqual(getReleaseBump(commits), { kind: 'bump', level: 'patch' });
  });

  test('a `!` after the type or scope marks a breaking commit, whatever its type', () => {
    const feature = createCommit('feat!: drop the old command');
    const scoped = createCommit('fix(limits)!: new reset rule');
    const docs = createCommit('docs!: reword', ['README.md']);
    assert.deepEqual(getReleaseBump([createCommit('fix: ok'), feature, scoped, docs]), { kind: 'breaking', commits: [feature, scoped, docs] });
  });

  test('a BREAKING CHANGE footer in any commit marks it breaking; the text mid-line does not', () => {
    const footer = createCommit('refactor: move it', shippedPaths, { body: 'Moved.\n\nBREAKING CHANGE: the config key is gone' });
    const hyphen = createCommit('fix: x', shippedPaths, { body: 'BREAKING-CHANGE: also a footer' });
    const midLine = createCommit('fix: y', shippedPaths, { body: 'this is not a BREAKING CHANGE: footer' });
    assert.deepEqual(getReleaseBump([footer, hyphen, midLine]), { kind: 'breaking', commits: [footer, hyphen] });
  });

  test('versions step by level and refuse a non-plain version', () => {
    assert.equal(getNextVersion('3.2.0', 'patch'), '3.2.1');
    assert.equal(getNextVersion('3.2.9', 'minor'), '3.3.0');
    assert.equal(getNextVersion('3.2.9', 'major'), '4.0.0');
    assert.equal(getNextVersion('3.2', 'patch'), null);
    assert.equal(getNextVersion('3.2.0-beta.1', 'patch'), null);
  });
});

describe('the plan of a run', () => {
  test('a feat touching src since v3.2.0 → minor 3.3.0', () => {
    assert.deepEqual(plan([createCommit('fix: a'), createCommit('feat: b')]), { kind: 'release', version: '3.3.0', bump: 'minor' });
  });

  test('only fixes and refactors touching src → patch 3.2.1', () => {
    assert.deepEqual(plan([createCommit('fix: a'), createCommit('refactor: b')]), { kind: 'release', version: '3.2.1', bump: 'patch' });
  });

  test('docs-only and tests-only commits → skip', () => {
    const commits = [createCommit('docs: a', ['README.md']), createCommit('test: b', ['src/__tests__/x.test.ts']), createCommit('docs: c', ['SETUP.md', 'CHANGELOG.md'])];
    const result = plan(commits);
    assert.equal(result.kind, 'skip');
    assert.match(result.kind === 'skip' ? result.reason : '', /Nothing shipped changed since v3\.2\.0/);
  });

  test('a commit that changes only the license text or the license field is released — it is not "nothing shipped"', () => {
    const textOnly = createCommit('docs(license): reword a clause', ['LICENSE']);
    assert.deepEqual(plan([textOnly]), { kind: 'release', version: '3.2.1', bump: 'patch' });
    const figuresOnly = createCommit('docs(license): change a price', ['licensing.json']);
    assert.deepEqual(plan([figuresOnly]), { kind: 'release', version: '3.2.1', bump: 'patch' });
    const fieldOnly = createCommit('chore: the license field', ['package.json'], { changesShippedManifest: true });
    assert.deepEqual(plan([fieldOnly], { netDiff: createNetDiff(['package.json'], true) }), { kind: 'release', version: '3.2.1', bump: 'patch' });
  });

  test('a new licence version shipped as a feature, with no breaking marker, is an automatic minor release', () => {
    const licenceCommit = createCommit('feat(license): the licence is one file, with rules for derived code and AI training', ['LICENSE', 'licensing.json', 'package.json', 'CHANGELOG.md'], {
      body: 'Nothing changes for people who use Charness to write their code, so installs may move to it by themselves.',
      changesShippedManifest: true,
    });
    const fixes = [createCommit('fix(license): a clause', ['LICENSE']), createCommit('docs(license): a page', ['docs/commercial/index.html'])];
    const automatic = plan([licenceCommit, ...fixes], { netDiff: createNetDiff(['LICENSE', 'licensing.json', 'package.json', 'CHANGELOG.md', 'docs/commercial/index.html'], true) });
    assert.deepEqual(automatic, { kind: 'release', version: '3.3.0', bump: 'minor' });
  });

  test('the license switch itself — a commit with a BREAKING CHANGE footer over the license files — is never an automatic release', () => {
    const switchCommit = createCommit('feat(license)!: free for small organizations', ['LICENSE', 'licensing.json', 'package.json'], {
      body: 'The reason.\n\nBREAKING CHANGE: Charness 4.0 and later are released under the Charness License 1.0.0.',
      changesShippedManifest: true,
    });
    const automatic = plan([switchCommit], { netDiff: createNetDiff(['LICENSE', 'licensing.json', 'package.json'], true) });
    assert.equal(automatic.kind, 'fail');
    assert.ok((automatic.kind === 'fail' ? automatic.message : '').includes('bump=major'));
    const dispatched = plan([switchCommit], { netDiff: createNetDiff(['LICENSE', 'licensing.json', 'package.json'], true), input: { bump: 'major', force: false } });
    assert.deepEqual(dispatched, { kind: 'release', version: '4.0.0', bump: 'major' });
  });

  test('a change and its revert leave an empty net diff → skip', () => {
    const commits = [createCommit('feat: a'), createCommit('revert: a')];
    assert.equal(plan(commits, { netDiff: createNetDiff([]) }).kind, 'skip');
  });

  test('package.json changed only in scripts or devDependencies → skip; a dependencies change → patch', () => {
    const scriptsOnly = createCommit('chore: scripts', ['package.json']);
    assert.equal(plan([scriptsOnly], { netDiff: createNetDiff(['package.json'], false) }).kind, 'skip');
    const withDependency = createCommit('chore: bump a dependency', ['package.json'], { changesShippedManifest: true });
    assert.deepEqual(plan([withDependency], { netDiff: createNetDiff(['package.json'], true) }), { kind: 'release', version: '3.2.1', bump: 'patch' });
  });

  test('a feat!: commit, bump auto → fail naming the commit; nothing to tag', () => {
    const breaking = createCommit('feat!: drop it');
    const result = plan([createCommit('fix: a'), breaking]);
    assert.equal(result.kind, 'fail');
    const message = result.kind === 'fail' ? result.message : '';
    assert.ok(message.includes(breaking.hash.slice(0, 7)));
    assert.ok(message.includes('feat!: drop it'));
    assert.ok(message.includes('bump=major'));
  });

  test('force does not override the breaking-change guard of an automatic bump', () => {
    const result = plan([createCommit('fix!: x')], { input: { bump: 'auto', force: true } });
    assert.equal(result.kind, 'fail');
  });

  test('bump=major releases 4.0.0, breaking commits or not', () => {
    assert.deepEqual(plan([createCommit('fix: a')], { input: { bump: 'major', force: false } }), { kind: 'release', version: '4.0.0', bump: 'major' });
    assert.deepEqual(plan([createCommit('feat!: a')], { input: { bump: 'major', force: false } }), { kind: 'release', version: '4.0.0', bump: 'major' });
  });

  test('an explicit patch or minor releases as asked, even over a breaking marker', () => {
    const commits = [createCommit('feat!: a')];
    assert.deepEqual(plan(commits, { input: { bump: 'patch', force: false } }), { kind: 'release', version: '3.2.1', bump: 'patch' });
    assert.deepEqual(plan(commits, { input: { bump: 'minor', force: false } }), { kind: 'release', version: '3.3.0', bump: 'minor' });
  });

  test('an explicit bump still obeys the skip rules without force', () => {
    const result = plan([createCommit('docs: a', ['README.md'])], { input: { bump: 'minor', force: false } });
    assert.equal(result.kind, 'skip');
  });

  test('HEAD already carrying a release tag → skip', () => {
    const result = plan([], { isHeadTagged: true });
    assert.deepEqual(result, { kind: 'skip', reason: 'HEAD already carries a release tag (v3.2.0).' });
  });

  test('no commits since the last tag, or only release commits → skip', () => {
    assert.deepEqual(plan([]), { kind: 'skip', reason: 'No commits since v3.2.0.' });
    const releaseOnly = [createCommit('chore(release): 3.2.0', ['package.json'])];
    assert.equal(plan(releaseOnly).kind, 'skip');
  });

  test('force on a docs-only day → a patch release', () => {
    const commits = [createCommit('docs: a', ['README.md'])];
    assert.deepEqual(plan(commits, { input: { bump: 'auto', force: true } }), { kind: 'release', version: '3.2.1', bump: 'patch' });
  });

  test('force releases even with HEAD tagged', () => {
    assert.deepEqual(plan([], { isHeadTagged: true, input: { bump: 'auto', force: true } }), { kind: 'release', version: '3.2.1', bump: 'patch' });
  });

  test('no release tag in the history, or one that is not X.Y.Z → fail', () => {
    assert.equal(plan([createCommit('fix: a')], { lastTag: null }).kind, 'fail');
    assert.equal(plan([createCommit('fix: a')], { lastTag: 'v3.2' }).kind, 'fail');
  });
});

describe('a published version the repository never got (a release that did not finish)', () => {
  const tagVersions = ['3.4.0', '3.5.0'];

  test('3.5.1 is on npm with no tag, the next run would release 3.6.0: 3.5.1 is named', () => {
    assert.deepEqual(getUnfinishedReleaseVersions({ registryVersions: ['3.4.0', '3.5.0', '3.5.1'], tagVersions, version: '3.6.0' }), ['3.5.1']);
    assert.deepEqual(getUnfinishedReleaseVersions({ registryVersions: ['3.5.0', '3.6.0'], tagVersions, version: '3.5.1' }), ['3.6.0'], 'newer than the planned version too');
  });

  test('the run\'s own version on npm is a re-run (the package job compares the tarballs), not an unfinished release', () => {
    assert.deepEqual(getUnfinishedReleaseVersions({ registryVersions: ['3.5.0', '3.5.1'], tagVersions, version: '3.5.1' }), []);
  });

  test('a tag of the planned version already in the repository does not hide an unfinished version below it', () => {
    assert.deepEqual(getUnfinishedReleaseVersions({ registryVersions: ['3.5.0', '3.5.1'], tagVersions: [...tagVersions, '3.6.0'], version: '3.6.0' }), ['3.5.1']);
  });

  test('every version npm holds is tagged, or older than the newest tag (published before the tags): nothing', () => {
    assert.deepEqual(getUnfinishedReleaseVersions({ registryVersions: ['2.0.3', '3.0.0', '3.4.0', '3.5.0'], tagVersions, version: '3.5.1' }), []);
    assert.deepEqual(getUnfinishedReleaseVersions({ registryVersions: [], tagVersions, version: '3.5.1' }), []);
    assert.deepEqual(getUnfinishedReleaseVersions({ registryVersions: ['3.9.0'], tagVersions: [], version: '3.5.1' }), [], 'no release tag at all: the plan fails on that by itself');
  });

  test('versions compare as numbers, prereleases and non-release tags are left out, the list is ascending', () => {
    assert.deepEqual(
      getUnfinishedReleaseVersions({ registryVersions: ['3.10.0', '3.10.0-beta.1', '3.9.1', '3.9.0', '3.8.5'], tagVersions: ['3.9.0', 'next', '3.8.5', '3.10.0-beta.1'], version: '3.11.0' }),
      ['3.9.1', '3.10.0'],
    );
  });

  test('a tag npm never got (pushed by hand, never released) does not hide the unfinished version below it from the runs after it', () => {
    assert.deepEqual(getUnfinishedReleaseVersions({ registryVersions: ['3.4.0', '3.5.0', '3.5.1'], tagVersions: [...tagVersions, '3.6.0'], version: '3.6.1' }), ['3.5.1']);
  });

  test('no version both tagged and on npm (tags of an older package name): no baseline, nothing named', () => {
    assert.deepEqual(getUnfinishedReleaseVersions({ registryVersions: ['3.0.0', '3.1.0'], tagVersions: ['2.0.2', '2.0.3'], version: '3.1.1' }), []);
  });
});

describe('the release date', () => {
  test('is the UTC calendar day, whatever the zone of the machine that runs it', () => {
    const originalTz = process.env.TZ;
    process.env.TZ = 'Pacific/Kiritimati'; // +14:00: the local date is already the next day
    try {
      assert.equal(getReleaseDate(new Date('2026-10-22T23:59:59Z')), '2026-10-22');
      assert.equal(getReleaseDate(new Date('2026-10-23T00:00:00Z')), '2026-10-23');
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });
});

describe('the CHANGELOG rewrite', () => {
  const changelog = [
    '# Changelog',
    '',
    '## Unreleased',
    '',
    '**A hand-written headline.** Its details.',
    '',
    '### Fixed',
    '- **A fix.** Details.',
    '',
    '## 3.2.0 — 2026-10-16',
    '',
    '**Older.** Not checked, even if it breaks the rule:',
    '- not bold',
    '',
  ].join('\n');

  test('the Unreleased entries become the dated version section with a fresh empty Unreleased above', () => {
    const { changelog: rewritten, notes } = createChangelogRelease(changelog, '3.3.0', '2026-10-23', noFallback);
    assert.equal(
      rewritten,
      [
        '# Changelog',
        '',
        '## Unreleased',
        '',
        '## 3.3.0 — 2026-10-23',
        '',
        '**A hand-written headline.** Its details.',
        '',
        '### Fixed',
        '- **A fix.** Details.',
        '',
        '## 3.2.0 — 2026-10-16',
        '',
        '**Older.** Not checked, even if it breaks the rule:',
        '- not bold',
        '',
      ].join('\n'),
    );
    assert.equal(notes, '**A hand-written headline.** Its details.\n\n### Fixed\n- **A fix.** Details.');
  });

  test('the notes of the rewritten file are the section the release was built from', () => {
    const { changelog: rewritten, notes } = createChangelogRelease(changelog, '3.3.0', '2026-10-23', noFallback);
    assert.equal(getReleaseNotes(rewritten, '3.3.0'), notes);
  });

  test('an empty Unreleased is filled with bold feat / fix subjects', () => {
    const fallback = getChangelogFallback([
      createCommit('feat(limits): a switch board for accounts'),
      createCommit('fix: a restart lost the wait.'),
      createCommit('docs: ignored'),
      createCommit('chore(release): 3.2.1'),
      createCommit('fix(x): with **stars** inside'),
    ]);
    const { changelog: rewritten, notes } = createChangelogRelease('# Changelog\n\n## Unreleased\n\n## 3.2.0 — 2026-10-16\n\nOlder.\n', '3.3.0', '2026-10-23', fallback);
    assert.equal(
      notes,
      [
        '### Added',
        '- **A switch board for accounts.**',
        '',
        '### Fixed',
        '- **A restart lost the wait.**',
        '- **With stars inside.**',
      ].join('\n'),
    );
    assert.match(rewritten, /## Unreleased\n\n## 3\.3\.0 — 2026-10-23\n\n### Added/);
    assert.equal(getChangelogFormatViolations(notes).length, 0);
  });

  test('an empty Unreleased with nothing to list gets a single bold maintenance line', () => {
    const { notes } = createChangelogRelease('## Unreleased\n\n## 3.2.0 — x\n', '3.2.1', '2026-10-23', noFallback);
    assert.equal(notes, '**No user-visible changes in this release.**');
  });

  test('Unreleased as the last section keeps one trailing newline', () => {
    const { changelog: rewritten } = createChangelogRelease('# Changelog\n\n## Unreleased\n\n**Only.** Entry.\n\n\n', '3.3.0', '2026-10-23', noFallback);
    assert.equal(rewritten, '# Changelog\n\n## Unreleased\n\n## 3.3.0 — 2026-10-23\n\n**Only.** Entry.\n');
  });

  test('a missing Unreleased heading fails the run', () => {
    assert.throws(() => createChangelogRelease('# Changelog\n\n## 3.2.0 — x\n', '3.3.0', '2026-10-23', noFallback), (error: Error) => {
      assert.ok(error instanceof ReleaseError);
      assert.match(error.message, /no "## Unreleased" heading/);
      return true;
    });
  });

  test('a version that already has a section fails the run', () => {
    assert.throws(() => createChangelogRelease(changelog, '3.2.0', '2026-10-23', noFallback), /already has a section for 3\.2\.0/);
  });

  test('an entry without a bold first sentence fails the run, quoting the line', () => {
    const broken = '## Unreleased\n\n**Fine.** Entry.\n\n### Fixed\n- Not bold at all, and long enough to quote\n  with a second line.\n';
    assert.throws(() => createChangelogRelease(broken, '3.3.0', '2026-10-23', noFallback), (error: Error) => {
      assert.ok(error instanceof ReleaseError);
      assert.ok(error.message.includes('- Not bold at all, and long enough to quote'));
      assert.ok(!error.message.includes('Fine.'));
      return true;
    });
  });

  test('a path into agent/ fails the run, quoting its line and the path', () => {
    const broken = '## Unreleased\n\n**Fine.** Entry.\n\n### Fixed\n- **Fixed the build.** It hung on a wrapped\n  line. See `agent/tasks/x.md` for the plan.\n- Not bold at all.\n';
    assert.throws(() => createChangelogRelease(broken, '3.3.0', '2026-10-23', noFallback), (error: Error) => {
      assert.ok(error instanceof ReleaseError);
      assert.match(error.message, /may point into agent\/: .*not published.*\n  line\. See `agent\/tasks\/x\.md` for the plan\. → agent\/tasks\/x\.md$/);
      assert.match(error.message, /bold first sentence.*\n  - Not bold at all\.\n/, 'both rules are told at once');
      assert.ok(!error.message.includes('Fine.') && !error.message.includes('is empty'));
      return true;
    });
  });

  test('a commit title that points into agent/ fails a run with an empty Unreleased, saying where to write instead', () => {
    const fallback = getChangelogFallback([createCommit('fix: the build hung, see agent/tasks/x.md')]);
    assert.throws(
      () => createChangelogRelease('## Unreleased\n\n## 3.2.0 — x\n', '3.2.1', '2026-10-23', fallback),
      /see agent\/tasks\/x\.md\.\*\* → agent\/tasks\/x\.md\n"## Unreleased" is empty, so these are the commits' titles: write the entries there by hand\.$/,
    );
  });

  test('a path into agent/ is found in a command, a link and plain text; the word elsewhere is none', () => {
    const getPaths = (words: string): string[] => getUnpublishedPathViolations(`- **Big.** ${words}`).map((line) => line.split(' → ')[1]);
    for (const [words, path] of [
      ['See `agent/tasks/x.md` for the plan.', 'agent/tasks/x.md'],
      ['See `agent/tasks/` for the plans.', 'agent/tasks/'],
      ['See the [plan](./agent/tasks/x.md).', './agent/tasks/x.md'],
      ['Run `cat agent/tasks/x.md` first.', 'agent/tasks/x.md'],
      ['The plan (agent/tasks/x.md) says why.', 'agent/tasks/x.md'],
    ]) assert.deepEqual(getPaths(words), [path], words);
    for (const words of ['Pick the agent/model of a topic.', 'It moved to `src/agent/start.ts`.', 'See `agent-plugin/README.md`.', 'Any `my-agent/x.md` works.', 'Read https://example.com/agent/x.html.']) {
      assert.deepEqual(getPaths(words), [], words);
    }
    assert.deepEqual(getUnpublishedPathViolations('**`agent/x.md` is gone.**\n\n- **Fine.** Text.\n  - nested `agent/y.md`'), ['**`agent/x.md` is gone.** → agent/x.md', '- nested `agent/y.md` → agent/y.md']);
  });

  test('a path into agent/ stops the run wherever it stands under Unreleased, not only in the first paragraph of an entry', () => {
    const pointer = 'See `agent/tasks/x.md` for the plan.';
    for (const [place, text, quoted] of [
      ['a later paragraph', `- **Big.** Text.\n\n  ${pointer}`, pointer],
      ['a list below an empty line', '- **Big.** Text.\n\n  - The plan: `agent/tasks/x.md`.', '- The plan: `agent/tasks/x.md`.'],
      ['a code block', '**Big.** Text.\n\n```bash\ncat agent/tasks/x.md\n```', 'cat agent/tasks/x.md'],
      ['an indented code block', '- **Big.** Text.\n\n  ```\n  cat agent/tasks/x.md\n  ```', 'cat agent/tasks/x.md'],
      ['a heading', '### Fixed by agent/tasks/x.md\n- **Big.** Text.', '### Fixed by agent/tasks/x.md'],
      ['a command broken across lines', '**Big.** See `agent/tasks/\nx.md`.', '**Big.** See `agent/tasks/'],
      ['a link broken across lines', '**Big.** See the [plan](\nagent/tasks/x.md).', 'agent/tasks/x.md).'],
    ]) {
      assert.throws(() => createChangelogRelease(`## Unreleased\n\n${text}\n`, '3.3.0', '2026-10-23', noFallback), (error: Error) => {
        assert.ok(error instanceof ReleaseError, `${place}: ${error.message}`);
        assert.ok(error.message.includes(`\n  ${quoted} → agent/tasks/`), `${place}: ${error.message}`);
        assert.doesNotMatch(error.message, /bold first sentence/, place);
        return true;
      }, `${place} goes out`);
    }
  });

  test('violations: paragraphs and top-level bullets in any ### subsection; wrapped lines and sub-bullets are not entries', () => {
    const section = [
      '**Ok paragraph.** Wrapped',
      'onto a second line.',
      '',
      'Plain paragraph.',
      '',
      '### Added',
      '- **Ok bullet.** Text',
      '  - sub-bullet is part of the entry',
      '- plain bullet',
      '',
      '### Upgrading',
      '- **Ok.** x',
      '* starred plain',
    ].join('\n');
    assert.deepEqual(getChangelogFormatViolations(section), ['Plain paragraph.', '- plain bullet', '* starred plain']);
  });

  test('the Unreleased body is returned with its blank edges trimmed; null without the heading', () => {
    assert.equal(getUnreleasedSection(changelog), '**A hand-written headline.** Its details.\n\n### Fixed\n- **A fix.** Details.');
    assert.equal(getUnreleasedSection('# Changelog\n\n## Unreleased\n\n## 3.2.0 — x\n'), '');
    assert.equal(getUnreleasedSection('# Changelog\n\n## 3.2.0 — x\n'), null);
  });

  test('release notes: the body of the version section, null when missing or empty', () => {
    const text = '# Changelog\n\n## Unreleased\n\n## 3.3.0 — 2026-10-23\n\n**One.** Two.\n\n## 3.2.0 — x\n\n## 3.1.0 — y\n\n**Old.**\n';
    assert.equal(getReleaseNotes(text, '3.3.0'), '**One.** Two.');
    assert.equal(getReleaseNotes(text, '3.2.0'), null);
    assert.equal(getReleaseNotes(text, '9.9.9'), null);
    assert.equal(getReleaseNotes(text, '3.3'), null);
  });
});

describe('the CHANGELOG of a release merged with a main that moved during the run', () => {
  const released = ['**A released change.** Its details.', '', '### Fixed', '- **A released fix.** Details.'];
  const older = ['## 3.2.0 — 2026-10-16', '', '**Older.** Entry.', ''];
  const createChangelog = (unreleased: string[], tail: string[] = older): string =>
    ['# Changelog', '', '## Unreleased', '', ...(unreleased.length > 0 ? [...unreleased, ''] : []), ...tail].join('\n');
  const base = createChangelog(released);
  const release = createChangelogRelease(base, '3.3.0', '2026-10-23', noFallback).changelog;
  const newEntry = ['**An entry added during the run.** Details.'];
  const expected = createChangelog(newEntry, ['## 3.3.0 — 2026-10-23', '', ...released, '', ...older]);

  test('an entry added at the top (git conflicts there) stays under Unreleased, above the released section', () => {
    assert.equal(mergeReleaseChangelog({ base, release, branch: createChangelog([...newEntry, '', ...released]), version: '3.3.0' }), expected);
  });

  test('an entry added at the end (git files it under the version) stays under Unreleased too', () => {
    const merged = mergeReleaseChangelog({ base, release, branch: createChangelog([...released, '', ...newEntry]), version: '3.3.0' });
    assert.equal(merged, expected);
    assert.equal(getReleaseNotes(merged ?? '', '3.3.0'), released.join('\n'), 'the version section is exactly what was released');
  });

  test('a change to an older section on main is kept', () => {
    const editedOlder = ['## 3.2.0 — 2026-10-16', '', '**Older.** Entry, reworded.', ''];
    const merged = mergeReleaseChangelog({ base, release, branch: createChangelog([...newEntry, '', ...released], editedOlder), version: '3.3.0' });
    assert.equal(merged, createChangelog(newEntry, ['## 3.3.0 — 2026-10-23', '', ...released, '', ...editedOlder]));
  });

  test('a second merge of the same release (main moved again) keeps both rounds of new entries under Unreleased', () => {
    const firstBranch = createChangelog([...newEntry, '', ...released]);
    const firstMerge = mergeReleaseChangelog({ base, release, branch: firstBranch, version: '3.3.0' }) ?? '';
    const laterEntry = ['**A later entry.** Details.'];
    const merged = mergeReleaseChangelog({ base: firstBranch, release: firstMerge, branch: createChangelog([...laterEntry, '', ...newEntry, '', ...released]), version: '3.3.0' });
    assert.equal(merged, createChangelog([...laterEntry, '', ...newEntry], ['## 3.3.0 — 2026-10-23', '', ...released, '', ...older]));
  });

  test('a release whose Unreleased was empty (its section listed the commits) leaves every branch entry under Unreleased', () => {
    const emptyBase = createChangelog([]);
    const fallbackRelease = createChangelogRelease(emptyBase, '3.2.1', '2026-10-23', noFallback).changelog;
    const merged = mergeReleaseChangelog({ base: emptyBase, release: fallbackRelease, branch: createChangelog(newEntry), version: '3.2.1' });
    assert.equal(getUnreleasedSection(merged ?? ''), newEntry.join('\n'));
    assert.equal(getReleaseNotes(merged ?? '', '3.2.1'), getReleaseNotes(fallbackRelease, '3.2.1'));
  });

  test('a released entry edited or removed on main is not resolved here: a real conflict', () => {
    const edited = createChangelog([...newEntry, '', '**A released change.** Its details, reworded.', '', '### Fixed', '- **A released fix.** Details.']);
    assert.equal(mergeReleaseChangelog({ base, release, branch: edited, version: '3.3.0' }), null);
    assert.equal(mergeReleaseChangelog({ base, release, branch: createChangelog(newEntry), version: '3.3.0' }), null);
    const splitByNewEntry = createChangelog(['**A released change.** Its details.', '', ...newEntry, '', '### Fixed', '- **A released fix.** Details.']);
    assert.equal(mergeReleaseChangelog({ base, release, branch: splitByNewEntry, version: '3.3.0' }), null);
  });

  test('a release side that changed more than the split, or a branch that has the version already, is not resolved here', () => {
    assert.equal(mergeReleaseChangelog({ base, release: release.replace('**Older.** Entry.', '**Older.** Changed.'), branch: createChangelog([...newEntry, '', ...released]), version: '3.3.0' }), null);
    assert.equal(mergeReleaseChangelog({ base, release, branch: release, version: '3.3.0' }), null);
    assert.equal(mergeReleaseChangelog({ base, release: base, branch: createChangelog([...newEntry, '', ...released]), version: '3.3.0' }), null, 'no version section on the release side');
  });
});

describe('the pack check', () => {
  const goodFiles = [...requiredPackFiles, 'dist/bot.js', 'dist/bot.d.ts', 'SETUP.md', 'examples/docker-compose.yml', '.env.example'];

  function createListing(paths: string[], version = '3.3.0'): PackListing {
    return { version, files: paths.map((path) => ({ path })) };
  }

  test('a sound package has no violations', () => {
    assert.deepEqual(getPackViolations(createListing(goodFiles), '3.3.0'), []);
  });

  test('the license files are required: a package without LICENSE or licensing.json is refused', () => {
    assert.ok(requiredPackFiles.includes('LICENSE'));
    assert.ok(requiredPackFiles.includes('licensing.json'));
    assert.deepEqual(getPackViolations(createListing(goodFiles.filter((path) => path !== 'licensing.json')), '3.3.0'), ['missing from the package: licensing.json']);
    assert.deepEqual(getPackViolations(createListing(goodFiles.filter((path) => path !== 'LICENSE')), '3.3.0'), ['missing from the package: LICENSE']);
  });

  test('every missing required file is named', () => {
    const missing = ['CHANGELOG.md', 'stt/gigaam_sidecar.py', 'runner-scripts/runner-package-lock.json', 'runner-scripts/ensureNode.sh', 'agent-plugin/.claude-plugin/plugin.json'];
    const paths = goodFiles.filter((path) => !missing.includes(path));
    assert.deepEqual(getPackViolations(createListing(paths), '3.3.0'), [
      'missing from the package: stt/gigaam_sidecar.py',
      'missing from the package: runner-scripts/runner-package-lock.json',
      'missing from the package: runner-scripts/ensureNode.sh',
      'missing from the package: agent-plugin/.claude-plugin/plugin.json',
      'missing from the package: CHANGELOG.md',
    ]);
  });

  test('sources, tests and the release tooling must not ship', () => {
    const paths = [...goodFiles, 'src/bot.ts', 'dist/__tests__/bot.test.js', 'dist/release/cli.js'];
    assert.deepEqual(getPackViolations(createListing(paths), '3.3.0'), [
      'must not ship: src/bot.ts',
      'must not ship: dist/__tests__/bot.test.js',
      'must not ship: dist/release/cli.js',
    ]);
  });

  test('the packed version must be the new one', () => {
    assert.deepEqual(getPackViolations(createListing(goodFiles, '3.2.0'), '3.3.0'), ['the package version is 3.2.0, expected 3.3.0']);
  });
});

describe('getInvalidBinPaths', () => {
  test('bin targets without a leading "./" are fine, in the object and the string form', () => {
    assert.deepEqual(getInvalidBinPaths({ charness: 'dist/cli.js', telegramcode: 'dist/cli.js' }), []);
    assert.deepEqual(getInvalidBinPaths('dist/cli.js'), []);
    assert.deepEqual(getInvalidBinPaths(undefined), []);
  });

  test('every "./"-prefixed target is named by its command', () => {
    assert.deepEqual(getInvalidBinPaths({ charness: './dist/cli.js', telegramcode: 'dist/cli.js', telegramCode: './dist/cli.js' }), [
      'bin.charness: ./dist/cli.js',
      'bin.telegramCode: ./dist/cli.js',
    ]);
    assert.deepEqual(getInvalidBinPaths('./dist/cli.js'), ['bin: ./dist/cli.js']);
  });
});

describe('getPublishDryRunProblems', () => {
  /** What npm 11.10 printed for a package whose bin was written "./dist/cli.js" (exit 0, a warning only). */
  const droppedBinOutput = [
    'npm warn publish npm auto-corrected some errors in your package.json when publishing.  Please run "npm pkg fix" to address these errors.',
    'npm warn publish errors corrected:',
    'npm warn publish "bin[probe]" script name dist/cli.js was invalid and removed',
    'npm notice',
    'npm notice 📦  probe@1.0.0',
    '+ probe@1.0.0',
  ].join('\n');

  test('a dry run that dropped a field is named line by line', () => {
    assert.deepEqual(getPublishDryRunProblems(droppedBinOutput), [
      'npm warn publish npm auto-corrected some errors in your package.json when publishing.  Please run "npm pkg fix" to address these errors.',
      'npm warn publish "bin[probe]" script name dist/cli.js was invalid and removed',
    ]);
  });

  test('a clean dry run (notices only) has no problems', () => {
    assert.deepEqual(getPublishDryRunProblems(['npm notice', 'npm notice 📦  probe@1.0.0', '+ probe@1.0.0'].join('\n')), []);
  });
});

describe('getLicenseTextTag and getLicenseTagProblems', () => {
  const noticeLine = 'Required Notice: Licensed under the Charness License 2.0: https://github.com/example/charness/blob/license-2.0/LICENSE';
  const licenseText = `Required Notice: Copyright 2026 Someone (https://github.com/example/charness)\n${noticeLine}\n\n# Charness License 2.0\n`;

  test('the tag is read from the Required Notice line that names the fixed copy of the text', () => {
    assert.equal(getLicenseTextTag(licenseText), 'license-2.0');
    assert.equal(getLicenseTextTag('# A licence with no notice\n'), null);
  });

  test('a tag on the remote that holds this very text passes', () => {
    assert.deepEqual(getLicenseTagProblems(licenseText, licenseText), []);
  });

  test('a tag the remote does not have yet is no problem (the release creates it); a tag holding another text is refused', () => {
    assert.deepEqual(getLicenseTagProblems(licenseText, null), []);
    assert.match(getLicenseTagProblems(licenseText, `${licenseText}changed\n`)[0], /tag license-2\.0 holds another LICENSE text/);
  });

  test('a notice naming a branch, a misspelt tag or a tag of another version, or no fixed copy at all, is refused', () => {
    assert.match(getLicenseTagProblems(licenseText.replace('blob/license-2.0/', 'blob/main/'), null)[0], /names "main", not a tag of the form license-<version>/);
    assert.match(getLicenseTagProblems(licenseText.replace('blob/license-2.0/', 'blob/develop/'), null)[0], /names "develop", not a tag of the form/);
    assert.match(getLicenseTagProblems(licenseText.replace('blob/license-2.0/', 'blob/licence-2.0/'), null)[0], /names "licence-2\.0", not a tag of the form/);
    assert.match(getLicenseTagProblems(licenseText.replace('blob/license-2.0/', 'blob/license-2.1/'), null)[0], /names "license-2\.1", but its title's version 2\.0 gives license-2\.0/);
    assert.match(getLicenseTagProblems(licenseText.replace('# Charness License 2.0', '# Charness License'), null)[0], /no "# … License <version>" title line/);
    assert.match(getLicenseTagProblems('# A licence with no notice\n', null)[0], /has no "Required Notice: Licensed under the/);
  });

  test("the repository's own LICENSE names a fixed tag", () => {
    const ownLicense = fs.readFileSync(path.resolve(__dirname, '..', '..', 'LICENSE'), 'utf8');
    const tag = getLicenseTextTag(ownLicense);
    assert.notEqual(tag, null);
    assert.deepEqual(getLicenseTagProblems(ownLicense, null), [], 'the notice names license-<the title\'s version>');
  });
});
