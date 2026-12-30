/** What the parts of the switch to OpenCode 2 share (`openCodeSwitch.ts`). */

import type { OpenCodeV2ActivationInput } from '../opencodeProvision/activationFile';
import type { OpenCodeInstallFailure } from '../opencodeProvision/installBinary';
import type { CarriedKeyOutcome, KeyRef } from '../opencodeProvision/carryKeys';
import type { LeftoverServers, OpenCodeVersion, OwnServer } from '../opencodeProvision/ownServers';
import type { CollectOpenCodeConversationsOptions, UnreadOpenCodeConversation } from '../openCodeHandover';
import type { OpenCodeHoldView } from '../openCodeHold';
import type { SessionKey } from '../sessionKey';
import type { OpenCodeSwitchRecord } from '../utils/openCodeCarryOver';
import type { OpenCodeSwitchFile, OpenCodeSwitchMessage } from './switchFile';

/** Why the bot does not begin the switch. Found before anything is done, so the screen can say it instead of offering the button. */
export type OpenCodeSwitchProblem =
  /** This process cannot restart itself: a plain bot on a Node without `process.execve` (below 22.15), or its install is gone. */
  | { kind: 'restart' }
  /** A hot bot on a Node without SQLite. */
  | { kind: 'node'; required: string }
  | { kind: 'noBuild' }
  | { kind: 'noSpace'; requiredBytes: number }
  /** `OPENCODE_URL` names a server on another machine. */
  | { kind: 'remoteServer' }
  | { kind: 'update' }
  | { kind: 'accountsUnreadable' }
  /** `ACTIVE.json` cannot be read: neither version runs. */
  | { kind: 'activationUnreadable' };

/** The steps of the job, in order; it can be cancelled up to `collect`. */
export type OpenCodeSwitchStep = 'checks' | 'binary' | 'trial' | 'idle' | 'collect' | 'commit' | 'restart';

/** Whose conversations cannot be read, and so would be lost with the switch. */
export interface OpenCodeSwitchLosses {
  /** Their OpenCode 1 servers do not start (`null`: the login that is no account). */
  accounts: ReadonlyArray<string | null>;
  /** Of the other accounts: the topics whose own conversation could not be read. */
  topics: readonly SessionKey[];
}

/** Why the switch did not happen. The bot goes on as it was after each of them. */
export type OpenCodeSwitchFailure =
  | { kind: 'cancelled' }
  | { kind: 'refused'; problems: OpenCodeSwitchProblem[] }
  /** The person did not agree to all of these losses: `start` takes them as `withoutSummaries`. */
  | ({ kind: 'withoutSummaries' } & OpenCodeSwitchLosses)
  | { kind: 'binary'; cause: OpenCodeInstallFailure }
  | { kind: 'trial' }
  | { kind: 'busy'; busy: OpenCodeSwitchBusy }
  | { kind: 'noSpace' }
  /** The worker of a hot bot was not replaced. */
  | { kind: 'restart' }
  /** The bot was stopped or killed in the middle. */
  | { kind: 'interrupted' }
  /** Anything else; the log has it. */
  | { kind: 'unexpected' };

/** What keeps the bot from restarting now: the topics whose agent works or waits for an answer; none of them when it is something else. */
export interface OpenCodeSwitchBusy {
  topics: SessionKey[];
}

/** An account whose server did not come up; `account: null` is the login that is no account. `reason` is worded for a person. */
export interface SilentOpenCodeAccount {
  account: string | null;
  reason: string;
}

export interface OpenCodeSwitchStatus {
  /** The version this process runs; `null`: neither (`ACTIVE.json` cannot be read). */
  runs: OpenCodeVersion | null;
  /** When the bot switched; `null`: it never did, or by the older file that a person writes. */
  switchedAtMs: number | null;
  /** The switch being prepared. `isWithDownload`: OpenCode 2 was not here yet, and is or was downloaded for it. */
  job: { step: OpenCodeSwitchStep; isWithDownload: boolean; isCancellable: boolean; isCancelling: boolean; busy: OpenCodeSwitchBusy | null } | null;
  /** How the last try ended that did not happen, until the next one. */
  lastFailure: OpenCodeSwitchFailure | null;
  /** What this start does, or could not do, for OpenCode 2. */
  setup: {
    isRunning: boolean;
    /** Why no OpenCode topic can go on, worded for a person; «Try again» is `retry`, unless `isRestartNeeded`. */
    failure: string | null;
    /** `retry` cannot help, only a restart of the bot: `ACTIVE.json` has to be mended by hand first, or could not be taken back. */
    isRestartNeeded: boolean;
    silentAccounts: SilentOpenCodeAccount[];
    /** Keys that could not be stored yet. */
    openKeys: KeyRef[];
  };
  /** OpenCode 1 servers that still run: not provably the bot's, or they could not be stopped. */
  leftover: { unprovenEndpoint: string | null; unreadRecords: string[]; failedPids: number[] };
}

