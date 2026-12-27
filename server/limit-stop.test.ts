import assert from "node:assert/strict";
import test from "node:test";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import { isLimitStop, limitResetAt, type TimelineItem } from "./limit-stop.ts";

const openCodeLimit = "OpenCode Go weekly usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.";
const failed = (message: string, code?: string): PluginTurnOutcome => ({ kind: "failed", error: { message, code } });
const completed: PluginTurnOutcome = { kind: "completed" };
const user: TimelineItem = { type: "user_message", text: "Go on." };
const error = (message: string): TimelineItem => ({ type: "error", message });
const assistant = (text: string): TimelineItem => ({ type: "assistant_message", text });
const notification = (message: string): TimelineItem => ({ type: "notification", level: "error", message });

test("a failed turn with the rate_limit code is a limit stop", () => {
  assert.equal(isLimitStop(failed("Request failed", "rate_limit"), []), true);
});

test("a failed turn is a limit stop when its error text names a limit", () => {
  assert.equal(isLimitStop(failed(openCodeLimit), []), true);
  assert.equal(isLimitStop(failed("Turn failed"), [user, error("You've hit your usage limit")]), true);
  assert.equal(isLimitStop(failed("You've hit your weekly limit · resets Jan 3, 9pm (UTC)"), []), true);
});

test("only a failed turn can be a limit stop", () => {
  assert.equal(isLimitStop(completed, [user, error(openCodeLimit)]), false);
  assert.equal(isLimitStop({ kind: "canceled", reason: openCodeLimit }, [user, error(openCodeLimit)]), false);
});

test("an unrelated failure is not a limit stop, whatever the assistant wrote about limits", () => {
  const prose = assistant("The guard handles 'usage limit reached' and waits for the rate limit reset.");
  assert.equal(isLimitStop(failed("Provider blocked the response"), [user, prose, notification("usage limit reached")]), false);
});

test("errors from an earlier turn do not count", () => {
  assert.equal(isLimitStop(failed("Provider blocked the response"), [error(openCodeLimit), user]), false);
});

const sessionLimit = (time: string) => failed(`You've hit your session limit · session limit resets ${time} (UTC)`);
const resetAt = (time: string, now: string) => limitResetAt(sessionLimit(time), [], Date.parse(now));

test("reads the next time the message names", () => {
  assert.equal(resetAt("3:10pm", "2026-12-25T12:00:00.000Z"), "2026-12-25T15:10:00.000Z");
  assert.equal(resetAt("3:10pm", "2026-12-25T16:00:00.000Z"), "2026-12-26T15:10:00.000Z");
  assert.equal(resetAt("12:05am", "2026-12-25T23:58:00.000Z"), "2026-12-26T00:05:00.000Z");
});

test("a time that passed 10 minutes ago or less is stale", () => {
  assert.equal(resetAt("3:10pm", "2026-12-25T15:10:00.000Z"), null);
  assert.equal(resetAt("3:10pm", "2026-12-25T15:20:00.000Z"), null);
  assert.equal(resetAt("3:10pm", "2026-12-25T15:21:00.000Z"), "2026-12-26T15:10:00.000Z");
  assert.equal(resetAt("11:55pm", "2026-12-26T00:05:00.000Z"), null);
  assert.equal(resetAt("11:55pm", "2026-12-26T00:06:00.000Z"), "2026-12-26T23:55:00.000Z");
});

test("reads the time from the current turn's error, notification and assistant items", () => {
  const now = Date.parse("2026-12-25T12:00:00.000Z");
  const text = "session limit resets 3pm (UTC)";
  for (const item of [error(text), notification(text), assistant(text)]) {
    assert.equal(limitResetAt(failed("Turn failed"), [user, item], now), "2026-12-25T15:00:00.000Z");
    assert.equal(limitResetAt(failed("Turn failed"), [item, user], now), null);
  }
});

test("a message without a usable time gives none", () => {
  const now = "2026-12-25T12:00:00.000Z";
  assert.equal(limitResetAt(failed(openCodeLimit), [], Date.parse(now)), null);
  assert.equal(resetAt("13pm", now), null);
});
