/**
 * @description MCP-config plumbing for the Claude CLI.
 *
 * Claude resolves MCP servers from four places:
 *   1. `~/.claude/settings.json` — user level, picked up automatically.
 *   2. `${DATA_DIR}/mcp.json` — group level (this instance), passed via
 *      `--mcp-config` so two bot instances under the same Linux user can
 *      have different MCP fleets.
 *   3. `${workDir}/.mcp.json` — project level, picked up automatically
 *      from cwd.
 *   4. `${DATA_DIR}/threads/<key>.json` — optional per-thread override,
 *      passed via a second `--mcp-config`.
 *
 * Plan §19.1 / §19.7 / D25-D33.
 *
 * This module owns three responsibilities:
 *   - **`${VAR}` expansion**. Claude CLI does NOT shell-expand placeholders
 *     inside `--mcp-config` JSON (plan §13.18, T2), so the bot resolves
 *     them itself against `process.env` and writes the expanded copy to a
 *     short-lived tmp file (mode 0600) before passing the tmp path to
 *     Claude.
 *   - **The bot's own server name**. The bot's MCP server is registered as
 *     `charness` ({@link schedulerMcpServerName}); an operator entry of that name
 *     in the group or thread file is left out of the copy Claude gets.
 *   - **Lifecycle**. Tmp files are stable per SessionKey (one for group
 *     scope, one for thread scope), so multiple `startSession` calls don't
 *     pile up junk. `cleanupMcpTempFiles` is called from
 *     `claudeCliAdapter.stopSession` to remove them once the session ends.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { SessionKey } from './sessionKey';
import { keyToString } from './sessionKey';
import { buildClaudeSchedulerMcpConfig, schedulerMcpServerName } from './scheduler/injection';
import { checkIsRecord } from './utils/checkIsRecord';
import { dataDirFs } from './dataDirFs';

/** The platform whose sessions keep the user's and project's own MCP servers. */
const telegramPlatform = 'telegram';
/** Claude Code: use only the `--mcp-config` files, ignore every other MCP configuration. */
const strictMcpConfigFlag = '--strict-mcp-config';

export interface PrepareMcpOptions {
  key: SessionKey;
  dataDir: string;
}

/**
 * @description Recursively replace `${VAR}` placeholders in every *string*
 * value of a JSON-shaped value. Unknown env-vars are left as-is — that lets
 * a half-configured environment surface the placeholder verbatim instead of
 * silently substituting empty strings (which often pass auth checks).
 *
 * Only the `${VAR}` form is supported; `$VAR` is intentionally ignored
 * because it'd false-match shell substitutions baked into command strings
 * (e.g. `bash -c '$HOME/...'`).
 */
export function expandEnvVars<T>(node: T): T {
  if (typeof node === 'string') {
    // Only the uppercase `${VAR}` form is recognised — matches POSIX env-var
    // convention and dodges false matches inside command strings that
    // happen to contain `${path}`-shaped placeholders for downstream tools.
    return node.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (m, name) => {
      const value = process.env[name];
      return value !== undefined ? value : m;
    }) as unknown as T;
  }
  if (Array.isArray(node)) {
    return node.map(expandEnvVars) as unknown as T;
  }
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] = expandEnvVars(v);
    }
    return out as unknown as T;
  }
  return node;
}

/**
 * The files whose entry of the bot's name was already reported: every session start reads the operator's files again, and one line
 * per file for the life of the process is enough to tell the operator to rename the server.
 */
const reportedBotNameFiles = new Set<string>();

/**
 * @description The bot owns the MCP server name {@link schedulerMcpServerName}: an operator's entry of that name is left out of the
 * copy handed to Claude, so the bot's own registration is the only one the agent sees whatever order the CLI merges the files in.
 * The warning (once per file per process) names the file and the server, never a value of the entry (it may hold a token).
 */
