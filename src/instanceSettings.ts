import * as fs from 'fs';
import * as os from 'os';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  assertMayWriteConfigDirFile,
  createConfigFileLoader,
  getConfigDirFilePath,
  writeJsonFileAtomically,
  type ConfigFileLoad,
  type ConfigValidation,
} from './configDirFile';
import { getCaughtErrnoCode } from './utils/errnoCode';
import { claudeEffortLevels, claudeWorkerEffortLevels, type ClaudeEffortLevel } from './effortLevels';
import { claudeModelAliasRe, parseOpenCodeModelLabel } from './utils/fallbackChain';
import { workerRoleIds, type WorkerRoleId, type WorkerRoleValue, type WorkerRolesSetting } from './utils/workerRoles';
import { botSkillsSettingValues, type BotSkillsSetting } from './utils/botSkillsSetting';
import { taskAgentsMaxConcurrentUpperBound } from './trackers/taskAgentLimit';
import { hubHostSchema, hubPortSchema } from './runners/hubIds';
import type { HubAddress } from './runners/hubAddress';
import { autoUpdateModes, defaultAutoUpdateMode, defaultWhatsNew, type AutoUpdateMode, type UpdateSettings } from './selfUpdate/updateModes';
import { checkIsLimitReminderChoice, limitReminderChoices, type LimitReminderChoice } from './limitNotes/reminderChoices';
import { todoReminderDefaultMinutes, type TodoReminderSettings } from './todos/nag';
import { questionWaitChoices, type QuestionWaitChoice } from './utils/questionWaitChoices';
import { checkIsQuestionWithdrawHours } from './utils/questionWithdrawHours';
import type { TopicStatusPrefs } from './utils/topicIndicatorPlan';
import { checkIsTopicIsolationOn, noTopicIsolation, type TopicIsolation, type TopicRef } from './utils/topicIsolation';
import { defaultUserIdleCompactionMinutes, maxContextCapTokens, maxUserIdleCompactionMinutes, minContextCapTokens } from './utils/compactOnIdle';

/**
 * @description The instance-wide settings: ONE JSON file, `settings.json`, in the charness config directory
 * (beside the instance's real `.env`, like `stt.json`). `/effort` in the General topic writes it; an operator may
 * hand-edit it and the next read sees the edit (the load is cached by file stamp, no restart). More instance
 * settings will move here later; today it holds `defaultEffort`, `autoUpdate`, `whatsNew`, `botSkills` (whether the bot's
 * own skills reach the agents: the way an instance without General sets it), `taskAgents` (the cap on tracker task agents
 * running at once — the way an instance without General sets it — and `projectBalance`, the per-project balancer of the wait list,
 * set in General's `/task_agents` or by hand), `questionWait` (`/question_wait`; nothing reads it any more, an agent never waits on its question), `topicStatus` (which status marks and counts the topic list shows after a topic's name — the instance default a topic's own set overrides), `todo` (the shared todo lists: on / off and the
 * staleness reminder's interval — also the way an instance without General sets them), `limitReminders` (how often an agent
 * that launches workers is told where the account limits stand: General's interval, the one a topic's own choice overrides) and
 * `runnerHost` (the address paired runners dial, chosen once in `/runners`), `workerRoles` (the bot's default CLI, model and
 * effort per worker role, `/workers` — only the roles the operator changed, `utils/workerRoles.ts`) and `compaction` (how long after
 * a person's last message a live conversation is compacted, and the context cap of a conversation's launch — `/compact_on_idle` in
 * General), `jiraIssueUpdates` (the caps on one Jira issue's updates from comments, per rolling hour and 24 h — hand-edited only) and
 * `accountLoad` (the places per Claude account and the workers per conversation — `/limits_autoswitch` in General, `accountLoad/`),
 * `devOnlyTopic` / `ignoredTopics` (which topics this instance touches, for live checks — hand-edited only, `utils/topicIsolation.ts`).
 *
 * Validation is strict and all-or-nothing, like `stt.json`: a typo is an error that NAMES the field. Unlike
 * `stt.json`, an invalid file is NOT served from its last good copy — the built-in defaults apply and one error
 * line says why, so what runs is what the file visibly says or what the code says, never a stale third thing.
 */

/** The file in the config dir. */
export const instanceSettingsFileName = 'settings.json';

/** Not secret: readable by the group, like any config file. */
const settingsFileMode = 0o644;

