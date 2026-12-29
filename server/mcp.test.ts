import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const AGENT = "11111111-2222-3333-4444-555555555555";
const SESSION = { lite: false, groups: [], general: true, parts: { tools: true, instructions: false } };
const PORT_VARIABLE = "PASEO_STAFF_LEVEL_PASEO_MCP_PORT";
const OLD_PORT_VARIABLE = "PASEO_USAGE_LIMITS_MCP_PORT";

/** The test starts without the port variables of the shell, and leaves them as it found them. */
function clearPortVariables(t: TestContext): void {
  const before = [PORT_VARIABLE, OLD_PORT_VARIABLE].map((name) => [name, process.env[name]] as const);
  for (const [name] of before) delete process.env[name];
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

/** One installation of the plugin: its data folder, and a port that stands for the default one. */
async function install(t: TestContext) {
  clearPortVariables(t);
  const directory = await mkdtemp(join(tmpdir(), "mcp-port-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logged = t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});
  const free = await occupy();
  await free.free();
  return { directory, defaultPort: free.port, logged };
}

interface Run { paseo?: number; token?: string; takenWaitMs?: number }

/** The plugin's process: a new one after every reload, and `paseo` is the process of the Paseo that runs it. */
function run(t: TestContext, { directory, defaultPort }: { directory: string; defaultPort: number }, options: Run = {}) {
  const { paseo = 1, token = "fake-token", takenWaitMs = 0 } = options;
  const mcp = new UsageMcpServer([], () => true, { defaultPort, tokenPath: join(directory, "mcp-token"), token, paseo, takenWaitMs });
  t.after(() => mcp.stop());
  return mcp;
}

const portOf = (mcp: UsageMcpServer) => Number(new URL(mcp.config(AGENT, SESSION).url).port);

async function statusOf(mcp: UsageMcpServer, port = portOf(mcp)): Promise<[number, unknown]> {
  const { url, headers } = mcp.config(AGENT, SESSION);
  const at = new URL(url);
  at.port = String(port);
  const response = await fetch(at, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
  return [response.status, await response.json()];
}

test("with the default port taken, the server listens on a free one and gives agents that address", async (t) => {
  const installation = await install(t);
  const other = await occupy(installation.defaultPort);
  t.after(other.free);
  const mcp = run(t, installation);
  await mcp.start();
  assert.equal(mcp.failure(), null);
  assert.notEqual(mcp.address()?.port, installation.defaultPort);
  assert.equal(portOf(mcp), mcp.address()?.port);
  assert.equal((await statusOf(mcp))[0], 200);
  assert.equal(installation.logged.mock.callCount(), 0);
});

test("an agent that reaches another Paseo's server gets 401 and nothing else", async (t) => {
  const first = await install(t);
  const one = run(t, first, { token: "token of one" });
  await one.start();
  const second = await install(t);
  const two = run(t, { ...second, defaultPort: first.defaultPort }, { token: "token of two" });
  await two.start();
  assert.equal((await statusOf(one))[0], 200);
  assert.equal((await statusOf(two))[0], 200);
  assert.deepEqual(await statusOf(two, portOf(one)), [401, { error: "unauthorized" }]);
  assert.deepEqual(await statusOf(one, portOf(two)), [401, { error: "unauthorized" }]);
});

test("a port chosen with the variable is kept when it is taken, with the error and the retries", async (t) => {
  const installation = await install(t);
  const other = await occupy();
  t.after(other.free);
  process.env[PORT_VARIABLE] = String(other.port);
  const mcp = run(t, installation);
  await mcp.start();
  assert.match(mcp.failure() ?? "", /EADDRINUSE/);
  assert.equal(mcp.address(), null);
  assert.equal(portOf(mcp), other.port);
});

test("after a reload of the plugin the server is where open sessions look for it, even with the default port free again", async (t) => {
  const installation = await install(t);
  const other = await occupy(installation.defaultPort);
  t.after(other.free);
  const before = run(t, installation);
  await before.start();
  const port = portOf(before);
  await before.stop();
  await other.free();
  const after = run(t, installation);
  await after.start();
  assert.equal(portOf(after), port);
});

test("after a restart of Paseo the server goes back to the default port, which older agents saved", async (t) => {
  const installation = await install(t);
  const other = await occupy(installation.defaultPort);
  t.after(other.free);
  const before = run(t, installation, { paseo: 1 });
  await before.start();
  await before.stop();
  await other.free();
  const after = run(t, installation, { paseo: 2 });
  await after.start();
  assert.equal(portOf(after), installation.defaultPort);
});

test("a note about the port that cannot be read leaves the default port", async (t) => {
  const installation = await install(t);
  await writeFile(join(installation.directory, "mcp-port"), "not json");
  const mcp = run(t, installation);
  await mcp.start();
  assert.equal(portOf(mcp), installation.defaultPort);
});

test("an old process that still holds the port for a moment does not move the server", async (t) => {
  const installation = await install(t);
  const old = await occupy(installation.defaultPort);
  t.after(old.free);
  const mcp = run(t, installation, { takenWaitMs: 2_000 });
  const starting = mcp.start();
  await sleep(100);
  assert.equal(mcp.address(), null, "it did not wait");
  await old.free();
  await starting;
  assert.equal(mcp.address()?.port, installation.defaultPort);
});

test("stopping during the wait for a taken port leaves nothing listening and reports nothing", async (t) => {
  const installation = await install(t);
  const old = await occupy(installation.defaultPort);
  t.after(old.free);
  const mcp = run(t, installation, { takenWaitMs: 60_000 });
  const starting = mcp.start();
  await sleep(50);
  await mcp.stop();
  await starting;
  assert.equal(mcp.address(), null);
  assert.equal(installation.logged.mock.callCount(), 0);
});

for (const value of ["abc", "0", " 0 ", "-1", "1.5", "1e3", "70000"]) {
  test(`a port variable set to ${JSON.stringify(value)} counts as not set, with one line that says so`, async (t) => {
    const installation = await install(t);
    process.env[PORT_VARIABLE] = value;
    const mcp = run(t, installation);
    assert.equal(portOf(mcp), installation.defaultPort);
    await mcp.start();
    assert.equal(mcp.address()?.port, installation.defaultPort);
    assert.equal(portOf(mcp), installation.defaultPort);
    assert.equal(installation.logged.mock.callCount(), 1);
    const line = String(installation.logged.mock.calls[0].arguments[0]);
    assert.ok(line.includes(`${PORT_VARIABLE}=${JSON.stringify(value)}`), line);
    assert.doesNotMatch(line, /\n/);
  });
}

for (const value of ["", "  "]) {
  test(`a port variable set to ${JSON.stringify(value)} is not set, and does not hide the old one`, async (t) => {
    const installation = await install(t);
    process.env[PORT_VARIABLE] = value;
    assert.equal(portOf(run(t, installation)), installation.defaultPort);
    process.env[OLD_PORT_VARIABLE] = "4321";
    assert.equal(portOf(run(t, installation)), 4321);
    assert.equal(installation.logged.mock.callCount(), 0);
  });
}

test("a port variable that is no port does not hide the old one", async (t) => {
  const installation = await install(t);
  process.env[PORT_VARIABLE] = "abc";
  process.env[OLD_PORT_VARIABLE] = "65535";
  assert.equal(portOf(run(t, installation)), 65535);
  assert.equal(installation.logged.mock.callCount(), 1);
});

/** An installation whose server ran on another port than the default one, and then stopped. */
async function movedInstallation(t: TestContext) {
  const installation = await install(t);
  const other = await occupy(installation.defaultPort);
  const mcp = run(t, installation);
  await mcp.start();
  const noted = portOf(mcp);
  await mcp.stop();
  await other.free();
  return { installation, noted };
}

test("with the port from before a reload taken, the server takes the default one, which older agents saved", async (t) => {
  const { installation, noted } = await movedInstallation(t);
  const other = await occupy(noted);
  t.after(other.free);
  const mcp = run(t, installation);
  await mcp.start();
  assert.equal(mcp.address()?.port, installation.defaultPort);
});

test("with that port and the default one taken, the server waits once and takes a free one", async (t) => {
  const { installation, noted } = await movedInstallation(t);
  for (const port of [noted, installation.defaultPort]) {
    const other = await occupy(port);
    t.after(other.free);
  }
  const mcp = run(t, installation, { takenWaitMs: 1_000 });
  const before = Date.now();
  await mcp.start();
  const waited = Date.now() - before;
  assert.ok(waited >= 1_000 && waited < 1_900, `waited ${waited} ms`);
  assert.equal(mcp.failure(), null);
  assert.ok(![noted, installation.defaultPort].includes(portOf(mcp)));
});

test("a port that fails for another reason than being taken is reported, and the server does not move", async (t) => {
  const installation = await install(t);
  const mcp = run(t, { ...installation, defaultPort: 70_000 });
  await mcp.start();
  assert.match(mcp.failure() ?? "", /port/i);
  assert.equal(mcp.address(), null);
});

test("nor does it move on such a failure of the default port after a taken one", async (t) => {
  const { installation, noted } = await movedInstallation(t);
  const other = await occupy(noted);
  t.after(other.free);
  const mcp = run(t, { ...installation, defaultPort: 70_000 });
  await mcp.start();
  assert.match(mcp.failure() ?? "", /port/i);
  assert.equal(mcp.address(), null);
});

test("a port that cannot be noted is logged, and the server runs", async (t) => {
  const installation = await install(t);
  await mkdir(join(installation.directory, "mcp-port"));
  const mcp = run(t, installation);
  await mcp.start();
  await mcp.start();
  assert.equal(mcp.failure(), null);
  assert.equal(mcp.address()?.port, installation.defaultPort);
  assert.equal((await statusOf(mcp))[0], 200);
  assert.equal(installation.logged.mock.callCount(), 1);
  assert.match(String(installation.logged.mock.calls[0].arguments[0]), /cannot note/);
});
