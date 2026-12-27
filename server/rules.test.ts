import assert from "node:assert/strict";
import test from "node:test";
import { EVIDENCE_RULE, REVIEW_RULE, sessionInstructions, SUMMARY_RULE } from "./rules.ts";
import { PACING_INSTRUCTIONS } from "./tools.ts";

test("the evidence rule says all of what was asked for", () => {
  for (const words of [
    /assum/i, /proof/, /test/, /traceable/, /triangulated/, /replicable/, /`\(no evidence\)`/,
    /hypothesis, test, result, decision/,
  ]) assert.match(EVIDENCE_RULE, words);
});

test("the review rule says who reviews, how, and where it ends", () => {
  for (const words of [
    /another vendor/, /another model/, /list_providers/, /list_models/, /diff/, /evidence/, /fix/i, /again/, /two rounds at most, then say what is still open/,
    /your review needs no review/,
  ]) assert.match(REVIEW_RULE, words);
});

test("the summary rule names the skill and when to run it", () => {
  assert.match(SUMMARY_RULE, /fully done/);
  assert.match(SUMMARY_RULE, /agent-summary skill/);
});

test("the rules name no vendor, model or machine", () => {
  for (const rule of [EVIDENCE_RULE, REVIEW_RULE, SUMMARY_RULE]) {
    assert.doesNotMatch(rule, /claude|codex|gpt|gemini|opus|sonnet|haiku|\/Users\//i);
  }
});

test("lite agents get the evidence rule only", () => {
  assert.deepEqual(sessionInstructions({ lite: true, pacing: true, lightGrep: "grep" }), [EVIDENCE_RULE]);
});

test("other agents get every rule, and pacing and light grep where they are on", () => {
  const rules = [EVIDENCE_RULE, REVIEW_RULE, SUMMARY_RULE];
  assert.deepEqual(sessionInstructions({ lite: false, pacing: false, lightGrep: null }), rules);
  assert.deepEqual(sessionInstructions({ lite: false, pacing: true, lightGrep: "grep" }), [...rules, "grep", PACING_INSTRUCTIONS]);
});
