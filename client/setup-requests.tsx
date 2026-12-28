import { ScrollView, SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { useEffect, useState } from "react";
import type { SetupRequest } from "../shared/features";
import { useAnswerSetupRequest, useProviders } from "./setup-data";
import { Button, Buttons, Failure, type Theme } from "./setup-ui";
import { canAnswer, providerName, REQUESTS_TITLE, requestOnTop, requestsTitle, requestView } from "./setup-view";

/** How long new buttons wait, so that a second tap on the one before does not answer them. */
const NEW_BUTTONS_WAIT_MS = 700;

interface RequestProps {
  theme: Theme;
  request: SetupRequest;
  home: string;
  disabled: boolean;
  /** A longer text scrolls, so that the buttons stay in view. */
  maxTextHeight?: number;
  answer(yes: boolean): void;
}

function Request({ theme, request, home, disabled, maxTextHeight, answer }: RequestProps) {
  const providers = useProviders();
  const view = requestView(request, home, (provider) => providerName(providers.data ?? [], provider));
  const text = (
    <View style={{ gap: 8 }}>
      <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{view.title}</Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>{view.text}</Text>
      {view.command ? (
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontFamily: "monospace", fontSize: theme.fontSize?.code ?? 12 }}>
          {view.command}
        </Text>
      ) : null}
    </View>
  );
  return (
    <View style={{ padding: maxTextHeight === undefined ? 16 : 12, gap: 8 }}>
      {maxTextHeight === undefined ? text : <ScrollView style={{ flexGrow: 0, maxHeight: maxTextHeight }}>{text}</ScrollView>}
      <Buttons>
        <Button theme={theme} primary label={view.yes} accessibilityLabel={view.yesLabel} disabled={disabled} onPress={() => answer(true)} />
        {view.no ? (
          <Button theme={theme} label={view.no} accessibilityLabel={view.noLabel} disabled={disabled} onPress={() => answer(false)} />
        ) : null}
      </Buttons>
    </View>
  );
}

/** False for a moment after other buttons came to the same place. */
function useSettled(shown: string): boolean {
  const [settled, setSettled] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(shown), NEW_BUTTONS_WAIT_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return settled === shown;
}

interface RequestsStepProps {
  theme: Theme;
  requests: readonly SetupRequest[];
  /** The user's home folder, which the screen writes as ~. */
  home: string;
  /** Over the chat: one request at a time, with its text in at most this height, so that the chat keeps its place. */
  maxTextHeight?: number;
}

/** What the setup agent asked for and only the developer can start. Nothing while there is nothing to answer. */
export function RequestsStep({ theme, requests, home, maxTextHeight }: RequestsStepProps) {
  const answer = useAnswerSetupRequest();
  const top = requestOnTop(requests);
  const overChat = maxTextHeight !== undefined;
  const shown = overChat && top ? [top] : requests;
  const settled = useSettled(shown.map(({ id }) => id).join());
  // Above the next request, because it is about the one before. A failed change takes its request away.
  const failure = <Failure theme={theme} error={answer.error} />;
  if (shown.length === 0) return failure;
  return (
    <>
      {failure}
      <SettingsSection title={overChat ? requestsTitle(requests.length) : REQUESTS_TITLE}>
        <View accessibilityLiveRegion="polite">
          <SettingsCard>
            {shown.map((request) => (
              <Request
                key={request.id}
                theme={theme}
                request={request}
                home={home}
                maxTextHeight={maxTextHeight}
                disabled={answer.isPending || !settled || !canAnswer(request, requests)}
                answer={(yes) => answer.mutate({ id: request.id, yes })}
              />
            ))}
          </SettingsCard>
        </View>
      </SettingsSection>
    </>
  );
}
