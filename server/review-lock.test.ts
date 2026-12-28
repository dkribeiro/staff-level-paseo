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

const HOUR = 60 * 60_000;

/** Two instances of one process on one lock, with a clock of their own. */
async function two() {
  const directory = await mkdtemp(join(tmpdir(), "review-lock-"));
  const clock = { now: 1_000 };
  const open = () => new ReviewLock(directory, () => clock.now);
  return { directory, clock, first: open(), second: open(), third: open() };
}

test("a lock is free after an hour, also while its process still lives, and not before", async () => {
  const { clock, first, second } = await two();
  await first.acquire();
  await first.note({ agentId: "slow" });

  clock.now += HOUR - 1;
  assert.equal(await second.acquire(), null);
  clock.now += 1;
  assert.deepEqual(await second.acquire(), { orphan: "slow" });
});

test("one that lost its lock neither removes nor changes the lock of the next one", async () => {
  const { clock, first, second, third } = await two();
  await first.acquire();
  clock.now += HOUR;
  await second.acquire();
  await second.note({ agentId: "new", reviewing: true });

  await first.note({ agentId: "old" });
  assert.equal((await third.current())?.agentId, "new");
  await first.release();
  assert.equal((await third.current())?.agentId, "new");
  assert.equal(await third.acquire(), null);

  await second.release();
  assert.ok(await third.acquire());
});

test("an old lock that nobody took goes away with its holder", async () => {
  const { clock, first, second } = await two();
  await first.acquire();
  clock.now += 2 * HOUR;

  await first.release();

  assert.deepEqual(await second.acquire(), { orphan: null });
});

test("a holder and one that takes over its old lock never both remove it", async () => {
  for (let round = 0; round < 200; round += 1) {
    const { clock, first, second, third } = await two();
    await first.acquire();
    clock.now += HOUR;

    const [, taken] = await Promise.all([first.release(), second.acquire()]);

    if (taken) assert.equal(await third.acquire(), null);
  }
});

test("a lock file of the version before this one is still a lock", async () => {
  const { directory, clock, first } = await two();
  const file = join(directory, "review.lock");
  await writeFile(file, JSON.stringify({ pid: process.pid, startedAt: clock.now, agentId: "old", reviewing: true }));

  assert.equal((await first.current())?.agentId, "old");
  assert.equal(await first.acquire(), null);
  clock.now += HOUR;
  assert.deepEqual(await first.acquire(), { orphan: "old" });
  await first.release();
  assert.equal(await first.current(), null);
});

test("a note says whether the lock is still this one's", async () => {
  const { clock, first, second } = await two();
  assert.equal(await first.note({ agentId: "a" }), false);
  await first.acquire();
  assert.equal(await first.note({ agentId: "a" }), true);
  clock.now += HOUR;
  assert.equal(await first.note({ agentId: "a" }), false, "another may be taking it");
  await second.acquire();
  assert.deepEqual([await first.isMine(), await second.isMine()], [false, true]);
  assert.equal(await first.note({ agentId: "a" }), false);
});

test("a lock from a clock that was ahead is free too, and one that is seconds ahead is still held", async () => {
  const { directory, clock, first, second } = await two();
  clock.now = 100 * HOUR;
  await first.acquire();
  clock.now -= 5_000;
  assert.equal(await second.acquire(), null);

  clock.now = 10 * HOUR;
  assert.ok(await second.acquire());

  // The same for the claim of one that stopped while it took a lock over.
  const file = join(directory, "review.lock");
  await writeFile(file, JSON.stringify({ pid: 99_999_999, startedAt: 7, agentId: null }));
  const claim = `${file}.99999999-7.taken`;
  await writeFile(claim, "");
  const ahead = new Date(clock.now + 24 * HOUR);
  await utimes(claim, ahead, ahead);
  assert.equal(await second.acquire(), null);
  assert.ok(await second.acquire());
});
