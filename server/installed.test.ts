import assert from "node:assert/strict";
import test from "node:test";
import { installedProviders, screenProviders, usableProviders } from "./installed.ts";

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

test("gives the screens every provider, with only the fields they use", async () => {
  const snapshot = async () => ({
    entries: [
      {
        provider: "claude",
        label: "Claude",
        enabled: true,
        status: "ready",
        description: "not used",
        modes: [{ id: "auto" }],
        models: [{
          id: "m",
          label: "M",
          provider: "claude",
          isDefault: true,
          isSelectable: true,
          legacy: false,
          thinkingOptions: [{ id: "low", label: "Low", isDefault: true }],
        }],
      },
      { provider: "codex", enabled: false, status: "unavailable" },
    ],
  });
  assert.deepEqual(await screenProviders({ providers: { snapshot } }), [
    {
      provider: "claude",
      label: "Claude",
      enabled: true,
      status: "ready",
      models: [{ id: "m", label: "M", isSelectable: true, legacy: false, thinkingOptions: [{ id: "low", label: "Low" }] }],
    },
    { provider: "codex", label: undefined, enabled: false, status: "unavailable", models: undefined },
  ]);
});

test("reads the screens' providers anew each time, so that a loading one is seen when it is ready", async () => {
  let status = "loading";
  const paseo = { providers: { snapshot: async () => ({ entries: [{ provider: "p", enabled: true, status }] }) } };
  assert.equal((await screenProviders(paseo))[0]!.status, "loading");
  status = "ready";
  assert.equal((await screenProviders(paseo))[0]!.status, "ready");
});
