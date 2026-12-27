import { type PluginClientContext, type PluginPopoverProps, type PluginSidebarItemProps, useRpc } from "@getpaseo/plugin/client";
import { ScrollView, SidebarFooterIcon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { compact } from "../shared/format";
import { modelName } from "../shared/model-name";
import { readTokenSummaryRpc, type TokenSummary } from "../shared/spend";
import { TokenUsageView } from "./breakdown";
import { useProviders } from "./setup-data";
import { errorText, providerName, usageName } from "./setup-view";

const SCREEN_ID = "breakdown";
const TITLE = "Token usage";
const ICON = "ChartColumn";
const READY_REFRESH_MS = 60_000;
const SCANNING_REFRESH_MS = 5_000;

type Theme = PluginPopoverProps["theme"];

function Row({ label, value, theme }: { label: string; value: string; theme: Theme }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
      <Text style={{ color: theme.colors.foregroundMuted, flexShrink: 1 }} numberOfLines={1}>{label}</Text>
      <Text style={{ color: theme.colors.foreground, flexShrink: 1 }} numberOfLines={1}>{value}</Text>
    </View>
  );
}

function Failure({ theme, error }: { theme: Theme; error?: unknown }) {
  return (
    <Text style={{ color: theme.colors.statusDanger }}>
      {error
        ? errorText(error)
        : "Token usage could not be read. Settings → Plugins → Staff Level Paseo shows the cause."}
    </Text>
  );
}

function Summary({ summary, theme }: { summary: TokenSummary; theme: Theme }) {
  const providers = useProviders().data ?? [];
  if (summary.status === "failed") return <Failure theme={theme} />;
  if (summary.status === "scanning") {
    return <Text style={{ color: theme.colors.foregroundMuted }}>Still counting. Totals appear after the first scan.</Text>;
  }
  return (
    <>
      <View style={{ gap: 4 }}>
        {summary.periods.map(({ id, label, tokens }) => <Row key={id} label={label} value={compact(tokens)} theme={theme} />)}
      </View>
      <View style={{ height: 1, backgroundColor: theme.colors.border }} />
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Last 30 days by provider</Text>
        {summary.providers.map(({ provider, tokens }) => <Row key={provider} label={usageName(providers, provider)} value={compact(tokens)} theme={theme} />)}
        {summary.topModel !== null ? <Row label="Top model" value={modelName(providers, summary.topModel)} theme={theme} /> : null}
        {summary.notCounted.length > 0 ? <Row label="Not counted" value={summary.notCounted.map((name) => providerName(providers, name)).join(", ")} theme={theme} /> : null}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Excludes cache reads.</Text>
    </>
  );
}

function TokenUsagePopover({ theme, layout, openScreen }: PluginPopoverProps) {
  const readSummary = useRpc(readTokenSummaryRpc);
  const { data, error } = useQuery({
    queryKey: ["staff-level-paseo", "token-summary"],
    queryFn: () => readSummary({}),
    refetchInterval: (query) => (query.state.data?.status === "ready" ? READY_REFRESH_MS : SCANNING_REFRESH_MS),
    retry: false,
  });
  return (
    <ScrollView contentContainerStyle={{ padding: 14, gap: 10 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>{TITLE}</Text>
      {error ? <Failure theme={theme} error={error} /> : null}
      {data ? <Summary summary={data} theme={theme} /> : null}
      {!data && !error ? <Text style={{ color: theme.colors.foregroundMuted }}>Loading…</Text> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Open full breakdown"
        onPress={() => openScreen({ screenId: SCREEN_ID })}
        style={{
          paddingHorizontal: 12,
          paddingVertical: 8,
          minHeight: layout.compact ? 44 : undefined,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: theme.colors.accentForeground, fontWeight: "600" }}>Open full breakdown</Text>
      </Pressable>
    </ScrollView>
  );
}

function TokenUsageIcon({ currentScreen, openPopover }: PluginSidebarItemProps) {
  return (
    <SidebarFooterIcon
      icon={ICON}
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openPopover(TokenUsagePopover)}
    />
  );
}

export function registerTokenUsage(client: PluginClientContext): () => void {
  const removers = [
    client.addScreen({ id: SCREEN_ID, title: TITLE, Component: TokenUsageView }),
    client.addSidebarFooterIcon({ id: "token-usage", title: TITLE, Component: TokenUsageIcon }),
    client.addCommandCenterItem({
      id: "open-token-usage",
      title: "Open token usage",
      icon: ICON,
      keywords: ["usage", "limits", "spend", "tokens", "cost", "breakdown"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: SCREEN_ID });
      },
    }),
  ];
  return () => removers.forEach((remove) => remove());
}
