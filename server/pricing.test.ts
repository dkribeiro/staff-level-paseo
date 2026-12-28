import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const PRICE = { input: 1, output: 2, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 };
const TOKENS = { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };

/** How often a book that finds this in its file downloads, and what it then asks for a call. */
async function withFile(t: TestContext, content: unknown) {
  const download = stubDownload(t, async () => Response.json({ m: { input_cost_per_token: 5, output_cost_per_token: 5 } }));
  const dir = await mkdtemp(join(tmpdir(), "prices-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "prices.json"), JSON.stringify(content));
  const book = new PriceBook(join(dir, "prices.json"));
  await book.ready();
  return [download.callCount(), book.cost("", "m", TOKENS, null)];
}

const notPriceFiles = {
  "an empty object": {},
  "a list": [],
  "a number": 1,
  "a file without a date": { prices: { m: PRICE } },
  "a date that is none": { fetchedAt: "soon", prices: { m: PRICE } },
  "a file without prices": { fetchedAt: new Date().toISOString() },
  "a price that is not all numbers": { fetchedAt: new Date().toISOString(), prices: { m: { input: "1" } } },
};

for (const [what, content] of Object.entries(notPriceFiles)) {
  test(`${what} counts as no price file, and prices are downloaded`, async (t) => {
    assert.deepEqual(await withFile(t, content), [1, 10]);
  });
}

test("a price file from today is used without a download", async (t) => {
  assert.deepEqual(await withFile(t, { fetchedAt: new Date().toISOString(), prices: { m: PRICE } }), [0, 3]);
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

test("a download without any price does not replace the prices there are", async (t) => {
  const log = mock.method(console, "error", () => {});
  t.after(() => log.mock.restore());
  const download = stubDownload(t, async () => Response.json({}));
  const dir = await mkdtemp(join(tmpdir(), "prices-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saved = JSON.stringify({ fetchedAt: "2026-01-01T00:00:00.000Z", prices: { m: PRICE } });
  await writeFile(join(dir, "prices.json"), saved);
  const book = new PriceBook(join(dir, "prices.json"));
  await book.ready();
  // The old prices are old enough for a download, which goes on behind the caller.
  while (log.mock.callCount() === 0 && book.cost("", "m", TOKENS, null) !== null) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual([download.callCount(), book.cost("", "m", TOKENS, null)], [1, 3]);
  assert.equal(await readFile(join(dir, "prices.json"), "utf8"), saved);
});

test("a price file dated in the future counts as old", async (t) => {
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  assert.equal((await withFile(t, { fetchedAt: tomorrow, prices: { m: PRICE } }))[0], 1);
});