/** @name InstanceSettings @description The whole of `settings.json`; `null` = not set, the built-in default applies. */
export interface InstanceSettings {
  /** The reasoning effort of every topic that has no `/effort` pick of its own (see `getInstanceDefaultEffort`). */
  defaultEffort: ClaudeEffortLevel | null;
  /** Whether the bot updates itself (`on`), only says a new version is out (`notify`) or never looks (`off`); `null` = `on`. */
  autoUpdate: AutoUpdateMode | null;
  /** Whether the list of changes is posted after a version change; `null` = yes. */
  whatsNew: boolean | null;
  /** The instance default of the «Bot skills» switch (`/bot_skills`) for an instance whose General never chose; `null` = `on`. */
  botSkills: BotSkillsSetting | null;
  /** What `/question_wait` was set to in General (`utils/questionWaitChoices.ts`): nothing reads it any more; `null` = never set. */
  questionWait: QuestionWaitChoice | null;
  /** After how many hours an unanswered question of an agent is withdrawn, as General set it (`utils/questionWithdrawHours.ts`; `0` = never); `null` = not set. */
  questionWithdrawHours: number | null;
  /** The switches the owner changed for the status mark after every topic's name that has no set of its own (`utils/topicIndicatorPlan.ts`); a switch it does not name keeps its default. */
  topicStatus: Partial<TopicStatusPrefs>;
  /** The tracker task agents (`trackers/`): `maxConcurrent` is the cap for the whole bot, `0` = no limit; `null` = not set, the built-in default (5). */
  taskAgents: { maxConcurrent: number | null; projectBalance: boolean | null };
  /** The shared todo lists (`todos/`); a field that is `null` = its default (on, a reminder every hour). */
  todo: { isEnabled: boolean | null; reminderMinutes: number | null };
  /** The limit reminders (`limitNotes/`): `everyMinutes` is the interval of every topic that has none of its own (`0` = Off); `null` = not set, the built-in default (1 h). */
  limitReminders: { everyMinutes: LimitReminderChoice | null };
  /** The address paired runners dial to reach this machine's sshd (`/runners` asks once); `null` = not chosen yet. */
  runnerHost: HubAddress | null;
  /** Optional parent of the OpenCode 2 worker homes, for ChatGPT usage only. */
  openCodeWorkerRoot: string | null;
  /** The worker roles the operator changed (`/workers`, `utils/workerRoles.ts`); a role it does not name holds its built-in value. */
  workerRoles: WorkerRolesSetting;
  /**
   * The compaction of the bot's conversations (`/compact_on_idle` in General): `idleMinutes` — how long after a person's last message a
   * live conversation is compacted (`0` = only at the idle mark), `null` = the built-in default (30); `contextCapTokens` — the
   * default `autoCompactWindow` of Claude launches without a topic override, `null` = the model's full window while idle compaction is on;
   * `skillsGivenTwiceAlert` — a silent line in the topic when a compaction gave the agent a skill's full text twice
   * (`utils/skillsGivenTwice.ts`), `null` = off.
   */
  compaction: CompactionSettingsFile;
  /**
   * The caps on one Jira issue's updates from comments (`connectors/jira/inbound.ts`): at most `perHour` in a rolling hour and
   * `per24h` in a rolling 24 h; a field that is `null` = its built-in default (20, 100).
   */
  jiraIssueUpdates: JiraIssueUpdateCapsFile;
  /**
   * The load the bot lets onto the Claude accounts (`accountLoad/`, `/limits_autoswitch` in General): `maxPerAccount` — at most this many
   * places in use at once per account (running turns, worker processes, reservations), `maxWorkersPerConversation` — at most this many
   * detached workers one conversation runs at once; `0` = off, `null` = not set (off).
   */
  accountLoad: AccountLoadSettingsFile;
  /**
   * The topics this instance touches (`utils/topicIsolation.ts`), for live checks of a build in a group another instance serves:
   * `devOnlyTopic` — ONLY that topic (nothing else is handled or posted to), `null` = off; `ignoredTopics` — never these (no
   * reaction, no post). Hand-edited only.
   */
  devOnlyTopic: TopicRef | null;
  ignoredTopics: TopicRef[];
}

/** @name AccountLoadSettingsFile @description `settings.json`'s `accountLoad` as the file says it; `null` = not set. */
export interface AccountLoadSettingsFile {
  maxPerAccount: number | null;
  maxWorkersPerConversation: number | null;
}

/** @name AccountLoadSettings @description The account-load caps in force; `0` = off. */
export interface AccountLoadSettings {
  maxPerAccount: number;
  maxWorkersPerConversation: number;
}

/** The highest cap of `accountLoad` a hand-edited `settings.json` may name. */
export const accountLoadCapUpperBound = 20;

/** @name JiraIssueUpdateCapsFile @description `settings.json`'s `jiraIssueUpdates` as the file says it; `null` = not set. */
export interface JiraIssueUpdateCapsFile {
  perHour: number | null;
  per24h: number | null;
}

/** The highest cap on a Jira issue's updates a hand-edited `settings.json` may name. */
const jiraIssueUpdatesMax = 10_000;

/** @name CompactionSettingsFile @description `settings.json`'s `compaction` as the file says it; `null` = not set. */
export interface CompactionSettingsFile {
  idleMinutes: number | null;
  contextCapTokens: number | null;
  skillsGivenTwiceAlert: boolean | null;
}

/** @name CompactionSettings @description The compaction settings in force: the file's, the defaults filled in. */
export interface CompactionSettings {
  /** Minutes after a person's last message; `0` = off (only the idle mark compacts). */
  idleMinutes: number;
  /** The context cap of a Claude launch, in tokens; `null` = none (the model's full window while idle compaction is on). */
  contextCapTokens: number | null;
  /** Post a line in the topic when a compaction gave the agent a skill twice; OFF unless the operator turned it on. */
  isSkillsGivenTwiceAlertEnabled: boolean;
}

/** The longest reminder interval a hand-edited `settings.json` may name: a day. */
const todoReminderMaxMinutes = 24 * 60;

