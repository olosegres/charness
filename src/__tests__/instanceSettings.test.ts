test('topicStatus names only the switches the owner changed; an empty file names none; an unknown switch or a non-boolean is an error naming the field', () => {
  assert.deepEqual(createEmptyInstanceSettings().topicStatus, {});
  assert.deepEqual(validateInstanceSettings({ topicStatus: { asleep: false, agents: true } }), { ok: true, config: createSettings({ topicStatus: { asleep: false, agents: true } }) });
  assert.deepEqual(validateInstanceSettings({}), { ok: true, config: createEmptyInstanceSettings() });
  for (const wrong of [{ flashing: true }, { asleep: 'no' }, 'on']) {
    const bad = validateInstanceSettings({ topicStatus: wrong });
    assert.equal(bad.ok, false, JSON.stringify(wrong));
    assert.match(bad.ok ? '' : bad.errors.join('\n'), /^settings\.json topicStatus/);
  }
});

test('topicStatus is written only when it holds a switch, and a change elsewhere keeps it', () => {
  saveInstanceSettings(settingsPath, createSettings({ topicStatus: { queued: true }, autoUpdate: 'off' }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { autoUpdate: 'off', topicStatus: { queued: true } });
  saveInstanceSettings(settingsPath, { ...loadInstanceSettingsForUpdate(settingsPath), defaultEffort: 'high' });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).topicStatus, { queued: true });
  saveInstanceSettings(settingsPath, createSettings({ autoUpdate: 'off' }));
  assert.equal('topicStatus' in JSON.parse(fs.readFileSync(settingsPath, 'utf8')), false, 'no switch named leaves no field');
});

test('the topic-status reader: {} with no file or field, the file\'s switches, a hand edit with no restart, a broken file as {} with ONE named error', () => {
  const errors: string[] = [];
  const read = createTopicStatusSettingsReader(() => settingsPath, (line) => errors.push(line));
  assert.deepEqual(read(), {}, 'no file');
  writeRaw('{"autoUpdate":"off"}');
  assert.deepEqual(read(), {}, 'the field left out');
  writeRaw('{"topicStatus":{"working":false}}');
  assert.deepEqual(read(), { working: false });
  writeRaw('{"topicStatus":{"working":false,"queued":true}}');
  assert.deepEqual(read(), { working: false, queued: true });
  writeRaw('{"topicStatus":{"working":"maybe"}}');
  assert.deepEqual(read(), {}, 'a broken file says nothing');
  read();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /topicStatus/);
});

/**
 * @description `settings.json` is the ONE source of truth for the instance-wide settings (today the default
 * effort of every topic without its own pick): `/effort` in General writes it, a hand edit is picked up without a
 * restart, a typo is a named error and the code fallback applies (never a stale copy of an earlier valid file).
 */

import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  createAccountLoadSettingsReader,
  createBotSkillsSettingsReader,
  createCompactionSettingsReader,
  createJiraIssueUpdateCapsReader,
  createEmptyInstanceSettings,
  createInstanceDefaultEffortReader,
  createLimitRemindersSettingsReader,
  createQuestionWaitSettingsReader,
  createRunnerHostReader,
  createTaskAgentsMaxConcurrentReader,
  createTaskAgentsProjectBalanceReader,
  createTopicStatusSettingsReader,
  createUpdateSettingsReader,
  createWorkerRolesSettingsReader,
  getInstanceSettingsPath,
  instanceSettingsFileName,
  loadInstanceSettings,
  loadInstanceSettingsForUpdate,
  resetInstanceSettingsCache,
  saveInstanceSettings,
  validateInstanceSettings,
  type InstanceSettings,
} from '../instanceSettings';
import { taskAgentsMaxConcurrentUpperBound } from '../trackers/taskAgentLimit';
import { limitReminderChoices } from '../limitNotes/reminderChoices';
import { questionWaitChoices } from '../utils/questionWaitChoices';
import { claudeEffortLevels, defaultEffortLevel, getInstanceDefaultEffort, setInstanceDefaultEffortReader } from '../effortLevels';

let configDir = '';
let settingsPath = '';

/** The settings of a file that sets only these fields. */
function createSettings(overrides: Partial<InstanceSettings>): InstanceSettings {
  return { ...createEmptyInstanceSettings(), ...overrides };
}

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'instance-settings-'));
  settingsPath = path.join(configDir, instanceSettingsFileName);
  resetInstanceSettingsCache();
});

afterEach(() => {
  setInstanceDefaultEffortReader(() => null);
  fs.rmSync(configDir, { recursive: true, force: true });
});

/**
 * A hand edit the way an editor saves it: a new file renamed over the old. The cache key is (mtime, size, inode), and
 * an in-place rewrite of the same size within one clock tick of the last write would keep all three — which no human
 * edit can do, but a test can.
 */
function writeRaw(text: string): void {
  const tempPath = `${settingsPath}.by-hand`;
  fs.writeFileSync(tempPath, text);
  fs.renameSync(tempPath, settingsPath);
}

test('the path: next to the real env file — the same directory stt.json uses', () => {
  assert.equal(getInstanceSettingsPath({ ENV_FILE: '/srv/instance/instance.env' }, os.tmpdir()), '/srv/instance/settings.json');
});

test('every Claude level is a valid default; the empty object and the missing field mean "not set"', () => {
  for (const level of claudeEffortLevels) {
    assert.deepEqual(validateInstanceSettings({ defaultEffort: level }), { ok: true, config: createSettings({ defaultEffort: level }) });
  }
  assert.deepEqual(validateInstanceSettings({}), { ok: true, config: createEmptyInstanceSettings() });
  assert.equal(createEmptyInstanceSettings().defaultEffort, null);
});

