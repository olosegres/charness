/**
 * @description Plan §11 Этап 7 / R2 — gating + thread-routing rules.
 *
 * Every test feeds a plain-object stand-in for `ctx.chat` / `ctx.message`
 * into `resolveThreadKey` and asserts on the returned key (or `null`).
 * The pure module has no Telegraf or ENV dependency, so these tests run
 * in microseconds and stay deterministic regardless of state.json.
 *
 * Coverage matrix (plan §8 + §4.3):
 *   - Forum supergroup with matching group id     → key
 *   - Forum supergroup with mismatched group id   → null
 *   - Supergroup but `is_forum=false`             → null
 *   - Private chat                                → null
 *   - Group (non-supergroup)                      → null
 *   - General topic, message_thread_id missing    → threadId = 1
 *   - General topic, message_thread_id = 1        → threadId = 1
 *   - Topic message, is_topic_message = true      → threadId = N
 *   - Reply-thread (thread_id set, is_topic_message=false) → null
 *   - Callback-query: route from cb.message       → key
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  resolveThreadKey,
  resolveDmThreadKey,
  resolveThreadKeyForMode,
  checkIsDmThreadKey,
  resolvePairingCandidate,
  getPairingRefusal,
  type PairingAuthorityProbes,
  checkIsGeneralTopic,
  checkIsChatMode,
  checkIsPrivateChatMainKey,
  getOwnPrivateChatKey,
  createPrivateChatKey,
  resolveOperatorPrivateChatKey,
  GENERAL_THREAD_ID,
  DM_GENERAL_THREAD_ID,
  type SurfaceRouting,
} from '../threadRouting';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';

const ALLOWED = -1001234567890;
const ALLOWED_USER = 555;
/** In DM mode the owner's private-chat id IS the owner's user id. */
const OWNER_USER_ID = 7000001;

test('R2: GENERAL_THREAD_ID constant is 1 (Telegram contract)', () => {
  // The General topic id is baked into Telegram's protocol; if this
  // ever changes we'd corrupt every persisted binding.
  assert.equal(GENERAL_THREAD_ID, 1);
});

test('R2: forum supergroup with matching id resolves a key', () => {
  const key = resolveThreadKey(
    {
      chat: { id: ALLOWED, type: 'supergroup', is_forum: true },
      message: { message_thread_id: 42, is_topic_message: true },
    },
    ALLOWED,
  );
  assert.deepEqual(key, makeTelegramKey(ALLOWED, 42));
});

test('R2: forum supergroup with mismatched id is rejected', () => {
  const key = resolveThreadKey(
    {
      chat: { id: -1009999999999, type: 'supergroup', is_forum: true },
      message: { message_thread_id: 42, is_topic_message: true },
    },
    ALLOWED,
  );
  assert.equal(key, null);
});

test('R2: supergroup without is_forum is rejected (no topics → no threads)', () => {
  const key = resolveThreadKey(
    {
      chat: { id: ALLOWED, type: 'supergroup', is_forum: false },
      message: { message_thread_id: 42, is_topic_message: true },
    },
    ALLOWED,
  );
  assert.equal(key, null);
});

test('R2: private chat is rejected (the bot is forum-only)', () => {
  const key = resolveThreadKey(
    {
      chat: { id: 12345, type: 'private' },
      message: {},
    },
    ALLOWED,
  );
  assert.equal(key, null);
});

test('R2: plain group (not supergroup) is rejected', () => {
  const key = resolveThreadKey(
    {
      chat: { id: -42, type: 'group' },
      message: {},
    },
    ALLOWED,
  );
  assert.equal(key, null);
});

test('R2: undefined chat is rejected (defensive)', () => {
  const key = resolveThreadKey(
    {
      chat: undefined,
      message: { message_thread_id: 42, is_topic_message: true },
    },
    ALLOWED,
  );
  assert.equal(key, null);
});

