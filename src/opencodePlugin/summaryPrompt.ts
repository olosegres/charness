/**
 * @description The prompt of every compaction the plugin sees: it replaces OpenCode's own whole. It keeps the user's goals as
 * the anchor of the conversation (they change only when the user changes them), never drops unfinished work, and asks for
 * what every Charness summary carries (`compactionGuidance.ts`). `## Objective` is one of the headings OpenCode looks for
 * before it accepts a summary.
 */

import { compactionSummaryGuidance, getCompactionResumeGuidance } from './compactionGuidance';

/** How the prompt begins: a summary of a conversation, and of one that holds an earlier summary. */
export const summaryPromptOpening = 'Summarize the whole conversation above for another coding agent that will resume the work from your summary alone.';
export const summaryUpdatePromptOpening = 'The <conversation-checkpoint> above summarizes everything that happened before the messages that follow it.';

const firstOpening = `${summaryPromptOpening} Do not continue the work and call no tools.`;

const updateOpening = `${summaryUpdatePromptOpening} Write one new summary that combines both, for another coding agent that will resume the work from your summary alone. The checkpoint is discarded after this: anything you do not carry into the new summary is lost. Do not continue the work and call no tools.`;

const combiningRules = `When combining:
- Treat "Goals" as the stable session anchor. Copy the established goals and their priority order from the checkpoint unchanged by default.
- Change Goals only when the user explicitly adds, removes, replaces, reprioritizes, or rewords a goal. Apply only the explicit change and preserve every unaffected goal.
- Do not infer a goal change from the agent's work, a newly active task, a side investigation, task completion, recent emphasis, or an assistant statement.
- Carry forward operating instructions, user directives, decisions, and agent assignments from the checkpoint even when the newer messages do not mention them. Drop one only when the user explicitly changes it or the newer messages show the work it governed is finished.
- Carry forward every unresolved task and parallel workstream. Do not silently discard deferred or inactive work.
- Except for Goals, operating instructions, and user directives, the newer messages win over the checkpoint. Where facts conflict, state the corrected fact and drop the old claim.
- Add new progress, decisions, constraints, and context from the newer messages.
- Move completed work from "Active" or "Remaining" to "Completed" only when the newer messages establish that it is finished.
- If a blocker has been resolved, update the summary to reflect that while keeping any details still needed to continue the work.
- Update "Objective" and "Next Move" to reflect the current work state.`;

const template = `Output the Markdown structure shown inside <template> and keep its section order; the additional instructions below may add sections before or after it. Do not include the <template> tags in your response.
<template>
## Goals
- [all session-level goals explicitly established by the user, preserving their meaning and priority order; or "(none)"]

## Objective
- [the immediate user-requested task or topic currently being worked on in service of the Goals; do not promote side work into the Objective]

## Operating Instructions
### Work Method
- [conversation-specific instructions for how the agent must conduct the work, including process, quality, verification, approval, and completion requirements; or "(none)"]

### Agent Collaboration
- [instructions for using agents/subagents plus active assignments, ownership, dependencies, expected outputs, review, and commit responsibilities; or "(none)"]

## Important Details
- [constraints/preferences, decisions and why, important facts/assumptions, exact context needed to continue, or "(none)"]

## Tasks
### Completed
- [finished work, verified facts, or changes made; otherwise "(none)"]

### Active
- [current work, partial changes, or investigation state; otherwise "(none)"]

### Remaining
- [every unresolved task, deferred follow-up, or known next task not currently active; otherwise "(none)"]

### Blocked
- [blockers, failing commands, or unknowns; otherwise "(none)"]

## Next Move
1. [immediate concrete action, or "(none)"]
2. [next action if known, or "(none)"]

## Relevant Files
- [file or directory path: why it matters, or "(none)"]
</template>`;

const rules = `Rules:
- Keep every section, even when empty.
- Use terse bullets, not prose paragraphs.
- Treat Goals as the stable session anchor. Derive them only from explicit user goal-setting statements or Goals already recorded in a prior summary, never from agent activity, task details, side investigations, or recent conversational emphasis.
- Preserve established Goals across compactions even when a goal is complete or not mentioned recently. Change them only when the user explicitly changes them.
- Keep Objective subordinate to Goals. Update it for the current user-requested task, never merely because the agent investigated a secondary issue.
- Never drop an unresolved task. Keep it in Active, Remaining, or Blocked until it is completed or the user explicitly cancels it.
- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers when known.
- ${compactionSummaryGuidance}
- Do not mention the summary process or that context was compacted.`;

export interface SummaryPromptInput {
  /** The conversation holds an earlier summary. */
  isUpdate: boolean;
  isSelfReviewOn: boolean;
  /** The skills on record as loaded, for the summary's loaded-skills block. */
  skillNames: readonly string[];
  /** What the caller of this one compaction asked for. */
  instruction?: string;
}

export function buildSummaryPrompt(input: SummaryPromptInput): string {
  const skills = input.skillNames.length === 0
    ? []
    : [`Skills on record as loaded in this conversation, each to be named in the loaded-skills block: ${input.skillNames.join(', ')}`];
  const additional = [getCompactionResumeGuidance(input.isSelfReviewOn), ...skills, ...(input.instruction?.trim() ? [input.instruction.trim()] : [])];
  return [
    input.isUpdate ? `${updateOpening}\n\n${combiningRules}` : firstOpening,
    template,
    rules,
    `Additional instructions for this summary:\n${additional.join('\n\n')}`,
  ].join('\n\n');
}