test('errors name the file and the field: an unknown level, a wrong type, a typo\'d key', () => {
  const unknownLevel = validateInstanceSettings({ defaultEffort: 'mid' });
  assert.ok(!unknownLevel.ok);
  assert.match(unknownLevel.errors[0], /^settings\.json defaultEffort: /);
  assert.ok(!unknownLevel.errors[0].includes('mid'), 'the offending value is not echoed');

  const wrongType = validateInstanceSettings({ defaultEffort: 5 });
  assert.ok(!wrongType.ok && wrongType.errors[0].startsWith('settings.json defaultEffort: '));

  const typo = validateInstanceSettings({ defaultEfort: 'high' });
  assert.ok(!typo.ok && /^settings\.json \(root\): /.test(typo.errors[0]) && typo.errors[0].includes('defaultEfort'));
});

test('save writes the field through a rename and leaves no temp file; load reads it back', () => {
  saveInstanceSettings(settingsPath, createSettings({ defaultEffort: 'high' }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'high' });
  assert.deepEqual(fs.readdirSync(configDir), [instanceSettingsFileName]);
  assert.deepEqual(loadInstanceSettings(settingsPath), { status: 'ok', config: createSettings({ defaultEffort: 'high' }) });
});

test('save creates the config dir; a "not set" default is an empty object, not a null the next reader refuses', () => {
  const nestedPath = path.join(configDir, 'nested', 'dir', instanceSettingsFileName);
  saveInstanceSettings(nestedPath, createSettings({ defaultEffort: null }));
  assert.deepEqual(JSON.parse(fs.readFileSync(nestedPath, 'utf8')), {});
  assert.equal(loadInstanceSettings(nestedPath).status, 'ok');
});

test('no file → missing with nothing set', () => {
  assert.deepEqual(loadInstanceSettings(settingsPath), { status: 'missing', config: createEmptyInstanceSettings() });
});

test('a hand edit is picked up by the next load (stamp cache), an untouched file is served from the cache', () => {
  saveInstanceSettings(settingsPath, createSettings({ defaultEffort: 'low' }));
  const first = loadInstanceSettings(settingsPath);
  assert.strictEqual(loadInstanceSettings(settingsPath), first);

  writeRaw('{ "defaultEffort": "max" }');
  assert.deepEqual(loadInstanceSettings(settingsPath), { status: 'ok', config: createSettings({ defaultEffort: 'max' }) });
});

test('loadForUpdate: the file\'s own settings when valid, empty ones for a missing or broken file', () => {
  assert.deepEqual(loadInstanceSettingsForUpdate(settingsPath), createEmptyInstanceSettings());
  saveInstanceSettings(settingsPath, createSettings({ defaultEffort: 'high' }));
  assert.deepEqual(loadInstanceSettingsForUpdate(settingsPath), createSettings({ defaultEffort: 'high' }));
  writeRaw('{ "defaultEffort": "mid" }');
  assert.deepEqual(loadInstanceSettingsForUpdate(settingsPath), createEmptyInstanceSettings(), 'a pick made over a broken file replaces it');
});

test('the effort reader: the file\'s level; null when the file is missing or leaves the field out', () => {
  const logged: string[] = [];
  const readDefault = createInstanceDefaultEffortReader(() => settingsPath, (line) => logged.push(line));
  assert.equal(readDefault(), null, 'no file');
  saveInstanceSettings(settingsPath, createSettings({ defaultEffort: 'xhigh' }));
  assert.equal(readDefault(), 'xhigh');
  writeRaw('{}');
  assert.equal(readDefault(), null, 'the field removed by hand');
  assert.deepEqual(logged, []);
});

test('the effort reader: an unknown level or invalid JSON → null (the code fallback) and ONE named error per broken state; a fix then a new break is reported again', () => {
  const logged: string[] = [];
  const readDefault = createInstanceDefaultEffortReader(() => settingsPath, (line) => logged.push(line));
  saveInstanceSettings(settingsPath, createSettings({ defaultEffort: 'high' }));
  assert.equal(readDefault(), 'high');

  writeRaw('{ "defaultEffort": "mid" }');
  assert.equal(readDefault(), null, 'not the last good copy: what the file says is wrong, so the code default applies');
  assert.equal(readDefault(), null);
  assert.equal(readDefault(), null);
  assert.equal(logged.length, 1, 'read three times, reported once');
  assert.match(logged[0], /^\[Settings\] settings\.json defaultEffort: .* \(the built-in defaults apply until it is fixed; .*\)$/);

  writeRaw('{ "defaultEffort": ');
  assert.equal(readDefault(), null);
  assert.equal(logged.length, 2);
  assert.match(logged[1], /^\[Settings\] settings\.json is not valid JSON/);

  writeRaw('{ "defaultEffort": "low" }');
  assert.equal(readDefault(), 'low', 'the fix applies at once');
  writeRaw('{ "defaultEffort": "mid" }');
  assert.equal(readDefault(), null);
  assert.equal(logged.length, 3, 'a new break after a fix is a new report');
});

