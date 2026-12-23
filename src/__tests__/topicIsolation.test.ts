/**
 * @description The topic isolation for live checks (`settings.json` `devOnlyTopic` / `ignoredTopics`, `utils/topicIsolation.ts`):
 * the one rule, the inbound update gate and the outgoing Bot API call gate (`connectors/telegram/topicIsolationGate.ts`), the
 * settings' validation, writing and fail-closed reader, and the wiring in `bot.ts` (the gates at the update chain, at every Bot API
 * client and at the prompt delivery). The process-level proof is `topicIsolationE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkIsTopicActive, describeTopicIsolation, getMessageTopicId, noTopicIsolation, type TopicIsolation } from '../utils/topicIsolation';
import { createTopicIsolationGate, TopicIsolatedError, topicIsolationRefusedLogPrefix } from '../connectors/telegram/topicIsolationGate';
import type { Update } from 'telegraf/typings/core/types/typegram';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { CallApiHost } from '../outputTrace';
import { runAsConversationSend, sendUnpaced } from '../rateLimiter';
import {
  createEmptyInstanceSettings,
  createInstanceDefaultEffortReader,
  createTopicIsolationReader,
  getTopicIsolationUnknownError,
  instanceSettingsFileName,
  loadInstanceSettingsForUpdate,
  resetInstanceSettingsCache,
  restoreTopicIsolation,
  saveInstanceSettings,
  saveInstanceSettingsChange,
  validateInstanceSettings,
} from '../instanceSettings';
import { botSource, getFunctionBody } from './botSource';

const group = -1001111111111;
const otherGroup = -1002222222222;
const devOnly: TopicIsolation = { devOnlyTopic: { chatId: group, topicId: 42 }, ignoredTopics: [] };
const ignoring: TopicIsolation = { devOnlyTopic: null, ignoredTopics: [{ chatId: group, topicId: 42 }] };

describe('the rule', () => {
  test('off: every topic and chat is active', () => {
    assert.equal(checkIsTopicActive(noTopicIsolation, group, 42), true);
    assert.equal(checkIsTopicActive(noTopicIsolation, group, null), true);
  });

  test('devOnlyTopic: only that topic of that chat; the chat as a whole only for its own chat', () => {
    assert.equal(checkIsTopicActive(devOnly, group, 42), true);
    assert.equal(checkIsTopicActive(devOnly, group, 1), false, 'General');
    assert.equal(checkIsTopicActive(devOnly, group, 7), false);
    assert.equal(checkIsTopicActive(devOnly, otherGroup, 42), false);
    assert.equal(checkIsTopicActive(devOnly, 12345, 0), false, 'a private chat');
    assert.equal(checkIsTopicActive(devOnly, group, null), true);
    assert.equal(checkIsTopicActive(devOnly, otherGroup, null), false);
  });

  test('ignoredTopics: every topic but those; the chat as a whole stays active', () => {
    assert.equal(checkIsTopicActive(ignoring, group, 42), false);
    assert.equal(checkIsTopicActive(ignoring, group, 1), true);
    assert.equal(checkIsTopicActive(ignoring, otherGroup, 42), true);
    assert.equal(checkIsTopicActive(ignoring, group, null), true);
  });

  test('a message\'s topic: its forum topic, else General (1) in a group and 0 in a private chat', () => {
    assert.equal(getMessageTopicId(group, 42, true), 42);
    assert.equal(getMessageTopicId(group, 99, false), 1, 'a reply in General carries a thread id but is no topic message');
    assert.equal(getMessageTopicId(group, undefined, undefined), 1);
    assert.equal(getMessageTopicId(12345, undefined, undefined), 0);
  });

  test('the boot line names what is on, nothing when off', () => {
    assert.equal(describeTopicIsolation(noTopicIsolation), null);
    assert.match(describeTopicIsolation(devOnly) ?? '', /devOnlyTopic -1001111111111:42/);
    assert.match(describeTopicIsolation(ignoring) ?? '', /ignoredTopics -1001111111111:42/);
  });
});

const topicMessage = (topicId: number, messageId = 500) => ({ message_id: messageId, message_thread_id: topicId, is_topic_message: true, chat: { id: group } });

/** An update as the gate reads it: only the fields that place it, not the whole message. */
const asUpdate = (fields: object): Update => ({ update_id: 1, ...fields }) as Update;

