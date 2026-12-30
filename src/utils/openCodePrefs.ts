/**
 * @description A topic's saved OpenCode `/model` and `/effort` picks, one file of each in `DATA_DIR`, shared by both OpenCode
 * backends (`adapters/openCodeAdapter.ts`, `openCodeV2/openCodeV2Adapter.ts`), so a pick holds across the move between them.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkMayWriteAt, dataDirFs } from '../dataDirFs';
import { keyToString, type SessionKey } from '../sessionKey';
import { resolveDataDir } from '../state';
import { openCodeModelPrefsFileName } from '../topicChoices';

/**
 * Persist per-thread model selection so it survives bot restarts.
 * Stored in `DATA_DIR` (resolved via `resolveDataDir()` for parity with
 * `state.json` and the Claude adapter) as a JSON map keyed by serialised
 * `SessionKey`: `{ "<chatId>:<threadId>": "provider/model" }` (plan §10.3, D22).
 *
 * Audit S3 / #9: previous fallback chain `DATA_DIR || HOME || /tmp` drifted
 * from `state.ts:resolveDataDir`, which uses `~/.charness` when
 * `DATA_DIR` is unset. Two bots on one host sharing a Linux user would have
 * stored prefs in `$HOME/.opencode-model-prefs.json` and silently collided.
 *
 * Older versions of the bot used `{ "<userId>": "provider/model" }`. Those
 * entries are silently ignored after the 2.0 upgrade — users can re-select
 * their model via `/model`; we deliberately don't try to migrate (one of two
 * adapters, easy to recover, not worth the migration complexity).
 */
const modelStateFile = path.join(resolveDataDir(), openCodeModelPrefsFileName);

/** The model a topic with no record of its own takes: its choice, else General's (`bot.ts` registers the reader). */
let readInheritedModel: ((key: SessionKey) => string | null) | null = null;

export function registerInheritedOpenCodeModelReader(reader: (key: SessionKey) => string | null): void {
  readInheritedModel = reader;
}

/** The model of the conversation a new one takes the place of (`openCodeHandover.ts`; `bot.ts` registers the reader). */
let readFormerModel: ((key: SessionKey) => string | null) | null = null;

/** Whether there was such a conversation and nobody knows its model. */
let readIsFormerModelUnknown: ((key: SessionKey) => boolean) | null = null;

export function registerFormerOpenCodeModelReader(reader: (key: SessionKey) => string | null, checkIsUnknown: ((key: SessionKey) => boolean) | null = null): void {
  readFormerModel = reader;
  readIsFormerModelUnknown = checkIsUnknown;
}

/**
 * @description The model the topic's conversation last ran on OpenCode 1, while the one that takes its place has not begun. The new
 * session starts on it, not on the server's default: that may be a provider the person would pay with another key.
 */
export function loadFormerModel(key: SessionKey): { providerID: string; modelID: string } | null {
  return splitModelLabel(readFormerModel?.(key) ?? null);
}

/** @description Whether the topic's conversation on OpenCode 1 ran a model that nobody knows, while the one that takes its place has not begun. */
export function checkIsFormerModelUnknown(key: SessionKey): boolean {
  return readIsFormerModelUnknown?.(key) ?? false;
}

function splitModelLabel(label: string | null): { providerID: string; modelID: string } | null {
  const idx = label?.indexOf('/') ?? -1;
  return label !== null && idx > 0 ? { providerID: label.slice(0, idx), modelID: label.slice(idx + 1) } : null;
}

/** The model the topic runs, else the one it would: the recorded one, else the one it takes from its choice or General. */
export function loadSavedModel(key: SessionKey): { providerID: string; modelID: string } | null {
  return splitModelLabel(loadRecordedModel(key) ?? readInheritedModel?.(key) ?? null);
}

/** The `provider/model` recorded for the topic itself, or `null`. */
export function loadRecordedModel(key: SessionKey): string | null {
  try {
    if (!fs.existsSync(modelStateFile)) return null;
    const data = JSON.parse(fs.readFileSync(modelStateFile, 'utf-8'));
    const saved = data[keyToString(key)] as string | undefined;
    return saved || null;
  } catch (e) {
    // Audit S15: surface and archive a corrupt prefs file so the next
    // save can start clean; previous silent return left users wondering
    // why /model selections didn't stick across restarts.
    console.error(`[OpenCode] loadSavedModel failed:`, e instanceof Error ? e.message : e);
    if (fs.existsSync(modelStateFile) && checkMayWriteAt(modelStateFile)) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      try { dataDirFs.renameSync(modelStateFile, `${modelStateFile}.corrupted-${ts}`); }
      catch (re) { console.warn(`[OpenCode] archive of corrupt prefs failed:`, re); }
    }
    return null;
  }
}