/** The longest OpenCode model id or variant a hand-edited `workerRoles` may name. */
const workerRoleOpenCodePartMaxLength = 128;

/** An OpenCode `provider/model` of a worker role: a provider id, a slash, a bounded model id. */
const workerRoleOpenCodeModelSchema = z.string().max(workerRoleOpenCodePartMaxLength * 2).refine((label) => {
  const parsed = parseOpenCodeModelLabel(label);
  return parsed !== null && parsed.modelId.length <= workerRoleOpenCodePartMaxLength;
}, { message: 'must be provider/model (an OpenCode model id)' });

const workerRoleValueSchema = z.discriminatedUnion('cli', [
  z.strictObject({ cli: z.literal('claude'), model: z.string().regex(claudeModelAliasRe, 'must be a Claude model alias (fable, opus, sonnet, haiku) or id'), effort: z.enum(claudeWorkerEffortLevels) }),
  z.strictObject({ cli: z.literal('opencode'), model: workerRoleOpenCodeModelSchema, effort: z.string().min(1).max(workerRoleOpenCodePartMaxLength).optional() }),
]);

/** One optional value per role; `satisfies` keeps the keys in step with `workerRoleIds`. */
const workerRolesSchema = z.strictObject({
  builder: workerRoleValueSchema.optional(),
  storageBuilder: workerRoleValueSchema.optional(),
  investigator: workerRoleValueSchema.optional(),
  reviewer: workerRoleValueSchema.optional(),
  miniReviewer: workerRoleValueSchema.optional(),
  planner: workerRoleValueSchema.optional(),
  testRunner: workerRoleValueSchema.optional(),
} satisfies Record<WorkerRoleId, z.ZodOptional<typeof workerRoleValueSchema>>);

/** The stored shape of a role's value: an OpenCode role without a variant leaves `effort` out. */
type StoredWorkerRoleValue = z.infer<typeof workerRoleValueSchema>;

function readStoredWorkerRoles(stored: Partial<Record<WorkerRoleId, StoredWorkerRoleValue | undefined>> | undefined): WorkerRolesSetting {
  const setting: WorkerRolesSetting = {};
  for (const role of workerRoleIds) {
    const value = stored?.[role];
    if (value === undefined) continue;
    setting[role] = value.cli === 'claude' ? value : { cli: 'opencode', model: value.model, effort: value.effort ?? null };
  }
  return setting;
}

function writeStoredWorkerRoleValue(value: WorkerRoleValue): StoredWorkerRoleValue {
  if (value.cli === 'claude') return { cli: 'claude', model: value.model, effort: value.effort };
  return { cli: 'opencode', model: value.model, ...(value.effort === null ? {} : { effort: value.effort }) };
}

/** A topic of `devOnlyTopic` / `ignoredTopics`: the chat's id and the forum topic's id (General = 1). */
const topicRefSchema = z.strictObject({
  chatId: z.number().int(),
  topicId: z.number().int().min(1),
});

const rawSettingsSchema = z.strictObject({
  defaultEffort: z.enum(claudeEffortLevels).optional(),
  autoUpdate: z.enum(autoUpdateModes).optional(),
  whatsNew: z.boolean().optional(),
  botSkills: z.enum(botSkillsSettingValues).optional(),
  questionWait: z.enum(questionWaitChoices).optional(),
  questionWithdrawHours: z.number().refine(checkIsQuestionWithdrawHours, { message: 'must be whole hours from 1 to 720, or 0 (never)' }).optional(),
  topicStatus: z.strictObject({
    question: z.boolean().optional(),
    stuck: z.boolean().optional(),
    working: z.boolean().optional(),
    finished: z.boolean().optional(),
    asleep: z.boolean().optional(),
    agents: z.boolean().optional(),
    queued: z.boolean().optional(),
  }).optional(),
  taskAgents: z.strictObject({
    /** `0` = no limit. */
    maxConcurrent: z.number().int().min(0).max(taskAgentsMaxConcurrentUpperBound).optional(),
    /** The per-project balancer of the wait list (`trackers/projectBalance.ts`); absent = off. */
    projectBalance: z.boolean().optional(),
  }).optional(),
  todo: z.strictObject({
    isEnabled: z.boolean().optional(),
    /** `0` = no staleness reminder. */
    reminderMinutes: z.number().int().min(0).max(todoReminderMaxMinutes).optional(),
  }).optional(),
  limitReminders: z.strictObject({
    /** `0` = Off; otherwise one of the intervals the `/limits_reminders` picker offers. */
    everyMinutes: z.number().refine(checkIsLimitReminderChoice, { message: `must be one of ${limitReminderChoices.join(', ')} (minutes; 0 = off)` }).optional(),
  }).optional(),
  runnerHost: z.strictObject({ host: hubHostSchema, port: hubPortSchema }).optional(),
  openCodeWorkerRoot: z.string().refine(isAbsolute, 'must be an absolute path').optional(),
  workerRoles: workerRolesSchema.optional(),
  compaction: z.strictObject({
    /** `0` = off: only the idle mark compacts. */
    idleMinutes: z.number().int().min(0).max(maxUserIdleCompactionMinutes).optional(),
    /** `null` = no cap, the model's full window while idle compaction is on. */
    contextCapTokens: z.number().int().min(minContextCapTokens).max(maxContextCapTokens).nullable().optional(),
    skillsGivenTwiceAlert: z.boolean().optional(),
  }).optional(),
  jiraIssueUpdates: z.strictObject({
    perHour: z.number().int().min(1).max(jiraIssueUpdatesMax).optional(),
    per24h: z.number().int().min(1).max(jiraIssueUpdatesMax).optional(),
  }).optional(),
  accountLoad: z.strictObject({
    /** `0` = off. */
    maxPerAccount: z.number().int().min(0).max(accountLoadCapUpperBound).optional(),
    /** `0` = off. */
    maxWorkersPerConversation: z.number().int().min(0).max(accountLoadCapUpperBound).optional(),
  }).optional(),
  devOnlyTopic: topicRefSchema.optional(),
  ignoredTopics: z.array(topicRefSchema).optional(),
}).refine((settings) => settings.devOnlyTopic === undefined || (settings.ignoredTopics?.length ?? 0) === 0, {
  message: 'devOnlyTopic and ignoredTopics exclude each other: set one of them',
  path: ['ignoredTopics'],
});

