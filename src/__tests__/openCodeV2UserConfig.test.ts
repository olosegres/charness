/**
 * @description The person's own OpenCode config in a store (`openCodeV2/userConfig.ts`): what is linked, what the copy of
 * `opencode.json` changes, which provider keys a server keeps, and that the fingerprint follows every part. That a real server
 * reads the result is `openCodeV2Harness/openCodeV2AccountStoreLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { installOpenCodeV2UserConfig, listOpenCodeV2WithheldProviders, planOpenCodeV2UserConfig } from '../openCodeV2/userConfig';
import { parseJsonWithComments } from '../utils/parseJsonWithComments';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-user-config-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A person with a config folder of their own and a store for it. */
function createPerson(env: NodeJS.ProcessEnv = {}) {
  const home = fs.mkdtempSync(path.join(root, 'person-'));
  const configDirectory = path.join(home, '.config', 'opencode');
  fs.mkdirSync(configDirectory, { recursive: true });
  const store = getOpenCodeV2Store(path.join(home, 'bot'), 'work');
  const environment: NodeJS.ProcessEnv = { HOME: home, XDG_CACHE_HOME: path.join(home, 'no-cache'), ...env };
  const copy = path.join(store.config, 'opencode', 'opencode.json');
  const install = (withheld: readonly string[] = []) => {
    const plan = planOpenCodeV2UserConfig(store, environment, withheld);
    installOpenCodeV2UserConfig(store, plan);
    return plan;
  };
  return { home, configDirectory, store, environment, copy, install, readCopy: () => JSON.parse(fs.readFileSync(copy, 'utf8')) };
}

test('a named account withholds its own provider; the default store those it must sign in to itself', () => {
  assert.deepEqual(listOpenCodeV2WithheldProviders({ id: 'work', provider: 'openai', label: 'Work', dataHome: '/d' }, ['anthropic']), ['openai']);
  assert.deepEqual(listOpenCodeV2WithheldProviders(undefined, ['anthropic']), ['anthropic']);
});

test('the instructions, agents, commands, skills and modes are linked; plugins, tools and themes are not; a link with no source goes', () => {
  const person = createPerson();
  for (const name of ['AGENTS.md', 'agent/reviewer.md', 'commands/ship.md', 'skills/deploy/SKILL.md', 'plugin/old.js', 'tool/mine.ts', 'themes/dark.json']) {
    writeFile(path.join(person.configDirectory, name), name);
  }
  person.install();
  const directory = path.join(person.store.config, 'opencode');
  assert.deepEqual(fs.readdirSync(directory).sort(), ['AGENTS.md', 'agent', 'commands', 'skills']);
  for (const name of fs.readdirSync(directory)) assert.equal(fs.readlinkSync(path.join(directory, name)), path.join(person.configDirectory, name), name);

  fs.rmSync(path.join(person.configDirectory, 'commands'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'mode'));
  writeFile(path.join(person.configDirectory, 'mode', 'plan.md'), 'plan');
  person.install();
  assert.deepEqual(fs.readdirSync(directory).sort(), ['AGENTS.md', 'agent', 'mode', 'skills'], 'a folder of the store\'s own is left as it is');
  assert.equal(fs.lstatSync(path.join(directory, 'mode')).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(person.configDirectory, 'mode', 'plan.md'), 'utf8'), 'plan');
});

test('the copy of the config: paths made whole, OpenCode 1 plugins dropped, the withheld provider\'s key gone, tool servers given the person\'s folders', () => {
  const person = createPerson({ XDG_DATA_HOME: '/person/data', TMPDIR: '/person/tmp' });
  writeFile(path.join(person.configDirectory, 'docs', 'style.md'), 'style');
  writeFile(path.join(person.configDirectory, 'rules', 'a.md'), 'a');
  writeFile(path.join(person.configDirectory, 'opencode.json'), `{
    // the person's own
    "plugin": ["old-plugin"],
    "instructions": ["docs/style.md", "rules/*.md", "PROJECT.md", "**/*.md", "~/notes.md", "/etc/rules.md", "https://example.com/r.md"],
    "provider": {
      "openai": { "options": { "apiKey": "sk-config", "baseURL": "http://openai.test" } },
      "local": { "options": { "apiKey": "{file:./key}", "header": "{file:~/h} {file:/abs/h} {env:X}" } }
    },
    "providers": { "openai": { "settings": { "apiKey": "sk-config-2", "baseURL": "http://openai.test" } } },
    "mcp": {
      "deploy": { "type": "local", "command": ["deploy"], "environment": { "TMPDIR": "/own", "TOKEN": "t" } },
      "docs": { "type": "remote", "url": "http://docs.test" }, /* a comment */
    },
  }`);
  person.install(['openai']);
  const copy = person.readCopy();
  const at = (name: string) => path.join(person.configDirectory, name);
  assert.equal(copy.plugin, undefined);
  assert.deepEqual(copy.instructions, ['docs/style.md', at('docs/style.md'), 'rules/*.md', at('rules/*.md'), 'PROJECT.md', '**/*.md', '~/notes.md', '/etc/rules.md', 'https://example.com/r.md']);
  assert.deepEqual(copy.provider, {
    openai: { options: { baseURL: 'http://openai.test' } },
    local: { options: { apiKey: `{file:${at('key')}}`, header: '{file:~/h} {file:/abs/h} {env:X}' } },
  });
  assert.deepEqual(copy.providers, { openai: { settings: { baseURL: 'http://openai.test' } } });
  assert.deepEqual(copy.mcp.docs, { type: 'remote', url: 'http://docs.test' });
  assert.deepEqual(copy.mcp.deploy.environment, {
    XDG_DATA_HOME: '/person/data',
    XDG_CONFIG_HOME: path.join(person.home, '.config'),
    XDG_STATE_HOME: path.join(person.home, '.local', 'state'),
    XDG_CACHE_HOME: person.environment.XDG_CACHE_HOME,
    TMPDIR: '/own',
    OPENCODE_PASSWORD: '',
    OPENCODE_DB: '',
    TOKEN: 't',
  });
  assert.equal(fs.statSync(person.copy).mode & 0o777, 0o600);
});

