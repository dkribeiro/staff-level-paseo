import assert from "node:assert/strict";
import test from "node:test";

import { hasResumePrompt, isExplicitManualResume, RESUME_PROMPT, RETRY_PROMPT } from "./pause-state.ts";

function user(text: string): { type: "user_message"; text: string } {
  return { type: "user_message", text };
}

test("keeps a paused agent tracked across notification turns", () => {
  assert.equal(isExplicitManualResume([
    user("Usage limit guard: You reached the configured threshold. Pause now."),
    user("<paseo-system>Agent finished.</paseo-system>"),
  ]), false);
});

test("keeps a paused agent tracked when told to remain paused", () => {
  assert.equal(isExplicitManualResume([user("continue paused please")]), false);
  assert.equal(isExplicitManualResume([user("stay paused")]), false);
});

test("clears a paused agent only for an explicit manual resume", () => {
  assert.equal(isExplicitManualResume([user("continue")]), true);
  assert.equal(isExplicitManualResume([user("Please resume the prior task")]), true);
  assert.equal(isExplicitManualResume([user("What is the current status?")]), false);
});

test("knows both messages that the guard resumes an agent with", () => {
  for (const text of [RESUME_PROMPT, RETRY_PROMPT]) assert.equal(hasResumePrompt([{ type: "user_message", text }]), true);
  assert.equal(hasResumePrompt([{ type: "user_message", text: "The usage limit is over." }]), false);
});
