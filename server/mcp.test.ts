import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { UsageMcpServer } from "./mcp.ts";

const RETRY_MS = 5_000;

/** Something else on a loopback port, as the old plugin is for a moment during a reload. */
async function occupy(port = 0): Promise<{ port: number; free: () => Promise<void> }> {
  const server: Server = createServer();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { port: address.port, free: () => new Promise((resolve) => server.close(() => resolve())) };
}

function create(t: TestContext, port: number) {
  const logged = t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setInterval"] });
  const mcp = new UsageMcpServer([], () => true, { port, token: "fake-token" });
  t.after(() => mcp.stop());
  return { mcp, logged };
}

async function assertFree(port: number): Promise<void> {
  await (await occupy(port)).free();
}

test("a taken port is reported and tried again until it is free", async (t) => {
  const other = await occupy();
  const { mcp, logged } = create(t, other.port);
  await mcp.start();
  assert.match(mcp.failure() ?? "", /EADDRINUSE/);
  t.mock.timers.tick(RETRY_MS);
  await sleep(20);
  assert.equal(mcp.address(), null);
  assert.equal(logged.mock.callCount(), 1, "the same failure is logged once");

  await other.free();
  t.mock.timers.tick(RETRY_MS);
  for (let waited = 0; mcp.failure() !== null; waited += 1) {
    assert.ok(waited < 100, "it did not try again");
    await sleep(10);
  }
  assert.equal(mcp.address()?.port, other.port);
});

test("stopping ends the retries", async (t) => {
  const other = await occupy();
  const { mcp } = create(t, other.port);
  await mcp.start();
  await mcp.stop();
  await other.free();
  t.mock.timers.tick(RETRY_MS);
  await mcp.start();
  await sleep(20);
  assert.equal(mcp.address(), null);
  await assertFree(other.port);
});

test("stopping during a start or a retry leaves no server listening", async (t) => {
  const other = await occupy();
  const { mcp } = create(t, other.port);
  await mcp.start();
  await other.free();
  t.mock.timers.tick(RETRY_MS);
  await mcp.stop();
  await assertFree(other.port);

  const second = new UsageMcpServer([], () => true, { port: other.port, token: "fake-token" });
  const starting = second.start();
  await second.stop();
  await starting;
  await assertFree(other.port);
});