test('registered as the instance default: the code fallback is medium, the file overrides it, the resolver follows a hand edit', () => {
  setInstanceDefaultEffortReader(createInstanceDefaultEffortReader(() => settingsPath, () => {}));
  assert.equal(getInstanceDefaultEffort(), defaultEffortLevel);
  assert.equal(defaultEffortLevel, 'medium');

  saveInstanceSettings(settingsPath, createSettings({ defaultEffort: 'high' }));
  assert.equal(getInstanceDefaultEffort(), 'high');
  writeRaw('{ "defaultEffort": "low" }');
  assert.equal(getInstanceDefaultEffort(), 'low');
  writeRaw('not json at all');
  assert.equal(getInstanceDefaultEffort(), 'medium');
  fs.rmSync(settingsPath);
  assert.equal(getInstanceDefaultEffort(), 'medium');
});

test('autoUpdate takes on / notify / off and whatsNew a boolean; both are "not set" in an empty file', () => {
  for (const mode of ['on', 'notify', 'off'] as const) {
    assert.deepEqual(validateInstanceSettings({ autoUpdate: mode }), { ok: true, config: createSettings({ autoUpdate: mode }) });
  }
  assert.deepEqual(validateInstanceSettings({ whatsNew: false }), { ok: true, config: createSettings({ whatsNew: false }) });
  assert.equal(createEmptyInstanceSettings().autoUpdate, null);
  assert.equal(createEmptyInstanceSettings().whatsNew, null);
});

test('a wrong autoUpdate or whatsNew value is an error naming its field', () => {
  const badMode = validateInstanceSettings({ autoUpdate: 'sometimes' });
  assert.equal(badMode.ok, false);
  assert.match(badMode.ok ? '' : badMode.errors.join('\n'), /^settings\.json autoUpdate: /);
  const badFlag = validateInstanceSettings({ whatsNew: 'yes' });
  assert.equal(badFlag.ok, false);
  assert.match(badFlag.ok ? '' : badFlag.errors.join('\n'), /^settings\.json whatsNew: /);
});

test('the file holds only the fields that are set; a change keeps the others', () => {
  saveInstanceSettings(settingsPath, createSettings({ autoUpdate: 'notify', whatsNew: false }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { autoUpdate: 'notify', whatsNew: false });
  saveInstanceSettings(settingsPath, { ...loadInstanceSettingsForUpdate(settingsPath), defaultEffort: 'high' });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'high', autoUpdate: 'notify', whatsNew: false });
  saveInstanceSettings(settingsPath, createEmptyInstanceSettings());
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), {});
});

test('a hand edit of autoUpdate shows on the next read', () => {
  saveInstanceSettings(settingsPath, createSettings({ autoUpdate: 'on' }));
  assert.deepEqual(loadInstanceSettings(settingsPath), { status: 'ok', config: createSettings({ autoUpdate: 'on' }) });
  writeRaw('{"autoUpdate":"off","whatsNew":true}');
  assert.deepEqual(loadInstanceSettings(settingsPath), { status: 'ok', config: createSettings({ autoUpdate: 'off', whatsNew: true }) });
});

test('the update settings reader fills the defaults in (on, shown), follows a hand edit, and reports a broken file once', () => {
  const errors: string[] = [];
  const read = createUpdateSettingsReader(() => settingsPath, (line) => errors.push(line));
  assert.deepEqual(read(), { autoUpdate: 'on', whatsNew: true }, 'no file');
  saveInstanceSettings(settingsPath, createSettings({ autoUpdate: 'notify' }));
  assert.deepEqual(read(), { autoUpdate: 'notify', whatsNew: true });
  writeRaw('{"whatsNew":false}');
  assert.deepEqual(read(), { autoUpdate: 'on', whatsNew: false }, 'a field that is not set falls back, the other stays');
  writeRaw('{"autoUpdate":"sometimes"}');
  assert.deepEqual(read(), { autoUpdate: 'on', whatsNew: true }, 'a broken file reads as the defaults');
  read();
  read();
  assert.equal(errors.length, 1, 'one line per distinct broken state');
  assert.match(errors[0], /autoUpdate/);
  writeRaw('{"autoUpdate":"off"}');
  assert.deepEqual(read(), { autoUpdate: 'off', whatsNew: true });
});

test('botSkills takes on / off and is "not set" in an empty file; a wrong value is an error naming the field', () => {
  for (const value of ['on', 'off'] as const) {
    assert.deepEqual(validateInstanceSettings({ botSkills: value }), { ok: true, config: createSettings({ botSkills: value }) });
  }
  assert.equal(createEmptyInstanceSettings().botSkills, null);
  assert.deepEqual(validateInstanceSettings({}), { ok: true, config: createEmptyInstanceSettings() });
  for (const wrong of ['yes', true, 'OFF']) {
    const bad = validateInstanceSettings({ botSkills: wrong });
    assert.equal(bad.ok, false, String(wrong));
    assert.match(bad.ok ? '' : bad.errors.join('\n'), /^settings\.json botSkills: /);
  }
});

test('botSkills is written only when set and a change keeps it', () => {
  saveInstanceSettings(settingsPath, createSettings({ botSkills: 'off', autoUpdate: 'off' }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { autoUpdate: 'off', botSkills: 'off' });
  saveInstanceSettings(settingsPath, { ...loadInstanceSettingsForUpdate(settingsPath), defaultEffort: 'high' });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'high', autoUpdate: 'off', botSkills: 'off' });
});

