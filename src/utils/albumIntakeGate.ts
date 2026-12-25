/**
 * @description One intake check per media album. Telegram delivers an album as N separate messages, and the check that lets a file in
 * may wake a sleeping conversation. Checked item by item, a wake that failed for the first item and worked for the next one told the
 * person to send the album again while the rest of it still went to the agent (TGC-99). So the first item's check decides for the whole
 * album: every later item gets its answer, whether it comes while the check still runs or after it.
 */

export interface AlbumIntakeGate {
  /**
   * The album's answer: `runCheck` runs for its first item only. A check that threw is not an answer: the next item runs its own. A wake
   * that breaks off with an error does not throw here, it answers «no» like any failed start (TGC-114).
   */
  check(groupKey: string, runCheck: () => Promise<boolean>): Promise<boolean>;
}

interface AlbumAnswer {
  answer: Promise<boolean>;
  /** When the answer was last given to an item; `null` while the check still runs, which may take as long as a start does. */
  lastUsedAtMs: number | null;
}

/**
 * @description Create an {@link AlbumIntakeGate}. An answer is kept until `keepMs` have passed since an item last used it, then dropped
 * by the next check of any album. `now` is the clock, a parameter so that tests drive it.
 */
export function createAlbumIntakeGate(options: { keepMs: number; now?: () => number }): AlbumIntakeGate {
  const { keepMs, now = Date.now } = options;
  const answers = new Map<string, AlbumAnswer>();

  function dropOldAnswers(): void {
    for (const [groupKey, { lastUsedAtMs }] of answers) {
      if (lastUsedAtMs !== null && now() - lastUsedAtMs > keepMs) answers.delete(groupKey);
    }
  }

  return {
    async check(groupKey, runCheck) {
      dropOldAnswers();
      const known = answers.get(groupKey);
      const album: AlbumAnswer = known ?? { answer: runCheck(), lastUsedAtMs: null };
      if (!known) answers.set(groupKey, album);
      try {
        const isLetIn = await album.answer;
        album.lastUsedAtMs = now();
        return isLetIn;
      } catch (error) {
        if (answers.get(groupKey) === album) answers.delete(groupKey);
        throw error;
      }
    },
  };
}