test('R2: General topic with NO message_thread_id resolves to threadId=1', () => {
  // Some Telegram clients omit `message_thread_id` for messages in General.
  // Plan §4.3 point 3: normalise both forms to 1.
  const key = resolveThreadKey(
    {
      chat: { id: ALLOWED, type: 'supergroup', is_forum: true },
      message: {},
    },
    ALLOWED,
  );
  assert.deepEqual(key, makeTelegramKey(ALLOWED, 1));
  assert.equal(checkIsGeneralTopic(key!), true);
});

test('R2: General topic with explicit message_thread_id=1 also resolves to threadId=1', () => {
  const key = resolveThreadKey(
    {
      chat: { id: ALLOWED, type: 'supergroup', is_forum: true },
      message: { message_thread_id: 1, is_topic_message: true },
    },
    ALLOWED,
  );
  assert.deepEqual(key, makeTelegramKey(ALLOWED, 1));
});

test('R2: a reply in General is in General, though its update carries a thread id', () => {
  // The thread id of such a reply is the root of its reply chain: it is no topic (`is_topic_message` is not set), so the
  // message must not be routed to a topic of that id — and not dropped either: General talks to an agent.
  for (const isTopicMessage of [false, undefined]) {
    const key = resolveThreadKey(
      {
        chat: { id: ALLOWED, type: 'supergroup', is_forum: true },
        message: { message_thread_id: 99, is_topic_message: isTopicMessage },
      },
      ALLOWED,
    );
    assert.deepEqual(key, makeTelegramKey(ALLOWED, 1));
  }
});

test('R2: callback-query routes via callbackQueryMessage when ctx.message is absent', () => {
  // Telegraf delivers callback-button presses with no top-level
  // `ctx.message`; the originating message lives under `ctx.callbackQuery.message`.
  const key = resolveThreadKey(
    {
      chat: { id: ALLOWED, type: 'supergroup', is_forum: true },
      message: undefined,
      callbackQueryMessage: { message_thread_id: 42, is_topic_message: true },
    },
    ALLOWED,
  );
  assert.deepEqual(key, makeTelegramKey(ALLOWED, 42));
});

test('R2: checkIsGeneralTopic returns true only for threadId=1', () => {
  assert.equal(checkIsGeneralTopic(makeTelegramKey(ALLOWED, 1)), true);
  assert.equal(checkIsGeneralTopic(makeTelegramKey(ALLOWED, 2)), false);
  assert.equal(checkIsGeneralTopic(makeTelegramKey(ALLOWED, 42)), false);
});

// ─── auto-pairing decision (STRUCTURAL only) ────────────────────────────
//
// The actor's authority — they must be a creator/administrator of the group —
// is no longer part of this pure helper; it's verified asynchronously by the
// caller via `getChatAdministrators` (see bot.ts `checkIsForumAdmin`). So these
// tests cover structural eligibility only.

const forumChat = { id: ALLOWED, type: 'supergroup', is_forum: true };

test('pair: forum supergroup with no id yet → pairs that chat', () => {
  const id = resolvePairingCandidate({
    chat: forumChat,
    currentGroupId: null,
    isEnvLocked: false,
  });
  assert.equal(id, ALLOWED);
});

test('pair: env-locked id never pairs (env wins)', () => {
  const id = resolvePairingCandidate({
    chat: forumChat,
    currentGroupId: null,
    isEnvLocked: true,
  });
  assert.equal(id, null);
});

test('pair: already-paired (currentGroupId set) does not auto-pair again', () => {
  const id = resolvePairingCandidate({
    chat: { id: -1009999999999, type: 'supergroup', is_forum: true },
    currentGroupId: ALLOWED,
    isEnvLocked: false,
  });
  assert.equal(id, null);
});

test('pair: non-forum supergroup is rejected', () => {
  const id = resolvePairingCandidate({
    chat: { id: ALLOWED, type: 'supergroup', is_forum: false },
    currentGroupId: null,
    isEnvLocked: false,
  });
  assert.equal(id, null);
});

test('pair: private chat is rejected', () => {
  const id = resolvePairingCandidate({
    chat: { id: ALLOWED_USER, type: 'private' },
    currentGroupId: null,
    isEnvLocked: false,
  });
  assert.equal(id, null);
});