test('the bot-skills reader: null with no file or field, the file\'s value, a hand edit with no restart, a broken file as null with ONE named error', () => {
  const errors: string[] = [];
  const read = createBotSkillsSettingsReader(() => settingsPath, (line) => errors.push(line));
  assert.equal(read(), null, 'no file');
  writeRaw('{"autoUpdate":"off"}');
  assert.equal(read(), null, 'the field left out');
  writeRaw('{"botSkills":"off"}');
  assert.equal(read(), 'off');
  writeRaw('{"botSkills":"on"}');
  assert.equal(read(), 'on');
  writeRaw('{"botSkills":"maybe"}');
  assert.equal(read(), null, 'a broken file says nothing');
  read();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /botSkills/);
});

test('questionWait takes each of the wait choices and is "not set" in an empty file; a wrong value is an error naming the field', () => {
  for (const value of questionWaitChoices) {
    assert.deepEqual(validateInstanceSettings({ questionWait: value }), { ok: true, config: createSettings({ questionWait: value }) }, value);
  }
  assert.equal(createEmptyInstanceSettings().questionWait, null);
  for (const wrong of ['forever', 30, true, 'untilanswered']) {
    const bad = validateInstanceSettings({ questionWait: wrong });
    assert.equal(bad.ok, false, String(wrong));
    assert.match(bad.ok ? '' : bad.errors.join('\n'), /^settings\.json questionWait: /);
  }
});

test('questionWait is written only when set and a change keeps it', () => {
  saveInstanceSettings(settingsPath, createSettings({ questionWait: 'untilAnswered', autoUpdate: 'off' }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { autoUpdate: 'off', questionWait: 'untilAnswered' });
  saveInstanceSettings(settingsPath, { ...loadInstanceSettingsForUpdate(settingsPath), defaultEffort: 'high' });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'high', autoUpdate: 'off', questionWait: 'untilAnswered' });
  saveInstanceSettings(settingsPath, createSettings({ autoUpdate: 'off' }));
  assert.equal('questionWait' in JSON.parse(fs.readFileSync(settingsPath, 'utf8')), false, 'not set leaves no field');
});

test('the question-wait reader: null with no file or field, the file\'s value, a hand edit with no restart, a broken file as null with ONE named error', () => {
  const errors: string[] = [];
  const read = createQuestionWaitSettingsReader(() => settingsPath, (line) => errors.push(line));
  assert.equal(read(), null, 'no file');
  writeRaw('{"autoUpdate":"off"}');
  assert.equal(read(), null, 'the field left out');
  writeRaw('{"questionWait":"untilAnswered"}');
  assert.equal(read(), 'untilAnswered');
  writeRaw('{"questionWait":"tenMinutes"}');
  assert.equal(read(), 'tenMinutes');
  writeRaw('{"questionWait":"forever"}');
  assert.equal(read(), null, 'a broken file says nothing');
  read();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /questionWait/);
});

test('taskAgents.maxConcurrent takes 0 (no limit) up to the bound and is "not set" in an empty file; anything else is an error naming the field', () => {
  assert.equal(createEmptyInstanceSettings().taskAgents.maxConcurrent, null);
  for (const value of [0, 1, 5, taskAgentsMaxConcurrentUpperBound]) {
    assert.deepEqual(validateInstanceSettings({ taskAgents: { maxConcurrent: value } }), { ok: true, config: createSettings({ taskAgents: { maxConcurrent: value, projectBalance: null } }) }, String(value));
  }
  assert.deepEqual(validateInstanceSettings({ taskAgents: {} }), { ok: true, config: createEmptyInstanceSettings() }, 'a section without the field says nothing');
  for (const wrong of [-1, 1.5, taskAgentsMaxConcurrentUpperBound + 1, '5', true]) {
    const bad = validateInstanceSettings({ taskAgents: { maxConcurrent: wrong } });
    assert.equal(bad.ok, false, String(wrong));
    assert.match(bad.ok ? '' : bad.errors.join('\n'), /^settings\.json taskAgents\.maxConcurrent: /);
  }
  const unknownKey = validateInstanceSettings({ taskAgents: { maxConcurent: 3 } });
  assert.equal(unknownKey.ok, false, 'a typo in the key is an error, not silently the default');
  assert.match(unknownKey.ok ? '' : unknownKey.errors.join('\n'), /^settings\.json taskAgents: /);
});

test('taskAgents is written only when set — 0 included — and a change keeps it', () => {
  saveInstanceSettings(settingsPath, createSettings({ taskAgents: { maxConcurrent: 0, projectBalance: null }, autoUpdate: 'off' }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { autoUpdate: 'off', taskAgents: { maxConcurrent: 0 } });
  saveInstanceSettings(settingsPath, { ...loadInstanceSettingsForUpdate(settingsPath), defaultEffort: 'high' });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'high', autoUpdate: 'off', taskAgents: { maxConcurrent: 0 } });
  saveInstanceSettings(settingsPath, createSettings({}));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), {}, 'not set: left out');
});