/** @description The settings of an instance that has no `settings.json`: nothing set. */
export function createEmptyInstanceSettings(): InstanceSettings {
  return { defaultEffort: null, autoUpdate: null, whatsNew: null, botSkills: null, questionWait: null, questionWithdrawHours: null, topicStatus: {}, taskAgents: { maxConcurrent: null, projectBalance: null }, todo: { isEnabled: null, reminderMinutes: null }, limitReminders: { everyMinutes: null }, runnerHost: null, openCodeWorkerRoot: null, workerRoles: {}, compaction: { idleMinutes: null, contextCapTokens: null, skillsGivenTwiceAlert: null }, jiraIssueUpdates: { perHour: null, per24h: null }, accountLoad: { maxPerAccount: null, maxWorkersPerConversation: null }, devOnlyTopic: null, ignoredTopics: [] };
}

/**
 * @description Validate a parsed `settings.json` object. Every error names its field
 * (`settings.json defaultEffort: …`).
 */
export function validateInstanceSettings(parsedJson: object): ConfigValidation<InstanceSettings> {
  const parsed = rawSettingsSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => `${instanceSettingsFileName} ${issue.path.join('.') || '(root)'}: ${issue.message}`),
    };
  }
  return {
    ok: true,
    config: {
      defaultEffort: parsed.data.defaultEffort ?? null,
      autoUpdate: parsed.data.autoUpdate ?? null,
      whatsNew: parsed.data.whatsNew ?? null,
      botSkills: parsed.data.botSkills ?? null,
      questionWait: parsed.data.questionWait ?? null,
      questionWithdrawHours: parsed.data.questionWithdrawHours ?? null,
      topicStatus: { ...parsed.data.topicStatus },
      taskAgents: { maxConcurrent: parsed.data.taskAgents?.maxConcurrent ?? null, projectBalance: parsed.data.taskAgents?.projectBalance ?? null },
      todo: { isEnabled: parsed.data.todo?.isEnabled ?? null, reminderMinutes: parsed.data.todo?.reminderMinutes ?? null },
      limitReminders: { everyMinutes: parsed.data.limitReminders?.everyMinutes ?? null },
      runnerHost: parsed.data.runnerHost ?? null,
      openCodeWorkerRoot: parsed.data.openCodeWorkerRoot ?? null,
      workerRoles: readStoredWorkerRoles(parsed.data.workerRoles),
      compaction: {
        idleMinutes: parsed.data.compaction?.idleMinutes ?? null,
        contextCapTokens: parsed.data.compaction?.contextCapTokens ?? null,
        skillsGivenTwiceAlert: parsed.data.compaction?.skillsGivenTwiceAlert ?? null,
      },
      jiraIssueUpdates: { perHour: parsed.data.jiraIssueUpdates?.perHour ?? null, per24h: parsed.data.jiraIssueUpdates?.per24h ?? null },
      accountLoad: {
        maxPerAccount: parsed.data.accountLoad?.maxPerAccount ?? null,
        maxWorkersPerConversation: parsed.data.accountLoad?.maxWorkersPerConversation ?? null,
      },
      devOnlyTopic: parsed.data.devOnlyTopic ?? null,
      ignoredTopics: (parsed.data.ignoredTopics ?? []).map((topic) => ({ ...topic })),
    },
  };
}

/** @description Where `settings.json` lives: the config directory of the instance's REAL env file (`getConfigDirFilePath`). */
export function getInstanceSettingsPath(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  return getConfigDirFilePath(instanceSettingsFileName, env, homeDir);
}

export type InstanceSettingsLoad = ConfigFileLoad<InstanceSettings>;

const instanceSettingsLoader = createConfigFileLoader<InstanceSettings>({
  fileName: instanceSettingsFileName,
  createEmpty: createEmptyInstanceSettings,
  validate: validateInstanceSettings,
});

/**
 * @description Read and validate `settings.json`, cached by the file's stamp (mtime, size, inode) so a repeated call
 * costs one `stat`. A missing file is the empty settings; an invalid one reports its errors (its `config` is the
 * last good copy, which {@link createInstanceDefaultEffortReader} deliberately ignores).
 */
