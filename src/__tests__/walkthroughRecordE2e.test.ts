/**
 * @description `yarn walkthrough record --package` end to end: a made-up published package served by a loopback registry, its
 * install, the flow recorded on it with a scripted answer and how the bot sent each message, the picture cut to its messages, and
 * nothing left behind by a run that fails. Every run has a temp folder of its own inside a made-up npm project, which it must
 * neither change nor obey. Needs `yarn build`. No request leaves the machine.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startLocalRegistry, type LocalRegistry } from '../release/localRegistry';
import { getPngSize } from '../site/siteSources';
import { createInstallEnvironment } from '../walkthrough/installPackage';
import { walkthroughRecordingSchema, type RecordedMessage } from '../walkthrough/walkthroughTypes';
import { skipWithoutBrowser } from './browserForTests';
import { builtCliPath } from './e2e/isolatedCharness';
import { fixtureFailureMessage, fixturePackageMarker, markdownHelpTitle, scriptedAnswer, scriptedQuestion, walkthroughFixtureFailsEnvName } from './walkthroughE2e/walkthroughFixture';

const repositoryRoot = path.resolve(__dirname, '..', '..');
const flowPath = path.join(__dirname, 'walkthroughE2e', 'scriptedAnswerFlow.ts');
const packageVersion = '9.9.9';
const installDirPrefix = 'walkthrough-package-';
const recordTimeoutMs = 5 * 60 * 1000;
const pictureWidth = 390;
const pictureDensity = 2;

/**
 * A project above the run's temp folder, as of a writer whose temp folder lies in a checkout. npm takes the nearest project for
 * its own unless told otherwise: `dry-run` in this one's settings would then install nothing, and the workspaces pattern claims
 * any folder an install could make.
 */
const parentProjectFiles = {
  'package.json': `${JSON.stringify({ name: 'writers-checkout', version: '1.0.0', private: true, workspaces: ['t/*'] })}\n`,
  'package-lock.json': '{ "untouched": true }\n',
  '.npmrc': 'dry-run=true\n',
};

let root = '';
let registry: LocalRegistry;
const runRoots: string[] = [];

interface RunFolders {
  /** The made-up project. */
  project: string;
  /** The run's `TMPDIR`, inside it: short, since the flow's sockets live under it. */
  temp: string;
}

function createRunFolders(): RunFolders {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w'));
  runRoots.push(runRoot);
  const project = path.join(runRoot, 'p');
  const temp = path.join(project, 't');
  fs.mkdirSync(temp, { recursive: true });
  for (const [name, text] of Object.entries(parentProjectFiles)) fs.writeFileSync(path.join(project, name), text);
  return { project, temp };
}

function assertProjectUntouched({ project }: RunFolders): void {
  assert.deepEqual(fs.readdirSync(project).sort(), [...Object.keys(parentProjectFiles), 't'].sort(), 'nothing was added to the project');
  for (const [name, text] of Object.entries(parentProjectFiles)) assert.equal(fs.readFileSync(path.join(project, name), 'utf8'), text, `${name} is as it was`);
}

interface RecordRun {
  status: number | null;
  output: string;
}

/** The command a writer of guides types, its registry the loopback one. Not `spawnSync`: the registry answers from this process. */
function record(folders: RunFolders, outputDir: string, extraArgs: readonly string[], environment: Record<string, string> = {}): Promise<RecordRun> {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', path.join(repositoryRoot, 'src', 'walkthrough', 'cli.ts'), 'record', flowPath, '--package', packageVersion, '--no-video', '--out', outputDir, ...extraArgs],
    // The test runner's own marker would make the flow's `node --test` report to this run instead of exiting by its result.
    { cwd: repositoryRoot, env: { ...process.env, NODE_TEST_CONTEXT: undefined, TMPDIR: folders.temp, npm_config_registry: registry.url, ...environment }, timeout: recordTimeoutMs },
  );
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  return new Promise((resolve) => child.once('close', (status) => resolve({ status, output })));
}

/** The chat as it stood at the end of the run. */
function getLastMessages(recordingText: string): RecordedMessage[] {
  const { events } = walkthroughRecordingSchema.parse(JSON.parse(recordingText));
  return events.flatMap((event) => (event.kind === 'chat' ? [event.messages] : [])).at(-1) ?? [];
}

const listInstallDirs = ({ temp }: RunFolders): string[] => fs.readdirSync(temp).filter((name) => name.startsWith(installDirPrefix));

