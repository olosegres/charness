/**
 * @description The one question asked before a turn of an OpenCode 2 conversation: may it be paid by the login its provider has now?
 * A turn of a signed-out provider would not simply fail: the server takes a key it finds in the project's own config, or another
 * provider's model.
 *
 * The answer is about one provider. Which one the turn runs on is settled only with its model, so the caller looks at that once more
 * before it asks for the turn ({@link OpenCodeV2TurnClearance.checkIsFor}).
 *
 * Every call that can start a turn takes the {@link OpenCodeV2TurnClearance} this question gives and nothing else can make, so a
 * way to start one that does not ask does not compile (`client.ts` `prompt`, `pluginRpc.ts` `requestOpenCodeV2Compaction`).
 */

/** The answer «yes», for the turn about to be asked for: not to be kept for a later one. */
export class OpenCodeV2TurnClearance {
  /** Makes the type nominal: an object of the same shape is no clearance. */
  protected readonly isCleared = true;

  private constructor(private readonly provider: string | null) {}

  /** @description Is this the answer for a turn on `provider`? One whose provider is not known has no other to be asked about. */
  checkIsFor(provider: string | null): boolean {
    return provider === null || provider === this.provider;
  }

  /** @description May the turn run? A provider is taken for signed out only when the store says so, or a folder known to be loaded. */
  static async ask(ports: OpenCodeV2TurnPorts): Promise<OpenCodeV2TurnVerdict> {
    const provider = ports.getProvider();
    const isSignedOut = provider !== null && await ports.checkIsSignedOut(provider);
    if (!isSignedOut) return { kind: 'cleared', clearance: new OpenCodeV2TurnClearance(provider), isFolderLoaded: false };
    if (ports.checkIsWithheld(provider)) return { kind: 'signedOut', provider };
    const isWanted = await ports.waitForFolder();
    if (!isWanted) return { kind: 'givenUp' };
    const providerByNow = ports.getProvider();
    const isStillSignedOut = providerByNow !== null && await ports.checkIsSignedOut(providerByNow);
    if (isStillSignedOut) return { kind: 'signedOut', provider: providerByNow };
    return { kind: 'cleared', clearance: new OpenCodeV2TurnClearance(providerByNow), isFolderLoaded: true };
  }
}

export interface OpenCodeV2TurnPorts {
  /** The provider the turn runs on, as far as that is known now; `null`: it is not. */
  getProvider(): string | null;
  /** Has it nothing to pay with? What cannot be told is a no. */
  checkIsSignedOut(providerId: string): Promise<boolean>;
  /**
   * Does the provider's login come from the store alone? Any other is told by the server's list of models, which lacks it while the
   * folder is being loaded too.
   */
  checkIsWithheld(providerId: string): boolean;
  /** Resolves once the server is done loading the folder; `false`: the turn was given up meanwhile. Throws when it cannot be told now. */
  waitForFolder(): Promise<boolean>;
}

export type OpenCodeV2TurnVerdict =
  /** `isFolderLoaded`: the server was done with the folder just now, so a model missing from its list is gone. */
  | { kind: 'cleared'; clearance: OpenCodeV2TurnClearance; isFolderLoaded: boolean }
  | { kind: 'signedOut'; provider: string }
  | { kind: 'givenUp' };
