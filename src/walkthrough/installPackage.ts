/**
 * The published package a walkthrough records on, installed the way a user installs it but shut off from the writer's own account:
 * its install scripts see no credential, no npm settings and no home of theirs. Only `node-pty`, which the bot cannot start
 * without, gets its native build. npm is told the folder is the project (`--prefix`): the folder it runs in is not enough, npm
 * walks up to the nearest project above an empty one, installs into it and reads its `.npmrc`.
 */
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { dataDirFs } from '../dataDirFs';

const packageName = 'charness';
const nativeDependency = 'node-pty';
const packageVersionPattern = /^\d+\.\d+\.\d+$/;
const installTimeoutMs = 10 * 60 * 1000;
/** What an install needs of the caller's environment: the programs, and the registry it was told to use. */
const passedVariables = ['PATH', 'npm_config_registry'];

export class PackageVersionError extends Error {}

/** @description The environment of the install: a home, settings and a cache inside `installDir`, and nothing else of the caller's. */
export function createInstallEnvironment(installDir: string, callerEnvironment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const passed = passedVariables.flatMap((name) => (callerEnvironment[name] === undefined ? [] : [[name, callerEnvironment[name]]]));
  return {
    ...Object.fromEntries(passed),
    HOME: installDir,
    TMPDIR: installDir,
    LANG: 'C.UTF-8',
    npm_config_userconfig: path.join(installDir, 'user-npmrc'),
    npm_config_globalconfig: path.join(installDir, 'global-npmrc'),
    npm_config_cache: path.join(installDir, 'npm-cache'),
  };
}

function runNpm(args: readonly string[], installDir: string): void {
  const result = spawnSync('npm', [...args, '--prefix', installDir], { cwd: installDir, env: createInstallEnvironment(installDir, process.env), stdio: 'inherit', timeout: installTimeoutMs });
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed (exit ${result.status ?? result.signal})`);
}

/** @description Install `charness@<version>` into `installDir`; resolves its `cli.js`. */
export function installPackage(version: string, folder: string): string {
  if (!packageVersionPattern.test(version)) throw new PackageVersionError(`--package takes a version X.Y.Z, not ${version}`);
  // npm resolves `--prefix` from the folder it runs in: a relative `TMPDIR` would name the folder twice.
  const installDir = path.resolve(folder);
  // A project of its own, for whatever reads the folder rather than npm's flags (an install script's own npm call).
  dataDirFs.writeFileSync(path.join(installDir, 'package.json'), '{ "private": true }\n');
  runNpm(['install', `${packageName}@${version}`, '--ignore-scripts', '--no-audit', '--no-fund'], installDir);
  runNpm(['rebuild', nativeDependency], installDir);
  return path.join(installDir, 'node_modules', packageName, 'dist', 'cli.js');
}
