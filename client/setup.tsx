import type { PluginClientContext, PluginScreenProps, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { Features } from "../shared/features";
import { AgentStep, SetupChat } from "./setup-agent";
import { useRefreshSetup, useSaveSetup, useSetup, useSetupAgent } from "./setup-data";
import { LightGrepStep } from "./setup-light-grep";
import { ModelStep } from "./setup-model";
import { OpenStep } from "./setup-open";
import { RequestsStep } from "./setup-requests";
import { SchedulesStep } from "./setup-schedules";
import { SkillsStep } from "./setup-skills";
import { SuperpowersStep } from "./setup-superpowers";
import { Button, CompactContext, Failure, Note, REVIEW_SCREEN_ID, SETUP_SCREEN_ID, type Theme } from "./setup-ui";
import { modelRuleHint, reviewSwitch, ruleParts, shownChat } from "./setup-view";

const TITLE = "Staff Level Paseo setup";
const ICON = "ListChecks";

interface ReviewStepProps {
  theme: Theme;
  features: Pick<Features, "helper" | "review">;
  openReview(): void;
}

function ReviewStep({ theme, features, openReview }: ReviewStepProps) {
  const save = useSaveSetup();
  return (
    <SettingsSection title="Weekly review">
      <SettingsCard>
        <SettingsSwitch
          label="Review once a week"
          hint={reviewSwitch(features)}
          value={features.review.enabled}
          disabled={save.isPending}
          onValueChange={(enabled) => save.mutate({ review: { enabled } })}
        />
        <SettingsRow label="Proposals" hint="What the review suggests, for you to answer.">
          <Button theme={theme} label="Open" accessibilityLabel="Open the weekly review" onPress={openReview} />
        </SettingsRow>
      </SettingsCard>
      <Failure theme={theme} error={save.error} />
    </SettingsSection>
  );
}

function ModelRuleStep({ theme, on }: { theme: Theme; on: boolean }) {
  const save = useSaveSetup();
  return (
    <SettingsSection title="Model choice">
      <SettingsCard>
        <SettingsSwitch
          label="Refuse agents without a model"
          hint={modelRuleHint(on)}
          value={on}
          disabled={save.isPending}
          onValueChange={(requireModel) => save.mutate({ requireModel })}
        />
      </SettingsCard>
      <Failure theme={theme} error={save.error} />
    </SettingsSection>
  );
}

function RulesStep({ theme, rules }: { theme: Theme; rules: string[] }) {
  return (
    <SettingsSection title="Rules the plugin adds to agents">
      <SettingsCard>
        {rules.length > 0 ? rules.map((rule) => {
          const { title, text } = ruleParts(rule);
          return (
            <View key={rule} style={{ padding: 16, gap: 4 }}>
              {title ? <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{title}</Text> : null}
              <Text style={{ color: theme.colors.foregroundMuted }}>{text}</Text>
            </View>
          );
        }) : <SettingsRow label="The rules could not be read" />}
      </SettingsCard>
    </SettingsSection>
  );
}

interface SetupScreenProps extends PluginSurfaceProps {
  openReview(): void;
  /** Opens a chat on the screen that can show it. Null on that screen. */
  openSetupScreen: ((agentId: string) => void) | null;
  /** The chat that the screen was opened for. */
  askedChat?: string;
}

/**
 * The form is the same as a screen and as the plugin's Setup settings tab. What is to decide comes first.
 * Only the screen shows the chat: Paseo scrolls a settings tab as a whole.
 */
function SetupScreen({ theme, layout, navigation, openReview, openSetupScreen, askedChat }: SetupScreenProps) {
  const setup = useSetup();
  const agent = useSetupAgent();
  const refresh = useRefreshSetup();
  const [chosen, setChosen] = useState<string | null>();
  const data = setup.data;
  const isDone = data?.features.setupCompletedAt != null;
  const running = agent.data ?? null;
  useEffect(() => {
    if (askedChat) setChosen(askedChat);
  }, [askedChat]);
  const chat = openSetupScreen ? null : shownChat(chosen, running);
  // From here on it stays until the developer leaves it, so that the summary can be read after the end.
  useEffect(() => {
    if (chat !== null) setChosen(chat);
  }, [chat]);
  if (chat !== null) {
    const showForm = () => {
      setChosen(null);
      void refresh();
    };
    return (
      <CompactContext.Provider value={layout.compact}>
        <SetupChat theme={theme} layout={layout} navigation={navigation} agentId={chat} agent={running} done={isDone} home={data?.home ?? ""} showForm={showForm} />
      </CompactContext.Provider>
    );
  }
  return (
    <CompactContext.Provider value={layout.compact}>
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
        contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 18 }}
      >
        <Failure theme={theme} error={setup.error} />
        <RequestsStep theme={theme} requests={running?.requests ?? []} home={data?.home ?? ""} />
        {!data && !setup.error ? <Note theme={theme}>Checking your setup…</Note> : null}
        {data ? (
          <>
            {data.problems.map((problem) => <Failure key={problem} theme={theme} error={problem} />)}
            <AgentStep
              theme={theme}
              agent={running}
              done={isDone}
              helper={data.features.helper}
              support={data.helperSupport}
              openChat={openSetupScreen ?? setChosen}
            />
            {isDone ? null : <OpenStep theme={theme} open={data.open} home={data.home} />}
            <ModelStep theme={theme} features={data.features} support={data.helperSupport} />
            <ReviewStep theme={theme} features={data.features} openReview={openReview} />
            <SuperpowersStep
              theme={theme}
              status={data.superpowers}
              choice={data.features.superpowers}
              benefits={data.superpowersBenefits}
            />
            <LightGrepStep theme={theme} features={data.features} firstLines={data.firstLines} home={data.home} />
            <SkillsStep theme={theme} skills={data.skills} home={data.home} on={data.features.copySkills} />
            <ModelRuleStep theme={theme} on={data.features.requireModel} />
            <SchedulesStep theme={theme} schedules={data.schedules} />
            <RulesStep theme={theme} rules={data.rules} />
          </>
        ) : null}
      </ScrollView>
    </CompactContext.Provider>
  );
}

export function registerSetup(client: PluginClientContext): () => void {
  // A settings tab gets no openScreen of its own.
  const openReview = () => client.openScreen({ screenId: REVIEW_SCREEN_ID });
  const openSetupScreen = (chat: string) => client.openScreen({ screenId: SETUP_SCREEN_ID, params: { chat } });
  const Setup = (props: PluginScreenProps) => (
    <SetupScreen {...props} openReview={openReview} openSetupScreen={null} askedChat={props.params.chat} />
  );
  const SetupTab = (props: PluginSurfaceProps) => <SetupScreen {...props} openReview={openReview} openSetupScreen={openSetupScreen} />;
  const removers = [
    client.addScreen({ id: SETUP_SCREEN_ID, title: TITLE, Component: Setup }),
    client.addSettingsScreen({ id: SETUP_SCREEN_ID, title: "Setup", icon: ICON, Component: SetupTab }),
    client.addCommandCenterItem({
      id: "open-setup",
      title: "Set up Staff Level Paseo",
      icon: ICON,
      keywords: ["setup", "skills", "superpowers", "light grep", "model", "rules"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: SETUP_SCREEN_ID });
      },
    }),
  ];
  return () => removers.forEach((remove) => remove());
}
