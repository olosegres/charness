/** How long the bot's messages that ask a person something wait — kept apart, importing nothing, because the test timings load before any env file is read. */

const msPerMinute = 60_000;

/** How long a tool server's request (OpenCode 2) stays open: its agent stands on it, so it ends by itself. */
export const toolRequestLimitMs = 30 * msPerMinute;

/** After the agent's server did not take the «go on» of a question, the bot tells it again this long after. */
export const tellRetryDelayMs = 30_000;

/** The length of an hour of the `/question_wait` setting: a test makes it shorter, a real instance never. */
export const questionHourMs = 60 * msPerMinute;

/** How often the bot looks for questions whose time is over: one conversation is handled at a time. */
export const questionSweepMs = msPerMinute;
