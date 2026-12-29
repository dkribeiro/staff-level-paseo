import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { ScrollView, Text } from "react-native";
import {
  providerOn,
  readAutomationRpc,
  saveAutomationRpc,
  type AutomationConfig,
  type AutomationSnapshot,
} from "../shared/automation";
import { installedProvidersRpc } from "../shared/usage";
import { connectionText, errorText } from "./setup-view";

const queryKey = ["staff-level-paseo", "automation"] as const;
// The model may itself contain slashes.
const TARGET_PATTERN = /^[^/\s]+\/\S+$/;

function timeLabel(value: string | null): string {
  if (!value) return "Not checked yet";
  return new Date(value).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function UsageAutomationSettings({ theme, layout }: PluginSurfaceProps) {
  const readAutomation = useRpc(readAutomationRpc);
  const saveAutomation = useRpc(saveAutomationRpc);
  const readInstalled = useRpc(installedProvidersRpc);
  const installed = useQuery({
    queryKey: ["staff-level-paseo", "installed-providers"],
    queryFn: () => readInstalled({}),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey,
    queryFn: () => readAutomation({}),
    refetchInterval: 30_000,
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: (config: AutomationConfig) => saveAutomation({ config }),
    onSuccess(snapshot: AutomationSnapshot) {
      queryClient.setQueryData(queryKey, snapshot);
    },
  });
  const [threshold, setThreshold] = useState("");
  const [thresholdError, setThresholdError] = useState<string | null>(null);
  const [earlyPause, setEarlyPause] = useState("");
  const [earlyPauseError, setEarlyPauseError] = useState<string | null>(null);
  const [continueOn, setContinueOn] = useState("");
  const [continueOnError, setContinueOnError] = useState<string | null>(null);
  const [handoffMode, setHandoffMode] = useState("");
  const [handoffEffort, setHandoffEffort] = useState("");
  const [liteTools, setLiteTools] = useState("");
  const [liteProvider, setLiteProvider] = useState("");
  useEffect(() => {
    if (!query.data) return;
    setLiteTools(query.data.config.lite.tools);
    setLiteProvider(query.data.config.lite.defaultProvider);
  }, [query.data?.config.lite.tools, query.data?.config.lite.defaultProvider]);
  useEffect(() => {
    if (query.data) setThreshold(String(query.data.config.thresholdPct));
  }, [query.data?.config.thresholdPct]);
  useEffect(() => {
    if (query.data) setEarlyPause(String(query.data.config.longestEarlyPauseHours));
  }, [query.data?.config.longestEarlyPauseHours]);
  useEffect(() => {
    if (!query.data) return;
    setContinueOn(query.data.config.handoff.continueOn);
    setHandoffMode(query.data.config.handoff.mode);
    setHandoffEffort(query.data.config.handoff.effort);
  }, [query.data?.config.handoff.continueOn, query.data?.config.handoff.mode, query.data?.config.handoff.effort]);
  const styles = useMemo(() => ({
    screen: {
      padding: layout.compact ? 16 : 24,
      gap: 18,
      backgroundColor: theme.colors.surface0,
    },
    detail: { color: theme.colors.foregroundMuted },
    value: { color: theme.colors.foreground },
    error: { color: theme.colors.statusDanger },
  }), [layout.compact, theme]);
  const snapshot = query.data;
  if (!snapshot) {
    return (
      <ScrollView contentContainerStyle={styles.screen}>
        <Text style={query.error ? styles.error : styles.detail}>
          {query.error ? errorText(query.error) : "Loading usage settings…"}
        </Text>
      </ScrollView>
    );
  }
  const save = (config: AutomationConfig) => mutation.mutate(config);
  const saveProvider = (provider: string, value: boolean) => {
    save({
      ...snapshot.config,
      providers: { ...snapshot.config.providers, [provider]: value },
    });
  };
  const saveThreshold = () => {
    const value = Number(threshold);
    if (!Number.isInteger(value) || value < 1 || value > 100) {
      setThresholdError("Enter a whole number from 1 to 100.");
      return;
    }
    setThresholdError(null);
    save({ ...snapshot.config, thresholdPct: value });
  };
  const saveEarlyPause = () => {
    const value = Number(earlyPause);
    if (!Number.isInteger(value) || value < 1 || value > 24) {
      setEarlyPauseError("Enter a whole number from 1 to 24.");
      return;
    }
    setEarlyPauseError(null);
    save({ ...snapshot.config, longestEarlyPauseHours: value });
  };
  const saveHandoff = () => {
    const target = continueOn.trim();
    if (target && !TARGET_PATTERN.test(target)) {
      setContinueOnError("Enter provider/model, or leave it empty.");
      return;
    }
    setContinueOnError(null);
    save({
      ...snapshot.config,
      handoff: { ...snapshot.config.handoff, continueOn: target, mode: handoffMode.trim(), effort: handoffEffort.trim() },
    });
  };
  return (
    <ScrollView contentContainerStyle={styles.screen}>
      {query.error ? <Text style={styles.error}>{errorText(query.error)}</Text> : null}
      <SettingsSection
        title="Providers"
        info="One switch for each provider installed and enabled in Paseo. Every provider is on until you switch it off. The usage guard leaves the agents of a switched-off provider alone."
      >
        <SettingsCard>
          {installed.data ? installed.data.map(({ id, label }) => (
            <SettingsSwitch
              key={id}
              label={label}
              value={providerOn(snapshot.config, id)}
              disabled={mutation.isPending}
              onValueChange={(value) => saveProvider(id, value)}
            />
          )) : (
            <SettingsRow
              label={installed.error ? "Provider list unavailable" : "Loading providers…"}
              error={installed.error ? errorText(installed.error) : null}
            />
          )}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection
        title="Usage guard"
        info="Checks usage every three minutes. It sends prompts only and never interrupts, archives, or kills agents."
      >
        <SettingsCard>
          <SettingsSwitch
            label="Monitor and pause"
            hint="Pause when a window of up to 24 hours reaches the threshold, unless it resets within 15 minutes. While this is off, waiting agents are not resumed either."
            value={snapshot.config.enabled}
            disabled={mutation.isPending}
            onValueChange={(enabled) => save({ ...snapshot.config, enabled })}
          />
          <SettingsInput
            label="Usage threshold (%)"
            hint="A whole number from 1 to 100."
            initialValue={String(snapshot.config.thresholdPct)}
            error={thresholdError}
            disabled={mutation.isPending}
            onChangeText={setThreshold}
          />
          <SettingsAction
            label="Save threshold"
            actionLabel="Save"
            disabled={mutation.isPending}
            onPress={saveThreshold}
          />
          <SettingsInput
            label="Longest early pause (hours)"
            hint="For a window whose length is not known: pause only when it resets within this time. 1 to 24. A window known to be longer than a day never causes an early pause."
            initialValue={String(snapshot.config.longestEarlyPauseHours)}
            error={earlyPauseError}
            disabled={mutation.isPending}
            onChangeText={setEarlyPause}
          />
          <SettingsAction
            label="Save longest early pause"
            actionLabel="Save"
            disabled={mutation.isPending}
            onPress={saveEarlyPause}
          />
          <SettingsSwitch
            label="Compact after pausing"
            hint="Send /compact when the pause turn ends, where the provider can compact. An automatic handoff comes first."
            value={snapshot.config.compactAfterPause}
            disabled={mutation.isPending}
            onValueChange={(compactAfterPause) => save({ ...snapshot.config, compactAfterPause })}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection
        title="Handoff"
        info="Moves an agent to another provider when its quota runs short. The same agent continues there, with its history."
      >
        <SettingsCard>
          <SettingsSwitch
            label="Hand off agents stopped by a limit"
            hint="An agent stopped by a usage limit, or paused early, continues on the provider and model in Continue on. Does nothing while Continue on is empty."
            value={snapshot.config.handoff.handOffStopped}
            disabled={mutation.isPending}
            onValueChange={(handOffStopped) => save({
              ...snapshot.config,
              handoff: { ...snapshot.config.handoff, handOffStopped },
            })}
          />
          <SettingsInput
            label="Continue on"
            hint="provider/model."
            initialValue={snapshot.config.handoff.continueOn}
            error={continueOnError}
            disabled={mutation.isPending}
            onChangeText={setContinueOn}
          />
          <SettingsInput
            label="Mode"
            hint="Permission mode on the provider in Continue on. Yours wins. Empty: the agent gets a mode of the same kind or a stricter one, and stays when there is none. For a provider with no modes, such as Pi, type any word to allow the move."
            initialValue={snapshot.config.handoff.mode}
            disabled={mutation.isPending}
            onChangeText={setHandoffMode}
          />
          <SettingsInput
            label="Effort"
            hint="Reasoning effort on the new provider. Empty means that provider's default."
            initialValue={snapshot.config.handoff.effort}
            disabled={mutation.isPending}
            onChangeText={setHandoffEffort}
          />
          <SettingsAction
            label="Save handoff settings"
            actionLabel="Save"
            disabled={mutation.isPending}
            onPress={saveHandoff}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection
        title="Agent pacing"
        info="Agents get get_pace_signals, compact_self and hand_off_self, and short instructions on when to check their pace. Lite agents never get them. Turning this off stops the tools at their next call, even in running agents. Turning it on reaches an agent the next time its session opens."
      >
        <SettingsCard>
          <SettingsSwitch
            label="Give agents pacing tools"
            hint="Agents read their token usage, burn rate, context and quota window at checkpoints and decide their own pace."
            value={snapshot.config.pacing.enabled}
            disabled={mutation.isPending}
            onValueChange={(enabled) => save({ ...snapshot.config, pacing: { enabled } })}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection
        title="Lite agents"
        info="An agent whose title starts with lite: gets no project CLAUDE.md, skills, project agents, auto-memory or claude.ai connectors. Start one with /lite in a workspace composer or New lite agent in the Command Center."
      >
        <SettingsCard>
          <SettingsInput
            label="Tools"
            hint="Comma-separated built-in tools. Keep ToolSearch so Paseo tools stay available."
            initialValue={snapshot.config.lite.tools}
            disabled={mutation.isPending}
            onChangeText={setLiteTools}
          />
          <SettingsInput
            label="Default model for /lite"
            hint={snapshot.config.lite.defaultProvider
              ? "provider/model."
              : "provider/model. Nothing is chosen: /lite needs one typed, and New lite agent cannot start."}
            placeholder="None chosen"
            initialValue={snapshot.config.lite.defaultProvider}
            disabled={mutation.isPending}
            onChangeText={setLiteProvider}
          />
          <SettingsAction
            label="Save lite settings"
            actionLabel="Save"
            disabled={mutation.isPending || !liteTools.trim() || (liteProvider.trim() !== "" && !liteProvider.includes("/"))}
            onPress={() => save({
              ...snapshot.config,
              lite: { ...snapshot.config.lite, tools: liteTools.trim(), defaultProvider: liteProvider.trim() },
            })}
          />
          <SettingsSwitch
            label="Always run lite agents in bypass mode"
            hint="Off: a lite agent keeps the mode it was asked for. On: Claude lite agents never ask for permission, also when another agent starts them."
            value={snapshot.config.lite.bypassPermissions}
            disabled={mutation.isPending}
            onValueChange={(bypassPermissions) => save({
              ...snapshot.config,
              lite: { ...snapshot.config.lite, bypassPermissions },
            })}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Status">
        <SettingsCard>
          <SettingsRow label="Daemon connection">
            <Text style={styles.value}>{connectionText(snapshot.status.connected, query.error)}</Text>
          </SettingsRow>
          <SettingsRow label="Last check">
            <Text style={styles.value}>{timeLabel(snapshot.status.lastCheckAt)}</Text>
          </SettingsRow>
          <SettingsRow label="Next check">
            <Text style={styles.value}>{timeLabel(snapshot.status.nextCheckAt)}</Text>
          </SettingsRow>
          <SettingsRow label="Agents waiting for reset">
            <Text style={styles.value}>{snapshot.status.waitingAgents.length}</Text>
          </SettingsRow>
          {snapshot.status.waitingAgents.map(({ agentId, title, resumeAfter }) => (
            <SettingsRow key={agentId} label={title ?? `Agent ${agentId.slice(0, 8)}`}>
              <Text style={styles.value}>{resumeAfter ? `resumes ${timeLabel(resumeAfter)}` : "no automatic resume"}</Text>
            </SettingsRow>
          ))}
          <SettingsRow label="Recent handoffs">
            <Text style={styles.value}>{snapshot.status.handoffs.length}</Text>
          </SettingsRow>
          {snapshot.status.handoffs.slice(0, 5).map((handoff) => (
            <SettingsRow key={`${handoff.fromAgentId}-${handoff.at}`} label={timeLabel(handoff.at)}>
              <Text style={styles.value}>{`${handoff.fromProvider} → ${handoff.toProvider}`}</Text>
            </SettingsRow>
          ))}
          {snapshot.status.decisions.slice(0, 5).map((decision) => (
            <SettingsRow key={`${decision.agentId}-${decision.at}`} label={timeLabel(decision.at)}>
              <Text style={styles.value}>{`${decision.kind}: ${decision.outcome}`}</Text>
            </SettingsRow>
          ))}
          {snapshot.status.lastError ? (
            <SettingsRow label="Last error" error={snapshot.status.lastError} />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      {mutation.error ? <Text style={styles.error}>{errorText(mutation.error)}</Text> : null}
    </ScrollView>
  );
}
