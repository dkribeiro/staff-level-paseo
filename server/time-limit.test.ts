import assert from "node:assert/strict";
import test from "node:test";
import { withTimeLimit } from "./time-limit.ts";

test("an answer in time comes through, and so does its failure", async () => {
  assert.equal(await withTimeLimit(Promise.resolve(1), 1_000), 1);
  await assert.rejects(withTimeLimit(Promise.reject(new Error("no")), 1_000), /^Error: no$/);
});

test("without an answer in time it rejects, and a later failure is not left unhandled", async () => {
  let fail = (_error: Error) => {};
  const work = new Promise<never>((_resolve, reject) => { fail = reject; });
  await assert.rejects(withTimeLimit(work, 5), /Paseo did not answer in time/);
  fail(new Error("late"));
  await new Promise((resolve) => setImmediate(resolve));
});