test('pair: undefined chat is rejected (defensive)', () => {
  const id = resolvePairingCandidate({
    chat: undefined,
    currentGroupId: null,
    isEnvLocked: false,
  });
  assert.equal(id, null);
});

// ─── who may pair (getPairingRefusal) ───────────────────────────────────
//
// Anyone can make a group, add the bot and be that group's creator: administering the group to pair is never enough.

const ownerId = 111;
const strangerId = 222;
const currentGroupId = -1001111111111;
const otherGroupId = -1002222222222;

/** Probes that answer as given and record which ones the rule asked. */
function createPairingProbes(answers: { isTargetAdmin: boolean; isCurrentCreator: boolean; isCurrentGroupUnreadable?: boolean }): { probes: PairingAuthorityProbes; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    probes: {
      checkIsTargetGroupAdmin: async () => {
        asked.push('targetAdmin');
        return answers.isTargetAdmin;
      },
      readCurrentGroupCreatorship: async () => {
        asked.push('currentCreator');
        if (answers.isCurrentGroupUnreadable) return 'unreadable';
        return answers.isCurrentCreator ? 'creator' : 'notCreator';
      },
    },
  };
}

test('pair authority with an owner: the owner alone — a first pairing and a move alike; an admin of the new group is not enough', async () => {
  const everything = { isTargetAdmin: true, isCurrentCreator: true };
  for (const current of [null, currentGroupId]) {
    const stranger = createPairingProbes(everything);
    assert.equal(await getPairingRefusal({ ownerUserId: ownerId, senderId: strangerId, currentGroupId: current, targetGroupId: otherGroupId }, stranger.probes), 'notOwner');
    assert.deepEqual(stranger.asked, [], 'decided before any Telegram read');
    const owner = createPairingProbes(everything);
    assert.equal(await getPairingRefusal({ ownerUserId: ownerId, senderId: ownerId, currentGroupId: current, targetGroupId: otherGroupId }, owner.probes), null);
  }
  const ownerNotAdmin = createPairingProbes({ isTargetAdmin: false, isCurrentCreator: true });
  assert.equal(await getPairingRefusal({ ownerUserId: ownerId, senderId: ownerId, currentGroupId: null, targetGroupId: otherGroupId }, ownerNotAdmin.probes), 'notAdmin', 'the bot serves the admins of the group it pairs');
});

test('pair authority without an owner: the first pairing by an admin of that group; a move only by the creator of the group served now', async () => {
  const firstByAdmin = createPairingProbes({ isTargetAdmin: true, isCurrentCreator: false });
  assert.equal(await getPairingRefusal({ ownerUserId: null, senderId: strangerId, currentGroupId: null, targetGroupId: otherGroupId }, firstByAdmin.probes), null);
  assert.deepEqual(firstByAdmin.asked, ['targetAdmin']);

  const moveByStranger = createPairingProbes({ isTargetAdmin: true, isCurrentCreator: false });
  assert.equal(await getPairingRefusal({ ownerUserId: null, senderId: strangerId, currentGroupId, targetGroupId: otherGroupId }, moveByStranger.probes), 'notCurrentCreator');

  const moveByCreator = createPairingProbes({ isTargetAdmin: true, isCurrentCreator: true });
  assert.equal(await getPairingRefusal({ ownerUserId: null, senderId: ownerId, currentGroupId, targetGroupId: otherGroupId }, moveByCreator.probes), null);

  const moveByCreatorNotAdmin = createPairingProbes({ isTargetAdmin: false, isCurrentCreator: true });
  assert.equal(await getPairingRefusal({ ownerUserId: null, senderId: ownerId, currentGroupId, targetGroupId: otherGroupId }, moveByCreatorNotAdmin.probes), 'notAdmin');

  const servedGroupGone = createPairingProbes({ isTargetAdmin: true, isCurrentCreator: false, isCurrentGroupUnreadable: true });
  assert.equal(await getPairingRefusal({ ownerUserId: null, senderId: ownerId, currentGroupId, targetGroupId: otherGroupId }, servedGroupGone.probes), 'currentGroupUnreadable', 'a served group that cannot be read moves for nobody — and says so, not «you are not its creator»');

  const sameGroup = createPairingProbes({ isTargetAdmin: true, isCurrentCreator: false });
  assert.equal(await getPairingRefusal({ ownerUserId: null, senderId: strangerId, currentGroupId, targetGroupId: currentGroupId }, sameGroup.probes), null, '/pair in the group served already moves nothing');
  assert.deepEqual(sameGroup.asked, ['targetAdmin']);
});