describe('the inbound gate', () => {
  test('devOnlyTopic: its topic\'s messages, taps and edits pass; General, other topics, other chats and DMs stop', () => {
    const gate = createTopicIsolationGate(() => devOnly);
    assert.equal(gate.checkIsUpdateActive(asUpdate({ message: topicMessage(42) })), true);
    assert.equal(gate.checkIsUpdateActive(asUpdate({ callback_query: { id: 'c', message: topicMessage(42) } })), true);
    assert.equal(gate.checkIsUpdateActive(asUpdate({ edited_message: topicMessage(42) })), true);
    assert.equal(gate.checkIsUpdateActive(asUpdate({ message: { message_id: 1, chat: { id: group } } })), false, 'General');
    assert.equal(gate.checkIsUpdateActive(asUpdate({ message: topicMessage(7) })), false);
    assert.equal(gate.checkIsUpdateActive(asUpdate({ message: { message_id: 1, chat: { id: 12345 } } })), false, 'a DM');
    assert.equal(gate.checkIsUpdateActive(asUpdate({ callback_query: { id: 'c', message: topicMessage(7) } })), false);
    assert.equal(gate.checkIsUpdateActive(asUpdate({ chat_member: { chat: { id: group } } })), true, 'its own chat as a whole');
    assert.equal(gate.checkIsUpdateActive(asUpdate({ my_chat_member: { chat: { id: otherGroup } } })), false);
  });

  test('ignoredTopics: the ignored topic\'s updates stop (a reaction too, by the message it names), the rest pass', () => {
    const gate = createTopicIsolationGate(() => ignoring);
    assert.equal(gate.checkIsUpdateActive(asUpdate({ message: topicMessage(42, 900) })), false);
    assert.equal(gate.checkIsUpdateActive(asUpdate({ message: topicMessage(7) })), true);
    assert.equal(gate.checkIsUpdateActive(asUpdate({ message: { message_id: 1, chat: { id: group } } })), true, 'General');
    assert.equal(gate.checkIsUpdateActive(asUpdate({ message_reaction: { chat: { id: group }, message_id: 900 } })), false, 'a reaction to a message of the ignored topic');
    assert.equal(gate.checkIsUpdateActive(asUpdate({ message_reaction: { chat: { id: group }, message_id: 901 } })), true, 'a reaction to a message never seen');
    assert.equal(gate.checkIsUpdateActive(asUpdate({ inline_query: { id: 'q' } })), true, 'no chat');
  });

  /** Telegram sends a tap on an old message with an inaccessible stand-in: no thread id, `date` 0. */
  const oldMessageTap = (messageId: number) => asUpdate({ callback_query: { id: 'c', message: { message_id: messageId, chat: { id: group }, date: 0 } } });

  test('a tap on an old message (Telegram names no topic) is placed by where the message was seen, never in General', async () => {
    const ignoringGate = createTopicIsolationGate(() => ignoring, () => undefined);
    ignoringGate.checkIsUpdateActive(asUpdate({ message: topicMessage(42, 910) }));
    assert.equal(ignoringGate.checkIsUpdateActive(oldMessageTap(910)), false, 'a message of the ignored topic');
    assert.equal(ignoringGate.checkIsUpdateActive(oldMessageTap(911)), true, 'a message never seen');
    const ignoringHost = createHost();
    ignoringGate.install(ignoringHost);
    await assert.rejects(ignoringHost.callApi('editMessageText', { chat_id: group, message_id: 910 }), TopicIsolatedError, 'the tap did not move the message to General');

    const devGate = createTopicIsolationGate(() => devOnly, () => undefined);
    devGate.checkIsUpdateActive(asUpdate({ message: topicMessage(42, 920) }));
    assert.equal(devGate.checkIsUpdateActive(oldMessageTap(920)), true, 'a message of the dev topic');
    assert.equal(devGate.checkIsUpdateActive(oldMessageTap(921)), false, 'a message of nobody knows which topic');
  });

  test('a hand edit applies at the next update', () => {
    let isolation = noTopicIsolation;
    const gate = createTopicIsolationGate(() => isolation);
    assert.equal(gate.checkIsUpdateActive(asUpdate({ message: topicMessage(42) })), true);
    isolation = ignoring;
    assert.equal(gate.checkIsUpdateActive(asUpdate({ message: topicMessage(42) })), false);
  });
});

