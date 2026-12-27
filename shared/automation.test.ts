import assert from "node:assert/strict";
import test from "node:test";
import { automationConfigSchema, defaultAutomationConfig } from "./automation.ts";

test("no model is the default for lite agents, and a saved one stays", () => {
  assert.equal(defaultAutomationConfig.lite.defaultProvider, "");
  const saved = { ...defaultAutomationConfig, lite: { ...defaultAutomationConfig.lite, defaultProvider: "house/small" } };
  assert.equal(automationConfigSchema.parse(saved).lite.defaultProvider, "house/small");
  assert.deepEqual(automationConfigSchema.parse(defaultAutomationConfig), defaultAutomationConfig);
});
