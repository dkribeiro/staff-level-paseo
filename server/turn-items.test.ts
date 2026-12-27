import assert from "node:assert/strict";
import test from "node:test";
import type { TimelineItem } from "./limit-stop.ts";
import { findTurn, turnItems, type TurnPage, type TurnQuery } from "./turn-items.ts";

const said = (text: string): TimelineItem => ({ type: "assistant_message", text });
const at = (minute: number) => new Date(Date.UTC(2026, 11, 25, 12, minute)).toISOString();

/** As Paseo with `limit: 1, wholeTurns: true`: one turn, the latest or the one before the cursor. */
function timeline(turnIds: string[]) {
  const reads: TurnQuery[] = [];
  const refetch = async (options: TurnQuery): Promise<TurnPage> => {
    reads.push(options);
    const index = options.direction === "before" ? (options.cursor?.seq ?? 0) - 1 : turnIds.length - 1;
    const entries = turnIds[index] === undefined ? [] : [{ turnId: turnIds[index], item: said(turnIds[index]), timestamp: at(index) }];
    return { entries, hasOlder: index > 0, startCursor: { epoch: "e", seq: index } };
  };
  return { refetch, reads };
}

test("keeps the items of the turn that ended", async () => {
  const { refetch, reads } = timeline(["t1", "t2"]);
  assert.deepEqual(await turnItems(refetch, "t2"), [said("t2")]);
  assert.equal(reads.length, 1);
});

test("finds the turn that ended when newer ones started before the read", async () => {
  const { refetch } = timeline(["t1", "t2", "t3", "t4"]);
  assert.deepEqual(await turnItems(refetch, "t2"), [said("t2")]);
});

test("gives no items of other turns, and does not read a whole history for a turn it cannot find", async () => {
  assert.deepEqual(await turnItems(timeline(["t1", "t2"]).refetch, "t3"), []);
  const long = timeline(Array.from({ length: 50 }, (_, index) => `t${index}`));
  assert.deepEqual(await turnItems(long.refetch, "gone"), []);
  assert.equal(long.reads.length, 11);
});

test("goes back no further than the start of the turn", async () => {
  const { refetch, reads } = timeline(["t1", "t2", "t3", "t4"]);
  await findTurn(refetch, "gone", Date.parse(at(3)));
  assert.equal(reads.length, 2);
});

test("keeps every item of the latest turn when the turn has no id", async () => {
  const { refetch, reads } = timeline(["t1", "t2"]);
  assert.deepEqual(await turnItems(refetch, null), [said("t2")]);
  assert.equal(reads.length, 1);
});

test("a failed read is logged and gives no items", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  assert.deepEqual(await turnItems(async () => { throw new Error("connection lost"); }, "t1"), []);
  assert.match(String(logged.mock.calls[0].arguments[0]), /connection lost/);
});

test("when an older page cannot be read, the latest one stays, without giving its items to another turn", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { refetch } = timeline(["t1", "t2", "t3"]);
  const failing = async (options: TurnQuery): Promise<TurnPage> => {
    if (options.cursor?.seq === 1) throw new Error("connection lost");
    return refetch(options);
  };
  const { page, latest } = await findTurn(failing, "t1");
  assert.deepEqual([page, latest.entries.map(({ turnId }) => turnId)], [latest, ["t3"]]);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /connection lost/);
  assert.deepEqual(await turnItems(failing, "t1"), []);
});
