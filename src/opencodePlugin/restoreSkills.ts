/**
 * @description The loaded skills come back after every compaction, in full: a summary drops their text, and an agent that
 * works on without it no longer follows them. The restore is a message of its own right behind the summary
 * (`<conversation-checkpoint>`), in this and every later request, the next compaction's included, always the same text (the
 * provider's prompt cache holds it).
 *
 * The server shows a plugin only what came after the last checkpoint, so each compaction leaves a record of the skills that
 * were loaded when its summary was written. A conversation with no record (a fork, an import, one that moved to another server)
 * has the names its summary carries.
 */

import { logPluginError } from './logPluginError';
import type { JsonValue, ModelRequestEvent, PluginContext, RequestMessage, SessionMessage, SkillInfo } from './openCodeApi';
import { getGivenTwiceKey, getSkillsKey, getSkillsPrefix, getStorageKeys } from './sessionState';
import { parseCompactionLoadedSkills } from './skillsBlock';
import { buildSkillsRestoreText, openCodeSkillToolName, skillsRestoreTexts, type SkillsRestoreEntry } from './skillsRestoreText';

/** How the message that holds the earlier summary of a conversation begins. */
const checkpointOpening = '<conversation-checkpoint>';
const summaryPattern = /<summary>\n([\s\S]*?)\n<\/summary>/;
const skillToolName = 'skill';

export interface Checkpoint {
  /** Where it stands in the request. */
  index: number;
  /** The compaction that wrote it. */
  id: string | undefined;
  text: string;
}

export function findCheckpoint(messages: readonly RequestMessage[]): Checkpoint | undefined {
  for (const [index, message] of messages.entries()) {
    const text = typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? '').join('');
    if (text.startsWith(checkpointOpening)) return { index, id: message.id, text };
  }
  return undefined;
}

interface SkillTextRange {
  name: string;
  start: number;
  end: number;
}

/** What is kept of one compaction: the skills its summary was written with, newest first, and its restore once built. */
export interface SkillsRecord {
  names: string[];
  restoreText?: string;
  /** The skills whose text `restoreText` holds, and where in it. */
  fullTexts?: SkillTextRange[];
  /** A skill of this restore was found twice in a request, and said so once. */
  isGivenTwiceNoted?: boolean;
}

function readTextRange(value: JsonValue): SkillTextRange[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  const { name, start, end } = value;
  return typeof name === 'string' && typeof start === 'number' && typeof end === 'number' ? [{ name, start, end }] : [];
}

function readRecord(value: JsonValue | undefined): SkillsRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !Array.isArray(value.names)) return undefined;
  const { names, restoreText, fullTexts, isGivenTwiceNoted } = value;
  return {
    names: names.filter((name): name is string => typeof name === 'string'),
    ...(typeof restoreText === 'string' ? { restoreText } : {}),
    ...(Array.isArray(fullTexts) ? { fullTexts: fullTexts.flatMap(readTextRange) } : {}),
    ...(isGivenTwiceNoted === true ? { isGivenTwiceNoted } : {}),
  };
}

function writeRecord(context: PluginContext, key: string, record: SkillsRecord): Promise<void> {
  const { fullTexts, ...rest } = record;
  return context.storage.set(key, { ...rest, ...(fullTexts === undefined ? {} : { fullTexts: fullTexts.map((range) => ({ ...range })) }) });
}

/** @description The skills loaded in these messages (the tool, a skill message, a user's attachment), newest first. */
export function getLoadedSkillNames(messages: readonly SessionMessage[]): string[] {
  const names: string[] = [];
  const add = (name: string | undefined) => {
    if (name && !names.includes(name)) names.push(name);
  };
  for (const message of [...messages].reverse()) {
    if (message.type === 'skill') add(message.name ?? message.skill);
    if (message.type === 'user') {
      for (const skill of [...(message.skills ?? [])].reverse()) add(skill.name);
    }
    if (message.type !== 'assistant') continue;
    for (const part of [...(message.content ?? [])].reverse()) {
      if (part.type === 'tool' && part.name === skillToolName && part.state?.status === 'completed') add(part.state.metadata?.name ?? part.state.input?.id);
    }
  }
  return names;
}