// ─── DM-mode key resolution (P1+P2 foundation) ──────────────────────────
//
// `resolveDmThreadKey` is the owner-gated key resolver for the DM surface. It
// is the load-bearing decision for DM access control: the SAME equality both
// gates the chat (only the owner's private chat) and identifies the owner
// (the private-chat id equals the owner user id). These tests prove a wrong
// user / wrong chat type → null (no access), and the owner's DM → a key, plus
// the DM "General" normalisation (no message_thread_id → 0).

const ownerDmChat = { id: OWNER_USER_ID, type: 'private' };

test('DM: owner private chat with a topic thread → key (chatId=ownerId)', () => {
  const key = resolveDmThreadKey(
    { chat: ownerDmChat, message: { message_thread_id: 500001 } },
    OWNER_USER_ID,
  );
  assert.deepEqual(key, makeTelegramKey(OWNER_USER_ID, 500001));
});

test('DM: owner private chat with NO message_thread_id → General (threadId=0)', () => {
  const key = resolveDmThreadKey({ chat: ownerDmChat, message: {} }, OWNER_USER_ID);
  assert.deepEqual(key, makeTelegramKey(OWNER_USER_ID, DM_GENERAL_THREAD_ID));
  assert.equal(DM_GENERAL_THREAD_ID, 0);
  assert.equal(checkIsGeneralTopic(key!, 'dm'), true);
});

test('DM: a DIFFERENT user’s private chat is rejected (owner gating)', () => {
  // Any user can DM a bot — only the configured owner is allowed. The chat id
  // of a non-owner DM is that user’s id, which must not equal OWNER_USER_ID.
  const key = resolveDmThreadKey(
    { chat: { id: 999, type: 'private' }, message: {} },
    OWNER_USER_ID,
  );
  assert.equal(key, null);
});

test('DM: a supergroup update is rejected in DM mode (private-only)', () => {
  const key = resolveDmThreadKey(
    {
      chat: { id: ALLOWED, type: 'supergroup', is_forum: true },
      message: { message_thread_id: 42, is_topic_message: true },
    },
    OWNER_USER_ID,
  );
  assert.equal(key, null);
});

test('DM: undefined chat is rejected (defensive)', () => {
  const key = resolveDmThreadKey({ chat: undefined, message: {} }, OWNER_USER_ID);
  assert.equal(key, null);
});

test('DM: callback-query routes via callbackQueryMessage when ctx.message is absent', () => {
  const key = resolveDmThreadKey(
    {
      chat: ownerDmChat,
      message: undefined,
      callbackQueryMessage: { message_thread_id: 500001 },
    },
    OWNER_USER_ID,
  );
  assert.deepEqual(key, makeTelegramKey(OWNER_USER_ID, 500001));
});

// ─── mode-aware checkIsGeneralTopic ─────────────────────────────────────

test('checkIsGeneralTopic: General marker is 1 in group mode, 0 in DM mode', () => {
  // Group surface: threadId 1 is General, 0 is not.
  assert.equal(checkIsGeneralTopic(makeTelegramKey(ALLOWED, 1), 'group'), true);
  assert.equal(checkIsGeneralTopic(makeTelegramKey(ALLOWED, 0), 'group'), false);
  // DM surface: threadId 0 is General, 1 is not.
  assert.equal(checkIsGeneralTopic(makeTelegramKey(OWNER_USER_ID, 0), 'dm'), true);
  assert.equal(checkIsGeneralTopic(makeTelegramKey(OWNER_USER_ID, 1), 'dm'), false);
  // Default mode is group → unchanged for existing callers/tests.
  assert.equal(checkIsGeneralTopic(makeTelegramKey(ALLOWED, 1)), true);
});

