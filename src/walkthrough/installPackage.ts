/**
 * The published package a walkthrough records on, installed the way a user installs it but shut off from the writer's own account:
 * its install scripts see no credential, no npm settings and no home of theirs. Only `node-pty`, which the bot cannot start
 * without, gets its native build.
 */
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';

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
  const result = spawnSync('npm', args, { cwd: installDir, env: createInstallEnvironment(installDir, process.env), stdio: 'inherit', timeout: installTimeoutMs });
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed (exit ${result.status ?? result.signal})`);
}

/** @description Install `charness@<version>` into `installDir`; resolves its `cli.js`. */
export function installPackage(version: string, installDir: string): string {
  if (!packageVersionPattern.test(version)) throw new PackageVersionError(`--package takes a version X.Y.Z, not ${version}`);
  runNpm(['install', `${packageName}@${version}`, '--ignore-scripts', '--no-audit', '--no-fund'], installDir);
  runNpm(['rebuild', nativeDependency], installDir);
  return path.join(installDir, 'node_modules', packageName, 'dist', 'cli.js');
}