/** @description The messages behind the compaction `checkpointId`; all of them when it is not among them. */
function getMessagesSince(messages: readonly SessionMessage[], checkpointId: string | undefined): SessionMessage[] {
  return messages.slice(messages.findIndex((message) => message.id === checkpointId) + 1);
}

async function listSkills(context: PluginContext, sessionId: string): Promise<SkillInfo[] | null> {
  try {
    const { data } = await context.skill.list();
    return data;
  } catch (error) {
    logPluginError(`the skills of ${sessionId} could not be listed`, error);
    return null;
  }
}

function createEntry(name: string, skills: readonly SkillInfo[] | null, input: { isInContext: (body: string) => boolean; isOnlyNamed: boolean }): SkillsRestoreEntry {
  const offered = skills?.find((skill) => skill.name === name);
  const skillFile = offered?.path || null;
  const baseDir = skillFile === null ? null : skillFile.slice(0, Math.max(skillFile.lastIndexOf('/'), 0)) || null;
  const located = { name, skillFile, baseDir };
  const body = offered?.content.trimEnd() ?? '';
  if (body !== '' && input.isInContext(body)) return { ...located, status: 'inContext', body: null };
  if (skills !== null && !offered) return { ...located, status: 'unavailable', body: null };
  if (body === '' || input.isOnlyNamed) return { ...located, status: 'loadWithTool', body: null };
  return { ...located, status: 'text', body };
}

function getFullTexts(entries: readonly SkillsRestoreEntry[], restoreText: string): SkillTextRange[] {
  return entries.flatMap(({ name, body }) => {
    if (body === null) return [];
    const start = restoreText.indexOf(body);
    return [{ name, start, end: start + body.length }];
  });
}

/** @description The texts a message shows the model: its own and those of its tool results. */
function getShownTexts(message: RequestMessage): string[] {
  if (typeof message.content === 'string') return [message.content];
  return message.content.flatMap(({ text, result }) => {
    if (text !== undefined) return [text];
    if (typeof result?.value === 'string') return [result.value];
    if (!Array.isArray(result?.value)) return [];
    return result.value.flatMap((part) => (typeof part === 'object' && part !== null && !Array.isArray(part) && typeof part.text === 'string' ? [part.text] : []));
  });
}

/** @description The restore of the checkpoint and the record it is kept in; the record is written when it changed. */
async function getRestore(context: PluginContext, sessionId: string, checkpoint: Checkpoint & { id: string }): Promise<SkillsRecord> {
  const key = getSkillsKey(sessionId, checkpoint.id);
  const storedValue = await context.storage.get(key);
  const record = readRecord(storedValue);
  if (record?.restoreText !== undefined) return record;
  const summary = summaryPattern.exec(checkpoint.text)?.[1] ?? '';
  const blockNames = parseCompactionLoadedSkills(summary) ?? [];
  const names = record?.names ?? blockNames;
  // With a record, a name that only the summary holds was never seen loaded: it is named, not given.
  const unrecordedNames = blockNames.filter((name) => !names.includes(name));
  const skills = await listSkills(context, sessionId);
  const messages = await context.session.context({ sessionID: sessionId });
  const loadedSince = getLoadedSkillNames(getMessagesSince(messages, checkpoint.id));
  const entries = [...names, ...unrecordedNames].map((name) => createEntry(name, skills, {
    // The server cuts a tool's output in the part it keeps beside the summary, so only the whole text counts.
    isInContext: (body) => loadedSince.includes(name) || checkpoint.text.includes(body),
    isOnlyNamed: unrecordedNames.includes(name),
  }));
  const restoreText = buildSkillsRestoreText(entries, skillsRestoreTexts, openCodeSkillToolName);
  // Without the list the restore only names the skills: built again at the next request.
  const built: SkillsRecord = { names, ...(skills === null ? {} : { restoreText, fullTexts: getFullTexts(entries, restoreText) }) };
  await writeRecord(context, key, built);
  return { ...built, restoreText };
}

