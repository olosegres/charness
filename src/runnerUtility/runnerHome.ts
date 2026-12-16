import * as os from 'os';
import * as path from 'path';

/**
 * @description Where the runner utility keeps its state: `~/.charness-runner/` (0700) of the account that runs the jobs. Builtins only:
 * the very first step of a pairing (before any dependency is installed) already needs these paths.
 *
 *   config.json   who the runner serves (hub address and pinned host key, the hub's public key, its own id and name)
 *   status.json   what the link is doing right now (written by `run`, read by `status`)
 *   keys/         the runner's client key (logs in to the hub) and the host key of its built-in ssh server
 *   app.<id>/     an installed copy of the hub's charness package; `current` points at the one in use
 *   bin/          the `charness-runner` launcher, pueue, pueued, rsync when built, the Corepack shims of `yarn` / `pnpm` and the `corepack` wrapper (`packageManagerShims.ts`), and on a Mac the `xcrun` guard (`simctlGuard.ts`)
 *   node/         the runner's OWN Node.js, when it is not the shared one under `/usr/local/lib/charness-runner/node`: `v<version>/bin/node` (`managedNode.ts`, `runner-scripts/ensureNode.sh`)
 *   node-failure.json  why the last attempt to give the runner a Node of its own (or a newer one) failed, when, and under which app copy; the next attempt waits for a day or the next update (`nodeUpkeep.ts`)
 *   node-current.json  when each Node version folder was last the runner's Node (or first seen): a version is removed a week after it stopped being current (`nodeUpkeep.ts`)
 *   npm/          the jobs' global npm prefix (`npm i -g`; its `bin/` is on a job's PATH), so no job writes into the Node's own folder
 *   corepack/     the jobs' `COREPACK_HOME`: the package managers Corepack downloads
 *   env           the operator's KEY=VALUE lines, added to every job's environment
 *   work/         the work dir of remote-run (phase 1); pueue/ the private Pueue; logs/; build/ scratch for the rsync build
 *   awake         how the link keeps the machine awake (`keepAwake.ts`): `caffeinate 123`, `systemd-inhibit 123` or `none <reason>`; read by `runner.sh probe`
 *   gui/          the login session's agent of an always-on Mac (`guiAgent.ts`): `agent.json` its heartbeat, `requests/<id>/` the steps it runs,
 *                 `install-failure` why the link could not put the agent in place (`guiAgentHeal.ts`; read by `runner.sh`)
 */

/** The runner's state folder in the account's home (`~/.charness-runner`). */
export const runnerStateDirName = '.charness-runner';
/** The folder of the runner's own Node.js installs inside the state folder. */
export const ownNodeDirName = 'node';

export interface RunnerHomePaths {
  homeDir: string;
  root: string;
  config: string;
  status: string;
  /** A pairing that was started and not finished (see `pairingRecovery.ts`). */
  pairing: string;
  /** An empty file: the operator paused this runner ("is this machine busy"). Read by `runner.sh probe` as `paused=`. */
  pausedFlag: string;
  /** One word, `user-service` or `system-service`, while a service is installed. Read by `runner.sh probe` as `service=`. */
  serviceMarker: string;
  /** How the link keeps the machine awake while it runs (`keepAwake.ts`): the holder process, or why none. Read by `runner.sh probe` as `awake=`. */
  awakeFile: string;
  /** The login session's agent's heartbeat (`guiAgent.ts`): its pid, when it started, when it last beat. Read by `runner.sh`. */
  guiAgentStatus: string;
  /** The steps the login session's agent is asked to run: one folder each (`runner.sh` writes them, the agent answers in them). */
  guiRequestsDir: string;
  /** One line: why the link could not install the login session's agent itself (`guiAgentHeal.ts`); absent = nothing is wrong. Read by `runner.sh` for what it says of `ios`. */
  guiInstallFailure: string;
  /** The iOS Simulator boot check's last result (`iosCheck.ts`). Read by `runner.sh probe` as `ios_boot=`. */
  iosCheck: string;
  /** Asks for a new iOS check at the next look (`iosCheck.ts` `requestIosCheck`): one line, the request's id `<ms>-<8 hex>`; taken (renamed aside) when a check starts. */
  iosCheckRequest: string;
  keysDir: string;
  clientKey: string;
  serverKey: string;
  currentApp: string;
  binDir: string;
  /** The runner's own Node.js installs (`v<version>/` each), when it has none of the shared kind. */
  ownNodeDir: string;
  /** Why the last attempt to give the runner a Node of its own failed (`nodeUpkeep.ts`); absent = nothing is wrong. */
  nodeFailure: string;
  /** When each Node version folder was last the runner's Node (`nodeUpkeep.ts`): what its removal waits a week for. */
  nodeCurrent: string;
  /** A job's global npm prefix (`NPM_CONFIG_PREFIX`): `npm i -g` writes here, never into the Node's folder. */
  npmPrefix: string;
  /** A job's `COREPACK_HOME`: where Corepack keeps the package managers it downloads. */
  corepackHome: string;
  launcher: string;
  envFile: string;
  workDir: string;
  pueueDir: string;
  pueueConfig: string;
  logsDir: string;
  buildDir: string;
}

export function getRunnerHomePaths(homeDir: string = os.homedir()): RunnerHomePaths {
  const root = path.join(homeDir, runnerStateDirName);
  return {
    homeDir,
    root,
    config: path.join(root, 'config.json'),
    status: path.join(root, 'status.json'),
    pairing: path.join(root, 'pairing.json'),
    pausedFlag: path.join(root, 'paused'),
    serviceMarker: path.join(root, 'service'),
    awakeFile: path.join(root, 'awake'),
    guiAgentStatus: path.join(root, 'gui', 'agent.json'),
    guiRequestsDir: path.join(root, 'gui', 'requests'),
    guiInstallFailure: path.join(root, 'gui', 'install-failure'),
    iosCheck: path.join(root, 'ios-check.json'),
    iosCheckRequest: path.join(root, 'ios-check-request'),
    keysDir: path.join(root, 'keys'),
    clientKey: path.join(root, 'keys', 'client_ed25519'),
    serverKey: path.join(root, 'keys', 'server_host_ed25519'),
    currentApp: path.join(root, 'current'),
    binDir: path.join(root, 'bin'),
    ownNodeDir: path.join(root, ownNodeDirName),
    nodeFailure: path.join(root, 'node-failure.json'),
    nodeCurrent: path.join(root, 'node-current.json'),
    npmPrefix: path.join(root, 'npm'),
    corepackHome: path.join(root, 'corepack'),
    launcher: path.join(root, 'bin', 'charness-runner'),
    envFile: path.join(root, 'env'),
    workDir: path.join(root, 'work'),
    pueueDir: path.join(root, 'pueue'),
    pueueConfig: path.join(root, 'pueue', 'pueue.yml'),
    logsDir: path.join(root, 'logs'),
    buildDir: path.join(root, 'build'),
  };
}

/** @description The folder of one installed copy of the package. */
export function getAppDirPath(paths: RunnerHomePaths, appId: string): string {
  return path.join(paths.root, `app.${appId}`);
}
