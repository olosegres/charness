/**
 * @description The named OpenCode logins a «➕ Add» created and that have not signed in yet (decision (agent), final review W4): a login
 * whose first sign-in is cancelled, refused (another topic's flow is busy), fails, or never starts — the method menu left untapped for
 * 15 minutes — holds no sign-in and would only keep its name taken and sit on `/accounts` and `/limits` as «🔑 not signed in». Once nothing
 * is under way for it any more it is removed, so its name is free again: at once when its sign-in ends (the bot calls
 * {@link releaseAbandoned} then), before a new name is checked, and every minute. From the moment it is noted until its method menu is
 * posted it counts as under way by itself (the menu is still being read from the server). A login that signed in is forgotten here
 * (it is an account like any other); one the operator removed meanwhile is forgotten too. Kept in memory: a restart in between leaves
 * such a login, which ⚙️ Manage removes.
 */

import type { OpenCodeProfile } from './openCodeProfiles';

/** How often the logins are looked at while any waits; the look before a name is checked is the one that frees a name at once. */
export const newOpenCodeLoginSweepIntervalMs = 60_000;

export interface NewOpenCodeLoginsPorts {
  /** The login as it is on disk now; `undefined` once removed. */
  readProfile: (id: string) => OpenCodeProfile | undefined;
  /** It holds a sign-in of its provider. */
  checkIsSignedIn: (profile: OpenCodeProfile) => boolean;
  /** A sign-in of it is under way: a browser or device flow, a key awaited, a method menu posted lately. */
  checkIsSignInUnderWay: (profile: OpenCodeProfile) => boolean;
  /** Remove the login (its files; its server, if one ever started). */
  remove: (profile: OpenCodeProfile) => Promise<void>;
}

export function createNewOpenCodeLogins(ports: NewOpenCodeLoginsPorts, sweepIntervalMs = newOpenCodeLoginSweepIntervalMs) {
  const waiting = new Set<string>();
  /** Noted, its method menu not posted yet: under way whatever the ports say. */
  const starting = new Set<string>();
  let timer: ReturnType<typeof setInterval> | null = null;

  function stopTimerWhenIdle(): void {
    if (waiting.size > 0 || timer === null) return;
    clearInterval(timer);
    timer = null;
  }

  /**
   * Remove every remembered login that is still not signed in and has nothing under way; resolves the ids removed. Never rejects: a
   * removal that fails is kept for the next look.
   */
  async function releaseAbandoned(): Promise<string[]> {
    const removed: string[] = [];
    for (const id of [...waiting]) {
      const profile = ports.readProfile(id);
      if (profile === undefined || ports.checkIsSignedIn(profile)) {
        waiting.delete(id);
        continue;
      }
      if (starting.has(id) || ports.checkIsSignInUnderWay(profile)) continue;
      try {
        await ports.remove(profile);
        waiting.delete(id);
        removed.push(id);
        console.log(`[accounts] removed the OpenCode login ${id}: its first sign-in ended without signing it in`);
      } catch (error) {
        console.warn(`[accounts] could not remove the abandoned OpenCode login ${id}:`, error instanceof Error ? error.message : error);
      }
    }
    stopTimerWhenIdle();
    return removed;
  }

  /**
   * Remember a login «➕ Add» just created; it is looked at every {@link newOpenCodeLoginSweepIntervalMs} until it signs in or goes. It
   * counts as under way until the returned callback says its sign-in started (its method menu posted, or its one method begun).
   */
  function note(profile: OpenCodeProfile): () => void {
    waiting.add(profile.id);
    starting.add(profile.id);
    if (timer === null) {
      timer = setInterval(() => { void releaseAbandoned(); }, sweepIntervalMs);
      timer.unref();
    }
    return () => { starting.delete(profile.id); };
  }

  /** Whether the login is one «➕ Add» created that has not signed in (nor been removed) yet. */
  function checkIsNew(id: string): boolean {
    return waiting.has(id);
  }

  return { note, releaseAbandoned, checkIsNew };
}
