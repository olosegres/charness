import { randomUUID } from 'node:crypto';
import { keyToString, type SessionKey } from '../sessionKey';
import {
  checkIsLimitHeldPrompt,
  checkIsPauseHeldPrompt,
  getHeldPromptsWith,
  getHeldPromptsWithOpenCodePrompt,
  limitHeldPromptsMax,
  type HeldScheduledRun,
  type LimitHeldPrompt,
  type OpenCodeHeldPrompt,
  type PostedKeptPrompt,
  type PauseHeldKind,
} from './limitHeldPrompts';

/**
 * @name LimitHeldPromptStore
 * @description Where held prompts live — `state.json`, per conversation, apart
 * from the retry record: the wait can end without its resume (the operator
 * writes, skips or disables it, the session ends) and the prompts must outlive it.
 * Both calls are synchronous, so a take is atomic within one turn of the loop.
 */
export interface LimitHeldPromptStore {
  getLimitHeldPrompts: (key: SessionKey) => LimitHeldPrompt[];
  setLimitHeldPrompts: (key: SessionKey, prompts: readonly LimitHeldPrompt[]) => void;
}

/**
 * @name LimitHeldPromptQueueDeps
 * @description `checkIsLimitWaitArmed` — whether `key` waits out an ARMED usage
 * limit right now (a fired record is history, not a wait). `checkIsPauseHolding` — whether a task pause holds the conversation now
 * (`trackers/taskPause.ts`: paused, or its resume's continue prompt not written yet); absent: never.
 */
export interface LimitHeldPromptQueueDeps {
  store: LimitHeldPromptStore;
  checkIsLimitWaitArmed: (key: SessionKey) => boolean;
  checkIsPauseHolding?: (key: SessionKey) => boolean;
}

/** @name PauseHeldItem @description What a prompt held over a pause is ({@link LimitHeldPrompt.kind}) and whose request it belongs to. */
export interface PauseHeldItem {
  kind: PauseHeldKind;
  requestId?: string;
  /** A scheduled run as it fired: what is kept while OpenCode is not ready posts it anew ({@link OpenCodeHeldPrompt.run}). */
  run?: HeldScheduledRun;
}

/**
 * @name HeldPromptsClaim
 * @description The held prompts a taker carries, claimed (other takers skip them) until its write is over: `commit` — the write landed,
 * they leave the hold; `release` — it did not, they stay held in their order. Only the first of the two counts.
 */
export interface HeldPromptsClaim {
  items: readonly LimitHeldPrompt[];
  commit: () => void;
  release: () => void;
}

/** One held item's identity within its conversation: its text and request (two holds of the same text are the same run). */
function getItemIdentity(prompt: LimitHeldPrompt): string {
  return `${prompt.requestId ?? ''}\u0000${prompt.text}`;
}

/**
 * @description The held prompts of usage-limit waits (Jira plan R23) and of task pauses (S4b): held while a wait is armed or a pause
 * holds the conversation, released — never dropped — once neither does: after the next prompt forwarded to the conversation's session
 * (the resume's, the operator's next message, a later post), or on their own when a session starts. One gate for holding AND releasing:
 * «a limit wait OR a pause». Whatever is held leaves only with a write that lands: a taker claims what it carries for the length of its
 * write. An item held while a pause holds (`heldFor: 'pause'`) is counted by no cap. The third kind, what is kept while OpenCode is not
 * ready, lies in the same list and is nobody's here: only its keeper (`openCodeHold.ts`) takes it out, one by one.
 */
export class LimitHeldPromptQueue {
  /** Per conversation, the held prompts a taker is writing now: every other taker skips them. Memory only: a restart finds them held. */
  private readonly claimedIdentities = new Map<string, Set<string>>();

  constructor(private readonly deps: LimitHeldPromptQueueDeps) {}

  /** Whether the gate is closed for `key`: a usage-limit wait is armed, or a pause holds it. */
  checkIsGateClosed(key: SessionKey): boolean {
    return this.deps.checkIsLimitWaitArmed(key) || this.deps.checkIsPauseHolding?.(key) === true;
  }