interface RecordedCall {
  method: string;
  payload: object;
}

function createHost(answer: (method: string, payload: object) => object | boolean = () => true): CallApiHost & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    callApi: async (method, payload) => {
      calls.push({ method, payload });
      return answer(method, payload);
    },
  };
}

describe('the outgoing gate', () => {
  test('ignoredTopics: a send, an action, a topic edit or a pin into the ignored topic is refused; elsewhere it goes out', async () => {
    const logs: string[] = [];
    const gate = createTopicIsolationGate(() => ignoring, (line) => logs.push(line));
    const host = createHost();
    gate.install(host);
    for (const method of ['sendMessage', 'sendChatAction', 'editForumTopic', 'unpinAllForumTopicMessages']) {
      await assert.rejects(host.callApi(method, { chat_id: group, message_thread_id: 42 }), TopicIsolatedError, method);
    }
    await host.callApi('sendMessage', { chat_id: group, message_thread_id: 7, text: 'hi' });
    await host.callApi('sendMessage', { chat_id: group, text: 'to General' });
    await host.callApi('createForumTopic', { chat_id: group, name: 'new' });
    assert.deepEqual(host.calls.map((call) => call.method), ['sendMessage', 'sendMessage', 'createForumTopic']);
    assert.equal(logs.length, 4, 'one line per method and topic');
    assert.ok(logs.every((line) => line.startsWith(topicIsolationRefusedLogPrefix)));
    await assert.rejects(host.callApi('sendMessage', { chat_id: group, message_thread_id: 42 }), TopicIsolatedError);
    assert.equal(logs.length, 4, 'a repeat is not logged again');
  });

  test('a call that names a message only is placed by where that message was seen: sent, or received', async () => {
    const gate = createTopicIsolationGate(() => ignoring);
    let nextId = 700;
    const host = createHost((method, payload) => {
      const fields = payload as { chat_id: number; message_thread_id?: number };
      return method === 'sendMessage'
        ? { message_id: nextId++, chat: { id: fields.chat_id }, message_thread_id: fields.message_thread_id, is_topic_message: fields.message_thread_id !== undefined }
        : true;
    });
    gate.install(host);
    gate.checkIsUpdateActive(asUpdate({ message: topicMessage(42, 800) }));
    await assert.rejects(host.callApi('editMessageText', { chat_id: group, message_id: 800, text: 'x' }), TopicIsolatedError, 'received in the ignored topic');
    await assert.rejects(host.callApi('pinChatMessage', { chat_id: group, message_id: 800 }), TopicIsolatedError);
    await host.callApi('sendMessage', { chat_id: group, message_thread_id: 7, text: 'mine' });
    await host.callApi('editMessageText', { chat_id: group, message_id: 700, text: 'edited' });
    await host.callApi('deleteMessage', { chat_id: group, message_id: 12345 });
    assert.deepEqual(host.calls.map((call) => call.method), ['sendMessage', 'editMessageText', 'deleteMessage'], 'its own message and an unknown one pass under ignoredTopics');
  });

  test('devOnlyTopic: only its topic is written to; General, other topics, new topics, DMs and unknown messages are refused', async () => {
    const gate = createTopicIsolationGate(() => devOnly, () => undefined);
    const host = createHost((method, payload) => (method === 'sendMessage'
      ? { message_id: 1000, chat: { id: (payload as { chat_id: number }).chat_id }, message_thread_id: 42, is_topic_message: true }
      : true));
    gate.install(host);
    await host.callApi('sendMessage', { chat_id: group, message_thread_id: 42, text: 'ok' });
    await host.callApi('editMessageText', { chat_id: group, message_id: 1000, text: 'edit of its own' });
    await host.callApi('getChatAdministrators', { chat_id: otherGroup });
    await host.callApi('answerCallbackQuery', { callback_query_id: 'c' });
    for (const [method, payload] of [
      ['sendMessage', { chat_id: group, text: 'General' }],
      ['sendMessage', { chat_id: group, message_thread_id: 7 }],
      ['sendMessage', { chat_id: 12345, text: 'a DM' }],
      ['createForumTopic', { chat_id: group, name: 'new' }],
      ['pinChatMessage', { chat_id: group, message_id: 555 }],
    ] as const) {
      await assert.rejects(host.callApi(method, payload), TopicIsolatedError, `${method} ${JSON.stringify(payload)}`);
    }
    assert.deepEqual(host.calls.map((call) => call.method), ['sendMessage', 'editMessageText', 'getChatAdministrators', 'answerCallbackQuery']);
  });

  test('devOnlyTopic after a restart: a send made for a conversation is placed by it, though its message was never seen', async () => {
    const gate = createTopicIsolationGate(() => devOnly, () => undefined);
    const host = createHost();
    gate.install(host);
    const devKey = makeTelegramKey(group, 42);
    const otherKey = makeTelegramKey(group, 7);
    // The banner's edit, an old question's unpin, a stale frame's delete: message ids of the previous process.
    await sendUnpaced(devKey, () => host.callApi('editMessageText', { chat_id: group, message_id: 31, text: 'banner' }));
    await sendUnpaced(devKey, () => host.callApi('unpinChatMessage', { chat_id: group, message_id: 32 }));
    await runAsConversationSend(devKey, () => host.callApi('deleteMessage', { chat_id: group, message_id: 33 }));
    await sendUnpaced(devKey, () => host.callApi('deleteMessages', { chat_id: group, message_ids: [34, 35] }));
    assert.deepEqual(host.calls.map((call) => call.method), ['editMessageText', 'unpinChatMessage', 'deleteMessage', 'deleteMessages']);
    await assert.rejects(sendUnpaced(otherKey, () => host.callApi('editMessageText', { chat_id: group, message_id: 36, text: 'x' })), TopicIsolatedError, 'another topic');
    await assert.rejects(sendUnpaced(devKey, () => host.callApi('sendMessage', { chat_id: group, text: 'to General' })), TopicIsolatedError, 'a send names its own topic');
    await assert.rejects(sendUnpaced(devKey, () => host.callApi('deleteMessage', { chat_id: otherGroup, message_id: 37 })), TopicIsolatedError, 'another chat');
  });

  test('a delete of several messages is placed by each of them', async () => {
    const gate = createTopicIsolationGate(() => ignoring, () => undefined);
    const host = createHost();
    gate.install(host);
    gate.checkIsUpdateActive(asUpdate({ message: topicMessage(42, 801) }));
    gate.checkIsUpdateActive(asUpdate({ message: topicMessage(7, 802) }));
    await host.callApi('deleteMessages', { chat_id: group, message_ids: [802, 803] });
    await assert.rejects(host.callApi('deleteMessages', { chat_id: group, message_ids: [802, 801] }), TopicIsolatedError, 'one of them is in the ignored topic');
  });

  test('off: every call goes out untouched', async () => {
    const gate = createTopicIsolationGate(() => noTopicIsolation);
    const host = createHost();
    gate.install(host);
    await host.callApi('sendMessage', { chat_id: group, message_thread_id: 42 });
    await host.callApi('pinChatMessage', { chat_id: group, message_id: 1 });
    assert.equal(host.calls.length, 2);
  });
});

