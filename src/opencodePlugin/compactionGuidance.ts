/**
 * @description The texts every compaction summary is asked for, on every backend: the bot sends them in its own
 * `/compact` instruction, Claude's `PreCompact` hook and both OpenCode plugins put them into the backend's own compaction.
 * They live in the plugin's folder because the OpenCode 2 plugin imports nothing from outside it.
 */

/**
 * @description The maximally-complete-summary guidance (D3) — one canonical text
 * used on EVERY bot-issued compaction, kept BACKEND-CONSISTENT: it is baked into
 * the OpenCode fork's compaction prompt (so it also reaches the auto/overflow
 * compaction the bot can't touch) and, for the Claude backends (which have no
 * prompt the bot controls), appended to the `/compact <instruction>` the bot
 * sends. A code constant (not an i18n key) because it is identical across all
 * locales — it dictates WHAT the summary must contain, never its language — and
 * because it must mirror the fork's baked wording without 12-locale drift.
 */
export const compactionSummaryGuidance =
  'Make the summary MAXIMALLY COMPLETE: preserve every detail needed to continue the work from a clean session with no memory of this conversation — never drop load-bearing information (decisions, constraints, file paths, commands, error strings, identifiers, active tasks, delegated-work state) for brevity. Capture only SESSION-SPECIFIC working nuances: the user\'s in-session directives and any deviations from the standard process. Do NOT restate the standard instructions that auto-load at session start (for example CLAUDE.md / AGENTS.md / rules files) — they reload automatically on the fresh session, so duplicating them only wastes the summary. Keep the conversational directives, active exceptions, and delegated-work state; drop the static rulebook.';

/**
 * FIXED (English, locale-independent) sentinel markers of the loaded-skills block, the one place a summary names its
 * skills for a machine: the OpenCode plugin reads the block (`parseCompactionLoadedSkills` of `opencodePlugin/skillsBlock.ts`) to know which skills to
 * restore after the compaction, beside the skill tool calls it finds in the session's history. Sentinels for the same reason
 * as `compactionClosingStartMarker` of `utils/compactOnIdle.ts`; the guidance below pins these exact strings.
 *
 * The Claude restore hook cannot read the block of the compaction it follows. Measured on Claude Code 2.1.322 (`-p`, stream-json,
 * a manual `/compact` and three automatic mid-turn compactions): the hooks run `PreCompact` → `SessionStart` (source
 * `compact`) → `PostCompact`, and while the `SessionStart` hooks run the transcript holds neither the new `compact_boundary`
 * nor the new `isCompactSummary` record (only the previous compaction's). So on Claude the transcript's skill records are the
 * whole source; the block still serves OpenCode, whose plugin reads the finished summary.
 */
export const compactionSkillsBlockStartMarker = '<<<LOADED_SKILLS>>>';
export const compactionSkillsBlockEndMarker = '<<<END_LOADED_SKILLS>>>';

/** The longest line the block holds as a skill name: longer is no name. */
export const compactionSkillsBlockMaxNameLength = 128;

/**
 * @description The loaded-skills block guidance: the summary names every skill that was loaded, one exact name per line
 * between {@link compactionSkillsBlockStartMarker} and {@link compactionSkillsBlockEndMarker}. The bot hides the block from the
 * topic (`createCompactionSummaryLineFilter` of `utils/compactOnIdle.ts`) and the OpenCode plugin reads it. ONE line of printable ASCII with no double
 * quote or backslash, for the `PreCompact` hook's fixed-string match (see {@link compactionChecklistGuidance}).
 */
export const compactionSkillsBlockGuidance =
  `Write the exact name of every skill that was loaded (invoked) in this session, never translated or shortened (a namespaced name such as plugin:skill stays whole), one name per line with nothing else on it, in a block of its own wrapped EXACTLY between a line containing only ${compactionSkillsBlockStartMarker} and a line containing only ${compactionSkillsBlockEndMarker}, placed before the numbered checklist and before any closing section. If no skill was loaded, leave the block out.`;

/**
 * @description The loaded-skills guidance. A skill is loaded on demand mid-session (a tool call whose result carries its
 * instructions), so — unlike CLAUDE.md / AGENTS.md — the summary drops its text. Where the bot can, it puts the text back
 * itself right after the compaction (`utils/skillsRestore.ts`); where it cannot (the frozen tmux backend, a process started
 * before the restore existed, an OpenCode instance that has not loaded the current plugin yet), the continuing session must
 * load the skills again. The bot-issued instruction cannot know which case a compaction is in, so the summary says both, and
 * what the continuing session finds in its own context decides. Worded without the restore's header and without saying
 * WHERE the restore sits: the summary is shown to the person (`/compact_summary`), who must see nothing of the restore, and
 * the restore comes before the summary on OpenCode and after it on Claude. It travels with {@link compactionChecklistGuidance}
 * as {@link compactionResumeGuidance}.
 */