/**
 * @description Every topic's saved `provider/model` pick (`/model`) with the topic's key string (`keyToString`), most recently
 * written last — the «recently used» hint the fallback-chain draft (`utils/fallbackChain.ts`) reads; the caller pairs each with
 * the login the topic runs on. Legacy numeric-user entries and malformed values are skipped; an unreadable file is an empty list.
 */
export function listSavedOpenCodeModelPicks(): Array<{ keyString: string; label: string }> {
  try {
    if (!fs.existsSync(modelStateFile)) return [];
    const data = JSON.parse(fs.readFileSync(modelStateFile, 'utf-8')) as Record<string, unknown>;
    return Object.entries(data).flatMap(([keyString, label]) => (keyString.includes(':') && typeof label === 'string' && label.indexOf('/') > 0 ? [{ keyString, label }] : []));
  } catch {
    return [];
  }
}

export function clearModelPref(key: SessionKey): void {
  try {
    if (!fs.existsSync(modelStateFile)) return;
    const data = JSON.parse(fs.readFileSync(modelStateFile, 'utf-8'));
    if (!(keyToString(key) in data)) return;
    delete data[keyToString(key)];
    if (!checkMayWriteAt(modelStateFile)) return;
    dataDirFs.writeFileSync(modelStateFile, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error(`[OpenCode] Failed to clear model pref:`, e instanceof Error ? e.message : e);
  }
}

export function saveModelPref(key: SessionKey, label: string): void {
  try {
    let data: Record<string, string> = {};
    if (fs.existsSync(modelStateFile)) {
      data = JSON.parse(fs.readFileSync(modelStateFile, 'utf-8'));
    }
    data[keyToString(key)] = label;
    if (!checkMayWriteAt(modelStateFile)) return;
    dataDirFs.writeFileSync(modelStateFile, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error(`[OpenCode] Failed to save model pref:`, e instanceof Error ? e.message : e);
  }
}

/**
 * @description Per-thread OpenCode effort (variant) selection. Plan
 * 2026-05-30-effort-command, D6 — mirrors the model-prefs pattern above
 * exactly: same DATA_DIR placement, same `{ "<chatId>:<threadId>": "<level>" }`
 * shape, same corrupt-file archive behaviour.
 *
 * Effort is applied **per-prompt** as the model
 * `variant` (OpenCode 1: on the prompt body; OpenCode 2: on the session's model). Persisting it here means the choice
 * survives bot restarts and re-attached SSE sessions.
 */
const effortStateFile = path.join(resolveDataDir(), '.opencode-effort-prefs.json');

function loadEffortPrefs(): Record<string, string> {
  try {
    if (!fs.existsSync(effortStateFile)) return {};
    const raw = fs.readFileSync(effortStateFile, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch (e) {
    console.error(`[OpenCode] loadEffortPrefs failed:`, e instanceof Error ? e.message : e);
    if (fs.existsSync(effortStateFile) && checkMayWriteAt(effortStateFile)) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      try { dataDirFs.renameSync(effortStateFile, `${effortStateFile}.corrupted-${ts}`); }
      catch (re) { console.warn(`[OpenCode] archive of corrupt effort prefs failed:`, re); }
    }
    return {};
  }
}

export function loadSavedEffort(key: SessionKey): string | null {
  const prefs = loadEffortPrefs();
  return prefs[keyToString(key)] ?? null;
}

export function saveEffortPref(key: SessionKey, level: string): void {
  try {
    const data = loadEffortPrefs();
    data[keyToString(key)] = level;
    if (!checkMayWriteAt(effortStateFile)) return;
    dataDirFs.writeFileSync(effortStateFile, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error(`[OpenCode] Failed to save effort pref:`, e instanceof Error ? e.message : e);
  }
}

export function clearEffortPref(key: SessionKey): void {
  try {
    const data = loadEffortPrefs();
    if (!(keyToString(key) in data)) return;
    delete data[keyToString(key)];
    if (!checkMayWriteAt(effortStateFile)) return;
    dataDirFs.writeFileSync(effortStateFile, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error(`[OpenCode] Failed to clear effort pref:`, e instanceof Error ? e.message : e);
  }
}