describe('the settings', () => {
  let configDir = '';
  let settingsPath = '';

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topic-isolation-'));
    settingsPath = path.join(configDir, instanceSettingsFileName);
    resetInstanceSettingsCache();
  });

  afterEach(() => {
    fs.rmSync(configDir, { recursive: true, force: true });
    resetInstanceSettingsCache();
  });

  test('both off by default; a topic needs whole ids, topicId ≥ 1; the two exclude each other; errors name the field', () => {
    const empty = createEmptyInstanceSettings();
    assert.equal(empty.devOnlyTopic, null);
    assert.deepEqual(empty.ignoredTopics, []);
    const valid = validateInstanceSettings({ ignoredTopics: [{ chatId: group, topicId: 42 }] });
    assert.ok(valid.ok);
    assert.deepEqual(valid.ok ? valid.config.ignoredTopics : null, [{ chatId: group, topicId: 42 }]);
    for (const [wrong, field] of [
      [{ devOnlyTopic: { chatId: group, topicId: 0 } }, /devOnlyTopic\.topicId/],
      [{ devOnlyTopic: { chatId: 1.5, topicId: 2 } }, /devOnlyTopic\.chatId/],
      [{ ignoredTopics: [{ chatId: group }] }, /ignoredTopics\.0\.topicId/],
      [{ devOnlyTopic: { chatId: group, topicId: 2 }, ignoredTopics: [{ chatId: group, topicId: 3 }] }, /ignoredTopics: devOnlyTopic and ignoredTopics exclude each other/],
    ] as const) {
      const result = validateInstanceSettings(wrong);
      assert.equal(result.ok, false, JSON.stringify(wrong));
      assert.match(result.ok ? '' : result.errors.join('\n'), field);
    }
  });

  test('written only when set, and kept by a change made elsewhere (a Telegram setting saved later)', () => {
    saveInstanceSettings(settingsPath, { ...createEmptyInstanceSettings(), devOnlyTopic: { chatId: group, topicId: 42 } });
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { devOnlyTopic: { chatId: group, topicId: 42 } });
    saveInstanceSettings(settingsPath, { ...loadInstanceSettingsForUpdate(settingsPath), defaultEffort: 'high' });
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).devOnlyTopic, { chatId: group, topicId: 42 });
    saveInstanceSettings(settingsPath, { ...createEmptyInstanceSettings(), ignoredTopics: [{ chatId: group, topicId: 42 }] });
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { ignoredTopics: [{ chatId: group, topicId: 42 }] });
  });

  test('the reader: off with no file; a hand edit applies; a broken file keeps the last valid isolation with ONE named error', () => {
    const errors: string[] = [];
    const read = createTopicIsolationReader(() => settingsPath, (line) => errors.push(line));
    assert.deepEqual(read(), noTopicIsolation);
    fs.writeFileSync(settingsPath, JSON.stringify({ ignoredTopics: [{ chatId: group, topicId: 42 }] }));
    resetInstanceSettingsCache();
    assert.deepEqual(read(), ignoring);
    fs.writeFileSync(settingsPath, '{"ignoredTopics": [{"chatId": "oops"}]}');
    resetInstanceSettingsCache();
    assert.deepEqual(read(), ignoring, 'fail-closed: the broken edit does not open the ignored topic');
    read();
    assert.equal(errors.length, 1);
    assert.match(errors[0], /ignoredTopics/);
  });

  const brokenDevOnly = '{"devOnlyTopic": {"chatId": "oops"}}';

  test('a restart with a broken file: the isolation kept from the last valid read stays in force', () => {
    const kept: TopicIsolation[] = [];
    fs.writeFileSync(settingsPath, JSON.stringify({ ignoredTopics: [{ chatId: group, topicId: 42 }] }));
    createTopicIsolationReader(() => settingsPath, () => undefined, (isolation) => kept.push(isolation))();
    assert.deepEqual(kept, [ignoring], 'handed over to be kept, once');

    fs.writeFileSync(settingsPath, '{ broken');
    resetInstanceSettingsCache();
    restoreTopicIsolation(settingsPath, kept[0]);
    const readAfterRestart = createTopicIsolationReader(() => settingsPath, () => undefined);
    assert.deepEqual(readAfterRestart(), ignoring);
    assert.equal(getTopicIsolationUnknownError(settingsPath), null, 'known, so the bot may start');
  });

  test('a broken file that names an isolation nobody ever read: the start is refused and says why; without the names it is not', () => {
    restoreTopicIsolation(settingsPath, null);
    for (const text of [brokenDevOnly, '{"ignoredTopics": [', '{"ignoredTopic": []}', '{"devOnlyTopics": {}}']) {
      fs.writeFileSync(settingsPath, text);
      resetInstanceSettingsCache();
      assert.match(getTopicIsolationUnknownError(settingsPath) ?? '', /settings\.json .*devOnlyTopic \/ ignoredTopics/, text);
    }
    // Kept as off by an earlier valid file: the broken setting is still one nobody read.
    restoreTopicIsolation(settingsPath, noTopicIsolation);
    assert.notEqual(getTopicIsolationUnknownError(settingsPath), null);
    fs.writeFileSync(settingsPath, '{"defaultEffort": "mid"}');
    resetInstanceSettingsCache();
    assert.equal(getTopicIsolationUnknownError(settingsPath), null);
    fs.writeFileSync(settingsPath, JSON.stringify({ devOnlyTopic: { chatId: group, topicId: 42 } }));
    resetInstanceSettingsCache();
    assert.equal(getTopicIsolationUnknownError(settingsPath), null, 'a valid file');
  });

  test('a setting tapped in Telegram over a broken file keeps the isolation in force', () => {
    fs.writeFileSync(settingsPath, JSON.stringify({ devOnlyTopic: { chatId: group, topicId: 42 } }));
    const read = createTopicIsolationReader(() => settingsPath, () => undefined);
    assert.deepEqual(read(), devOnly);
    fs.writeFileSync(settingsPath, '{ broken');
    resetInstanceSettingsCache();
    assert.equal(saveInstanceSettingsChange(settingsPath, { defaultEffort: 'high' }), null);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'high', devOnlyTopic: { chatId: group, topicId: 42 } });
    assert.deepEqual(read(), devOnly);
  });

  test('a setting tapped over a broken file whose isolation nobody read is not saved: the file stays for its author to fix', () => {
    fs.writeFileSync(settingsPath, brokenDevOnly);
    assert.equal(saveInstanceSettingsChange(settingsPath, { defaultEffort: 'high' }), 'EINVAL');
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), brokenDevOnly);
  });

  test('one line per broken state, true for every reader: the defaults apply, the isolation stays', () => {
    const lines: string[] = [];
    fs.writeFileSync(settingsPath, '{"defaultEffort": "mid"}');
    createTopicIsolationReader(() => settingsPath, (line) => lines.push(line))();
    createInstanceDefaultEffortReader(() => settingsPath, (line) => lines.push(line))();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /the built-in defaults apply until it is fixed; .*devOnlyTopic \/ ignoredTopics.* stay in force/);
  });
});

