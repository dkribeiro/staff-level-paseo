import type { PluginClientContext } from "@getpaseo/plugin/client";
import { UsageAutomationSettings } from "./client/automation";
import { registerLiteCommands } from "./client/lite";
import { registerReview } from "./client/review";
import { registerSetup } from "./client/setup";
import { registerTokenUsage } from "./client/token-usage";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    registerLiteCommands(client),
    registerTokenUsage(client),
    client.addSettingsScreen({
      id: "usage-automation",
      title: "Usage",
      icon: "Gauge",
      Component: UsageAutomationSettings,
    }),
    // After the usage settings, which stay the tab the plugin's settings open on.
    registerSetup(client),
    registerReview(client),
  ];
  return () => cleanups.forEach((cleanup) => cleanup());
}