function getWithoutBotServer(config: unknown, sourcePath: string): unknown {
  if (!checkIsRecord(config) || !checkIsRecord(config.mcpServers) || !(schedulerMcpServerName in config.mcpServers)) {
    return config;
  }
  if (!reportedBotNameFiles.has(sourcePath)) {
    reportedBotNameFiles.add(sourcePath);
    console.warn(
      `[mcp] ${sourcePath}: the server name "${schedulerMcpServerName}" belongs to the bot, so that entry is left out — rename it to keep your server`,
    );
  }
  const otherServers = Object.fromEntries(Object.entries(config.mcpServers).filter(([name]) => name !== schedulerMcpServerName));
  return { ...config, mcpServers: otherServers };
}

/**
 * @description Read a JSON file, apply `${VAR}` expansion and write the
 * expanded copy to a sibling tmp path with `0600` perms. The tmp directory
 * is created with `0700` so other users on the same host can't sniff
 * secrets even briefly.
 *
 * Returns the absolute tmp path on success, `null` if the source file
 * doesn't exist (legitimate — the operator just hasn't configured this
 * level), or if parsing failed (we surface a console warning rather than
 * propagating, so a broken config can't gate the whole agent start).
 */
function writeExpandedTmp(sourcePath: string, tmpPath: string): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(sourcePath, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    console.warn(`[mcp] cannot read ${sourcePath}:`, e);
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    console.warn(`[mcp] invalid JSON in ${sourcePath}, skipping:`, e);
    return null;
  }

  const expanded = getWithoutBotServer(expandEnvVars(parsed), sourcePath);
  dataDirFs.mkdirSync(path.dirname(tmpPath), { recursive: true, mode: 0o700 });
  // Truncating write into a fixed per-key path: one tmp file per (key,
  // scope) means a second startSession overwrites the previous one rather
  // than piling up junk. `chmodSync` immediately after the write tightens
  // perms in case the umask widened the openSync mode.
  try {
    const fd = dataDirFs.openSync(tmpPath, 'w', 0o600);
    try { dataDirFs.writeFileSync(fd, JSON.stringify(expanded)); }
    finally { fs.closeSync(fd); }
    dataDirFs.chmodSync(tmpPath, 0o600);
  } catch (e) {
    console.warn(`[mcp] cannot write tmp ${tmpPath}:`, e);
    return null;
  }
  return tmpPath;
}

function groupMcpSource(dataDir: string): string {
  return path.join(dataDir, 'mcp.json');
}

function threadMcpSource(dataDir: string, key: SessionKey): string {
  return path.join(dataDir, 'threads', `${keyToString(key)}.json`);
}

function groupMcpTmp(dataDir: string, key: SessionKey): string {
  return path.join(dataDir, 'tmp', `mcp-${keyToString(key)}-group.json`);
}

function threadMcpTmp(dataDir: string, key: SessionKey): string {
  return path.join(dataDir, 'tmp', `mcp-${keyToString(key)}-thread.json`);
}

/**
 * Bot-OWNED scheduler MCP config tmp (plan S6). A third `--mcp-config` whose
 * contents the bot generates from {@link buildClaudeSchedulerMcpConfig} — it
 * never touches the user's group/thread files. Distinct per-key filename so a
 * second startSession overwrites rather than piling up, matching the group/
 * thread tmp convention.
 */
function schedulerMcpTmp(dataDir: string, key: SessionKey): string {
  return path.join(dataDir, 'tmp', `mcp-${keyToString(key)}-scheduler.json`);
}

/**
 * @description Write an already-built JSON config object to a bot-owned tmp with
 * the same `0700` dir / `0600` file conventions as {@link writeExpandedTmp}. No
 * `${VAR}` expansion: the bot generated this object itself (the only `${VAR}`
 * concern is user-authored configs). Returns the tmp path, or `null` if the write
 * failed (a broken scheduler config must never gate the agent start).
 */
