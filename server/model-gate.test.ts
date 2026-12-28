import assert from "node:assert/strict";
import test from "node:test";
import type { PluginHookRequests } from "@getpaseo/plugin/server";
import { requireModel, type ModelList } from "./model-gate.ts";

type CreateRequest = PluginHookRequests["agent.create.before"];

function request(model: string | undefined, metadata: CreateRequest["metadata"] = {}): CreateRequest {
  return { config: { provider: "codex", cwd: "/work", ...(model === undefined ? {} : { model }) }, workspaceId: null, metadata };
}

const some = async (): Promise<ModelList> => ({ models: [{}], error: null });
const on = async () => true;
const none = async (): Promise<ModelList> => ({ models: [], error: null });

test("an agent with a chosen model passes, and no list is read for it", async () => {
  await requireModel(request("gpt-6.1-sol"), async () => assert.fail("read"), on);
});

test("a list that does not come in time refuses the agent", async () => {
  await assert.rejects(requireModel(request(undefined), () => new Promise(() => {}), on, 10), /No model was chosen/);
  await requireModel(request(undefined), none, on, 10);
});

test("no model, a blank one, and Paseo's word for none are refused with what to do", async () => {
  // Paseo itself turns "" and "default" into the provider's default model.
  for (const model of [undefined, "", "  ", "default", " default "]) {
    await assert.rejects(requireModel(request(model), some, on), (error: Error) => {
      for (const words of [/codex/, /simple/, /normal/, /complex/, /provider\/model/, /list_models/]) assert.match(error.message, words);
      return true;
    }, String(model));
  }
});

test("a saved agent that opens again is not a new agent", async () => {
  await requireModel(request(undefined, { "staff-level-paseo.tools": "native" }), some, on);
  await requireModel(request(undefined, { "usage-limits.tools": "native" }), some, on);
});

test("with the rule off, an agent without a model passes and no list is read for it", async () => {
  await requireModel(request(undefined), async () => assert.fail("read"), async () => false);
});
