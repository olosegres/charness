/**
 * @description Every compaction of the server, manual or automatic, gets our prompt in place of OpenCode's: the `compaction`
 * hook builds it, and it goes into the request on its way out: over HTTP (`http.request`), or into the model call of
 * `claude-agent`, which never goes through that hook.
 *
 * When it cannot be put in, a MANUAL compaction fails with our message and nothing is sent, so whoever asked for it learns
 * that its instruction did not arrive. An AUTOMATIC one goes out as OpenCode made it and the log says so: OpenCode repeats a
 * failed automatic compaction before every model call, so failing it would leave the session stuck. One exception: the
 * conversation cannot be read, so which of the two it is stays unknown, and an instruction waits ({@link readMessages}).
 */

import * as zlib from 'node:zlib';
import { claudeAgentProviderId } from './claudeAgentProvider';
import { getCompactionPrompts, type CompactionPrompt } from './compactionPrompts';
import { removeFormerLoginData } from './formerLoginData';
import { logPluginError } from './logPluginError';
import type { HttpRequestEvent, LanguageEvent, LanguageModel, LanguageModelCall, ModelRequestEvent, PluginContext, SessionMessage } from './openCodeApi';
import { createWithReplacedPrompt } from './replaceCompactionPrompt';
import { findCheckpoint, recordLoadedSkills, restoreSkills } from './restoreSkills';
import { checkIsSelfReviewOn, getInstructionKey, getInstructionPrefix, getStorageKeys } from './sessionState';
import { buildSummaryPrompt } from './summaryPrompt';

/** The headers of a `claude-agent` model call that say what it is for and whose it is. */
const claudeAgentKindHeader = 'x-opencode-claude-agent-kind';
const sessionIdHeader = 'x-opencode-session-id';
/** How a request signed with AWS keys begins its `authorization`: the signature covers the body, so it cannot be changed. */
const awsSignaturePrefix = 'AWS4-HMAC-SHA256';
/** Set on a wrapped model, so that a later build of the plugin does not wrap the wrapper. */
const wrappedModelKey = Symbol.for('charness.wrappedLanguageModel');

/**
 * @description The instruction stored for the compaction that runs now, taken out of the storage: the hook runs once for a
 * compaction, so what is stored is still waiting. The session's older ones go with it.
 */
async function takeInstruction(context: PluginContext, sessionId: string, compactionId: string): Promise<string | undefined> {
  const key = getInstructionKey(sessionId, compactionId);
  const instruction = await context.storage.get(key);
  if (typeof instruction !== 'string') return undefined;
  // Ids ascend and one manual compaction waits at a time, so an older one is left from a compaction that never ran. Only
  // done when this one has its own: an automatic compaction may run before a waiting manual one and has a newer id.
  const storedKeys = await getStorageKeys(context, getInstructionPrefix(sessionId));
  for (const storedKey of storedKeys) {
    if (storedKey <= key) await context.storage.remove(storedKey);
  }
  return instruction;
}

/**
 * @description The session's messages, or `null` (and a line in the log) when they cannot be read: which compaction runs is
 * not known then. An error instead while an instruction waits: it may be this compaction's and would be lost without a word.
 */
async function readMessages(context: PluginContext, sessionId: string): Promise<SessionMessage[] | null> {
  try {
    const messages = await context.session.context({ sessionID: sessionId });
    return messages;
  } catch (error) {
    const waitingKeys = await getStorageKeys(context, getInstructionPrefix(sessionId));
    if (waitingKeys.length > 0) throw new Error('Charness could not read the conversation to add the instruction given for its compaction', { cause: error });
    logPluginError(`the compaction prompt of ${sessionId} could not be built`, error);
    return null;
  }
}

/**
 * @description The `compaction` hook: the request gets the restore of the last checkpoint like every other (it is part of
 * what the provider has cached), the compaction's own record of loaded skills is written, and the prompt is left for the
 * request that follows.
 */
export async function handleCompaction(context: PluginContext, event: ModelRequestEvent): Promise<void> {
  const entry: CompactionPrompt = { reason: 'auto', prompt: null };
  // Before anything that can fail: a prompt never reaches a later compaction.
  getCompactionPrompts().set(event.sessionID, entry);
  const isUpdate = findCheckpoint(event.messages) !== undefined;
  await removeFormerLoginData(context, event);
  // First, so that the record below is made from the request as the server built it, plus the restore.
  await restoreSkills(context, event);
  const messages = await readMessages(context, event.sessionID);
  if (messages === null) return;
  try {
    const running = [...messages].reverse().find((message) => message.type === 'compaction' && message.status === 'running');
    entry.reason = running?.reason ?? 'auto';
    let instruction: string | undefined;
    let skillNames: string[] = [];
    if (running) {
      instruction = await takeInstruction(context, event.sessionID, running.id);
      skillNames = await recordLoadedSkills(context, event, running.id, messages);
    }
    const isSelfReviewOn = await checkIsSelfReviewOn(context, event.sessionID);
    entry.prompt = buildSummaryPrompt({ isUpdate, isSelfReviewOn, skillNames, instruction });
  } catch (error) {
    if (entry.reason === 'manual') throw new Error('Charness could not build the compaction prompt', { cause: error });
    logPluginError(`the compaction prompt of ${event.sessionID} could not be built`, error);
  }
}

