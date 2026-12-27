import assert from "node:assert/strict";
import test from "node:test";
import { installedProviders, usableProviders } from "./installed.ts";

test("keeps every enabled provider that is not unavailable, in Paseo's order", () => {
  const entries = [
    { provider: "copilot", label: "Copilot", enabled: true, status: "ready" },
    { provider: "codex", label: "Codex", enabled: true, status: "unavailable" },
    { provider: "claude", label: "Claude", enabled: true, status: "loading" },
    { provider: "pi", label: "Pi", enabled: false, status: "ready" },
    { provider: "cursor", enabled: true, status: "error" },
  ];
  assert.deepEqual(usableProviders(entries), [
    { id: "copilot", label: "Copilot" },
    { id: "claude", label: "Claude" },
    { id: "cursor", label: "cursor" },
  ]);
});

test("returns nothing when no provider is usable", () => {
  assert.deepEqual(usableProviders([{ provider: "codex", enabled: true, status: "unavailable" }]), []);
});

test("fails until a first read succeeds, then keeps the last known list", async (t) => {
  let fail = true;
  const paseo = {
    providers: {
      snapshot: async () => {
        if (fail) throw new Error("daemon is slow");
        return { entries: [{ provider: "claude", label: "Claude", enabled: true, status: "ready" }] };
      },
    },
  };
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  t.mock.method(console, "error", () => {});

  await assert.rejects(installedProviders(paseo), /daemon is slow/);
  fail = false;
  assert.deepEqual(await installedProviders(paseo), [{ id: "claude", label: "Claude" }]);
  fail = true;
  t.mock.timers.tick(10 * 60_000);
  assert.deepEqual(await installedProviders(paseo), [{ id: "claude", label: "Claude" }]);
});