test('taskAgents.projectBalance (S4c): a boolean, written only when set, beside the cap; the reader says off for absent, a hand edit on, a broken file off', () => {
  assert.deepEqual(validateInstanceSettings({ taskAgents: { projectBalance: true } }), { ok: true, config: createSettings({ taskAgents: { maxConcurrent: null, projectBalance: true } }) });
  const bad = validateInstanceSettings({ taskAgents: { projectBalance: 'on' } });
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? '' : bad.errors.join('\n'), /^settings\.json taskAgents\.projectBalance: /);
  saveInstanceSettings(settingsPath, createSettings({ taskAgents: { maxConcurrent: null, projectBalance: true } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { taskAgents: { projectBalance: true } });
  const errors: string[] = [];
  const read = createTaskAgentsProjectBalanceReader(() => settingsPath, (line) => errors.push(line));
  assert.equal(read(), true);
  writeRaw('{"taskAgents":{"maxConcurrent":3}}');
  assert.equal(read(), false, 'absent = off');
  writeRaw('{"taskAgents":{"projectBalance":"yes"}}');
  assert.equal(read(), false, 'a broken file = off');
  assert.equal(errors.length, 1);
});

test('the task-agents reader: null with no file or field, the file\'s value (0 included), a hand edit with no restart, a broken file as null with ONE named error', () => {
  const errors: string[] = [];
  const read = createTaskAgentsMaxConcurrentReader(() => settingsPath, (line) => errors.push(line));
  assert.equal(read(), null, 'no file');
  writeRaw('{"autoUpdate":"off"}');
  assert.equal(read(), null, 'the field left out');
  writeRaw('{"taskAgents":{"maxConcurrent":3}}');
  assert.equal(read(), 3);
  writeRaw('{"taskAgents":{"maxConcurrent":0}}');
  assert.equal(read(), 0, 'no limit is a value, not «not set»');
  writeRaw('{"taskAgents":{"maxConcurrent":"many"}}');
  assert.equal(read(), null, 'a broken file says nothing');
  read();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /taskAgents\.maxConcurrent/);
});

test('openCodeWorkerRoot is opt-in, absolute and preserved when other settings change', () => {
  assert.equal(createEmptyInstanceSettings().openCodeWorkerRoot, null);
  assert.equal(validateInstanceSettings({ openCodeWorkerRoot: 'relative' }).ok, false);
  saveInstanceSettings(settingsPath, createSettings({ openCodeWorkerRoot: os.tmpdir() }));
  saveInstanceSettings(settingsPath, { ...loadInstanceSettingsForUpdate(settingsPath), autoUpdate: 'off' });
  assert.equal(loadInstanceSettingsForUpdate(settingsPath).openCodeWorkerRoot, os.tmpdir());
});