export const loadInstanceSettings = instanceSettingsLoader.load;

/** @description Forget every cached load — for tests, which swap files under one path. */
export const resetInstanceSettingsCache = instanceSettingsLoader.resetCache;

/**
 * @description Write `settings` to `filePath`: validated first, then through a temp file and a rename. Refused over a broken file
 * whose topic isolation nobody read ({@link getTopicIsolationUnknownError}: the save would erase it) and in the config
 * directory of another running instance that holds this process's data dir (`assertMayWriteConfigDirFile`).
 */
export function saveInstanceSettings(filePath: string, settings: InstanceSettings): void {
  // A field that is not set is left out of the file, so the file says only what the operator chose.
  const body = {
    ...(settings.defaultEffort === null ? {} : { defaultEffort: settings.defaultEffort }),
    ...(settings.autoUpdate === null ? {} : { autoUpdate: settings.autoUpdate }),
    ...(settings.whatsNew === null ? {} : { whatsNew: settings.whatsNew }),
    ...(settings.botSkills === null ? {} : { botSkills: settings.botSkills }),
    ...(settings.questionWait === null ? {} : { questionWait: settings.questionWait }),
    ...(settings.questionWithdrawHours === null ? {} : { questionWithdrawHours: settings.questionWithdrawHours }),
    ...(Object.keys(settings.topicStatus).length === 0 ? {} : { topicStatus: settings.topicStatus }),
    ...(settings.taskAgents.maxConcurrent === null && settings.taskAgents.projectBalance === null
      ? {}
      : {
        taskAgents: {
          ...(settings.taskAgents.maxConcurrent === null ? {} : { maxConcurrent: settings.taskAgents.maxConcurrent }),
          ...(settings.taskAgents.projectBalance === null ? {} : { projectBalance: settings.taskAgents.projectBalance }),
        },
      }),
    ...(settings.todo.isEnabled === null && settings.todo.reminderMinutes === null
      ? {}
      : {
        todo: {
          ...(settings.todo.isEnabled === null ? {} : { isEnabled: settings.todo.isEnabled }),
          ...(settings.todo.reminderMinutes === null ? {} : { reminderMinutes: settings.todo.reminderMinutes }),
        },
      }),
    ...(settings.limitReminders.everyMinutes === null ? {} : { limitReminders: { everyMinutes: settings.limitReminders.everyMinutes } }),
    ...(settings.runnerHost === null ? {} : { runnerHost: { host: settings.runnerHost.host, port: settings.runnerHost.port } }),
    ...(settings.openCodeWorkerRoot === null ? {} : { openCodeWorkerRoot: settings.openCodeWorkerRoot }),
    ...(Object.keys(settings.workerRoles).length === 0
      ? {}
      : { workerRoles: Object.fromEntries(workerRoleIds.flatMap((role) => {
        const value = settings.workerRoles[role];
        return value === undefined ? [] : [[role, writeStoredWorkerRoleValue(value)]];
      })) }),
    ...(settings.compaction.idleMinutes === null && settings.compaction.contextCapTokens === null && settings.compaction.skillsGivenTwiceAlert === null
      ? {}
      : {
        compaction: {
          ...(settings.compaction.idleMinutes === null ? {} : { idleMinutes: settings.compaction.idleMinutes }),
          ...(settings.compaction.contextCapTokens === null ? {} : { contextCapTokens: settings.compaction.contextCapTokens }),
          ...(settings.compaction.skillsGivenTwiceAlert === null ? {} : { skillsGivenTwiceAlert: settings.compaction.skillsGivenTwiceAlert }),
        },
      }),
    ...(settings.jiraIssueUpdates.perHour === null && settings.jiraIssueUpdates.per24h === null
      ? {}
      : {
        jiraIssueUpdates: {
          ...(settings.jiraIssueUpdates.perHour === null ? {} : { perHour: settings.jiraIssueUpdates.perHour }),
          ...(settings.jiraIssueUpdates.per24h === null ? {} : { per24h: settings.jiraIssueUpdates.per24h }),
        },
      }),
    ...(settings.accountLoad.maxPerAccount === null && settings.accountLoad.maxWorkersPerConversation === null
      ? {}
      : {
        accountLoad: {
          ...(settings.accountLoad.maxPerAccount === null ? {} : { maxPerAccount: settings.accountLoad.maxPerAccount }),
          ...(settings.accountLoad.maxWorkersPerConversation === null ? {} : { maxWorkersPerConversation: settings.accountLoad.maxWorkersPerConversation }),
        },
      }),
    ...(settings.devOnlyTopic === null ? {} : { devOnlyTopic: { chatId: settings.devOnlyTopic.chatId, topicId: settings.devOnlyTopic.topicId } }),
    ...(settings.ignoredTopics.length === 0 ? {} : { ignoredTopics: settings.ignoredTopics.map((topic) => ({ chatId: topic.chatId, topicId: topic.topicId })) }),
  };
  const validation = validateInstanceSettings(body);
  if (!validation.ok) throw new Error(`refusing to write an invalid ${instanceSettingsFileName}: ${validation.errors.join('; ')}`);
  const unknownIsolationError = getTopicIsolationUnknownError(filePath);
  if (unknownIsolationError !== null) throw Object.assign(new Error(unknownIsolationError), { code: unknownIsolationErrorCode });
  assertMayWriteConfigDirFile(filePath);
  writeJsonFileAtomically(filePath, body, settingsFileMode);
}