describe('a walkthrough recorded on a published package', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-record-'));
    const packageDir = path.join(root, 'package');
    fs.mkdirSync(path.join(packageDir, 'dist'), { recursive: true });
    const manifest = { name: 'charness', version: packageVersion, files: ['dist/'] };
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify(manifest));
    // The checkout's bot, run as the main module, behind a line that says which `cli.js` was started.
    fs.writeFileSync(path.join(packageDir, 'dist', 'cli.js'), [
      `console.log(${JSON.stringify(fixturePackageMarker)});`,
      `process.argv[1] = ${JSON.stringify(builtCliPath)};`,
      `require('node:module').runMain();`,
      '',
    ].join('\n'));
    const packed = spawnSync('npm', ['pack', '--pack-destination', root], { cwd: packageDir, encoding: 'utf8', timeout: recordTimeoutMs });
    assert.equal(packed.status, 0, packed.stderr);
    registry = await startLocalRegistry({ manifest, tarballPath: path.join(root, `charness-${packageVersion}.tgz`), hasShrinkwrap: false });
  });

  after(async () => {
    await registry?.stop();
    for (const folder of [root, ...runRoots]) fs.rmSync(folder, { recursive: true, force: true });
  });

  it('runs the package\'s bot, records the scripted answer, removes the install and leaves the project above alone', async () => {
    const folders = createRunFolders();
    const outputDir = path.join(root, 'out');
    const run = await record(folders, outputDir, []);
    assert.equal(run.status, 0, run.output);
    const recording = fs.readFileSync(path.join(outputDir, 'scriptedAnswerFlow.recording.json'), 'utf8');
    assert.ok(recording.includes(scriptedAnswer));
    assert.doesNotMatch(recording.replace(/"kind":"prompt"[^}]*}/g, ''), /\[fake:/, 'the chat shows no test marks');
    // A picture is drawn by it: without the mode a Markdown message shows its marks.
    const messages = getLastMessages(recording);
    const getParseMode = (words: string): string | undefined => {
      const message = messages.find((candidate) => candidate.text.includes(words));
      assert.ok(message, `the chat holds «${words}»`);
      return message.parseMode;
    };
    assert.deepEqual([markdownHelpTitle, 'ready in', scriptedQuestion].map(getParseMode), ['Markdown', undefined, undefined], 'how the bot sent each message is kept');
    assert.deepEqual(listInstallDirs(folders), []);
    assertProjectUntouched(folders);
  });

  it('cuts the picture to its messages, as wide as asked', { skip: skipWithoutBrowser }, async () => {
    const outputDir = path.join(root, 'shot');
    const shotsPath = path.join(root, 'shots.json');
    fs.writeFileSync(shotsPath, JSON.stringify([{ name: 'answer', thread: 1, match: 'files changed', cutWidth: pictureWidth }]));
    const run = await record(createRunFolders(), outputDir, ['--shots', shotsPath]);
    assert.equal(run.status, 0, run.output);
    const size = getPngSize(fs.readFileSync(path.join(outputDir, 'screens', 'answer.png')));
    assert.ok(size);
    assert.equal(size.width, pictureWidth * pictureDensity);
    assert.ok(size.height < size.width * 2, `as tall as a few messages, not a phone screen: ${size.height}`);
  });

  it('a flow that fails draws nothing and still removes the install', async () => {
    const folders = createRunFolders();
    const outputDir = path.join(root, 'failed');
    const run = await record(folders, outputDir, [], { [walkthroughFixtureFailsEnvName]: '1' });
    assert.notEqual(run.status, 0);
    assert.ok(run.output.includes(fixtureFailureMessage), `it failed for the reason it was given: ${run.output}`);
    assert.match(run.output, /the flow did not pass/);
    assert.ok(!fs.existsSync(path.join(outputDir, 'screens')));
    assert.deepEqual(listInstallDirs(folders), []);
    assertProjectUntouched(folders);
  });
});

it('the install of a package sees no credential and no npm settings of the caller', () => {
  const environment = createInstallEnvironment('/install', { PATH: '/bin', HOME: '/home/user', NPM_TOKEN: 'secret', ANTHROPIC_API_KEY: 'secret', npm_config_registry: 'http://127.0.0.1/' });
  assert.deepEqual(Object.keys(environment).sort(), ['HOME', 'LANG', 'PATH', 'TMPDIR', 'npm_config_cache', 'npm_config_globalconfig', 'npm_config_registry', 'npm_config_userconfig']);
  assert.equal(environment.HOME, '/install');
});