/** @description Why a compaction goes on without our prompt: an error of a manual one, a line in the log of an automatic one. */
function reportPromptNotPut(sessionId: string, entry: CompactionPrompt, why: string): void {
  if (entry.reason === 'manual') throw new Error(`Charness could not put its compaction prompt into the request: ${why}`);
  logPluginError(`an automatic compaction of ${sessionId} goes out without the Charness prompt: ${why}`);
}

function decodeBody(bytes: Buffer, encoding: string | null): string {
  if (encoding === 'gzip') return zlib.gunzipSync(bytes).toString('utf8');
  if (encoding === 'zstd') return zlib.zstdDecompressSync(bytes).toString('utf8');
  if (encoding !== null && encoding !== 'identity') throw new Error(`a request body compressed as ${encoding}`);
  return bytes.toString('utf8');
}

function encodeBody(text: string, encoding: string | null): Buffer<ArrayBuffer> {
  if (encoding === 'gzip') return Buffer.from(zlib.gzipSync(text));
  if (encoding === 'zstd') return Buffer.from(zlib.zstdCompressSync(text));
  return Buffer.from(text);
}

/** @description The `http.request` hook: swaps OpenCode's prompt for ours in the body of a compaction request. */
export async function handleCompactionHttpRequest(event: HttpRequestEvent): Promise<void> {
  if (event.kind !== 'compaction') return;
  const entry = getCompactionPrompts().get(event.sessionID);
  if (!entry) {
    logPluginError(`a compaction request of ${event.sessionID} has no Charness prompt: its compaction hook did not run`);
    return;
  }
  const { request } = event;
  if (request.headers.get('authorization')?.startsWith(awsSignaturePrefix)) {
    logPluginError(`a compaction request of ${event.sessionID} is signed with AWS keys and keeps OpenCode's prompt`);
    return;
  }
  if (entry.prompt === null) {
    reportPromptNotPut(event.sessionID, entry, 'no prompt was built');
    return;
  }
  let replaced: { body: Buffer<ArrayBuffer> } | { why: string };
  try {
    const encoding = request.headers.get('content-encoding');
    const bytes = await request.clone().arrayBuffer();
    const body: object = JSON.parse(decodeBody(Buffer.from(bytes), encoding));
    const changed = createWithReplacedPrompt(body, entry.prompt);
    replaced = changed ? { body: encodeBody(JSON.stringify(changed), encoding) } : { why: 'the request holds no prompt of OpenCode' };
  } catch (error) {
    replaced = { why: error instanceof Error ? error.message : 'the request could not be read' };
  }
  if ('why' in replaced) {
    reportPromptNotPut(event.sessionID, entry, replaced.why);
    return;
  }
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  event.request = new Request(request.url, { method: request.method, headers, body: replaced.body, signal: request.signal });
}

/** @description The model call of a `claude-agent` compaction with our prompt; every other call as it is. */
function createCompactionCall(call: LanguageModelCall): LanguageModelCall {
  const sessionId = call.headers?.[sessionIdHeader];
  if (call.headers?.[claudeAgentKindHeader] !== 'compaction' || sessionId === undefined) return call;
  const entry = getCompactionPrompts().get(sessionId);
  if (!entry) {
    logPluginError(`a compaction call of ${sessionId} has no Charness prompt: its compaction hook did not run`);
    return call;
  }
  if (entry.prompt === null) {
    reportPromptNotPut(sessionId, entry, 'no prompt was built');
    return call;
  }
  const prompt = createWithReplacedPrompt(call.prompt, entry.prompt);
  if (!prompt) {
    reportPromptNotPut(sessionId, entry, 'the call holds no prompt of OpenCode');
    return call;
  }
  return { ...call, prompt };
}

/** @description The `language` hook of `claude-agent`: its model calls go through {@link createCompactionCall}. */
export function wrapClaudeAgentModel(event: LanguageEvent): void {
  const model: LanguageModel = event.language ?? event.sdk.languageModel(event.model.modelID ?? event.model.id);
  if (Reflect.get(model, wrappedModelKey)) return;
  event.language = new Proxy(model, {
    get(target, key) {
      if (key === wrappedModelKey) return true;
      // Async, so that a prompt that cannot be put in is a failed call, not an error of whoever builds it.
      if (key === 'doStream') return async (call: LanguageModelCall) => target.doStream(createCompactionCall(call));
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** @description Register the hooks that put our prompt into every compaction. */
export async function registerCompactionHooks(context: PluginContext): Promise<void> {
  await context.session.hook('context', async (event) => {
    await removeFormerLoginData(context, event);
    await restoreSkills(context, event);
  });
  await context.session.hook('compaction', (event) => handleCompaction(context, event));
  await context.session.hook('http.request', handleCompactionHttpRequest);
  await context.aisdk.hook('language', wrapClaudeAgentModel, { providerID: claudeAgentProviderId });
}
