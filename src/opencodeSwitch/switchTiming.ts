/** The windows of the switch to OpenCode 2, apart from its code: `testTimings.ts` reads them wherever it is loaded. */

/** How often the bot is asked whether every agent is done. */
export const openCodeSwitchIdlePollMs = 5000;
/** How long it is waited for that. */
export const openCodeSwitchIdleLimitMs = 2 * 60 * 60_000;
/** A hot worker that still runs this long after its reload was asked for is not going to be replaced. */
export const openCodeSwitchHotRestartLimitMs = 60_000;
/** A restart does not wait longer than this for the screen: Telegram may not answer. */
export const openCodeSwitchLastRedrawLimitMs = 5000;
