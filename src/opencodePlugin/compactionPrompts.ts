/**
 * @description The prompt of the compaction each session is in, from the `compaction` hook that builds it to the place that
 * puts it into the request. Process-wide: after an update of the plugin one build reads what another wrote (a compaction that
 * is waiting for its model; the `claude-agent` wrapper, which outlives a reload). So the shape of an entry never changes.
 */

export interface CompactionPrompt {
  reason: 'manual' | 'auto';
  /** `null` while it could not be built. */
  prompt: string | null;
}

const compactionPromptsKey = Symbol.for('charness.compactionPrompts');

export function getCompactionPrompts(): Map<string, CompactionPrompt> {
  const existing: Map<string, CompactionPrompt> | undefined = Reflect.get(globalThis, compactionPromptsKey);
  if (existing) return existing;
  const created = new Map<string, CompactionPrompt>();
  Reflect.set(globalThis, compactionPromptsKey, created);
  return created;
}