test('runnerHost: the address paired runners dial — absent is null, a host and port round-trip through the file, a bad one is a named error', () => {
  assert.equal(createEmptyInstanceSettings().runnerHost, null);
  assert.deepEqual(validateInstanceSettings({}), { ok: true, config: createSettings({}) });
  assert.deepEqual(
    validateInstanceSettings({ runnerHost: { host: 'host.example', port: 2222 } }),
    { ok: true, config: createSettings({ runnerHost: { host: 'host.example', port: 2222 } }) },
  );

  saveInstanceSettings(settingsPath, createSettings({ runnerHost: { host: '203.0.113.5', port: 22 } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { runnerHost: { host: '203.0.113.5', port: 22 } });
  resetInstanceSettingsCache();
  assert.deepEqual(createRunnerHostReader(() => settingsPath, () => {})(), { host: '203.0.113.5', port: 22 });

  for (const wrong of [{ host: 'bad host', port: 22 }, { host: 'host.example', port: 0 }, { host: 'host.example', port: 70000 }, { host: 'host.example' }, '203.0.113.5:22']) {
    const bad = validateInstanceSettings({ runnerHost: wrong });
    assert.equal(bad.ok, false, JSON.stringify(wrong));
    if (!bad.ok) assert.ok(bad.errors.every((error) => error.startsWith('settings.json runnerHost')), bad.errors.join('; '));
  }
});

test('runnerHost: an invalid file reads as not chosen, and a change keeps the other settings', () => {
  const logged: string[] = [];
  writeRaw('{ "runnerHost": { "host": "x y", "port": 22 } }\n');
  assert.equal(createRunnerHostReader(() => settingsPath, (line) => logged.push(line))(), null);
  assert.equal(logged.length, 1);

  saveInstanceSettings(settingsPath, createSettings({ autoUpdate: 'off', runnerHost: { host: 'host.example', port: 22 } }));
  assert.deepEqual(loadInstanceSettingsForUpdate(settingsPath).runnerHost, { host: 'host.example', port: 22 });
  assert.equal(loadInstanceSettingsForUpdate(settingsPath).autoUpdate, 'off');
});

test('limitReminders.everyMinutes: each stored choice (Off = 0, 1 h, 2 h, 4 h) is valid, an empty file says nothing, any other number or a non-number is an error naming the field', () => {
  assert.equal(createEmptyInstanceSettings().limitReminders.everyMinutes, null);
  for (const choice of limitReminderChoices) {
    assert.deepEqual(validateInstanceSettings({ limitReminders: { everyMinutes: choice } }), { ok: true, config: createSettings({ limitReminders: { everyMinutes: choice } }) }, `${choice}`);
  }
  assert.deepEqual(validateInstanceSettings({}), { ok: true, config: createEmptyInstanceSettings() });
  assert.deepEqual(validateInstanceSettings({ limitReminders: {} }), { ok: true, config: createEmptyInstanceSettings() }, 'the section without a value says nothing');
  for (const wrong of [{ everyMinutes: 90 }, { everyMinutes: -60 }, { everyMinutes: '60' }, { everyMinutes: 60.5 }, { every: 60 }]) {
    const bad = validateInstanceSettings({ limitReminders: wrong });
    assert.equal(bad.ok, false, JSON.stringify(wrong));
    assert.match(bad.ok ? '' : bad.errors.join('\n'), /^settings\.json limitReminders/, JSON.stringify(wrong));
  }
  const refused = validateInstanceSettings({ limitReminders: { everyMinutes: 90 } });
  assert.match(refused.ok ? '' : refused.errors.join('\n'), /must be one of 0, 60, 120, 240 \(minutes; 0 = off\)/);
});

test('limitReminders is written only when set — Off (0) included — and a change elsewhere keeps it', () => {
  saveInstanceSettings(settingsPath, createSettings({ limitReminders: { everyMinutes: 120 }, autoUpdate: 'off' }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { autoUpdate: 'off', limitReminders: { everyMinutes: 120 } });
  saveInstanceSettings(settingsPath, { ...loadInstanceSettingsForUpdate(settingsPath), defaultEffort: 'high' });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).limitReminders, { everyMinutes: 120 });
  saveInstanceSettings(settingsPath, createSettings({ limitReminders: { everyMinutes: 0 } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { limitReminders: { everyMinutes: 0 } }, 'Off is a choice and is written, unlike «not set»');
  saveInstanceSettings(settingsPath, createSettings({ autoUpdate: 'off' }));
  assert.equal('limitReminders' in JSON.parse(fs.readFileSync(settingsPath, 'utf8')), false, 'not set leaves no field');
});

test('a value no choice names is never written: the save refuses it before the file changes', () => {
  saveInstanceSettings(settingsPath, createSettings({ limitReminders: { everyMinutes: 60 } }));
  // The type forbids the value; a caller that gets past it (a cast, an old build) is still refused by the validation.
  const invalid: InstanceSettings = createSettings({ limitReminders: JSON.parse('{"everyMinutes": 90}') });
  assert.throws(() => saveInstanceSettings(settingsPath, invalid), /refusing to write an invalid settings\.json: .*limitReminders/);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { limitReminders: { everyMinutes: 60 } });
});

test('the limit-reminders reader: null with no file or field, the file\'s choice (Off included), a hand edit with no restart, a broken file as null with ONE named error', () => {
  const errors: string[] = [];
  const read = createLimitRemindersSettingsReader(() => settingsPath, (line) => errors.push(line));
  assert.equal(read(), null, 'no file');
  writeRaw('{"autoUpdate":"off"}');
  assert.equal(read(), null, 'the field left out');
  writeRaw('{"limitReminders":{"everyMinutes":240}}');
  assert.equal(read(), 240);
  writeRaw('{"limitReminders":{"everyMinutes":0}}');
  assert.equal(read(), 0, 'Off is a value, not «not set»');
  writeRaw('{"limitReminders":{"everyMinutes":90}}');
  assert.equal(read(), null, 'a broken file says nothing');
  read();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /limitReminders/);
});

test('workerRoles: a Claude role takes an alias and one of the five launch levels, an OpenCode role provider/model with an optional variant; an empty file names none', () => {
  assert.deepEqual(createEmptyInstanceSettings().workerRoles, {});
  const valid = validateInstanceSettings({ workerRoles: { builder: { cli: 'claude', model: 'sonnet', effort: 'high' }, reviewer: { cli: 'opencode', model: 'openai/gpt-5.6-sol', effort: 'medium' }, planner: { cli: 'opencode', model: 'anthropic/claude-x' }, testRunner: { cli: 'opencode', model: 'openai/gpt-5.6-mini' } } });
  assert.deepEqual(valid, { ok: true, config: createSettings({ workerRoles: {
    builder: { cli: 'claude', model: 'sonnet', effort: 'high' },
    reviewer: { cli: 'opencode', model: 'openai/gpt-5.6-sol', effort: 'medium' },
    planner: { cli: 'opencode', model: 'anthropic/claude-x', effort: null },
    testRunner: { cli: 'opencode', model: 'openai/gpt-5.6-mini', effort: null },
  } }) });
});

test('workerRoles: an unknown role, an unknown CLI, a Claude level that is no launch value, a model without a provider, a stray field — each an error naming the field', () => {
  const wrongs: Array<[object, RegExp]> = [
    [{ coder: { cli: 'claude', model: 'opus', effort: 'high' } }, /^settings\.json workerRoles/],
    [{ builder: { cli: 'codex', model: 'x', effort: 'high' } }, /^settings\.json workerRoles\.builder/],
    [{ builder: { cli: 'claude', model: 'opus', effort: 'auto' } }, /^settings\.json workerRoles\.builder\.effort/],
    [{ builder: { cli: 'claude', model: 'Opus 4!', effort: 'high' } }, /^settings\.json workerRoles\.builder\.model/],
    [{ builder: { cli: 'claude', model: 'opus' } }, /^settings\.json workerRoles\.builder\.effort/],
    [{ reviewer: { cli: 'opencode', model: 'gpt-5' } }, /^settings\.json workerRoles\.reviewer\.model/],
    [{ reviewer: { cli: 'opencode', model: 'openai/' } }, /^settings\.json workerRoles\.reviewer\.model/],
    [{ reviewer: { cli: 'opencode', model: 'openai/gpt-5', effort: '' } }, /^settings\.json workerRoles\.reviewer\.effort/],
    [{ reviewer: { cli: 'opencode', model: 'openai/gpt-5', extra: 1 } }, /^settings\.json workerRoles\.reviewer/],
  ];
  for (const [workerRoles, field] of wrongs) {
    const bad = validateInstanceSettings({ workerRoles });
    assert.equal(bad.ok, false, JSON.stringify(workerRoles));
    assert.match(bad.ok ? '' : bad.errors.join('\n'), field, JSON.stringify(workerRoles));
  }
});

test('workerRoles is written only when it names a role, an OpenCode role without a variant leaves effort out, and a change elsewhere keeps it', () => {
  saveInstanceSettings(settingsPath, createSettings({ workerRoles: { reviewer: { cli: 'opencode', model: 'openai/gpt-5', effort: null } } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { workerRoles: { reviewer: { cli: 'opencode', model: 'openai/gpt-5' } } });
  saveInstanceSettings(settingsPath, { ...loadInstanceSettingsForUpdate(settingsPath), defaultEffort: 'high' });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).workerRoles, { reviewer: { cli: 'opencode', model: 'openai/gpt-5' } });
  assert.deepEqual(loadInstanceSettingsForUpdate(settingsPath).workerRoles, { reviewer: { cli: 'opencode', model: 'openai/gpt-5', effort: null } });
  saveInstanceSettings(settingsPath, createSettings({ autoUpdate: 'off' }));
  assert.equal('workerRoles' in JSON.parse(fs.readFileSync(settingsPath, 'utf8')), false, 'no role named leaves no field');
});

test('the worker-roles reader: {} with no file or field, the file\'s roles, a hand edit with no restart, a broken file as {} with ONE named error', () => {
  const errors: string[] = [];
  const read = createWorkerRolesSettingsReader(() => settingsPath, (line) => errors.push(line));
  assert.deepEqual(read(), {}, 'no file');
  writeRaw('{"autoUpdate":"off"}');
  assert.deepEqual(read(), {}, 'the field left out');
  writeRaw('{"workerRoles":{"builder":{"cli":"claude","model":"sonnet","effort":"high"}}}');
  assert.deepEqual(read(), { builder: { cli: 'claude', model: 'sonnet', effort: 'high' } });
  writeRaw('{"workerRoles":{"builder":{"cli":"claude","model":"sonnet","effort":"ultracode"}}}');
  assert.deepEqual(read(), {}, 'a broken file says nothing: the built-in values apply');
  read();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /workerRoles\.builder\.effort/);
  // A tap rewrites a valid file over the broken one.
  saveInstanceSettings(settingsPath, { ...loadInstanceSettingsForUpdate(settingsPath), workerRoles: { planner: { cli: 'claude', model: 'opus', effort: 'max' } } });
  assert.deepEqual(read(), { planner: { cli: 'claude', model: 'opus', effort: 'max' } });
});

