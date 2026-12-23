/**
 * @description The plugin's one way to say something went wrong: a line in the server's log. A hook must not throw for an
 * automatic compaction or a summary it could not add to — a failed automatic compaction is retried before every model call
 * and would leave the session stuck — so this is often all that happens.
 */
export function logPluginError(message: string, error?: unknown): void {
  if (error === undefined) console.error(`[charness] ${message}`);
  else console.error(`[charness] ${message}:`, error);
}
