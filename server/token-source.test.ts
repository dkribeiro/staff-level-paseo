import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { mock } from "node:test";
import { TOKEN_SOURCE_ID } from "./native-usage.ts";
import type { TokenSummary } from "../shared/spend.ts";
import { createTokenSource } from "./token-source.ts";

const summary = (overrides: Partial<TokenSummary> = {}): TokenSummary => ({
  status: "ready",
  periods: [
    { id: "24h", label: "Last 24 h", tokens: 10 },
    { id: "7d", label: "Last 7 days", tokens: 70 },
    { id: "30d", label: "Last 30 days", tokens: 47_600_000 },
  ],
  providers: [{ provider: "claude", label: "Claude", tokens: 45_100_000 }, { provider: "opencode-go", label: "OpenCode Go", tokens: 2_500_000 }],
  topModel: "claude-opus-5-6",
  notCounted: [],
  ...overrides,
});

type Deps = Parameters<typeof createTokenSource>[0];

const source = (overrides: Partial<Deps> = {}) => createTokenSource({
  active: async () => true,
  scanned: () => true,
  firstScan: async () => {},
  failure: () => null,
  summary: async () => summary(),
  waiting: async () => 0,
  modelName: async (id) => id,
  ...overrides,
});

async function read(overrides: Partial<Deps> = {}) {
  const report = await source(overrides).fetch({});
  assert.equal(report.status, "available");
  if (report.status !== "available") throw new Error("unreachable");
  return report;
}

const details = async (overrides: Partial<Deps> = {}) =>
  (await read(overrides)).details?.map((detail) => [detail.id, detail.label, detail.value]);

test("registers the token source for every provider with a reader", () => {
  const registered = source();
  assert.equal(registered.id, TOKEN_SOURCE_ID);
  assert.equal(registered.label, "Token usage");
  assert.equal(registered.cacheTtlMs, 60_000);
  assert.deepEqual(registered.providers, ["claude", "codex", "opencode", "pi", "omp"]);
  assert.equal(registered.input.safeParse({}).success, true);
});

test("shows no card while the plugin does nothing", async () => {
  assert.deepEqual(await source({ active: async () => false }).discover({ kind: "global" }), []);
});

test("discovers one account globally and none for a session", async () => {
  assert.deepEqual(await source().discover({ kind: "session", provider: "claude", env: {} }), []);
  assert.deepEqual(await source().discover({ kind: "global" }), [{ key: "local", input: {} }]);
});

test("reports three token amounts and never a price", async () => {
  const report = await read();
  assert.deepEqual(report.windows, []);
  assert.deepEqual(report.balances, [
    { id: "24h", label: "Last 24 h", used: 10, unit: "tokens" },
    { id: "7d", label: "Last 7 days", used: 70, unit: "tokens" },
    { id: "30d", label: "Last 30 days", used: 47_600_000, unit: "tokens" },
  ]);
  assert.doesNotMatch(JSON.stringify(report), /usd|\$|price|spend/i);
});

test("details the last 30 days by provider and model, what is missing, and who waits", async () => {
  assert.deepEqual(await details({
    summary: async () => summary({ notCounted: ["copilot", "cursor"] }),
    waiting: async () => 1,
  }), [
    ["provider_claude", "Claude, 30 days", "45.1M"],
    ["provider_opencode-go", "OpenCode Go, 30 days", "2.5M"],
    ["top_model", "Top model, 30 days", "claude-opus-5-6"],
    ["not_counted", "Not counted", "copilot, cursor"],
    ["excludes", "Excludes", "Cache reads"],
    ["waiting", "Agents waiting for reset", "1"],
  ]);
});

const topModel = async (overrides: Partial<Deps>) =>
  (await details({ summary: async () => summary({ topModel: "claude-haiku-5-5" }), ...overrides }))?.find(([id]) => id === "top_model")?.[2];

test("names the top model as Paseo does", async () => {
  assert.equal(await topModel({ modelName: async (id) => (id === "claude-haiku-5-5" ? "Haiku 5.5" : id) }), "Haiku 5.5");
});

test("shows the top model's id when Paseo's list cannot be read", async () => {
  assert.equal(await topModel({ modelName: async () => { throw new Error("Paseo is not ready"); } }), "claude-haiku-5-5");
});

test("shows the top model's id when Paseo's list takes longer than 5 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reading = topModel({ modelName: () => new Promise(() => {}) });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5_000);
  assert.equal(await reading, "claude-haiku-5-5");
});

test("leaves out the details that have nothing to say", async () => {
  assert.deepEqual(
    await details({ summary: async () => summary({ providers: [], topModel: null }) }),
    [["excludes", "Excludes", "Cache reads"]],
  );
});

test("waits for a first scan that ends in time and reports its totals", async () => {
  let scanned = false;
  const report = await source({
    scanned: () => scanned,
    firstScan: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      scanned = true;
    },
  }).fetch({});
  assert.equal(report.status, "available");
});

test("says that tokens are still being counted when the first scan takes longer than 8 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const unused = async (): Promise<never> => assert.fail("read tokens before the first scan finished");
  const reading = source({
    scanned: () => false,
    firstScan: () => new Promise(() => {}),
    summary: unused,
  }).fetch({});
  let answered = false;
  void reading.then(() => {
    answered = true;
  });
  t.mock.timers.tick(7_999);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answered, false, "it gave up too early");
  t.mock.timers.tick(1);
  assert.deepEqual(await reading, {
    status: "error",
    error: "Token usage is still being counted. Totals appear after the first scan.",
  });
});

test("tells a database that cannot be opened apart from a scan that is still running", async () => {
  const report = await source({ scanned: () => false, failure: () => "unable to open /Users/someone/spend.db" }).fetch({});
  assert.deepEqual(report, {
    status: "error",
    error: "The usage database cannot be opened, so nothing is counted. The plugin tries again every minute. Its settings show the cause.",
  });
  assert.equal((await source({ failure: () => "locked" }).fetch({})).status, "available", "earlier totals still show");
});

test("keeps the paths in a read failure off the card", async (t) => {
  const log = mock.method(console, "error", () => {});
  t.after(() => log.mock.restore());
  const failing = async (): Promise<never> => {
    throw new Error("EACCES: permission denied, mkdir '/Users/someone/.paseo'");
  };
  assert.deepEqual(await source({ summary: failing }).fetch({}), {
    status: "error",
    error: "Token usage could not be read. The daemon log has the cause.",
  });
  assert.equal(log.mock.callCount(), 1);
});

test("ships the icon it registers", async () => {
  const icon = source().icon;
  assert.equal(icon, "icon.svg");
  const svg = (await readFile(new URL(`../${icon}`, import.meta.url), "utf8")).trim();
  assert.match(svg, /^<svg[\s>][\s\S]*<\/svg>$/);
  assert.equal(svg.match(/<svg[\s>]/g)?.length, 1);
  assert.match(svg, /currentColor/);
  assert.doesNotMatch(svg, /<(script|style|foreignObject)|\son\w+=|\sstyle=|javascript:/i);
});