/**
 * @description A skill given in full whose text also stands somewhere else behind the summary: the log, and a note for the bot.
 * It runs before every model call until something is found, so it reads only what the record and the request hold.
 */
async function noteSkillsGivenTwice(context: PluginContext, sessionId: string, compactionId: string, record: SkillsRecord, rest: readonly RequestMessage[]): Promise<void> {
  const { restoreText, fullTexts = [] } = record;
  if (restoreText === undefined || fullTexts.length === 0 || record.isGivenTwiceNoted) return;
  const shownTexts = rest.flatMap(getShownTexts);
  const twice = fullTexts.flatMap(({ name, start, end }) => {
    const body = restoreText.slice(start, end);
    return shownTexts.some((text) => text.includes(body)) ? [{ name, chars: body.length }] : [];
  });
  if (twice.length === 0) return;
  logPluginError(`${sessionId} was given these skills twice after a compaction: ${twice.map((skill) => `${skill.name} (${skill.chars} characters)`).join(', ')}`);
  await context.storage.set(getGivenTwiceKey(sessionId), { summaryId: compactionId, skills: twice });
  await writeRecord(context, getSkillsKey(sessionId, compactionId), { ...record, isGivenTwiceNoted: true });
}

/**
 * @description Put the restore of the request's checkpoint behind it; nothing to do before the first compaction. Never
 * fails the request: a restore that cannot be made is logged.
 */
export async function restoreSkills(context: PluginContext, event: ModelRequestEvent): Promise<void> {
  try {
    const checkpoint = findCheckpoint(event.messages);
    if (checkpoint?.id === undefined) return;
    const record = await getRestore(context, event.sessionID, { ...checkpoint, id: checkpoint.id });
    if (!record.restoreText) return;
    const rest = event.messages.slice(checkpoint.index + 1);
    event.messages.splice(checkpoint.index + 1, 0, { role: 'user', content: [{ type: 'text', text: record.restoreText }] });
    await noteSkillsGivenTwice(context, event.sessionID, checkpoint.id, record, rest);
  } catch (error) {
    logPluginError(`the loaded skills of ${event.sessionID} could not be restored`, error);
  }
}

/**
 * @description The record of the compaction that runs now: the skills loaded since the last checkpoint ahead of the ones
 * that checkpoint was written with. Every record but these two is dropped, whatever its id: a manual compaction that waited
 * behind an automatic one is older by its id than the checkpoint it runs on. Answers the names, newest first.
 */
export async function recordLoadedSkills(context: PluginContext, event: ModelRequestEvent, compactionId: string, messages: readonly SessionMessage[]): Promise<string[]> {
  const checkpoint = findCheckpoint(event.messages);
  const previousKey = checkpoint?.id === undefined ? undefined : getSkillsKey(event.sessionID, checkpoint.id);
  let previous: SkillsRecord | undefined;
  if (previousKey !== undefined) {
    const storedValue = await context.storage.get(previousKey);
    previous = readRecord(storedValue);
  }
  const names = getLoadedSkillNames(getMessagesSince(messages, checkpoint?.id));
  for (const name of previous?.names ?? []) {
    if (!names.includes(name)) names.push(name);
  }
  const currentKey = getSkillsKey(event.sessionID, compactionId);
  await writeRecord(context, currentKey, { names });
  if (previousKey === undefined) return names;
  const keys = await getStorageKeys(context, getSkillsPrefix(event.sessionID));
  for (const key of keys) {
    if (key !== previousKey && key !== currentKey) await context.storage.remove(key);
  }
  return names;
}
