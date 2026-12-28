// Refuses a new agent whose model nobody chose, unless the user switched that off.
import type { PluginHookRequests } from "@getpaseo/plugin/server";
import { isMarked } from "./marks.ts";
import { withTimeLimit } from "./time-limit.ts";

type CreateRequest = PluginHookRequests["agent.create.before"];

export class ModelNotChosenError extends Error {
  constructor(provider: string) {
    super(
      `No model was chosen for this ${provider} agent, so it was not created. `
      + "Choose one by how complex the task is: a small model for a simple task, a middle one for a normal task, the top one for a complex task. "
      + "Then create the agent again with provider/model. "
      + "To see the models, use list_providers and list_models, or `paseo provider models <provider>`.",
    );
    this.name = "ModelNotChosenError";
  }
}

/** Paseo reads a blank model and the word "default" as no model, and fills in the provider's default. */
export function isChosen(model: string | undefined): boolean {
  const name = model?.trim() ?? "";
  return name !== "" && name !== "default";
}

/** A provider's answer about its models. Only one without an error was really read. */
export interface ModelList {
  models?: readonly unknown[];
  error?: string | null;
}

/** Paseo gives a hook 30 seconds, and reading a provider's models for the first time can take longer. */
const MODELS_WAIT_MS = 5_000;

/** Whether the provider has no model at all, so that there is nothing to choose. False when that is not known in time. */
async function hasNoModels(listModels: () => Promise<ModelList>, waitMs: number): Promise<boolean> {
  try {
    const { models, error } = await withTimeLimit(listModels(), waitMs);
    return !error && models?.length === 0;
  } catch {
    // The refusal that follows tells the user how to list the models, which shows this error.
    return false;
  }
}

/**
 * Rejects for a new agent without a model. Paseo also runs this hook for a saved agent whose
 * provider left no session to resume; that one has this plugin's mark, and must open again.
 * Paseo's own helpers, for titles and commit messages, never reach the hook.
 */
export async function requireModel(
  { config, metadata }: CreateRequest,
  listModels: () => Promise<ModelList>,
  isOn: () => Promise<boolean>,
  waitMs = MODELS_WAIT_MS,
): Promise<void> {
  if (isChosen(config.model) || isMarked(metadata) || !(await isOn()) || await hasNoModels(listModels, waitMs)) return;
  throw new ModelNotChosenError(config.provider);
}
