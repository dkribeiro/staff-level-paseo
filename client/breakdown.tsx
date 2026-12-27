import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { readSpendRpc } from "../shared/spend";
import { compact, usdWithCents } from "../shared/format";
import { modelName } from "../shared/model-name";
import { useProviders } from "./setup-data";
import { errorText, providerName } from "./setup-view";
import { ActivityText, AgentList, fresh, PacingSection, Section, ToolTable, UsageTable } from "./spend";
import { checkText, subagentName } from "./spend-view";

const PERIODS = [
  { days: 1, label: "24h" },
  { days: 7, label: "7d" },
  { days: 30, label: "30d" },
  { days: 0, label: "All" },
];
const READY_REFRESH_MS = 5 * 60 * 1000;
const SCANNING_REFRESH_MS = 5 * 1000;
const TOUCH_SIZE = 44;

export function TokenUsageView({ theme, layout }: PluginScreenProps) {
  const [days, setDays] = useState(7);
  const readReport = useRpc(readSpendRpc);
  const report = useQuery({
    queryKey: ["staff-level-paseo", "spend", days],
    queryFn: () => readReport({ days }),
    refetchInterval: (query) => (query.state.data?.status === "scanning" ? SCANNING_REFRESH_MS : READY_REFRESH_MS),
    retry: false,
  });
  const providers = useProviders().data ?? [];
  const data = report.data;
  const check = data ? checkText(data) : null;
  const total = data ? fresh(data.totals) : 0;
  const providerRows = (data?.byProvider ?? []).map(({ provider, inPaseo, tokens }) => ({
    id: `${inPaseo}:${provider}`,
    label: `${providerName(providers, provider)}${inPaseo ? "" : " (no Paseo agent)"}`,
    tokens,
  }));
  const modelRows = (data?.byModel ?? []).map(({ label, tokens }) => ({ id: label, label: modelName(providers, label), tokens }));
  const subagentRows = (data?.subagentCalls ?? []).map((row) => ({ ...row, id: row.name, name: subagentName(providers, row.name) }));
  const agentRows = (data?.agents ?? []).map((row) => ({
    ...row,
    provider: providerName(providers, row.provider),
    models: row.models.map((model) => modelName(providers, model)),
  }));

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 14 }}
    >
      <View style={{ flexDirection: "row", gap: 8 }}>
        {PERIODS.map((period) => (
          <Pressable
            key={period.label}
            accessibilityRole="button"
            accessibilityLabel={`Show the last ${period.label}`}
            onPress={() => setDays(period.days)}
            style={{
              paddingHorizontal: 12,
              paddingVertical: 6,
              minHeight: layout.compact ? TOUCH_SIZE : undefined,
              minWidth: layout.compact ? TOUCH_SIZE : undefined,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 8,
              backgroundColor: days === period.days ? theme.colors.accent : theme.colors.surface2,
            }}
          >
            <Text style={{ color: days === period.days ? theme.colors.accentForeground : theme.colors.foreground }}>
              {period.label}
            </Text>
          </Pressable>
        ))}
      </View>
      {report.error ? (
        <Text style={{ color: theme.colors.statusDanger }}>{errorText(report.error)}</Text>
      ) : !data ? (
        <Text style={{ color: theme.colors.foregroundMuted }}>Loading…</Text>
      ) : (
        <>
          {check?.text ? (
            <Text style={{ color: check.failed ? theme.colors.statusDanger : theme.colors.foregroundMuted }}>{check.text}</Text>
          ) : null}
          <Section title="Total" theme={theme}>
            <Text style={{ color: theme.colors.foreground, fontSize: 22 }}>
              {compact(total)} tokens
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted }}>
              input {compact(data.totals.input)} · output {compact(data.totals.output)} · cache write{" "}
              {compact(data.totals.cacheWrite)} · cache read {compact(data.totals.cacheRead)} ·{" "}
              {compact(data.totals.calls)} model calls
            </Text>
            <ActivityText activity={data.activity} theme={theme} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              API-equivalent {usdWithCents(data.totals.costUsd)}, not a bill: what these tokens would cost at LiteLLM list prices
              {data.pricesFetchedAt ? ` from ${new Date(data.pricesFetchedAt).toLocaleDateString()}` : " (prices unavailable)"}.
              {data.totals.unpricedCalls > 0 ? ` ${compact(data.totals.unpricedCalls)} calls have no price ("+").` : ""} Fast
              mode is priced at the standard rate. Tokens and bars exclude cache reads.
            </Text>
          </Section>
          <PacingSection days={data.pacing} since={data.pacingSince} theme={theme} />
          <Section title="By provider" theme={theme}><UsageTable rows={providerRows} total={total} theme={theme} /></Section>
          <Section title="By project" theme={theme}><UsageTable rows={data.byProject} total={total} theme={theme} /></Section>
          <Section title="By model" theme={theme}><UsageTable rows={modelRows} total={total} theme={theme} /></Section>
          <Section title="By skill" theme={theme}><UsageTable rows={data.bySkill} total={total} theme={theme} /></Section>
          <Section title="By subagent type" theme={theme}><UsageTable rows={data.bySubagent} total={total} theme={theme} /></Section>
          <Section title="Top agents" theme={theme}><AgentList rows={agentRows} theme={theme} /></Section>
          <Section title="Tool calls" theme={theme}><ToolTable rows={data.byTool} theme={theme} /></Section>
          <Section title="Skill calls" theme={theme}><ToolTable rows={data.skillCalls} theme={theme} /></Section>
          <Section title="Subagent calls" theme={theme}><ToolTable rows={subagentRows} theme={theme} /></Section>
          <Section title="Commands" theme={theme}><ToolTable rows={data.byBashCommand} theme={theme} /></Section>
          <Section title="Command lines" theme={theme}><ToolTable rows={data.commandLines} theme={theme} /></Section>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            A turn's time runs from the prompt to the last reply, so it includes waiting for you and for tools. Times of
            calls are the middle value of those that have one, and can include the wait for your approval. A command that ran
            in a chain with others has no time or failure of its own. Secrets in command lines are masked.
          </Text>
        </>
      )}
    </ScrollView>
  );
}
