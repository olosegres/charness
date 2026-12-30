import * as path from 'path';
import { dataDirFs } from '../dataDirFs';
import { UpdateSourceError } from './npmSource';

/** The worker's own entry under `dist/`: a file nodemon watches, whose mtime alone makes it replace the worker. */
const hotWorkerEntryRelativePath = path.join('dist', 'cli', 'botEntry.js');

/**
 * @description Ask the hot supervisor's nodemon for a new worker of the install at `packageRoot`, the supervisor staying as it
 * is. The calling worker is stopped a moment later: one still running after that was not replaced.
 */
export async function reloadHotWorker(packageRoot: string): Promise<void> {
  const entry = path.join(packageRoot, hotWorkerEntryRelativePath);
  const now = new Date();
  try {
    await dataDirFs.promises.utimes(entry, now, now);
  } catch (error) {
    throw new UpdateSourceError(`cannot ask the hot worker to reload (${entry}): ${error instanceof Error ? error.message : String(error)}`);
  }
}