/**
 * @description Write `change` on top of what `settings.json` at `filePath` holds (a broken file is replaced — the
 * button the operator tapped is the fix; see {@link loadInstanceSettingsForUpdate} and the refusal of {@link saveInstanceSettings}). `null` on success, else the errno code of the failed write (logged).
 */
export function saveInstanceSettingsChange(filePath: string, change: Partial<InstanceSettings>): string | null {
  try {
    saveInstanceSettings(filePath, { ...loadInstanceSettingsForUpdate(filePath), ...change });
    return null;
  } catch (error) {
    const code = getCaughtErrnoCode(error);
    console.warn(`[Settings] could not write ${filePath} (${code})${code === unknownIsolationErrorCode && error instanceof Error ? `: ${error.message}` : ''}`);
    return code;
  }
}

/**
 * @description The settings a change starts from: the file's own when it is valid, else the empty ones. A change
 * made on top of a broken file replaces it — the button the operator tapped is the fix — but keeps the topic isolation in
 * force: a tap on another setting must not open the topics the operator closed.
 */
export function loadInstanceSettingsForUpdate(filePath: string): InstanceSettings {
  const load = loadInstanceSettings(filePath);
  if (load.status !== 'invalid') return load.config;
  const { devOnlyTopic, ignoredTopics } = isolationsInForce.get(filePath) ?? noTopicIsolation;
  return { ...createEmptyInstanceSettings(), devOnlyTopic, ignoredTopics: [...ignoredTopics] };
}

/**
 * The broken states of the file already logged. The load is cached by the file's stamp, so every reader of one broken
 * state holds the SAME load object: one line per broken state for the whole process, however many readers read it.
 */
const reportedInvalidLoads = new WeakSet<InstanceSettingsLoad>();

/** Log a broken state of the file once, in words true for every reader. */
function reportInvalidLoad(load: Extract<InstanceSettingsLoad, { status: 'invalid' }>, logError: (line: string) => void): void {
  if (reportedInvalidLoads.has(load)) return;
  reportedInvalidLoads.add(load);
  logError(`[Settings] ${load.errors.join('; ')} (the built-in defaults apply until it is fixed; the last valid devOnlyTopic / ignoredTopics, if any, stay in force)`);
}

/**
 * @description A reader of one part of `settings.json`, re-read when the file changes: `select` picks it out of the
 * file's settings. An invalid file reads as the empty settings (so `select` fills in the defaults), and ONE line per
 * distinct broken state of the file is logged — not one per read, not one per reader.
 */
function createSettingsPartReader<TPart>(
  getFilePath: () => string,
  logError: (line: string) => void,
  select: (settings: InstanceSettings) => TPart,
): () => TPart {
  return () => {
    const load = loadInstanceSettings(getFilePath());
    if (load.status === 'invalid') {
      reportInvalidLoad(load, logError);
      return select(createEmptyInstanceSettings());
    }
    return select(load.config);
  };
}

/**
 * @description The reader that `effortLevels.setInstanceDefaultEffortReader` takes: `settings.json`'s
 * `defaultEffort`, re-read when the file changes. A missing file, or a file without the field, is `null` (the
 * code fallback). An invalid file is `null` too, and `logError` gets ONE line per distinct broken state of the
 * file — not one per session start.
 */
export function createInstanceDefaultEffortReader(
  getFilePath: () => string,
  logError: (line: string) => void,
): () => ClaudeEffortLevel | null {
  return createSettingsPartReader(getFilePath, logError, (settings) => settings.defaultEffort);
}

/**
 * @description The reader the update engine and the `/update` screen use: `settings.json`'s `autoUpdate` and `whatsNew` with the
 * defaults (`on`, shown) filled in, re-read when the file changes — a hand edit applies at the next check. An invalid file reads
 * as the defaults, and `logError` gets ONE line per distinct broken state (not one per read).
 */
export function createUpdateSettingsReader(getFilePath: () => string, logError: (line: string) => void): () => UpdateSettings {
  return createSettingsPartReader(getFilePath, logError, (settings) => ({
    autoUpdate: settings.autoUpdate ?? defaultAutoUpdateMode,
    whatsNew: settings.whatsNew ?? defaultWhatsNew,
  }));
}

/**
 * @description The reader of the «Bot skills» default the file seeds (`utils/botSkills.ts`): `botSkills`, re-read when the
 * file changes — a hand edit applies to the next agent start. `null` = the file does not say. An invalid file reads as `null`,
 * and `logError` gets ONE line per distinct broken state (not one per read).
 */
export function createBotSkillsSettingsReader(getFilePath: () => string, logError: (line: string) => void): () => BotSkillsSetting | null {
  return createSettingsPartReader(getFilePath, logError, (settings) => settings.botSkills);
}

/**
 * @description The reader of the instance's question wait (`utils/questionWaitChoices.ts`): `questionWait`, re-read when the file
 * changes — a hand edit applies to the next question. `null` = the file does not say (the built-in default applies). An invalid file
 * reads as `null`, and `logError` gets ONE line per distinct broken state (not one per read).
 */
