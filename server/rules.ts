// The working rules this plugin adds to every agent's context.
import { PACING_INSTRUCTIONS } from "./tools.ts";

export const EVIDENCE_RULE = `Evidence: do not work by assumption. Assume nothing without proof or a test. Every claim you make must be traceable (a file and line, a command and its output, a link), triangulated (independent sources agree) or replicable (steps anyone can run again). Tag a claim that has no such artifact \`(no evidence)\`. Follow the scientific method: hypothesis, test, result, decision.`;

export const REVIEW_RULE = `Review: your work counts as done only after an agent from another vendor has reviewed it, or an agent on another model when no other vendor is available. Find the model with Paseo's list_providers and list_models, and create the reviewer with create_agent. Give it the task, the diff and your evidence to read. Fix what it finds, then have it review the fixes again: two rounds at most, then say what is still open. If you cannot create a reviewer, say that the work is not reviewed. When your task is to review another agent's work, your review needs no review of its own.`;

export const SUMMARY_RULE = `Summary: once your work is fully done, run the agent-summary skill. If you do not have that skill, say so.`;

export interface SessionTexts {
  lite: boolean;
  pacing: boolean;
  /** The light grep text, or null where light grep is off. */
  lightGrep: string | null;
}

/** Lite agents only look things up and have no skills, so they get the evidence rule alone. */
export function sessionInstructions({ lite, pacing, lightGrep }: SessionTexts): string[] {
  if (lite) return [EVIDENCE_RULE];
  return [
    EVIDENCE_RULE,
    REVIEW_RULE,
    SUMMARY_RULE,
    ...(lightGrep === null ? [] : [lightGrep]),
    ...(pacing ? [PACING_INSTRUCTIONS] : []),
  ];
}
