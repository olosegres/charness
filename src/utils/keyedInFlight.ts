/**
 * @description How many things are in flight per key (a conversation's key string): `begin` counts one more and hands back the
 * function that ends it, so several handlings of one conversation at once never clear each other's mark. The function ends its
 * own handling ONCE, however often it is called — a branch that ends early and the `finally` after it may both call it.
 */
export class KeyedInFlight {
  private readonly counts = new Map<string, number>();
  /** Who waits for a key to have nothing in flight ({@link whenCleared}). */
  private readonly clearedWaiters = new Map<string, Array<() => void>>();

  /**
   * Count one more thing in flight for `key`; call the result when it is over. `onCleared` runs, synchronously inside that call, when
   * it leaves nothing in flight for `key` — never for an end that leaves another handling of the key running, nor for a repeated end.
   */
  begin(key: string, onCleared?: () => void): () => void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    let isEnded = false;
    return () => {
      if (isEnded) return;
      isEnded = true;
      const remaining = (this.counts.get(key) ?? 1) - 1;
      if (remaining > 0) {
        this.counts.set(key, remaining);
        return;
      }
      this.counts.delete(key);
      onCleared?.();
      const waiters = this.clearedWaiters.get(key) ?? [];
      this.clearedWaiters.delete(key);
      for (const resolve of waiters) resolve();
    };
  }

  /**
   * Resolves `cleared` once nothing of `key` is in flight — at once when nothing is now, else when its last handling ends —, or
   * `timedOut` after `timeoutMs`, which also drops this waiter: a key whose handling never ends keeps no waiter of a wait given up.
   */
  whenCleared(key: string, timeoutMs: number): Promise<'cleared' | 'timedOut'> {
    if (!this.counts.has(key)) return Promise.resolve('cleared');
    return new Promise((resolve) => {
      const handleCleared = (): void => {
        clearTimeout(timeout);
        resolve('cleared');
      };
      const timeout = setTimeout(() => {
        this.removeClearedWaiter(key, handleCleared);
        resolve('timedOut');
      }, timeoutMs);
      this.clearedWaiters.set(key, [...(this.clearedWaiters.get(key) ?? []), handleCleared]);
    });
  }

  /** Whether anything of `key` is still in flight. */
  has(key: string): boolean {
    return this.counts.has(key);
  }

  private removeClearedWaiter(key: string, waiter: () => void): void {
    const remaining = (this.clearedWaiters.get(key) ?? []).filter((candidate) => candidate !== waiter);
    if (remaining.length > 0) this.clearedWaiters.set(key, remaining);
    else this.clearedWaiters.delete(key);
  }
}
