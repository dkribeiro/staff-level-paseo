import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock, type TestContext } from "node:test";

import { costOf, PriceBook, priceKeys } from "./pricing.ts";

async function emptyPriceBook(t: TestContext): Promise<PriceBook> {
  const dir = await mkdtemp(join(tmpdir(), "prices-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return new PriceBook(join(dir, "prices.json"));
}

function stubDownload(t: TestContext, answer: () => Promise<Response>) {
  const download = mock.method(globalThis, "fetch", answer);
  t.after(() => download.mock.restore());
  return download.mock;
}

test("concurrent callers without a price file all wait for one download", async (t) => {
  const download = stubDownload(t, async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return Response.json({ m: { input_cost_per_token: 1, output_cost_per_token: 2 } });
  });
  const book = await emptyPriceBook(t);
  const loaded = async () => {
    await book.ready();
    return book.fetchedAt() !== null;
  };
  assert.deepEqual(await Promise.all([loaded(), loaded(), loaded()]), [true, true, true]);
  assert.equal(download.callCount(), 1);
});

test("a failed download is not tried again until a pause has passed", async (t) => {
  const log = mock.method(console, "error", () => {});
  t.after(() => log.mock.restore());
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T12:00:00.000Z") });
  const download = stubDownload(t, async () => {
    throw new Error("offline");
  });
  const book = await emptyPriceBook(t);
  await Promise.all([book.ready(), book.ready()]);
  await book.ready();
  assert.equal(download.callCount(), 1);
  t.mock.timers.tick(5 * 60 * 1000);
  await book.ready();
  assert.equal(download.callCount(), 2);
});

test("price lookup tries vendor, bare id, then undated id", () => {
  assert.deepEqual(priceKeys("opencode-go", "kimi-k3.1-pro"), ["opencode_go/kimi-k3.1-pro", "kimi-k3.1-pro"]);
  assert.deepEqual(priceKeys("", "claude-haiku-4-5-20251001"), ["claude-haiku-4-5-20251001", "claude-haiku-4-5"]);
});

test("cost falls back to a recorded cost above zero, else unpriced", () => {
  const tokens = { input: 1000, output: 100, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
  const prices = { "opencode_go/m": { input: 0.001, output: 0.01, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } };
  assert.equal(costOf(prices, "opencode-go", "m", tokens, 9), 2);
  assert.equal(costOf(prices, "x", "unknown", tokens, 0.5), 0.5);
  assert.equal(costOf(prices, "x", "unknown", tokens, 0), null);
  assert.equal(costOf(prices, "x", "unknown", tokens, null), null);
});
