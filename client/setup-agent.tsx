import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { AgentChat, SettingsAction, SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { Helper, HelperSupport, SetupAgentStatus } from "../shared/features";
import { useEndSetupAgent, useSkip, useStartSetupAgent } from "./setup-data";
import { modelRows, useModelDraft } from "./setup-model";
import { RequestsStep } from "./setup-requests";
import { Button, Buttons, Failure, type Theme } from "./setup-ui";
import { chatText } from "./setup-view";

interface AgentStepProps {
  theme: Theme;
  agent: SetupAgentStatus | null;
  /** Whether no setup question is open: then there is no chat to start, only one to go back to. */
  done: boolean;
  /** The model that is chosen already, to start from. */
  helper: Helper | null;
  support: HelperSupport[];
  openChat(agentId: string): void;
}

/** Offers the setup in a chat. Nothing starts before the press. */
export function AgentStep({ theme, agent, done, helper, support, openChat }: AgentStepProps) {
  const start = useStartSetupAgent();
  const { chosen, blocker, ...draft } = useModelDraft(helper);
  const atWork = agent?.state === "active";
  if (done && !agent) return null;
  return (
    <SettingsSection title="Set up in a chat">
      {agent ? (
        <SettingsCard>
          <SettingsAction
            label={atWork ? "The setup agent waits in its chat" : "The last chat has ended"}
            hint={atWork && !done ? "You can also answer in the form below. The agent sees it." : chatText(agent.agentId, agent, done)}
            actionLabel={atWork ? "Open the chat" : "Read the chat"}
            onPress={() => openChat(agent.agentId)}
          />
        </SettingsCard>
      ) : null}
      {atWork || done ? null : (
        <SettingsCard>
          <View style={{ padding: 16, gap: 6 }}>
            <Text style={{ color: theme.colors.foreground }}>
              An agent explains each open question, asks you, and saves your answers.
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted }}>
              It starts only when you press the button, and it uses your plan. The form below does the same without an agent.
            </Text>
          </View>
          {modelRows({
            ...draft,
            theme,
            support,
            noteTitle: "What the setup agent can do on this provider",
            disabled: start.isPending,
          })}
          <SettingsAction
            label="Ask me the questions"
            hint={blocker ?? undefined}
            actionLabel={start.isPending ? "Starting…" : "Set up with an agent"}
            disabled={!chosen || start.isPending}
            onPress={() => chosen && start.mutate(chosen, { onSuccess: ({ agentId }) => openChat(agentId) })}
          />
        </SettingsCard>
      )}
      <Failure theme={theme} error={draft.providers.error ?? start.error} />
    </SettingsSection>
  );
}

interface SetupChatProps extends Pick<PluginSurfaceProps, "theme" | "layout" | "navigation"> {
  agentId: string;
  /** Null until it was read. */
  agent: SetupAgentStatus | null;
  /** Whether no setup question is open. */
  done: boolean;
  home: string;
  showForm(): void;
}

/** The chat with the setup agent, on the whole screen. After its end, the conversation stays to read. */
export function SetupChat({ theme, layout, navigation, agentId, agent, done, home, showForm }: SetupChatProps) {
  const end = useEndSetupAgent();
  const skip = useSkip();
  // Another agent can be at work by now, started on another device.
  const active = agent?.agentId === agentId && agent.state === "active";
  const busy = end.isPending || skip.isPending;
  const requests = active ? agent.requests : [];
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View style={{ padding: layout.compact ? 12 : 16, gap: 8, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
        {/* On a phone, a request needs this place: the chat must stay in view under it. */}
        {layout.compact && requests.length > 0 ? null : (
          <Text style={{ color: theme.colors.foreground }}>{chatText(agentId, agent, done)}</Text>
        )}
        <Buttons>
          <Button theme={theme} label={layout.compact ? "Form" : "Show the form"} accessibilityLabel="Show the form" onPress={showForm} />
          {active && !done ? (
            <Button
              theme={theme}
              label="Skip the rest"
              accessibilityLabel="Skip the rest of the setup questions"
              disabled={busy}
              onPress={() => skip.mutate(null, { onSuccess: showForm })}
            />
          ) : null}
          {active ? (
            <Button
              theme={theme}
              label="End the chat"
              accessibilityLabel={done ? "End the chat" : "End the chat and leave the questions open"}
              disabled={busy}
              onPress={() => end.mutate(undefined, { onSuccess: showForm })}
            />
          ) : null}
        </Buttons>
        <Failure theme={theme} error={end.error ?? skip.error} />
        <RequestsStep theme={theme} requests={requests} home={home} maxTextHeight={layout.compact ? 120 : 200} />
      </View>
      {typeof AgentChat === "function" ? (
        <View style={{ flex: 1, minHeight: 0 }}>
          <AgentChat agentId={agentId} composer={active ? { controls: "none", placeholder: "Your answer" } : false} />
        </View>
      ) : (
        <View style={{ padding: 16, gap: 8 }}>
          <Text style={{ color: theme.colors.foregroundMuted }}>This version of the app cannot show the chat here.</Text>
          {navigation ? (
            <Buttons>
              <Button theme={theme} primary label="Open the agent" onPress={() => navigation.openAgent({ agentId })} />
            </Buttons>
          ) : null}
        </View>
      )}
    </View>
  );
}