  /**
   * @description Hold `text` while a usage-limit wait is armed or a pause holds the conversation; `false` — neither, post as usual.
   * `heldText` is what it says when it arrives late (R27), when that differs; the run itself is identified by `text`. `pauseItem` —
   * what it is, for a pause's release by kind; held while a pause holds, it is a pause item (a limit wait beside it or not).
   */
  holdPrompt(key: SessionKey, text: string, heldText?: string, pauseItem?: PauseHeldItem): boolean {
    const isPauseHolding = this.deps.checkIsPauseHolding?.(key) === true;
    if (!isPauseHolding && !this.deps.checkIsLimitWaitArmed(key)) return false;
    const prompt: LimitHeldPrompt = {
      text,
      ...(heldText === undefined || heldText === text ? {} : { heldText }),
      ...(isPauseHolding ? { heldFor: 'pause' as const, kind: pauseItem?.kind ?? 'prompt', ...(pauseItem?.requestId === undefined ? {} : { requestId: pauseItem.requestId }) } : {}),
    };
    const { held, droppedCount } = getHeldPromptsWith(this.deps.store.getLimitHeldPrompts(key), prompt);
    if (droppedCount > 0) {
      console.warn(`[limitHeld] ${keyToString(key)}: ${droppedCount} oldest held prompt(s) dropped (at most ${limitHeldPromptsMax})`);
    }
    this.deps.store.setLimitHeldPrompts(key, held);
    console.log(`[limitHeld] ${keyToString(key)}: prompt held until the ${isPauseHolding ? 'pause' : 'usage-limit wait'} ends (${held.length} held)`);
    return true;
  }

  /**
   * @description Add a pause item whatever the gate says (the pause note the resume hands to an armed wait). Debounced like any hold.
   */
  addPauseItem(key: SessionKey, text: string, item: PauseHeldItem): void {
    const prompt: LimitHeldPrompt = { text, heldFor: 'pause', kind: item.kind, ...(item.requestId === undefined ? {} : { requestId: item.requestId }) };
    this.deps.store.setLimitHeldPrompts(key, getHeldPromptsWith(this.deps.store.getLimitHeldPrompts(key), prompt).held);
  }

  /**
   * @description The held prompts that go after a prompt about to be forwarded to the session; none while a wait is still armed or a
   * pause holds. They stay held: whoever writes them claims them in the same tick ({@link claim}).
   */
  listForForward(key: SessionKey): LimitHeldPrompt[] {
    if (this.checkIsGateClosed(key)) return [];
    return this.listUnclaimed(key).filter((prompt) => checkIsPauseHeldPrompt(prompt) || checkIsLimitHeldPrompt(prompt));
  }

  /**
   * @description {@link listForForward} for a session that starts with nothing else to forward: no pause item is among them, those ride
   * the resume's prompt, or go their own way when the pause ends without one.
   */
  listForStart(key: SessionKey): LimitHeldPrompt[] {
    return this.listForForward(key).filter(checkIsLimitHeldPrompt);
  }

  /** @description The pause items held for `key` (claimed or not), in held order. */
  listPauseItems(key: SessionKey): LimitHeldPrompt[] {
    return this.deps.store.getLimitHeldPrompts(key).filter(checkIsPauseHeldPrompt);
  }

  /**
   * @description Claim every pause item of `key` no other taker writes now, whatever the gate says: the resume's continue prompt is the
   * one taker while its mark stands. See {@link HeldPromptsClaim}.
   */
  claimPauseItems(key: SessionKey): HeldPromptsClaim {
    return this.claim(key, this.listUnclaimed(key).filter(checkIsPauseHeldPrompt));
  }

