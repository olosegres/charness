/**
 * @description Debounced batching of Telegram media-album items.
 *
 * A media album (multiple photos/files sent as one visual message) arrives over
 * the Bot API as N SEPARATE messages that share a `media_group_id`, delivered in
 * a quick burst. Forwarding each as its own agent prompt makes them abort one
 * another's generation, and any per-item gating hint ("no agent running") fires
 * N times. This collector coalesces a group: each {@link MediaGroupCollector.collect}
 * call appends the item and resets a per-group debounce timer; once the burst
 * settles (no new item for `debounceMs`) the `onFlush` callback fires ONCE with
 * the group's items in arrival order.
 *
 * An item is collected once its file is downloaded, and a download may take longer than the quiet period: a group whose item is still
 * on its way ({@link MediaGroupCollector.expectItem}) does not settle, or a slow album would reach the agent in pieces (TGC-113).
 * A file that never arrives holds its group for `maxExpectMs` at most.
 *
 * It also owns the per-group HINT DEDUPE ({@link MediaGroupCollector.checkShouldAnnounceOnce}):
 * a small set keyed by the same group key so a gating reply (no agent / unbound)
 * or a download-error reply is emitted only once per album. Entries are dropped
 * when the group flushes or times out, so the structure can't leak; an explicit
 * cap bounds it even against a pathological flood of distinct group keys.
 *
 * Side-effect-free apart from timers — `debounceMs` is a constructor param so
 * tests drive it with real short timers (e.g. 50ms) instead of mocking the clock.
 */

/**
 * Hard ceiling on concurrently-tracked groups. Telegram albums settle within a
 * couple of seconds, so live groups are normally 0–1; this only guards against a
 * degenerate flood of distinct keys never flushing. When exceeded, the oldest
 * group is force-flushed to reclaim its slot rather than dropped silently.
 */
const maxConcurrentGroups = 256;

interface GroupState<TItem> {
  items: TItem[];
  /** The running debounce; `null` while an expected item holds the group open. */
  timer: ReturnType<typeof setTimeout> | null;
  /** How many items are on their way. */
  expectedCount: number;
  /** Whether the one-shot per-group announcement has already been claimed. */
  isAnnounced: boolean;
}

export interface MediaGroupCollector<TItem> {
  /**
   * Append an item to its group and (re)arm the group's debounce timer. The
   * group flushes `debounceMs` after the LAST collected item, and never while
   * another one is expected.
   */
  collect(groupKey: string, item: TItem): void;
  /**
   * Keep the group open for an item that is on its way. The caller runs the returned function once the item is collected or has
   * failed; the debounce starts then. After `maxExpectMs` the group stops waiting by itself, and an item collected later than that
   * opens a group of its own.
   */
  expectItem(groupKey: string): () => void;
  /**
   * One-shot guard for per-group side effects (gating hints, dedup'd error
   * replies). Returns `true` the FIRST time it is called for a still-open group
   * key and `false` for every subsequent call until that group flushes. A group
   * key with no live entry is created on demand so a hint can be claimed before
   * (or without) any item is collected.
   */
  checkShouldAnnounceOnce(groupKey: string): boolean;
  /**
   * The bot stops: every open group ends unflushed. Returns the keys of those that lose something, a collected item
   * ({@link MediaGroupCollectorOptions.checkIsLosable}) or one on its way, for the caller to tell; what still comes afterwards is ignored, so nothing told as lost is handed over in the last moment.
   */
  close(): string[];
  /** Whether the bot is stopping ({@link close}). */
  readonly isClosed: boolean;
  /** Number of groups currently open. */
  readonly size: number;
}

export interface MediaGroupCollectorOptions<TItem> {
  /** Quiet period after the last item before a group flushes. */
  debounceMs: number;
  /** The most a group waits for one expected item. */
  maxExpectMs: number;
  /** Is a collected item a loss when the bot stops? One that brought no file is not: the person was told already. Every item is by default. */
  checkIsLosable?: (item: TItem) => boolean;
  /** Invoked once per settled group with its items in arrival order. */
  onFlush: (groupKey: string, items: TItem[]) => void;
}

/**
 * @description Create a {@link MediaGroupCollector}. The returned object holds
 * per-group timers internally; there is no global timer, so an idle collector
 * costs nothing.
 */
export function createMediaGroupCollector<TItem>(
  options: MediaGroupCollectorOptions<TItem>,
): MediaGroupCollector<TItem> {
  const { debounceMs, maxExpectMs, checkIsLosable = () => true, onFlush } = options;
  const groups = new Map<string, GroupState<TItem>>();
  let isClosed = false;

  function flush(groupKey: string): void {
    const group = groups.get(groupKey);
    if (!group) return;
    stopTimer(group);
    groups.delete(groupKey);
    // Flush even an item-less group (it may exist only to hold a claimed hint);
    // an empty array is a harmless no-op for the typical onFlush.
    onFlush(groupKey, group.items);
  }

  function startTimer(run: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(run, delayMs);
    // Don't let a pending album timer keep the process alive on shutdown.
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function stopTimer(group: GroupState<TItem>): void {
    if (group.timer !== null) clearTimeout(group.timer);
    group.timer = null;
  }

  /** (Re)start the group's quiet period, unless an item is still on its way. */
  function armDebounce(groupKey: string, group: GroupState<TItem>): void {
    stopTimer(group);
    if (group.expectedCount === 0) group.timer = startTimer(() => flush(groupKey), debounceMs);
  }

  function ensureGroup(groupKey: string): GroupState<TItem> {
    const existing = groups.get(groupKey);
    if (existing) return existing;
    if (groups.size >= maxConcurrentGroups) {
      // Reclaim a slot by flushing the oldest (insertion-ordered) group.
      const oldestKey = groups.keys().next().value;
      if (oldestKey !== undefined) flush(oldestKey);
    }
    const created: GroupState<TItem> = { items: [], timer: null, expectedCount: 0, isAnnounced: false };
    groups.set(groupKey, created);
    armDebounce(groupKey, created);
    return created;
  }

  return {
    collect(groupKey, item) {
      if (isClosed) return;
      const group = ensureGroup(groupKey);
      group.items.push(item);
      armDebounce(groupKey, group);
    },
    expectItem(groupKey) {
      if (isClosed) return () => {};
      const group = ensureGroup(groupKey);
      group.expectedCount += 1;
      stopTimer(group);
      let isExpected = true;
      const stopExpecting = (): void => {
        if (!isExpected) return;
        isExpected = false;
        clearTimeout(limit);
        group.expectedCount -= 1;
        // The group may be gone already (its slot was reclaimed), and its key may name a newer one.
        if (groups.get(groupKey) === group) armDebounce(groupKey, group);
      };
      const limit = startTimer(stopExpecting, maxExpectMs);
      return stopExpecting;
    },
    checkShouldAnnounceOnce(groupKey) {
      if (isClosed) return false;
      const group = ensureGroup(groupKey);
      if (group.isAnnounced) return false;
      group.isAnnounced = true;
      return true;
    },
    close() {
      isClosed = true;
      const lostKeys = [...groups].filter(([, group]) => group.items.some(checkIsLosable) || group.expectedCount > 0).map(([groupKey]) => groupKey);
      for (const group of groups.values()) stopTimer(group);
      groups.clear();
      return lostKeys;
    },
    get isClosed() {
      return isClosed;
    },
    get size() {
      return groups.size;
    },
  };
}