test('compaction: idleMinutes 0 (off) to 240, a context cap of 100k to 1M (or null: none) and the skills-given-twice line (a boolean); an empty file sets none; anything else is an error naming the field', () => {
  assert.deepEqual(createEmptyInstanceSettings().compaction, { idleMinutes: null, contextCapTokens: null, skillsGivenTwiceAlert: null });
  assert.deepEqual(validateInstanceSettings({ compaction: { idleMinutes: 30, contextCapTokens: 400_000, skillsGivenTwiceAlert: true } }), { ok: true, config: createSettings({ compaction: { idleMinutes: 30, contextCapTokens: 400_000, skillsGivenTwiceAlert: true } }) });
  assert.deepEqual(validateInstanceSettings({ compaction: { idleMinutes: 0 } }), { ok: true, config: createSettings({ compaction: { idleMinutes: 0, contextCapTokens: null, skillsGivenTwiceAlert: null } }) }, 'Off is a value');
  assert.deepEqual(validateInstanceSettings({ compaction: { skillsGivenTwiceAlert: false } }), { ok: true, config: createSettings({ compaction: { idleMinutes: null, contextCapTokens: null, skillsGivenTwiceAlert: false } }) }, 'the line turned off is a value too');
  assert.deepEqual(validateInstanceSettings({ compaction: { contextCapTokens: null } }), { ok: true, config: createEmptyInstanceSettings() }, 'a null cap is no cap');
  assert.deepEqual(validateInstanceSettings({ compaction: {} }), { ok: true, config: createEmptyInstanceSettings() });
  for (const wrong of [{ idleMinutes: -1 }, { idleMinutes: 241 }, { idleMinutes: 1.5 }, { contextCapTokens: 99_999 }, { contextCapTokens: 1_000_001 }, { contextCapTokens: '400k' }, { idleMinute: 30 }, { skillsGivenTwiceAlert: 'on' }]) {
    const bad = validateInstanceSettings({ compaction: wrong });
    assert.equal(bad.ok, false, JSON.stringify(wrong));
    assert.match(bad.ok ? '' : bad.errors.join('\n'), /^settings\.json compaction/, JSON.stringify(wrong));
  }
});