export interface OpenCodeSwitchStart {
  message: OpenCodeSwitchMessage | null;
  /** What the person was told is lost, and agreed to. One more, and the switch ends with a `withoutSummaries` failure. */
  withoutSummaries?: OpenCodeSwitchLosses;
}

/** Everything the switch does outside its own rules. Each is one effect, so a test can fail or end the process at any of them. */
export interface OpenCodeSwitchPorts {
  /** `null`: `ACTIVE.json` cannot be read. */
  getRunningVersion: () => OpenCodeVersion | null;
  /** What the OpenCode 2 that runs was activated by; `null`: no switch, but the older `{ pin }` file, or OpenCode 1 runs. */
  getSwitchActivation: () => OpenCodeV2ActivationInput | null;

  readFile: () => OpenCodeSwitchFile | 'unreadable' | null;
  writeFile: (file: OpenCodeSwitchFile) => void;
  deleteFile: () => void;

  listProblems: () => Promise<OpenCodeSwitchProblem[]>;
  /** The accounts with conversations whose server does not start; each is started for that. */
  listDeadAccounts: () => Promise<Array<string | null>>;
  /** `onDownload`: OpenCode 2 is not here yet, and is downloaded now. */
  installBinary: (signal: AbortSignal, onDownload: () => void) => Promise<void>;
  /** The binary in use got lost and a download of it failed a moment ago: the next start of a server may try once more. */
  forgetInstallFailure: () => void;
  listSignInFirst: () => string[];
  startTrialServer: (signInFirst: readonly string[]) => Promise<OwnServer | null>;
  /** What keeps the bot from restarting; `null`: nothing. Read in one tick. */
  readBusy: () => OpenCodeSwitchBusy | null;
  /** Resolves with those that could not be read. */
  collectConversations: (switchId: string, options: CollectOpenCodeConversationsOptions) => Promise<UnreadOpenCodeConversation[]>;
  discardCollected: (switchId: string) => void;
  listKeysToCarry: () => KeyRef[];
  /** The bot's OpenCode 1 servers. */
  listFormerServers: () => Promise<OwnServer[]>;
  /** Make the next start run OpenCode 2. */
  activate: (activation: OpenCodeV2ActivationInput) => void;
  undoActivation: () => void;
  /** Write `ACTIVE.json` anew when it is lost or damaged. */
  mendActivation: (activation: OpenCodeV2ActivationInput) => void;
  /** Resolves once the restart is asked for; a plain bot is replaced before that. */
  restart: () => Promise<void>;

  getSwitchRecord: () => OpenCodeSwitchRecord | null;
  carryAccounts: () => void;
  carryConversations: (record: OpenCodeSwitchRecord) => Promise<void>;
  bringServerUp: (account: string | null) => Promise<void>;
  checkHasServerAnswered: (account: string | null) => boolean;
  /** Whether the person signs in to it at the moment: theirs is the one to use. */
  checkIsSignInUnderWay: (key: KeyRef) => boolean;
  storeKey: (key: KeyRef) => Promise<CarriedKeyOutcome>;
  onKeyStored: (key: KeyRef) => void;
  stopLeftoverServers: (runningVersion: OpenCodeVersion, recorded: readonly OwnServer[]) => Promise<LeftoverServers>;

  /** What the topics are held for has changed. `isAtStart`: no session is restored yet, so nothing kept may be handed on. */
  setHoldView: (view: OpenCodeHoldView, at: { isAtStart: boolean }) => void;
  /** Draw `message` as {@link OpenCodeSwitchStatus} is now. Called after every change of it, one call at a time. */
  redraw: (message: OpenCodeSwitchMessage) => Promise<void>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Test seams; production: the constants of `switchTiming.ts`. */
  timings?: { idlePollMs?: number; idleLimitMs?: number; hotRestartLimitMs?: number };
}