export const compactionSkillsGuidance =
  'Then state in plain words that these skills stay in force for the continuing session: it must load each of them again and follow it before resuming the work, unless their full text was restored to it right after the compaction (then it must NOT load them again), since this summary does not carry the instructions of a skill. If no skill was loaded, omit this.';

/**
 * @description The "what to do next" checklist every compaction summary ends with.
 * Item 1 ({@link compactionChecklistSkillsItem}) names the skills of the block (exactly, so the continuing session cannot
 * paraphrase a name into one that does not load) and says when they need no loading; the rest are the next steps the summary already records, in order —
 * never invented ones. With a closing section requested, the list is that section's
 * last part, right before its end marker, so "write nothing after the end marker"
 * still holds; otherwise it ends the summary. A code constant for the same reason as
 * {@link compactionSummaryGuidance}: one text for every path, no locale in it. It is
 * ONE line of printable ASCII with no double quote or backslash, because the
 * `PreCompact` hook matches it as a fixed string in the raw JSON it reads on stdin.
 */
/** What checklist item 1 opens with, before the skills' names: the text the summary shows the person, so a test copies it as is. */
export const compactionChecklistSkillsItem = 'skills in force (load them again only if their full text was not restored to you right after the compaction):';

export const compactionChecklistGuidance =
  `End the summary with a numbered checklist (1., 2., 3., one short item per line) of what the continuing session does next, as the very LAST thing in it. Item 1 is '${compactionChecklistSkillsItem}' followed by the exact name of every skill in that block, never translated or shortened; if none was loaded, leave that item out. The other items are the next steps this summary already records, in order: invent no new steps. If you are also asked to write a closing section between two marker lines, the checklist is the last part of that section, right before its end marker.`;

/**
 * FIXED (English, locale-independent) sentinel markers the self-review section is wrapped in, and the one line
 * the section holds when there were none. Sentinels for the same reason as `compactionClosingStartMarker` of `utils/compactOnIdle.ts`:
 * the backends write very different summary formats, so exact marker lines are the one backend-agnostic way to lift
 * the section out of a summary (`extractCompactionInstructionGaps` of `utils/compactOnIdle.ts`). The guidance below pins these exact strings.
 */
export const compactionGapsStartMarker = '<<<INSTRUCTION_GAPS>>>';
export const compactionGapsEndMarker = '<<<END_INSTRUCTION_GAPS>>>';
export const compactionNoGapsLine = 'NO_INSTRUCTION_GAPS';

/**
 * @description The self-review guidance: the summary gets a section (the agent's self-review) of this session's mistakes — the repeated ones
 * above all — that a change to the agent's standing instructions could have prevented, each with the concrete change and
 * where it goes. The BOT lifts the section out of the summary and posts it to the topic even when the full summary is
 * hidden (`checkShouldPostInstructionGaps` of `utils/compactOnIdle.ts`), so the person sees what to fix in the instructions without opening a
 * summary. `/compact_self_review` switches it off: the text then leaves every compaction's prompt ({@link compactionResumeGuidanceWithoutGaps})
 * and nothing is posted. It is written in the language the conversation was held in (the hook and the plugin that carry this text are
 * shared by every topic, so no locale can be baked in), PROPOSES and never edits (the person decides), and sits before the
 * checklist and any closing section, which stay last. Travels with {@link compactionSkillsGuidance} and
 * {@link compactionChecklistGuidance} as {@link compactionResumeGuidance} (ahead of them), so ONE line of printable ASCII with no double
 * quote or backslash, for the `PreCompact` hook's fixed-string match.
 */
export const compactionGapsGuidance =
  `List the mistakes the agent made in this session, especially REPEATED ones, that a change to its standing instructions (rules, skills, CLAUDE.md / AGENTS.md) could prevent: for each, the mistake, then the concrete instruction change that would prevent it and where that change would go. Put that list in its own section wrapped EXACTLY between a line containing only ${compactionGapsStartMarker} and a line containing only ${compactionGapsEndMarker}, placed before the numbered checklist and before any closing section, and write it in the language the user used in this conversation. If there were no such mistakes, write only the single line ${compactionNoGapsLine} between those two marker lines. The continuing session must only PROPOSE these changes to the user and wait for approval: it must never write or change instructions on its own.`;

/**
 * @description The open-work guidance: the summary OPENS with a section on the open work of the WHOLE session — what was
 * worked on (at any point, not only in its latest topic), what of it is still unfinished, and what the user deferred for
 * later (still owed, not dropped) — carried over from an earlier summary of the session too, so nothing from before the
 * latest topic is lost on a compaction. The bot reads nothing out of it, so it has no markers: it is part of the summary the
 * continuing session and, with `/compact_summary` on, the person read. It says itself that it goes FIRST, ahead of any
 * template the backend's own compaction prompt prescribes (the OpenCode fork's starts with `## Goals` and asks to keep its
 * section order), so the order of the sentences in {@link compactionResumeGuidance} stays free. ONE line of printable ASCII
 * with no double quote or backslash, for the `PreCompact` hook's fixed-string match (see {@link compactionChecklistGuidance}).
 */
