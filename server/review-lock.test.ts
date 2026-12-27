import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ReviewLock } from "./review-lock.ts";

test("lets one of two instances of one process take an abandoned lock, and fails neither", async () => {
  const directory = await mkdtemp(join(tmpdir(), "review-lock-"));
  // The two do not meet in every round.
  for (let round = 0; round < 1_000; round += 1) {
    await rm(join(directory, "review.lock"), { force: true });
    await writeFile(join(directory, "review.lock"), JSON.stringify({ pid: 99_999_999, startedAt: round, agentId: "old", reviewing: true }));

    const taken = await Promise.all([new ReviewLock(directory, Date.now).acquire(), new ReviewLock(directory, Date.now).acquire()]);

    assert.equal(taken.filter(Boolean).length, 1);
  }
});

test("never gives the lock twice when one instance is slow to take over an abandoned lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "review-lock-"));
  await writeFile(join(directory, "review.lock"), JSON.stringify({ pid: 99_999_999, startedAt: Date.now(), agentId: "old", reviewing: true }));
  const first = new ReviewLock(directory, Date.now);
  const slow = new ReviewLock(directory, Date.now);
  // The slow one has read the abandoned lock, and goes on only after the first has taken over.
  const read = slow["read"].bind(slow);
  let resume = () => {};
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let haveRead = () => {};
  const hasRead = new Promise<void>((resolve) => {
    haveRead = resolve;
  });
  slow["read"] = async () => {
    const holder = await read();
    haveRead();
    await paused;
    return holder;
  };
  const late = slow.acquire();
  await hasRead;

  assert.deepEqual(await first.acquire(), { orphan: "old" });
  resume();

  assert.equal(await late, null);
  assert.equal((await new ReviewLock(directory, Date.now).current())?.pid, process.pid);
});

test("is not blocked for good when an instance stopped while taking over", async () => {
  const directory = await mkdtemp(join(tmpdir(), "review-lock-"));
  await writeFile(join(directory, "review.lock"), JSON.stringify({ pid: 99_999_999, startedAt: 7, agentId: "old", reviewing: true }));
  const claim = join(directory, "review.lock.99999999-7.taken");
  await writeFile(claim, "");
  const lock = new ReviewLock(directory, Date.now);

  assert.equal(await lock.acquire(), null);
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
  await utimes(claim, twoHoursAgo, twoHoursAgo);
  // The first try after that clears the claim, and the next one takes the lock.
  assert.equal(await lock.acquire(), null);
  assert.deepEqual(await lock.acquire(), { orphan: "old" });
});
