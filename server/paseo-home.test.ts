import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { daemonAddress, paseoHome } from "./paseo-home.ts";

async function folder(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "paseo-home-"));
  t.after(() => rm(directory, { recursive: true }));
  return directory;
}

test("the Paseo home is the one the daemon was started with", () => {
  assert.equal(paseoHome({}, "/home/u"), "/home/u/.paseo");
  assert.equal(paseoHome({ PASEO_HOME: "/srv/paseo" }, "/home/u"), "/srv/paseo");
  assert.equal(paseoHome({ PASEO_HOME: "~/blue" }, "/home/u"), "/home/u/blue");
});

test("the daemon is reached at its local socket, which needs no password, or else where it listens", async (t) => {
  const home = await folder(t);
  const running = (lock: object) => writeFile(join(home, "paseo.pid"), JSON.stringify(lock));
  await running({ pid: 1, listen: "127.0.0.1:7777", ownerEndpoint: "/tmp/paseo-1/owner.sock" });
  assert.equal(daemonAddress({ PASEO_HOME: home }), "/tmp/paseo-1/owner.sock");
  await running({ pid: 1, listen: "127.0.0.1:7777" });
  assert.equal(daemonAddress({ PASEO_HOME: home }), "127.0.0.1:7777");
  assert.equal(daemonAddress({ PASEO_HOME: home, PASEO_DAEMON_URL: "ws://127.0.0.1:9/ws" }), "ws://127.0.0.1:9/ws");
});

test("a daemon that is not ready has no address, and another one's is never guessed", async (t) => {
  const home = await folder(t);
  assert.throws(() => daemonAddress({ PASEO_HOME: home }), /paseo\.pid/);
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ pid: 1, listen: null }));
  assert.throws(() => daemonAddress({ PASEO_HOME: home }), /paseo\.pid/);
});
