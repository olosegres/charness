/**
 * Commands and buttons that are answered with the reason while the bot changes its OpenCode version (`utils/openCodeHeldCommands.ts`).
 * That the bot asks this ahead of every handler: `openCodeHoldWiring.test.ts`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { bindPageNoopCallback } from '../connectors/telegram/bindPicker';
import { getHeldButtonReach, getHeldCommandReach } from '../utils/openCodeHeldCommands';
import { buildSleepCallbackData } from '../utils/sleepPlan';

const inTopic = { isGeneral: false };
const inGeneral = { isGeneral: true };

describe('a command while OpenCode is not ready', () => {
  it('one that starts, moves or ends the topic\'s conversation asks for the topic\'s hold', () => {
    for (const name of ['claude', 'terminal', 'new', 'quit', 'q', 'sleep', 'sessions', 'resume', 'bind', 'compact', 'model', 'effort']) {
      assert.equal(getHeldCommandReach(name, inTopic), 'topic', name);
    }
  });

  it('one that brings a topic onto OpenCode or touches others asks for that of any topic, also in a topic on Claude', () => {
    for (const name of ['opencode', 'oc', 'quitall', 'disconnect']) assert.equal(getHeldCommandReach(name, inTopic), 'openCode', name);
  });

  it('in General a model and an effort are only values for all topics', () => {
    assert.equal(getHeldCommandReach('model', inGeneral), null);
    assert.equal(getHeldCommandReach('effort', inGeneral), null);
    assert.equal(getHeldCommandReach('new', inGeneral), 'topic');
  });

  it('what only shows, sets or passes a message on works as always', () => {
    for (const name of ['status', 'help', 'limits', 'accounts', 'schedule', 'reminders', 'esc', 'output', 'verbosity', 'connect', 'claude_mode']) {
      assert.equal(getHeldCommandReach(name, inTopic), null, name);
    }
  });

  it('every name it knows is a command of the bot', () => {
    const commandsDir = join(__dirname, '../connectors/telegram/commands');
    const sources = [join(__dirname, '../bot.ts'), ...['modelProviders.ts', 'sleep.ts', 'compaction.ts'].map((file) => join(commandsDir, file))]
      .map((file) => readFileSync(file, 'utf8')).join('\n');
    const registered = new Set([...sources.matchAll(/\bcommand\((\[[^\]]+\]|'[a-z_]+')/g)].flatMap(([, names]) => [...names.matchAll(/'([a-z_]+)'/g)].map(([, name]) => name)));
    for (const name of ['claude', 'terminal', 'new', 'quit', 'q', 'sleep', 'sessions', 'resume', 'bind', 'compact', 'model', 'effort', 'opencode', 'oc', 'quitall', 'disconnect']) {
      assert.ok(registered.has(name), `/${name} is registered`);
    }
  });
});

describe('a button while OpenCode is not ready', () => {
  it('one that starts, moves or ends the topic\'s conversation asks for the topic\'s hold', () => {
    const buttons = [
      'agent_claude', 'open_sessions', 'resume_3', 'bind_my-project', 'bind_page_1a', 'bindCreateFolder', 'bindLeaveCurrent', 'bsw_ok_claude', 'fbsw_12_0', 'ocmv_4',
      'acct_followoc', 'mdsameoc', 'mdl_0_3', 'mdlr_1_0123abcd', 'model_openai/gpt', 'effort_high', 'effortsame', buildSleepCallbackData(2, true),
    ];
    for (const data of buttons) assert.equal(getHeldButtonReach(data, inTopic), 'topic', data);
  });

  it('one onto OpenCode, or that takes a sign-in from other topics, asks for that of any topic', () => {
    for (const data of ['agent_opencode', 'bsw_ok', 'bsw_ok_opencode', 'acct_ocrmok_12_1', 'dscp_0']) assert.equal(getHeldButtonReach(data, inTopic), 'openCode', data);
  });

  it('in General a model and an effort are only values for all topics', () => {
    for (const data of ['mdl_0_3', 'mdlr_1_0123abcd', 'effort_high', 'effortsame', 'mdall_opus']) assert.equal(getHeldButtonReach(data, inGeneral), null, data);
  });

  it('one that turns a page, takes a question back or answers the agent works as always', () => {
    const buttons = ['bind_page_2', bindPageNoopCallback, 'bsw_no', buildSleepCallbackData(2, false), 'opt_1', 'qa_0_1', 'mdlp_0_1', 'lim_o_1_0', 'acct_use_work', 'acct_mg', 'topic_here_ab12', 'lang_en'];
    for (const data of buttons) assert.equal(getHeldButtonReach(data, inTopic), null, data);
  });
});
