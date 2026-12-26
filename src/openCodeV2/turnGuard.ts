/**
 * @description The one question asked before a turn of an OpenCode 2 conversation: may it be paid by the login its provider has now?
 * A turn of a signed-out provider would not simply fail: the server takes a key it finds in the project's own config, or another
 * provider's model.
 *
 * Every call that can start a turn takes the {@link OpenCodeV2TurnClearance} this question gives and nothing else can make, so a
 * way to start one that does not ask does not compile (`client.ts` `prompt`, `pluginRpc.ts` `requestOpenCodeV2Compaction`).
 */

/** The answer «yes», for the turn about to be asked for: not to be kept for a later one. */
export class OpenCodeV2TurnClearance {
  /** Makes the type nominal: an object of the same shape is no clearance. */
  protected readonly isCleared = true;

  private constructor() {}

  /** @description May the turn run? A provider is taken for signed out only when the store says so, or a folder known to be loaded. */
  static async ask(ports: OpenCodeV2TurnPorts): Promise<OpenCodeV2TurnVerdict> {
    const provider = await ports.findSignedOutProvider();
    if (provider === null) return { kind: 'cleared', clearance: new OpenCodeV2TurnClearance(), isFolderLoaded: false };
    if (ports.checkIsWithheld(provider)) return { kind: 'signedOut', provider };
    const isWanted = await ports.waitForFolder();
    if (!isWanted) return { kind: 'givenUp' };
    const stillSignedOut = await ports.findSignedOutProvider();
    if (stillSignedOut !== null) return { kind: 'signedOut', provider: stillSignedOut };
    return { kind: 'cleared', clearance: new OpenCodeV2TurnClearance(), isFolderLoaded: true };
  }
}

export interface OpenCodeV2TurnPorts {
  /** The provider the turn needs and has no login for; `null`: it has one, or that cannot be told. */
  findSignedOutProvider(): Promise<string | null>;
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