describe('the wiring in bot.ts', () => {
  test('the outgoing gate wraps the bot\'s client and every per-update client', () => {
    assert.match(botSource, /topicIsolationGate\.install\(bot\.telegram\);/);
    assert.match(botSource, /wireBotApiClient\(ctx\.telegram, telegramApiAgent\);\n {2}topicIsolationGate\.install\(ctx\.telegram\);/);
    assert.ok(botSource.indexOf('topicIsolationGate.install(bot.telegram)') < botSource.indexOf('if (!ENV.isTelegramServed) installTelegramCallGuard(bot.telegram);'), 'inside the call guard');
  });

  test('the inbound gate stops an update after the trace and before every handler', () => {
    const gateAt = botSource.indexOf('if (!topicIsolationGate.checkIsUpdateActive(ctx.update)) return;');
    assert.notEqual(gateAt, -1);
    assert.ok(botSource.indexOf('traceRecvUpdate({') < gateAt, 'after the trace records it');
    for (const later of ['await tryAutoPair(ctx);', 'await noteServedGroupSender(ctx);', 'bot.command(\'pair\'', 'bot.on(message(\'text\'), async (ctx) => {']) {
      assert.ok(gateAt < botSource.indexOf(later), later);
    }
  });

  test('every keyed Telegram primitive (send, edit, delete, pin, the status banner) skips a topic the instance does not serve', () => {
    assert.match(botSource, /const checkIsTelegramPrimitiveKey = createTelegramPrimitiveGuard\(console\.warn, checkIsTopicServed\);/);
    for (const name of ['updatePinnedStatus', 'pinThreadQuestion', 'editThreadMessageWithOutcome', 'deleteThreadMessageDetailed']) {
      assert.match(getFunctionBody(name), /checkIsTelegramPrimitiveKey\(key, '/, name);
    }
  });

  test('a topic the instance does not serve: no session is started or resumed, no prompt delivered or forwarded, no wake slot taken', () => {
    const ensureBody = getFunctionBody('ensureAgentSessionNow');
    assert.ok(ensureBody.indexOf('if (!checkIsTopicServed(key))') < ensureBody.indexOf('await waitForPendingRespawn(key);'), 'refused before anything else');
    assert.match(ensureBody, /if \(!checkIsTopicServed\(key\)\) \{\n[^\n]*\n\s*return \{ ok: false, reason: 'not-served', message: '' \};/);
    assert.match(getFunctionBody('deliverPromptOrBuffer'), /if \(!checkIsTopicServed\(key\)\) \{\n[^\n]*\n\s*return Promise\.resolve\('noSession'\);/);
    assert.match(getFunctionBody('forwardPromptToAgent'), /^[^]{0,400}if \(!checkIsTopicServed\(key\)\) \{\n[^\n]*\n\s*return 'noSession';/);
    assert.match(getFunctionBody('checkNeedsColdWakeSlot'), /if \(!checkIsTopicServed\(key\) \|\|/);
    assert.match(getFunctionBody('checkIsTopicServed'), /checkIsTopicActive\(readTopicIsolation\(\), getTelegramChatId\(key\), getTelegramThreadId\(key\)\)/);
  });

  test('due jobs, limit waits and idle compactions of such a topic are held, and its name is left alone', () => {
    assert.match(botSource, /checkIsHeld: \(job\) => !checkIsTopicServed\(keyFromString\(job\.threadKey\)\),/);
    assert.match(botSource, /unservedTopicHold: \{ checkIsServed: checkIsTopicServed, fire: \(key\) => \{ void fireApiRetry\(key\); \} \},/);
    assert.match(botSource, /new RequestWakeUpEngine\(\{[^]{0,4000}?\n {4}checkIsTopicServed,\n/);
    assert.match(botSource, /createCompaction\(\{[^]{0,4000}?\n {2}checkIsTopicServed,\n/);
    assert.match(botSource, /checkIsMarkableTopic: \(key\) => checkIsTelegramKey\(key\) && !checkIsGeneral\(key\) && checkIsTopicServed\(key\),/);
  });

  test('the boot restores the kept isolation, and refuses a broken file whose isolation nobody read, before anything acts', () => {
    const boot = botSource.slice(botSource.indexOf('export async function startBot('));
    const restoreAt = boot.indexOf('restoreTopicIsolation(getInstanceSettingsPath(), state.getTopicIsolationInForce());');
    const refusalAt = boot.indexOf('getTopicIsolationUnknownError(getInstanceSettingsPath())');
    assert.notEqual(restoreAt, -1);
    assert.ok(restoreAt < refusalAt && refusalAt < boot.indexOf('applyProcessTimezone('));
  });

  test('deletes made outside the send queue name their conversation', () => {
    assert.match(botSource, /export async function reconcileTransientFrames\([^]{0,1500}runAsConversationSend\(key, \(\) => deps\.deleteMessage\(/);
    assert.match(botSource, /deleteMessage: async \(key, messageId\) => \{ await runAsConversationSend\(key, \(\) => bot\.telegram\.deleteMessage\(/);
  });
});
