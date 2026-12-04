/**
 * @description How many things are in flight per key (a conversation's key string): `begin` counts one more and hands back the
 * function that ends it, so several handlings of one conversation at once never clear each other's mark. The function ends its
 * own handling ONCE, however often it is called — a branch that ends early and the `finally` after it may both call it.
 */
export class KeyedInFlight {
  private readonly counts = new Map<string, number>();

  /** Count one more thing in flight for `key`; call the result when it is over. */
  begin(key: string): () => void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    let isEnded = false;
    return () => {
      if (isEnded) return;
      isEnded = true;
      const remaining = (this.counts.get(key) ?? 1) - 1;
      if (remaining > 0) this.counts.set(key, remaining);
      else this.counts.delete(key);
    };
  }

  /** Whether anything of `key` is still in flight. */
  has(key: string): boolean {
    return this.counts.has(key);
  }
}