// ─── CHAT_MODE validation guard ─────────────────────────────────────────

test('checkIsChatMode accepts only the three known surfaces', () => {
  assert.equal(checkIsChatMode('group'), true);
  assert.equal(checkIsChatMode('dm'), true);
  assert.equal(checkIsChatMode('both'), true);
  assert.equal(checkIsChatMode('supergroup'), false);
  assert.equal(checkIsChatMode('DM'), false); // case-sensitive, mirrors env intent
  assert.equal(checkIsChatMode(''), false);
});

// ─── CHAT_MODE=both — per-chat discriminator + bi-surface resolution ─────
//
// `both` serves the owner DM AND the group from ONE instance, decided per chat.
// `checkIsDmThreadKey` is the discriminator (a DM key's chatId is the owner id);
// `resolveThreadKeyForMode` is the composition `bot.ts:getThreadKey` delegates
// to. These tests pin: owner private → DM key, group → group key, foreign
// private → null, and that a DM-inert `both` skips the owner-DM resolver. The
// `dm`/`group` legs must stay byte-for-byte the single-resolver behaviour.

const ownerDmPrivateChat = { id: OWNER_USER_ID, type: 'private' };
const servedGroupChat = { id: ALLOWED, type: 'supergroup', is_forum: true };

const bothRouting: SurfaceRouting = {
  mode: 'both',
  ownerUserId: OWNER_USER_ID,
  allowedGroupId: ALLOWED,
  isDmSurfaceActive: true,
};
/** `both` with no OWNER_USER_ID configured → DM surface inert (group-only). */
const bothInertRouting: SurfaceRouting = {
  mode: 'both',
  ownerUserId: NaN,
  allowedGroupId: ALLOWED,
  isDmSurfaceActive: false,
};

test('checkIsDmThreadKey: owner chat id → true, group/foreign chat id → false', () => {
  assert.equal(checkIsDmThreadKey(makeTelegramKey(OWNER_USER_ID, 0), OWNER_USER_ID, true), true);
  assert.equal(checkIsDmThreadKey(makeTelegramKey(ALLOWED, 1), OWNER_USER_ID, true), false);
  assert.equal(checkIsDmThreadKey(makeTelegramKey(999, 0), OWNER_USER_ID, true), false);
});

test('checkIsDmThreadKey: inert DM surface → always false (group-only both)', () => {
  // Even the owner's own chat id is NOT a DM key when the surface is inert —
  // and with no owner configured the id is NaN, which never matches anyway.
  assert.equal(checkIsDmThreadKey(makeTelegramKey(OWNER_USER_ID, 0), OWNER_USER_ID, false), false);
  assert.equal(checkIsDmThreadKey(makeTelegramKey(OWNER_USER_ID, 0), NaN, false), false);
});

test('both: owner private chat resolves to a DM key (chatId = owner id)', () => {
  const key = resolveThreadKeyForMode(
    { chat: ownerDmPrivateChat, message: { message_thread_id: 500001 } },
    bothRouting,
  );
  assert.deepEqual(key, makeTelegramKey(OWNER_USER_ID, 500001));
  // The resolved key reads back as a DM key via the discriminator.
  assert.equal(checkIsDmThreadKey(key!, OWNER_USER_ID, true), true);
});

test('both: the served group resolves to a group key (chatId = group id)', () => {
  const key = resolveThreadKeyForMode(
    { chat: servedGroupChat, message: { message_thread_id: 42, is_topic_message: true } },
    bothRouting,
  );
  assert.deepEqual(key, makeTelegramKey(ALLOWED, 42));
  assert.equal(checkIsDmThreadKey(key!, OWNER_USER_ID, true), false);
});

