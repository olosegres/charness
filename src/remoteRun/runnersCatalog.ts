import * as os from 'os';
import type { ConfigFileLoad } from '../configDirFile';
import { createHubContext, getHandMadeRunnersPath } from '../runners/hubPaths';
import { loadShortNames, type ShortNamesFile } from '../runners/shortNames';
import { loadPairedRunners } from './pairedRunners';
import { loadRunnersConfig, loadRunnersConfigAt, type RunnerConfig, type RunnersConfig } from './runnersConfig';

/**
 * @description Every runner `remote-run` may use: the hand-made ones of `runners.json` (plain ssh, phase 1) and the paired ones of the
 * hub's registry (`pairedRunners.ts`), as one list with the hand-made first — the order `pickRunner` walks. A name in both is an error
 * that names it (a runner is addressed by name, in job ids too); pairing itself avoids the clash by renaming a newcomer (`-2`), so it can
 * only come from a hand edit made afterwards. This is the only place that knows both sources; it is kept apart from `runnersConfig.ts`
 * because the hub registry's schemas import that file.
 *
 * Every runner gets its `shortName` here (`runners/shortNames.ts`): the stored one, else its name. A stored one that clashes with another runner's name
 * or short name (a later hand edit of `runners.json` can make it) is set aside for that runner — it goes by its full name — and said in `warnings`,
 * never as an error: a clash must not block every command.
 *
 * The loads are stamp-cached, so the bot MCP can read the runners (`runnerSummary.ts`) on every connect for the cost of a few `stat` calls.
 */

/** @name ShortNameSubject @description What the short-name rule reads of a runner: its name, and — a paired one — its registry id. */
interface ShortNameSubject {
  name: string;
  paired?: { runnerId: string };
}

/** The runners with their short names applied (see the description above), and what was set aside. */
function applyShortNames<TRunner extends ShortNameSubject>(runners: readonly TRunner[], file: ShortNamesFile): { runners: Array<TRunner & { shortName: string }>; warnings: string[] } {
  const names = new Set(runners.map((runner) => runner.name));
  const usedShortNames = new Set<string>();
  const warnings: string[] = [];
  const named = runners.map((runner): TRunner & { shortName: string } => {
    const stored = runner.paired === undefined ? file.handMade[runner.name] : file.paired[runner.paired.runnerId];
    if (stored === undefined || stored === runner.name) return { ...runner, shortName: runner.name };
    if (names.has(stored) || usedShortNames.has(stored)) {
      warnings.push(`runner "${runner.name}": its short name "${stored}" is another runner's name or short name, so it goes by its full name — set another with \`charness runners short-name ${runner.name} <short name>\``);
      return { ...runner, shortName: runner.name };
    }
    usedShortNames.add(stored);
    return { ...runner, shortName: stored };
  });
  return { runners: named, warnings };
}

/** The store's content as the rule reads it: a store that cannot be read sets no short name. */
function readShortNamesForRule(hubDir: string): ShortNamesFile {
  const load = loadShortNames(hubDir);
  return load.status === 'invalid' ? { paired: {}, handMade: {} } : load.config;
}

/**
 * @description The short name each PAIRED runner goes by, by its registry id — the catalog's own rule (a stored one that clashes with another runner's name or
 * short name is set aside), for a surface that reads the registry itself (the bot's `/runners`), so it heads a machine the way `charness runners` does.
 */
export function getPairedRunnerShortNames(hubDir: string, paired: ReadonlyArray<{ id: string; name: string }>): Map<string, string> {
  const handMade = loadRunnersConfigAt(getHandMadeRunnersPath(hubDir)).config?.runners ?? [];
  const handMadeNames = new Set(handMade.map((runner) => runner.name));
  const subjects: ShortNameSubject[] = [...handMade, ...paired.filter((runner) => !handMadeNames.has(runner.name)).map((runner) => ({ name: runner.name, paired: { runnerId: runner.id } }))];
  const shortNames = new Map<string, string>();
  for (const runner of applyShortNames(subjects, readShortNamesForRule(hubDir)).runners) {
    if (runner.paired !== undefined) shortNames.set(runner.paired.runnerId, runner.shortName);
  }
  return shortNames;
}

/** @description The runners of the user whose home is `homeDir`. `missing` = neither a `runners.json` nor a paired runner; `invalid` carries every problem and, when there is one, the last good (or best-effort) list. */
export function loadRunnersCatalog(homeDir: string = os.homedir()): ConfigFileLoad<RunnersConfig> {
  const handMade = loadRunnersConfig(homeDir);
  const paired = loadPairedRunners(homeDir);
  const handMadeRunners: RunnerConfig[] = handMade.config?.runners ?? [];
  const pairedRunners: RunnerConfig[] = paired.config?.runners ?? [];
  const handMadeNames = new Set(handMadeRunners.map((runner) => runner.name));
  const clashes = pairedRunners.filter((runner) => handMadeNames.has(runner.name));
  const errors = [
    ...(handMade.status === 'invalid' ? handMade.errors : []),
    ...(paired.status === 'invalid' ? paired.errors : []),
    ...clashes.map((runner) => `runner "${runner.name}" is in runners.json and also paired — rename the runners.json entry (or remove the pairing)`),
  ];
  const clashingNames = new Set(clashes.map((runner) => runner.name));
  const hubDir = createHubContext({ homeDir }).dir;
  const shortNames = loadShortNames(hubDir);
  const named = applyShortNames([...handMadeRunners, ...pairedRunners.filter((runner) => !clashingNames.has(runner.name))], readShortNamesForRule(hubDir));
  const warnings = [...(shortNames.status === 'invalid' ? shortNames.errors.map((error) => `${error} — the runners go by their full names until it is fixed`) : []), ...named.warnings];
  const config: RunnersConfig = { runners: named.runners, ...(warnings.length === 0 ? {} : { warnings }) };
  if (errors.length > 0) return { status: 'invalid', config: config.runners.length > 0 ? config : null, errors };
  return { status: handMade.status === 'missing' && paired.status === 'missing' ? 'missing' : 'ok', config };
}