export function createQuestionWaitSettingsReader(getFilePath: () => string, logError: (line: string) => void): () => QuestionWaitChoice | null {
  return createSettingsPartReader(getFilePath, logError, (settings) => settings.questionWait);
}

/**
 * @description The reader of General's value of the question withdrawal time: `questionWithdrawHours`, re-read when the file changes —
 * a hand edit applies to the open questions too. `null` = the file does not say (the built-in default applies). An invalid file
 * reads as `null`, and `logError` gets ONE line per distinct broken state (not one per read).
 */
export function createQuestionWithdrawSettingsReader(getFilePath: () => string, logError: (line: string) => void): () => number | null {
  return createSettingsPartReader(getFilePath, logError, (settings) => settings.questionWithdrawHours);
}

/**
 * @description The reader of the instance's status-mark switches (`utils/topicIndicatorPlan.ts`): `topicStatus`, re-read when the file
 * changes — a hand edit applies at the next look at a topic. An empty object = the file names none (every default applies). An invalid
 * file reads as the empty one, and `logError` gets ONE line per distinct broken state (not one per read).
 */
export function createTopicStatusSettingsReader(getFilePath: () => string, logError: (line: string) => void): () => Partial<TopicStatusPrefs> {
  return createSettingsPartReader(getFilePath, logError, (settings) => settings.topicStatus);
}

/**
 * @description The reader of the cap on tracker task agents the file seeds (`trackers/taskAgentLimit.ts`): `taskAgents.maxConcurrent`,
 * re-read when the file changes — a hand edit applies to the next hand-over. `null` = the file does not say. An invalid file reads
 * as `null`, and `logError` gets ONE line per distinct broken state (not one per read).
 */
export function createTaskAgentsMaxConcurrentReader(getFilePath: () => string, logError: (line: string) => void): () => number | null {
  return createSettingsPartReader(getFilePath, logError, (settings) => settings.taskAgents.maxConcurrent);
}

/**
 * @description The reader of the per-project balancer (`trackers/projectBalance.ts`): `taskAgents.projectBalance`, re-read when the file
 * changes — a hand edit applies at the next question. Absent or an invalid file = off.
 */
export function createTaskAgentsProjectBalanceReader(getFilePath: () => string, logError: (line: string) => void): () => boolean {
  return createSettingsPartReader(getFilePath, logError, (settings) => settings.taskAgents.projectBalance === true);
}

/**
 * @description The reader the todo registry uses: `settings.json`'s `todo` with the defaults (on, a reminder every
 * hour) filled in, re-read when the file changes. An invalid file reads as the defaults, and `logError` gets ONE line
 * per distinct broken state (not one per read).
 */
export function createTodoSettingsReader(getFilePath: () => string, logError: (line: string) => void): () => TodoReminderSettings {
  return createSettingsPartReader(getFilePath, logError, (settings) => ({
    isEnabled: settings.todo.isEnabled ?? true,
    reminderMinutes: settings.todo.reminderMinutes ?? todoReminderDefaultMinutes,
  }));
}

/**
 * @description The reader of the instance's limit-reminder interval (`limitNotes/reminderChoices.ts`): `limitReminders.everyMinutes`,
 * re-read when the file changes — a hand edit applies to the next note. `null` = the file does not say (the built-in default
 * applies). An invalid file reads as `null`, and `logError` gets ONE line per distinct broken state (not one per read).
 */
export function createLimitRemindersSettingsReader(getFilePath: () => string, logError: (line: string) => void): () => LimitReminderChoice | null {
  return createSettingsPartReader(getFilePath, logError, (settings) => settings.limitReminders.everyMinutes);
}

/**
 * @description The reader of the address paired runners dial (`/runners`): `runnerHost`, re-read when the file changes — a hand
 * edit applies to the next pairing. `null` = not chosen yet. An invalid file reads as `null`, and `logError` gets ONE line per
 * distinct broken state (not one per read).
 */
export function createRunnerHostReader(getFilePath: () => string, logError: (line: string) => void): () => HubAddress | null {
  return createSettingsPartReader(getFilePath, logError, (settings) => settings.runnerHost);
}

/**
 * The topic isolation in force per settings file: that of its last valid read, or what {@link restoreTopicIsolation} brought back
 * from before the restart. Apart from the loader's last good copy, which a restart and a deleted file both forget.
 */
const isolationsInForce = new Map<string, TopicIsolation>();

/** A broken file that mentions the isolation, however misspelled (`ignoredTopic`, `devOnlyTopics`). */
const isolationNamePattern = /devOnly|ignoredTopic|ignoreTopic/i;

/** The code a save is refused with when it would erase an isolation nobody read — shown where a failed save shows its errno. */
const unknownIsolationErrorCode = 'EINVAL';

/**
 * @description The reader of the topic isolation (`utils/topicIsolation.ts`): `devOnlyTopic` / `ignoredTopics`, re-read when the file
 * changes — a hand edit applies at the next update or call. FAIL-CLOSED: while the file is invalid, the last valid isolation stays in
 * force (a broken edit must never let an isolated instance touch every topic) — across a restart too: `keepInForce` gets each changed
 * isolation to save, and {@link restoreTopicIsolation} brings it back at boot. `logError` gets ONE line per distinct broken state.
 */
