type TimelineItem = {
  type: string;
  text?: string;
  agentMessage?: { event: string };
};

export const PAUSE_PREFIX = "Usage limit guard:";
export const RESUME_PROMPT = "The provider usage window has reset below the configured threshold. Resume the prior task from your latest durable checkpoint and continue.";
/** For a try without a known reset: nobody can say that the window has reset. */
export const RETRY_PROMPT = "The usage limit that stopped you may be over. Resume the prior task from your latest durable checkpoint and continue.";

/** Oldest first, without what Paseo itself wrote. */
function directUserMessages(timeline: readonly TimelineItem[]): string[] {
  return timeline.flatMap(({ type, text = "" }) => {
    const message = text.trim();
    return type === "user_message" && message && !message.startsWith("<paseo-system") ? [message] : [];
  });
}

export function isExplicitManualResume(timeline: readonly TimelineItem[]): boolean {
  const message = directUserMessages(timeline).at(-1);
  if (!message || /\b(?:pause|paused|wait|hold)\b/i.test(message)) return false;
  return /^\s*(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:continue|resume|unpause|wake\s+up|go\s+on|keep\s+going)\b/i.test(message);
}

export function hasResumePrompt(timeline: readonly TimelineItem[]): boolean {
  return directUserMessages(timeline).some((message) => message === RESUME_PROMPT || message === RETRY_PROMPT);
}

/** Whether the user or another agent gave the agent work. A pause or a compaction queued before a limit stop is none. */
export function hasWorkMessage(timeline: readonly TimelineItem[]): boolean {
  // Paseo shows another agent's message as a tool call; its other events are notices.
  if (timeline.some(({ agentMessage }) => agentMessage?.event === "message")) return true;
  return directUserMessages(timeline).some((message) => !message.startsWith(PAUSE_PREFIX) && !/^\/compact\b/.test(message));
}