function writeGeneratedTmp(config: unknown, tmpPath: string): string | null {
  dataDirFs.mkdirSync(path.dirname(tmpPath), { recursive: true, mode: 0o700 });
  try {
    const fd = dataDirFs.openSync(tmpPath, 'w', 0o600);
    try { dataDirFs.writeFileSync(fd, JSON.stringify(config)); }
    finally { fs.closeSync(fd); }
    dataDirFs.chmodSync(tmpPath, 0o600);
  } catch (e) {
    console.warn(`[mcp] cannot write tmp ${tmpPath}:`, e);
    return null;
  }
  return tmpPath;
}

/**
 * @description Build the `--mcp-config <path>` argument pairs to interleave
 * into the Claude CLI invocation for a fresh or resumed session. Returns
 * an empty array when neither group nor thread level has a config — claude
 * will then rely solely on the auto-loaded user + project files, which is
 * the right default for a bot that hasn't been configured with bespoke
 * tooling yet.
 *
 * The user-config reads are sync (`fs.*Sync`) on purpose — both source files
 * combined are kept under a few KB by design. The function is async only to
 * await the bot's scheduler MCP config (plan S6), which mints a scope token via
 * the persisted HMAC secret. When scheduler injection is inert (S8 not wired)
 * {@link buildClaudeSchedulerMcpConfig} returns `null`, so the output is
 * byte-identical to the pre-scheduler behavior — only the user's group/thread
 * configs are emitted.
 *
 * A session of any platform but Telegram starts with `--strict-mcp-config`
 * (Jira connector plan J2, D17): it gets exactly the configs passed here — the
 * bot's MCP plus the operator's `DATA_DIR/mcp.json` and
 * `DATA_DIR/threads/<key>.json` — and nothing from the user or project MCP
 * config, whose servers reach other tenants under the operator's own keys. It
 * also drops the claude.ai account connectors (J3b, R8 — probed on Claude Code
 * 2.1.287: the `system/init` `mcp_servers` listed three `claude.ai …` connectors
 * without it and none with it), so no further switch is needed.
 */
export async function prepareMcpFlags(opts: PrepareMcpOptions): Promise<string[]> {
  const flags: string[] = opts.key.platform === telegramPlatform ? [] : [strictMcpConfigFlag];

  const groupPath = writeExpandedTmp(
    groupMcpSource(opts.dataDir),
    groupMcpTmp(opts.dataDir, opts.key),
  );
  if (groupPath) flags.push('--mcp-config', groupPath);

  const threadPath = writeExpandedTmp(
    threadMcpSource(opts.dataDir, opts.key),
    threadMcpTmp(opts.dataDir, opts.key),
  );
  if (threadPath) flags.push('--mcp-config', threadPath);

  // Bot-generated scheduler MCP config: NEVER touches the user's files. Inert
  // (null) until S8 configures injection — then a third `--mcp-config` carrying
  // the thread-scoped token reaches Claude.
  const schedulerConfig = await buildClaudeSchedulerMcpConfig(opts.key);
  if (schedulerConfig) {
    const schedulerPath = writeGeneratedTmp(
      schedulerConfig,
      schedulerMcpTmp(opts.dataDir, opts.key),
    );
    if (schedulerPath) flags.push('--mcp-config', schedulerPath);
  }

  return flags;
}

/**
 * @description Remove the tmp MCP files we wrote for this thread. Called
 * from `claudeCliAdapter.stopSession` so secrets don't linger after the
 * session ends. Missing files are silently ignored — `stopSession` may run
 * for a thread that never had MCP configured.
 */
export function cleanupMcpTempFiles(opts: PrepareMcpOptions): void {
  for (const tmp of [
    groupMcpTmp(opts.dataDir, opts.key),
    threadMcpTmp(opts.dataDir, opts.key),
    schedulerMcpTmp(opts.dataDir, opts.key),
  ]) {
    try { dataDirFs.unlinkSync(tmp); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[mcp] failed to remove ${tmp}:`, e);
      }
    }
  }
}