export const compactionOpenWorkGuidance =
  'Begin the summary with a section of its own on the open work of the WHOLE session, as the very FIRST thing in the summary, ahead of every other part, heading or template section any other instruction asks for. In it list: (1) what was worked on in this session, at any point and not only in its latest topic; (2) what of that work is still unfinished, item by item, with what is left to do; (3) everything the user deferred or postponed at any point in this session (asked for later, not dropped), which is still owed. Carry over every item an earlier summary of this session still listed as unfinished or deferred, unless the conversation since shows it done or the user dropped it, so that nothing from before the latest topic is lost. If nothing is unfinished and nothing was deferred, say so in one line.';

/**
 * @description The loaded-skills block, the loaded skills and the next-steps checklist: the shared resume text as it was
 * before the open-work section, and so the marker the `PreCompact` hook of a process started before that section still
 * matches (see {@link compactionResumeGuidance}).
 */
export const compactionSkillsAndChecklistGuidance = `${compactionSkillsBlockGuidance} ${compactionSkillsGuidance} ${compactionChecklistGuidance}`;

/**
 * @description The questions that still wait for the user's answer, with the ids of their messages: the continuing session needs an id
 * to remind with a reply to the question (`reply_to`). It asks inside the open-work section, so that section stays the first thing of
 * the summary. A tracker's session reads it too, where no result names a message id, hence «if a tool result named one».
 */
export const compactionWaitingQuestionsGuidance =
  'In the section on open work that opens the summary, also list every question the agent asked the user that still waits for an answer, each with its message id if a tool result named one (copy the number exactly), so a later reminder can reply to it.';

/**
 * @description The resume guidance WITHOUT the self-review section: the waiting questions' ids, the open-work section, the loaded-skills block, the loaded
 * skills and the next-steps checklist. What a compaction asks for while `/compact_self_review` is off, and the part every variant
 * of {@link compactionResumeGuidance} carries — so the one text the `PreCompact` hook matches to skip a compaction that already
 * holds the guidance, whichever variant the bot sent. The open-work sentence goes AHEAD of
 * {@link compactionSkillsAndChecklistGuidance}, so that older text stays a contiguous part of this one.
 */
export const compactionResumeGuidanceWithoutGaps = `${compactionWaitingQuestionsGuidance} ${compactionOpenWorkGuidance} ${compactionSkillsAndChecklistGuidance}`;

/**
 * @description What the continuing session needs from EVERY compaction summary — the
 * self-review section, the open-work section that opens the summary, the loaded-skills block, the loaded skills and the
 * next-steps checklist — as the one text each path
 * carries: a bot-issued compaction in its instruction (`buildCompactionInstruction` of `utils/compactOnIdle.ts`),
 * and each backend's own overflow compaction through a bot-installed hook — Claude's
 * `PreCompact` hook (`claudeCompactHook.ts`, which also matches on this exact text to
 * skip a compaction that already carries it) and OpenCode's compaction plugin
 * (`openCodeCompactPlugin.ts`). The open-work section stays FIRST and the checklist LAST: each sentence says where it goes
 * in the summary, so the order of the sentences is free.
 *
 * A process started before the current text keeps its own hook (adopted across hot reloads, hooks are read at start), and
 * that hook skips a compaction only by finding the text IT carries. The self-review sentence was added ahead of the older
 * text for that reason; the skills restore had to reword the skills sentence and checklist item 1 (they no longer say
 * "load these skills" unconditionally), so such a process's hook no longer finds its text in a bot-issued instruction and
 * appends its own: until that process stops at its idle mark, a `/compact` there reads both texts. Both then lead to the
 * same thing — such a process has no restore hook, so the summary's conditional wording tells it to load the skills again,
 * as its old text does. The open-work sentence was added ahead of {@link compactionSkillsAndChecklistGuidance} for the same
 * reason: such a process's hook still finds its text in a bot-issued instruction and adds nothing, but the overflow
 * compactions its CLI runs by itself get its old text, without the open-work section, until it stops at its idle mark.
 * The waiting-questions sentence went ahead of the open-work sentence in the same way.
 */
export const compactionResumeGuidance = `${compactionGapsGuidance} ${compactionResumeGuidanceWithoutGaps}`;

/** @description The resume guidance a compaction carries: with the self-review section while `/compact_self_review` is on, without it while off. */
export function getCompactionResumeGuidance(isWithInstructionGaps: boolean): string {
  return isWithInstructionGaps ? compactionResumeGuidance : compactionResumeGuidanceWithoutGaps;
}
