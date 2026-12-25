/**
 * @description The person's own OpenCode config in a store of the bot's OpenCode 2 server, which reads none of their folders:
 * every store is given their instructions, agents, commands, skills and modes as links, and their `opencode.json` as a
 * rewritten copy, so an account works like their own OpenCode does. Planned before every look at a server ({@link
 * planOpenCodeV2UserConfig}: what it would write and a fingerprint of it), written before every start ({@link
 * installOpenCodeV2UserConfig}). A copy may hold the person's keys: it is private, written anew at each start and deleted
 * once its source is gone. OpenCode 1 plugins, tools and themes are not handed over.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeTextFileAtomically } from '../configDirFile';
import { dataDirFs } from '../dataDirFs';
import type { JsonValue } from '../opencodePlugin/openCodeApi';
import { listAllOpenCodeProviderKeyVariables, listOpenCodeProviderKeyVariables, type OpenCodeProfile } from '../utils/openCodeProfiles';
import { parseJsonWithComments } from '../utils/parseJsonWithComments';
import type { OpenCodeV2Store } from './storePaths';

type JsonObject = { [key: string]: JsonValue };

/** What of the person's config folder a store links to. */
const linkedNames = ['AGENTS.md', 'agent', 'agents', 'command', 'commands', 'skill', 'skills', 'mode', 'modes'] as const;
const configFileNames = ['opencode.json', 'opencode.jsonc'] as const;
/** The copy of the file `OPENCODE_CONFIG` names, handed to the server by that variable. */
const extraConfigCopyName = 'opencode-config.json';
const extraConfigVariable = 'OPENCODE_CONFIG';
const privateFileMode = 0o600;
const privateDirectoryMode = 0o700;
/** How far into a linked folder a change is looked for. */
const fingerprintDepth = 6;
const fingerprintEntryLimit = 5_000;

export interface OpenCodeV2UserConfig {
  /** Links of the store's config folder: `target` null = no link there. */
  links: Array<{ linkPath: string; target: string | null }>;
  /** The copies: `content` null = no copy there. */
  files: Array<{ filePath: string; content: string | null }>;
  /** What the server's environment gets for the copies. */
  environment: Record<string, string>;
  /** The key variables of the bot that the server keeps: those of no withheld provider. */
  keyVariables: Record<string, string>;
  /** Changes with everything the server reads of this: copies, linked files, kept keys. */
  fingerprint: string;
}

/**
 * @description The providers whose login must come from the store, never from a key lying around: a named account's own; on the
 * default store those `ACTIVE.json` lists as `signInFirst`.
 */
export function listOpenCodeV2WithheldProviders(profile: OpenCodeProfile | undefined, signInFirst: readonly string[]): readonly string[] {
  return profile ? [profile.provider] : signInFirst;
}

/** The person's global config folder, as their own OpenCode takes it. */
function getPersonConfigDirectory(env: NodeJS.ProcessEnv): string {
  if (env.OPENCODE_CONFIG_DIR) return path.resolve(env.OPENCODE_CONFIG_DIR);
  return path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config'), 'opencode');
}

/** What a tool server of the person's finds as it would under their own OpenCode, not the store's folders and secrets. */
function getToolServerEnvironment(env: NodeJS.ProcessEnv): JsonObject {
  const home = env.HOME || os.homedir();
  const getFolder = (name: string, fallback: string) => env[name] || path.join(home, fallback);
  return {
    XDG_DATA_HOME: getFolder('XDG_DATA_HOME', '.local/share'),
    XDG_CONFIG_HOME: getFolder('XDG_CONFIG_HOME', '.config'),
    XDG_STATE_HOME: getFolder('XDG_STATE_HOME', '.local/state'),
    XDG_CACHE_HOME: getFolder('XDG_CACHE_HOME', '.cache'),
    TMPDIR: env.TMPDIR || os.tmpdir(),
    OPENCODE_PASSWORD: '',
    OPENCODE_DB: '',
  };
}

function checkIsJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every string of `value` with its `{file:relative}` made absolute: in the copy, `sourceDirectory` is no longer where it lies. */
function updateFileReferences(value: JsonValue, sourceDirectory: string): JsonValue {
  if (typeof value === 'string') {
    return value.replace(/\{file:([^}]+)\}/g, (match, file: string) =>
      (file.startsWith('~') || path.isAbsolute(file) ? match : `{file:${path.join(sourceDirectory, file)}}`));
  }
  if (Array.isArray(value)) return value.map((entry) => updateFileReferences(entry, sourceDirectory));
  if (!checkIsJsonObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, updateFileReferences(entry, sourceDirectory)]));
}

/**
 * A relative instruction file means one of the project (OpenCode resolves it there). One that lies beside the config is named
 * by its whole path too: the person wrote it there for every project.
 */
function getInstructionEntries(entry: JsonValue, sourceDirectory: string): JsonValue[] {
  if (typeof entry !== 'string' || entry.startsWith('~') || path.isAbsolute(entry) || /^https?:\/\//.test(entry)) return [entry];
  const segments = entry.split('/');
  const globIndex = segments.findIndex((segment) => /[*?{[]/.test(segment));
  const literal = segments.slice(0, globIndex === -1 ? segments.length : globIndex).filter((segment) => segment !== '.' && segment !== '');
  const isBesideConfig = literal.length > 0 && fs.existsSync(path.join(sourceDirectory, ...literal));
  return isBesideConfig ? [entry, path.join(sourceDirectory, entry)] : [entry];
}

/** A local tool server's entry with the person's folders and no secret of the server, where it sets none of them itself. */
function updateToolServer(entry: JsonValue, environment: JsonObject): JsonValue {
  if (!checkIsJsonObject(entry) || !Array.isArray(entry.command)) return entry;
  return { ...entry, environment: { ...environment, ...(checkIsJsonObject(entry.environment) ? entry.environment : {}) } };
}

function updateToolServers(servers: JsonObject, environment: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(servers).map(([name, entry]) => [name, updateToolServer(entry, environment)]));
}

/** The provider entry without the key written in it: that provider's login is the store's. */
function removeProviderKey(entry: JsonValue): JsonValue {
  if (!checkIsJsonObject(entry)) return entry;
  return Object.fromEntries(Object.entries(entry).map(([name, value]) => {
    if ((name !== 'options' && name !== 'settings') || !checkIsJsonObject(value)) return [name, value];
    return [name, Object.fromEntries(Object.entries(value).filter(([option]) => option !== 'apiKey'))];
  }));
}

/** The person's config as the copy holds it (both config shapes: `provider` / `providers`, `mcp` / `mcp.servers`). */
function buildConfigCopy(config: JsonObject, sourceDirectory: string, env: NodeJS.ProcessEnv, withheldProviders: readonly string[]): JsonObject {
  const absolute = updateFileReferences(config, sourceDirectory);
  const copy: JsonObject = checkIsJsonObject(absolute) ? { ...absolute } : {};
  // OpenCode 1 plugins: the server cannot run them.
  delete copy.plugin;
  if (Array.isArray(copy.instructions)) copy.instructions = copy.instructions.flatMap((entry) => getInstructionEntries(entry, sourceDirectory));
  for (const section of ['provider', 'providers']) {
    const providers = copy[section];
    if (!checkIsJsonObject(providers)) continue;
    copy[section] = Object.fromEntries(Object.entries(providers).map(([id, entry]) => [id, withheldProviders.includes(id) ? removeProviderKey(entry) : entry]));
  }
  if (checkIsJsonObject(copy.mcp)) {
    const environment = getToolServerEnvironment(env);
    const { servers } = copy.mcp;
    copy.mcp = checkIsJsonObject(servers) && !Array.isArray(servers.command)
      ? { ...copy.mcp, servers: updateToolServers(servers, environment) }
      : updateToolServers(copy.mcp, environment);
  }
  return copy;
}

/** The copy of the config file `source`; `null` when there is none, or it cannot be read as a config (said, not copied). */
function readConfigCopy(source: string, env: NodeJS.ProcessEnv, withheldProviders: readonly string[]): string | null {
  let config: JsonValue;
  try {
    config = parseJsonWithComments(fs.readFileSync(source, 'utf8'));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      // The message of a parse fault quotes the file, which may hold a key.
      console.warn(`[OpenCode 2] ${source} cannot be read as a config and is not handed to the server`);
    }
    return null;
  }
  if (!checkIsJsonObject(config)) return null;
  return JSON.stringify(buildConfigCopy(config, path.dirname(source), env, withheldProviders), null, 2);
}

/** Name, size and time of every file a link leads to, so a change of one is a change of the server's settings. */
function listLinkedFiles(target: string): string[] {
  const entries: string[] = [];
  const visit = (file: string, depth: number): void => {
    if (entries.length >= fingerprintEntryLimit) return;
    let stats: fs.Stats;
    try {
      stats = fs.statSync(file);
    } catch {
      return;
    }
    if (!stats.isDirectory()) {
      entries.push(`${file} ${stats.size} ${stats.mtimeMs}`);
      return;
    }
    if (depth >= fingerprintDepth) return;
    let names: string[];
    try {
      names = fs.readdirSync(file).sort();
    } catch {
      return;
    }
    for (const name of names) visit(path.join(file, name), depth + 1);
  };
  visit(target, 0);
  return entries;
}

/** @description What `store` is to hold of the person's config, for a server that keeps no key of `withheldProviders`. */
export function planOpenCodeV2UserConfig(store: OpenCodeV2Store, env: NodeJS.ProcessEnv, withheldProviders: readonly string[]): OpenCodeV2UserConfig {
  const sourceDirectory = getPersonConfigDirectory(env);
  const directory = path.join(store.config, 'opencode');
  const links = linkedNames.map((name) => {
    const target = path.join(sourceDirectory, name);
    return { linkPath: path.join(directory, name), target: fs.existsSync(target) ? target : null };
  });
  const files = configFileNames.map((name) => ({
    filePath: path.join(directory, name),
    content: readConfigCopy(path.join(sourceDirectory, name), env, withheldProviders),
  }));
  const extraSource = env[extraConfigVariable];
  const extra = {
    filePath: path.join(store.config, extraConfigCopyName),
    content: extraSource ? readConfigCopy(path.resolve(extraSource), env, withheldProviders) : null,
  };
  const environment: Record<string, string> = extra.content === null ? {} : { [extraConfigVariable]: extra.filePath };
  const withheld = new Set(withheldProviders.flatMap((provider) => listOpenCodeProviderKeyVariables(provider, null, env)));
  const keyVariables = Object.fromEntries(listAllOpenCodeProviderKeyVariables(env).sort().flatMap((name) => {
    const value = env[name];
    return value === undefined || withheld.has(name) ? [] : [[name, value]];
  }));
  const allFiles = [...files, extra];
  const linkedFiles = links.flatMap((link) => (link.target === null ? [] : listLinkedFiles(link.target)));
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([allFiles.map((file) => file.content), linkedFiles, Object.entries(keyVariables)]))
    .digest('hex');
  return { links, files: allFiles, environment, keyVariables, fingerprint };
}

/** A link of the store's: only a link is ever replaced or removed, never a folder of its own, and never what one points to. */
function updateLink(linkPath: string, target: string | null): void {
  const existing = fs.lstatSync(linkPath, { throwIfNoEntry: false });
  if (existing && !existing.isSymbolicLink()) {
    if (target !== null) console.warn(`[OpenCode 2] ${linkPath} is not the bot's link and is left as it is`);
    return;
  }
  if (existing && target !== null && fs.readlinkSync(linkPath) === target) return;
  if (existing) dataDirFs.unlinkSync(linkPath);
  if (target !== null) dataDirFs.symlinkSync(target, linkPath);
}

/** @description Write `config` into its store; what has no source any more is removed. */
export function installOpenCodeV2UserConfig(store: OpenCodeV2Store, config: OpenCodeV2UserConfig): void {
  dataDirFs.mkdirSync(path.join(store.config, 'opencode'), { recursive: true, mode: privateDirectoryMode });
  for (const { linkPath, target } of config.links) updateLink(linkPath, target);
  for (const { filePath, content } of config.files) {
    if (content === null) dataDirFs.rmSync(filePath, { force: true });
    else writeTextFileAtomically(filePath, content, privateFileMode);
  }
}