  /** @description Claim `items`, read in this tick, for a write that carries them. See {@link HeldPromptsClaim}. */
  claim(key: SessionKey, items: readonly LimitHeldPrompt[]): HeldPromptsClaim {
    const conversationKey = keyToString(key);
    const claimed = this.claimedIdentities.get(conversationKey) ?? new Set<string>();
    const identities = new Set(items.map(getItemIdentity));
    for (const identity of identities) claimed.add(identity);
    this.claimedIdentities.set(conversationKey, claimed);
    let isSettled = false;
    const dropClaim = (): void => {
      for (const identity of identities) claimed.delete(identity);
      // A claim that held nothing may outlive the set it was made in: the topic's set is a newer message's by then.
      if (claimed.size === 0 && this.claimedIdentities.get(conversationKey) === claimed) this.claimedIdentities.delete(conversationKey);
    };
    return {
      items,
      commit: () => {
        if (isSettled) return;
        isSettled = true;
        dropClaim();
        const held = this.deps.store.getLimitHeldPrompts(key);
        const kept = held.filter((prompt) => prompt.openCode !== undefined || !identities.has(getItemIdentity(prompt)));
        if (kept.length === held.length) return;
        this.deps.store.setLimitHeldPrompts(key, kept);
        console.log(`[limitHeld] ${conversationKey}: ${held.length - kept.length} held prompt(s) released`);
      },
      release: () => {
        if (isSettled) return;
        isSettled = true;
        dropClaim();
      },
    };
  }

  /**
   * @description Take every pause item of `key` that no taker writes now, out of the hold (a pause that ended without a resume releases
   * them to their own paths); the limit wait's items stay.
   */
  takePauseItems(key: SessionKey): LimitHeldPrompt[] {
    const claimed = this.claimedIdentities.get(keyToString(key));
    const held = this.deps.store.getLimitHeldPrompts(key);
    const taken = held.filter((prompt) => checkIsPauseHeldPrompt(prompt) && claimed?.has(getItemIdentity(prompt)) !== true);
    if (taken.length === 0) return [];
    this.deps.store.setLimitHeldPrompts(key, held.filter((prompt) => !taken.includes(prompt)));
    console.log(`[limitHeld] ${keyToString(key)}: ${taken.length} prompt(s) held over the pause taken for their own paths`);
    return taken;
  }

  /** @description Keep `prompt` for the time OpenCode is not ready, behind what is kept already; `false`: this very one is. */
  addOpenCodePrompt(key: SessionKey, prompt: Omit<OpenCodeHeldPrompt, 'id'>): boolean {
    const held = getHeldPromptsWithOpenCodePrompt(this.deps.store.getLimitHeldPrompts(key), { ...prompt, id: randomUUID() });
    if (held === null) return false;
    this.deps.store.setLimitHeldPrompts(key, held);
    return true;
  }

  /** @description What is kept for `key` while OpenCode is not ready, in the order it came. */
  listOpenCodePrompts(key: SessionKey): OpenCodeHeldPrompt[] {
    return this.deps.store.getLimitHeldPrompts(key).flatMap(({ openCode }) => openCode ?? []);
  }

  /** @description Note as what a kept prompt is about to be posted ({@link OpenCodeHeldPrompt.posted}). */
  notePostedOpenCodePrompt(key: SessionKey, id: string, posted: PostedKeptPrompt): void {
    const held = this.deps.store.getLimitHeldPrompts(key);
    this.deps.store.setLimitHeldPrompts(key, held.map((prompt) => (prompt.openCode?.id === id ? { ...prompt, openCode: { ...prompt.openCode, posted } } : prompt)));
  }

  /** @description The prompt reached the agent, or never will: it is kept no more. */
  removeOpenCodePrompt(key: SessionKey, id: string): void {
    const held = this.deps.store.getLimitHeldPrompts(key);
    const kept = held.filter(({ openCode }) => openCode?.id !== id);
    if (kept.length !== held.length) this.deps.store.setLimitHeldPrompts(key, kept);
  }

  /** What no taker writes now. */
  private listUnclaimed(key: SessionKey): LimitHeldPrompt[] {
    const claimed = this.claimedIdentities.get(keyToString(key));
    return this.deps.store.getLimitHeldPrompts(key).filter((prompt) => claimed?.has(getItemIdentity(prompt)) !== true);
  }
}