test('compaction is written only with a value — Off (0) included — and a change elsewhere keeps it', () => {
  saveInstanceSettings(settingsPath, createSettings({ compaction: { idleMinutes: 0, contextCapTokens: null, skillsGivenTwiceAlert: null }, autoUpdate: 'off' }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { autoUpdate: 'off', compaction: { idleMinutes: 0 } });
  saveInstanceSettings(settingsPath, createSettings({ compaction: { idleMinutes: null, contextCapTokens: 400_000, skillsGivenTwiceAlert: null } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { compaction: { contextCapTokens: 400_000 } });
  saveInstanceSettings(settingsPath, createSettings({ compaction: { idleMinutes: null, contextCapTokens: null, skillsGivenTwiceAlert: false } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { compaction: { skillsGivenTwiceAlert: false } }, 'the line turned off is written too');
  saveInstanceSettings(settingsPath, createSettings({}));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), {}, 'nothing set: no section');
});

test('the compaction reader: 30 min, no cap and no skills-given-twice line with no file or field, the file\'s values (Off included), a hand edit with no restart, a broken file as the defaults with ONE named error', () => {
  const errors: string[] = [];
  const read = createCompactionSettingsReader(() => settingsPath, (line) => errors.push(line));
  assert.deepEqual(read(), { idleMinutes: 30, contextCapTokens: null, isSkillsGivenTwiceAlertEnabled: false }, 'no file');
  writeRaw('{"compaction":{"contextCapTokens":400000,"skillsGivenTwiceAlert":true}}');
  assert.deepEqual(read(), { idleMinutes: 30, contextCapTokens: 400_000, isSkillsGivenTwiceAlertEnabled: true });
  writeRaw('{"compaction":{"idleMinutes":0,"contextCapTokens":400000}}');
  assert.deepEqual(read(), { idleMinutes: 0, contextCapTokens: 400_000, isSkillsGivenTwiceAlertEnabled: false }, 'Off is a value, not «not set»');
  writeRaw('{"compaction":{"idleMinutes":15}}');
  assert.deepEqual(read(), { idleMinutes: 15, contextCapTokens: null, isSkillsGivenTwiceAlertEnabled: false });
  writeRaw('{"compaction":{"contextCapTokens":50000}}');
  assert.deepEqual(read(), { idleMinutes: 30, contextCapTokens: null, isSkillsGivenTwiceAlertEnabled: false }, 'a broken file: the defaults');
  read();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /compaction/);
});

test('jiraIssueUpdates: whole numbers from 1 to 10 000 per hour and per 24 h, each optional, written only with a value; anything else is an error naming the field', () => {
  assert.deepEqual(createEmptyInstanceSettings().jiraIssueUpdates, { perHour: null, per24h: null });
  assert.deepEqual(validateInstanceSettings({ jiraIssueUpdates: { perHour: 30, per24h: 200 } }), { ok: true, config: createSettings({ jiraIssueUpdates: { perHour: 30, per24h: 200 } }) });
  assert.deepEqual(validateInstanceSettings({ jiraIssueUpdates: { per24h: 150 } }), { ok: true, config: createSettings({ jiraIssueUpdates: { perHour: null, per24h: 150 } }) });
  assert.deepEqual(validateInstanceSettings({ jiraIssueUpdates: {} }), { ok: true, config: createEmptyInstanceSettings() });
  for (const wrong of [{ perHour: 0 }, { perHour: -1 }, { perHour: 2.5 }, { per24h: 10_001 }, { per24h: '100' }, { perDay: 100 }]) {
    const bad = validateInstanceSettings({ jiraIssueUpdates: wrong });
    assert.equal(bad.ok, false, JSON.stringify(wrong));
    assert.match(bad.ok ? '' : bad.errors.join('\n'), /^settings\.json jiraIssueUpdates/, JSON.stringify(wrong));
  }
  saveInstanceSettings(settingsPath, createSettings({ jiraIssueUpdates: { perHour: 40, per24h: null } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { jiraIssueUpdates: { perHour: 40 } });
  saveInstanceSettings(settingsPath, createSettings({}));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), {}, 'nothing set: no section');
});

test('accountLoad (S3): whole numbers from 0 to 20 for both caps, each optional, written only with a value; the reader fills in 0 (off); anything else is an error naming the field', () => {
  assert.deepEqual(createEmptyInstanceSettings().accountLoad, { maxPerAccount: null, maxWorkersPerConversation: null });
  assert.deepEqual(validateInstanceSettings({ accountLoad: { maxPerAccount: 8, maxWorkersPerConversation: 3 } }), { ok: true, config: createSettings({ accountLoad: { maxPerAccount: 8, maxWorkersPerConversation: 3 } }) });
  for (const wrong of [{ maxPerAccount: -1 }, { maxPerAccount: 21 }, { maxWorkersPerConversation: 2.5 }, { maxWorkersPerConversation: '3' }, { perAccount: 3 }]) {
    const bad = validateInstanceSettings({ accountLoad: wrong });
    assert.equal(bad.ok, false, JSON.stringify(wrong));
    assert.match(bad.ok ? '' : bad.errors.join('\n'), /^settings\.json accountLoad/, JSON.stringify(wrong));
  }
  saveInstanceSettings(settingsPath, createSettings({ accountLoad: { maxPerAccount: 6, maxWorkersPerConversation: null } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { accountLoad: { maxPerAccount: 6 } });
  const read = createAccountLoadSettingsReader(() => settingsPath, () => undefined);
  assert.deepEqual(read(), { maxPerAccount: 6, maxWorkersPerConversation: 0 });
  saveInstanceSettings(settingsPath, createSettings({}));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), {}, 'nothing set: no section');
  assert.deepEqual(read(), { maxPerAccount: 0, maxWorkersPerConversation: 0 }, 'both off');
});

test('the Jira issue update caps reader: nothing set with no file or field, the file\'s values, a hand edit with no restart, a broken file as nothing set with ONE named error', () => {
  const errors: string[] = [];
  const read = createJiraIssueUpdateCapsReader(() => settingsPath, (line) => errors.push(line));
  assert.deepEqual(read(), { perHour: null, per24h: null }, 'no file');
  writeRaw('{"jiraIssueUpdates":{"perHour":50}}');
  assert.deepEqual(read(), { perHour: 50, per24h: null });
  writeRaw('{"jiraIssueUpdates":{"perHour":50,"per24h":300}}');
  assert.deepEqual(read(), { perHour: 50, per24h: 300 });
  writeRaw('{"jiraIssueUpdates":{"perHour":0}}');
  assert.deepEqual(read(), { perHour: null, per24h: null }, 'a broken file: the defaults apply');
  read();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /jiraIssueUpdates\.perHour/);
});
