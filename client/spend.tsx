import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import type { AgentRow, SpendReport, SpendRow, ToolRow, Tokens } from "../shared/spend";
import { compact, usd } from "../shared/format";
import { activityText, agentActivityText, callsText, pacingNote, titleText } from "./spend-view";

type Theme = PluginSurfaceProps["theme"];

export function fresh(tokens: Tokens): number {
  return tokens.input + tokens.output + tokens.cacheWrite;
}

export function Section({ title, theme, children }: { title: string; theme: Theme; children: React.ReactNode }) {
  return (
    <View style={{ gap: 6, padding: 14, borderRadius: 10, backgroundColor: theme.colors.surface1 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>{title}</Text>
      {children}
    </View>
  );
}

/** The amount beside a row. It names itself on every row, because a plan is not billed by it. */
function apiEquivalentText({ costUsd, unpricedCalls }: Tokens): string {
  return `API-equivalent ${usd(costUsd)}${unpricedCalls > 0 ? "+" : ""}`;
}

interface UsageRow extends SpendRow {
  /** Two rows can have the same name. */
  id?: string;
}

export function UsageTable({ rows, total, theme }: { rows: UsageRow[]; total: number; theme: Theme }) {
  if (rows.length === 0) return <Text style={{ color: theme.colors.foregroundMuted }}>No usage in this period.</Text>;
  return (
    <View style={{ gap: 10 }}>
      {rows.map(({ id, label, tokens }) => {
        const share = total > 0 ? (fresh(tokens) / total) * 100 : 0;
        return (
          <View key={id ?? label} style={{ gap: 3 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
              <Text style={{ color: theme.colors.foreground, flexShrink: 1 }} numberOfLines={1}>{label}</Text>
              <Text style={{ color: theme.colors.foreground }}>{compact(fresh(tokens))}</Text>
            </View>
            <View style={{ height: 4, borderRadius: 999, backgroundColor: theme.colors.surface2 }}>
              <View style={{ height: 4, borderRadius: 999, width: `${share}%`, backgroundColor: theme.colors.accent }} />
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {`${compact(tokens.calls)} calls · cache read ${compact(tokens.cacheRead)} · ${apiEquivalentText(tokens)}`}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

export function ActivityText({ activity, theme }: { activity: SpendReport["activity"]; theme: Theme }) {
  return <Text style={{ color: theme.colors.foregroundMuted }}>{activityText(activity)}</Text>;
}

export function ToolTable({ rows, theme }: { rows: Array<ToolRow & Pick<UsageRow, "id">>; theme: Theme }) {
  if (rows.length === 0) return <Text style={{ color: theme.colors.foregroundMuted }}>None in this period.</Text>;
  return (
    <View style={{ gap: 4 }}>
      {rows.map((row) => (
        <View key={row.id ?? row.name} style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
          <Text style={{ color: theme.colors.foreground, flexShrink: 1 }} numberOfLines={1}>{row.name}</Text>
          <Text style={{ color: theme.colors.foregroundMuted }}>{callsText(row)}</Text>
        </View>
      ))}
    </View>
  );
}

export function AgentList({ rows, theme }: { rows: AgentRow[]; theme: Theme }) {
  return (
    <View style={{ gap: 10 }}>
      {rows.map((row) => (
        <View key={row.id} style={{ gap: 2 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
            <Text style={{ color: theme.colors.foreground, flexShrink: 1 }} numberOfLines={1}>{titleText(row.title)}</Text>
            <Text style={{ color: theme.colors.foreground }}>{compact(fresh(row.tokens))}</Text>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
            {[row.provider, row.models.join(", "), row.tokens.calls > 0 ? apiEquivalentText(row.tokens) : "tokens not recorded"]
              .filter(Boolean)
              .join(" · ")}
          </Text>
          {agentActivityText(row) ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={1}>{agentActivityText(row)}</Text>
          ) : null}
          {row.skills.length > 0 || row.tools.length > 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
              {[row.skills.length > 0 ? `skills: ${row.skills.join(", ")}` : "", `tools: ${row.tools.join(", ")}`]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

type PacingDay = SpendReport["pacing"][number];

const PACING_FIELDS: Array<[keyof Omit<PacingDay, "day" | "calls" | "tokensPerCall">, string]> = [
  ["limitStops", "limit stops"],
  ["guardPauses", "guard pauses"],
  ["heartbeats", "heartbeats"],
  ["agentCompactions", "agent compacts"],
  ["autoCompactions", "auto compacts"],
  ["manualCompactions", "manual compacts"],
  ["agentHandoffs", "agent handoffs"],
  ["autoHandoffs", "auto handoffs"],
  ["routed", "routed"],
  ["resumes", "resumes"],
];

function pacingLine(day: PacingDay | Omit<PacingDay, "day">): string {
  const counts = PACING_FIELDS.filter(([key]) => day[key] > 0).map(([key, label]) => `${label} ${day[key]}`);
  const perCall = day.tokensPerCall === null ? "" : `${compact(day.tokensPerCall)} tokens per call`;
  return [...counts, perCall].filter(Boolean).join(" · ") || "no activity";
}

export function PacingSection({ days, since, theme }: { days: PacingDay[]; since: string | null; theme: Theme }) {
  const total: Omit<PacingDay, "day"> = {
    limitStops: 0, guardPauses: 0, resumes: 0, agentCompactions: 0, agentHandoffs: 0, autoHandoffs: 0,
    routed: 0, autoCompactions: 0, manualCompactions: 0, heartbeats: 0, calls: 0, tokensPerCall: null,
  };
  let tokens = 0;
  for (const day of days) {
    for (const [key] of PACING_FIELDS) total[key] += day[key];
    total.calls += day.calls;
    tokens += (day.tokensPerCall ?? 0) * day.calls;
  }
  total.tokensPerCall = total.calls > 0 ? tokens / total.calls : null;
  return (
    <Section title="Pacing" theme={theme}>
      <Text style={{ color: theme.colors.foreground }}>{pacingLine(total)}</Text>
      {days.map((day) => (
        <Text key={day.day} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {`${day.day} · ${pacingLine(day)}`}
        </Text>
      ))}
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {pacingNote(since)}
      </Text>
    </Section>
  );
}