test('the OpenCode 2 shape of the tool servers, and the file OPENCODE_CONFIG names', () => {
  const person = createPerson();
  const extra = path.join(person.home, 'work', 'extra.json');
  writeFile(extra, JSON.stringify({ mcp: { timeout: 5, servers: { deploy: { type: 'local', command: ['deploy'] } } } }));
  person.environment.OPENCODE_CONFIG = extra;
  const plan = person.install();
  const copyPath = path.join(person.store.config, 'opencode-config.json');
  assert.deepEqual(plan.environment, { OPENCODE_CONFIG: copyPath });
  const copy = JSON.parse(fs.readFileSync(copyPath, 'utf8'));
  assert.equal(copy.mcp.timeout, 5);
  assert.equal(copy.mcp.servers.deploy.environment.OPENCODE_PASSWORD, '');

  fs.rmSync(extra);
  assert.deepEqual(person.install().environment, {});
  assert.equal(fs.existsSync(copyPath), false, 'a copy goes with its source');
});

test('a config that cannot be read is not handed over, and its copy of before goes', () => {
  const person = createPerson({ OPENCODE_CONFIG_DIR: '' });
  const source = path.join(person.configDirectory, 'opencode.json');
  writeFile(source, '{"model":"a/b"}');
  person.install();
  assert.deepEqual(person.readCopy(), { model: 'a/b' });
  writeFile(source, '{"apiKey": sk-broken');
  person.install();
  assert.equal(fs.existsSync(person.copy), false);
});

test('the server keeps every provider key of the bot but the withheld provider\'s', () => {
  const person = createPerson({ OPENAI_API_KEY: 'sk-a', ANTHROPIC_API_KEY: 'sk-b', GH_TOKEN: 'other' });
  assert.deepEqual(planOpenCodeV2UserConfig(person.store, person.environment, []).keyVariables, { ANTHROPIC_API_KEY: 'sk-b', OPENAI_API_KEY: 'sk-a' });
  assert.deepEqual(planOpenCodeV2UserConfig(person.store, person.environment, ['openai']).keyVariables, { ANTHROPIC_API_KEY: 'sk-b' });
});

test('the fingerprint changes with the config, a linked file and a kept key, and only with them', () => {
  const person = createPerson({ ANTHROPIC_API_KEY: 'sk-b' });
  const skill = path.join(person.configDirectory, 'skills', 'deploy', 'SKILL.md');
  writeFile(skill, 'one');
  writeFile(path.join(person.configDirectory, 'opencode.json'), '{}');
  const read = (env: NodeJS.ProcessEnv = {}) => planOpenCodeV2UserConfig(person.store, { ...person.environment, ...env }, []).fingerprint;
  const first = read();
  assert.equal(read({ GH_TOKEN: 'other', OPENAI_UNRELATED: 'x' }), first);
  assert.notEqual(read({ ANTHROPIC_API_KEY: 'sk-c' }), first);
  writeFile(skill, 'two, longer');
  const changedSkill = read();
  assert.notEqual(changedSkill, first);
  writeFile(path.join(person.configDirectory, 'opencode.json'), '{"model":"a/b"}');
  assert.notEqual(read(), changedSkill);
});

test('comments and trailing commas are read, the same marks inside a string are its text', () => {
  assert.deepEqual(parseJsonWithComments('{"url":"http://a//b","glob":"/*x*/","list":[1,2,],// end\n"comma":",}",}'), {
    url: 'http://a//b', glob: '/*x*/', list: [1, 2], comma: ',}',
  });
  assert.throws(() => parseJsonWithComments('{"a":}'), SyntaxError);
});
