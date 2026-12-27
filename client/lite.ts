import type { PaseoApi } from "@getpaseo/client";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { readAutomationRpc } from "../shared/automation";
import { LITE_TITLE_PREFIX } from "../shared/lite";
import { liteModel } from "./setup-view";

const TITLE_LENGTH = 50;

type Rpc = PluginClientContext["rpc"];

async function chosenModel(rpc: Rpc, typed: string | null): Promise<string> {
  const fallback = typed ? "" : (await rpc(readAutomationRpc, {})).config.lite.defaultProvider;
  return liteModel(typed, fallback);
}

async function startLiteAgent(paseo: PaseoApi, workspaceId: string, provider: string, prompt: string): Promise<void> {
  await paseo.workspaces.ref(workspaceId).agents.create({
    config: { provider },
    title: `${LITE_TITLE_PREFIX} ${prompt ? prompt.slice(0, TITLE_LENGTH) : "new agent"}`,
    ...(prompt ? { prompt } : {}),
  });
}

function parseArgs(args: string): { provider: string | null; prompt: string } {
  const [first = "", ...rest] = args.split(/\s+/);
  if (first.includes("/") && rest.length > 0) return { provider: first, prompt: rest.join(" ") };
  return { provider: null, prompt: args };
}

export function registerLiteCommands(client: PluginClientContext): () => void {
  const removers = [
    client.addSlashCommand({
      name: "lite",
      description: "Start a context-light agent in this workspace",
      argumentHint: "[provider/model] <prompt>",
      context: "workspace",
      async onSubmit({ args, paseo, rpc, workspace }) {
        const parsed = parseArgs(args);
        if (!parsed.prompt) throw new Error("Usage: /lite [provider/model] <prompt>");
        await startLiteAgent(paseo, workspace.id, await chosenModel(rpc, parsed.provider), parsed.prompt);
      },
    }),
    client.addCommandCenterItem({
      id: "new-lite-agent",
      title: "New lite agent",
      icon: "Feather",
      keywords: ["lite", "light", "context"],
      context: "workspace",
      async onSelect({ paseo, rpc, workspace }) {
        await startLiteAgent(paseo, workspace.id, await chosenModel(rpc, null), "");
      },
    }),
  ];
  return () => removers.forEach((remove) => remove());
}