test('a tap whose update does not name its topic resolves to no conversation — never to General or the private chat\'s main thread', () => {
  // Telegram's stand-in for a message it no longer hands over carries the chat and the message id only.
  const callbackQueryMessage = { message_thread_id: undefined, is_topic_message: undefined };
  assert.equal(resolveThreadKeyForMode({ chat: servedGroupChat, callbackQueryMessage, isTopicUnknown: true }, bothRouting), null);
  assert.equal(resolveThreadKeyForMode({ chat: ownerDmPrivateChat, callbackQueryMessage, isTopicUnknown: true }, bothRouting), null);
  // The same fields on a message Telegram does hand over are General's: there the missing topic says so.
  assert.deepEqual(resolveThreadKeyForMode({ chat: servedGroupChat, callbackQueryMessage, isTopicUnknown: false }, bothRouting), makeTelegramKey(ALLOWED, GENERAL_THREAD_ID));
  assert.deepEqual(resolveThreadKeyForMode({ chat: ownerDmPrivateChat, callbackQueryMessage, isTopicUnknown: false }, bothRouting), makeTelegramKey(OWNER_USER_ID, DM_GENERAL_THREAD_ID));
});

test('both: a foreign private chat is dropped (owner gating) — never a group key', () => {
  // A non-owner DM: the owner-DM resolver rejects it (id mismatch) and the group
  // resolver rejects it (not a supergroup) → null. No leak onto either surface.
  const key = resolveThreadKeyForMode(
    { chat: { id: 999, type: 'private' }, message: {} },
    bothRouting,
  );
  assert.equal(key, null);
});

test('both: DM-inert skips the owner-DM resolver — the owner private chat is dropped', () => {
  // With the DM surface inert, an update in the owner's private chat must NOT
  // resolve to a DM key; the group resolver rejects the private chat → null.
  const key = resolveThreadKeyForMode(
    { chat: ownerDmPrivateChat, message: { message_thread_id: 500001 } },
    bothInertRouting,
  );
  assert.equal(key, null);
});

test('both: DM-inert still serves the group', () => {
  const key = resolveThreadKeyForMode(
    { chat: servedGroupChat, message: { message_thread_id: 7, is_topic_message: true } },
    bothInertRouting,
  );
  assert.deepEqual(key, makeTelegramKey(ALLOWED, 7));
});

test('regression — dm mode: only the owner-DM resolver runs (group update dropped)', () => {
  const dmRouting: SurfaceRouting = {
    mode: 'dm',
    ownerUserId: OWNER_USER_ID,
    allowedGroupId: ALLOWED,
    isDmSurfaceActive: true,
  };
  // Owner DM → key.
  assert.deepEqual(
    resolveThreadKeyForMode({ chat: ownerDmPrivateChat, message: {} }, dmRouting),
    makeTelegramKey(OWNER_USER_ID, DM_GENERAL_THREAD_ID),
  );
  // A group update in dm mode → null (no group surface).
  assert.equal(
    resolveThreadKeyForMode(
      { chat: servedGroupChat, message: { message_thread_id: 42, is_topic_message: true } },
      dmRouting,
    ),
    null,
  );
});

test('regression — group mode: only the group resolver runs (owner DM dropped)', () => {
  const groupRouting: SurfaceRouting = {
    mode: 'group',
    ownerUserId: NaN,
    allowedGroupId: ALLOWED,
    isDmSurfaceActive: false,
  };
  // Group update → key.
  assert.deepEqual(
    resolveThreadKeyForMode(
      { chat: servedGroupChat, message: { message_thread_id: 42, is_topic_message: true } },
      groupRouting,
    ),
    makeTelegramKey(ALLOWED, 42),
  );
  // The owner's private chat in group mode → null (no DM surface).
  assert.equal(
    resolveThreadKeyForMode({ chat: ownerDmPrivateChat, message: {} }, groupRouting),
    null,
  );
});

