import type { SessionKey } from '../sessionKey';
import type { ClaudeHandshakeModels } from '../utils/claudeModelVersions';

/**
 * @description The Claude config directory a conversation's NEXT process must start with — the resolved
 * account profile's directory (`utils/claudeProfiles.ts`), or `null` for the default profile (nothing set,
 * the CLI uses `~/.claude`). Read by both Claude adapters at every spawn (start, resume, model/effort
 * re-spawn); registered by the bot at boot through `registerClaudeConfigDirReader` (same late-wiring idiom
 * as the session launch defaults). Until it is registered, every process runs on the default profile.
 */
export type ClaudeConfigDirReader = (key: SessionKey) => string | null;

/** A `rate_limit_event` a json-stream session reported, attributed to the config directory it runs under. */
export interface ClaudeRateLimitEvent {
  /** `allowed` / `allowed_warning` / `rejected` (the CLI's status for the request). */
  status: string | null;
  /** The window the status is about (`five_hour`, `seven_day`, …) and its reset instant. */
  rateLimitType: string | null;
  resetsAtMs: number | null;
  /** `rate_limit_info.unifiedWindows`, every window the frame carried (`utilization` 0..1). */
  windows: Array<{ name: string; utilization: number; resetsAtMs: number | null }>;
}

/**
 * @description Where the json-stream adapter reports a session's `rate_limit_event` frames — the bot folds
 * them into the usage snapshot of the profile that owns `configDir` (`null` = the default profile;
 * `utils/claudeUsageRefresher.ts`). Registered at boot through `registerClaudeRateLimitSink`.
 */
export type ClaudeRateLimitSink = (configDir: string | null, event: ClaudeRateLimitEvent) => void;

/** A json-stream turn's cost report (`result.total_cost_usd`), for the spend of an account billed to API credits. */
export interface ClaudeTurnCostReport {
  /** The conversation the process runs (`--session-id` / `--resume`). */
  sessionId: string;
  /** `total_cost_usd`: the CONVERSATION's running cost (Claude Code restores it on `--resume`). */
  totalCostUsd: number;
  /** On the first turn of a process the bot started: the running cost it started from (`0` for a new conversation, the
   *  total a resume restored from the transcript); `null` on every later turn and for an adopted process. */
  startCostUsd: number | null;
  /** The turn ended on an error (a refused request, a used-up balance). */
  isError: boolean;
}

/**
 * @description Where the json-stream adapter reports every turn's cost, attributed to the topic and to the config
 * directory the process runs under (`null` = the default profile) — the bot turns it into an API account's spend
 * (`utils/claudeApiSpend.ts`). Registered at boot through `registerClaudeTurnCostSink`.
 */
export type ClaudeTurnCostSink = (key: SessionKey, configDir: string | null, report: ClaudeTurnCostReport) => void;

/**
 * @description Where the json-stream adapter reports what every start of Claude Code said of its models, by the config directory the
 * process runs under (`null` = the default profile) — the model screens show it (`src/claudeModels.ts`). Registered at boot through
 * `registerClaudeModelsSink`.
 */
export type ClaudeModelsSink = (configDir: string | null, started: ClaudeHandshakeModels) => void;

/** The payload of the `claudeModelRejected` event: Claude Code does not run the model a conversation was started with. */
export interface ClaudeModelRejection {
  /** The config directory the process runs under (`null` = the default profile). */
  configDir: string | null;
  /** The model the process was started with. */
  model: string;
  /** The model Claude Code started in its place, saying nothing (a retired version); `null`: the request was refused (no such model, or no access). */
  actualModel: string | null;
}

/** What a live Claude session reports about the account it runs on and whether it matches the topic's pick. */
export type ClaudeConfigDirApplyResult =
  /** No live process for the key: the next resume reads the reader by itself. */
  | 'inactive'
  /** The running process already uses the resolved directory. */
  | 'unchanged'
  /** The process was re-spawned (same conversation) under the resolved directory. */
  | 'respawned'
  /** The process works; the switch is applied once its turn ends. */
  | 'deferred';