export function createTopicIsolationReader(
  getFilePath: () => string,
  logError: (line: string) => void,
  keepInForce: (isolation: TopicIsolation) => void = () => {},
): () => TopicIsolation {
  return () => {
    const filePath = getFilePath();
    const load = loadInstanceSettings(filePath);
    const inForce = isolationsInForce.get(filePath) ?? noTopicIsolation;
    if (load.status === 'invalid') {
      reportInvalidLoad(load, logError);
      return inForce;
    }
    const { devOnlyTopic, ignoredTopics } = load.config;
    const isolation: TopicIsolation = { devOnlyTopic, ignoredTopics };
    if (isDeepStrictEqual(isolation, inForce)) return inForce;
    isolationsInForce.set(filePath, isolation);
    keepInForce(isolation);
    return isolation;
  };
}

/** @description At boot: the isolation the previous process kept (`null`: none), in force until the file is read as valid. */
export function restoreTopicIsolation(filePath: string, isolation: TopicIsolation | null): void {
  if (isolation === null) isolationsInForce.delete(filePath);
  else isolationsInForce.set(filePath, isolation);
}

/**
 * @description Why the isolation the operator meant is unknown, `null` when it is known: the file is broken, it mentions
 * `devOnlyTopic` / `ignoredTopics`, and no isolation is in force from before. The bot must not start then — it would answer in
 * every topic — and a setting saved from Telegram must not replace the file. Names fields, never values.
 */
export function getTopicIsolationUnknownError(filePath: string): string | null {
  const load = loadInstanceSettings(filePath);
  if (load.status !== 'invalid' || checkIsTopicIsolationOn(isolationsInForce.get(filePath) ?? noTopicIsolation)) return null;
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    // Unreadable: nothing says an isolation was meant, and the load's own error is logged.
    return null;
  }
  if (!isolationNamePattern.test(text)) return null;
  return `${load.errors.join('; ')}: the file is broken and mentions devOnlyTopic / ignoredTopics, so which topics this instance may touch is unknown; fix the file`;
}

export const readOpenCodeWorkerRoot = createSettingsPartReader(() => getInstanceSettingsPath(), (line) => console.error(line), settings => settings.openCodeWorkerRoot);

/**
 * @description The reader of the worker roles (`/workers`, `utils/workerRoles.ts`): `workerRoles`, re-read when the file changes — a
 * hand edit applies at the next `claude_profiles` call. An empty object = the file names none (every built-in value applies). An
 * invalid file reads as the empty one, and `logError` gets ONE line per distinct broken state (not one per read).
 */
export function createWorkerRolesSettingsReader(getFilePath: () => string, logError: (line: string) => void): () => WorkerRolesSetting {
  return createSettingsPartReader(getFilePath, logError, (settings) => settings.workerRoles);
}

/**
 * @description The reader of the compaction settings (`/compact_on_idle` in General): `compaction` with the defaults filled in (30 min
 * after a person's last message, no context cap, no skills-given-twice line), re-read when the file changes — a hand edit applies to the next mark and the next
 * launch. An invalid file reads as the defaults, and `logError` gets ONE line per distinct broken state (not one per read).
 */
export function createCompactionSettingsReader(getFilePath: () => string, logError: (line: string) => void): () => CompactionSettings {
  return createSettingsPartReader(getFilePath, logError, (settings) => ({
    idleMinutes: settings.compaction.idleMinutes ?? defaultUserIdleCompactionMinutes,
    contextCapTokens: settings.compaction.contextCapTokens,
    isSkillsGivenTwiceAlertEnabled: settings.compaction.skillsGivenTwiceAlert ?? false,
  }));
}

/**
 * @description The reader of the caps on one Jira issue's updates (`connectors/jira/inbound.ts`): `jiraIssueUpdates`, re-read when
 * the file changes — a hand edit applies at the next poll, to a running pause too. A field that is `null` = the file does not say (the Jira connector
 * fills in its built-in default; this module never loads Jira code). An invalid file reads as both `null`, and `logError` gets ONE
 * line per distinct broken state (not one per read).
 */
export function createJiraIssueUpdateCapsReader(getFilePath: () => string, logError: (line: string) => void): () => JiraIssueUpdateCapsFile {
  return createSettingsPartReader(getFilePath, logError, (settings) => settings.jiraIssueUpdates);
}

/**
 * @description The reader of the account-load caps (`accountLoad/`, `/limits_autoswitch` in General): `accountLoad` with `0` (off) for a
 * cap the file does not name, re-read when the file changes — a hand edit applies at the next count. An invalid file reads as both off,
 * and `logError` gets ONE line per distinct broken state (not one per read).
 */
export function createAccountLoadSettingsReader(getFilePath: () => string, logError: (line: string) => void): () => AccountLoadSettings {
  return createSettingsPartReader(getFilePath, logError, (settings) => ({
    maxPerAccount: settings.accountLoad.maxPerAccount ?? 0,
    maxWorkersPerConversation: settings.accountLoad.maxWorkersPerConversation ?? 0,
  }));
}