test('private chats: the main thread of ANY person\'s chat is the DM main thread (no topic to name), a group topic and a DM forum topic are not', () => {
  assert.equal(checkIsPrivateChatMainKey(makeTelegramKey(OWNER_USER_ID, DM_GENERAL_THREAD_ID)), true, 'the owner\'s DM');
  assert.equal(checkIsPrivateChatMainKey(makeTelegramKey(7654321, DM_GENERAL_THREAD_ID)), true, 'another person\'s chat with the bot');
  assert.equal(checkIsPrivateChatMainKey(makeTelegramKey(ALLOWED, GENERAL_THREAD_ID)), false, 'the group\'s General');
  assert.equal(checkIsPrivateChatMainKey(makeTelegramKey(ALLOWED, 42)), false, 'a group topic');
  assert.equal(checkIsPrivateChatMainKey(makeTelegramKey(OWNER_USER_ID, 5)), false, 'a topic of the owner\'s DM has a thread to name');
  assert.equal(checkIsPrivateChatMainKey({ platform: 'jira', space: 'PROJ', thread: 'PROJ-1' }), false, 'a conversation of another platform answers, never throws');
  assert.deepEqual(createPrivateChatKey(7654321), makeTelegramKey(7654321, DM_GENERAL_THREAD_ID));
});

test('resolveOperatorPrivateChatKey: the operator\'s private chat, only when the DM surface is served and General\'s notice does not go there already', () => {
  const ownerUserId = 7654321;
  const groupGeneral = makeTelegramKey(-1001111111111, GENERAL_THREAD_ID);
  const ownerGeneral = makeTelegramKey(ownerUserId, DM_GENERAL_THREAD_ID);
  assert.deepEqual(resolveOperatorPrivateChatKey({ isDmSurfaceActive: true, ownerUserId, generalKey: groupGeneral }), ownerGeneral, 'CHAT_MODE=both with a group: the private chat is a second place to tell them');
  assert.deepEqual(resolveOperatorPrivateChatKey({ isDmSurfaceActive: true, ownerUserId, generalKey: null }), ownerGeneral, 'no General to post in: the private chat still reaches them');
  assert.equal(resolveOperatorPrivateChatKey({ isDmSurfaceActive: true, ownerUserId, generalKey: ownerGeneral }), null, 'CHAT_MODE=dm: the notice to General IS the private chat — not told twice');
  assert.equal(resolveOperatorPrivateChatKey({ isDmSurfaceActive: false, ownerUserId, generalKey: groupGeneral }), null, 'CHAT_MODE=group: the DM surface is not served, a button there would be refused');
  assert.equal(resolveOperatorPrivateChatKey({ isDmSurfaceActive: false, ownerUserId: Number.NaN, generalKey: groupGeneral }), null, 'no OWNER_USER_ID');
  assert.equal(resolveOperatorPrivateChatKey({ isDmSurfaceActive: true, ownerUserId: Number.NaN, generalKey: groupGeneral }), null, 'no owner to write to, whatever the surface says');
});

test('getOwnPrivateChatKey: only a group admin in a private chat that is their own gets its key', () => {
  const adminIds = new Set(['424242', '434343']);
  const ownChat = { chatType: 'private', chatId: 434343, userId: 434343, adminIds };
  assert.deepEqual(getOwnPrivateChatKey(ownChat), makeTelegramKey(434343, DM_GENERAL_THREAD_ID));
  assert.equal(getOwnPrivateChatKey({ ...ownChat, userId: 555555 }), null, 'a tap on a message of someone else\'s chat (the chat id is not the sender\'s)');
  assert.equal(getOwnPrivateChatKey({ ...ownChat, chatId: 555555, userId: 555555 }), null, 'a person who is no admin of the group');
  assert.equal(getOwnPrivateChatKey({ ...ownChat, chatType: 'supergroup' }), null, 'a group chat is not a private one');
  assert.equal(getOwnPrivateChatKey({ ...ownChat, chatType: undefined }), null);
  assert.equal(getOwnPrivateChatKey({ ...ownChat, chatId: undefined }), null);
  assert.equal(getOwnPrivateChatKey({ ...ownChat, userId: undefined }), null);
  assert.equal(getOwnPrivateChatKey({ ...ownChat, adminIds: new Set() }), null, 'no admins known');
});
