import { useRpc } from "@getpaseo/plugin/client";
import { copyText, SettingsCard, SettingsRow, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { installSuperpowersRpc, type Features, type SuperpowersStatus } from "../shared/features";
import { useProviders, useRefreshSetup, useSaveSetup } from "./setup-data";
import { Button, Failure, type Theme } from "./setup-ui";
import { errorText, installButton, providerName, superpowersView } from "./setup-view";

interface Props {
  theme: Theme;
  status: SuperpowersStatus | null;
  choice: Features["superpowers"];
  benefits: string;
}

/** The server's lines, where one that starts with "- " is a bullet that wraps under its own text. */
function Benefits({ theme, text }: { theme: Theme; text: string }) {
  const style = { color: theme.colors.foreground };
  return (
    <View style={{ padding: 16, gap: 4 }}>
      {text.split("\n").map((line) => (line.startsWith("- ") ? (
        <View key={line} style={{ flexDirection: "row", gap: 8, paddingLeft: 4 }}>
          <Text style={style}>•</Text>
          <Text style={[style, { flex: 1 }]}>{line.slice(2)}</Text>
        </View>
      ) : (
        <Text key={line} style={style}>{line}</Text>
      )))}
    </View>
  );
}

function Block({ theme, name, children }: { theme: Theme; name: string; children: ReactNode }) {
  return (
    <View style={{ gap: 8, padding: 16, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
      <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{name}</Text>
      {children}
    </View>
  );
}

interface TargetProps {
  theme: Theme;
  name: string;
  intro: string;
  command: string;
  action: string;
  accessibilityLabel: string;
  primary?: boolean;
  disabled?: boolean;
  failure?: string | null;
  onPress(): void;
}

/** One coding agent that lacks the skills. The command gets the whole width, so that it can be read. */
function Target({ theme, name, intro, command, action, accessibilityLabel, primary, disabled, failure, onPress }: TargetProps) {
  return (
    <Block theme={theme} name={name}>
      <Text style={{ color: theme.colors.foregroundMuted }}>{intro}</Text>
      <Text selectable style={{ color: theme.colors.foregroundMuted, fontFamily: "monospace", fontSize: theme.fontSize?.code ?? 12 }}>
        {command}
      </Text>
      <Failure theme={theme} error={failure} />
      <View style={{ alignSelf: "flex-start" }}>
        <Button
          theme={theme}
          primary={primary}
          label={action}
          accessibilityLabel={accessibilityLabel}
          disabled={disabled}
          onPress={onPress}
        />
      </View>
    </Block>
  );
}

export function SuperpowersStep({ theme, status, choice, benefits }: Props) {
  const installSuperpowers = useRpc(installSuperpowersRpc);
  const refresh = useRefreshSetup();
  const install = useMutation({
    mutationFn: (provider: string) => installSuperpowers({ provider }),
    onSettled: refresh,
  });
  const save = useSaveSetup();
  const toast = useToast();
  const providers = useProviders();
  const nameOf = (provider: string) => providerName(providers.data ?? [], provider);
  const view = superpowersView(status, choice, nameOf);
  const lacking = view.kind === "offer" || view.kind === "declined";
  const targets = lacking ? status?.targets ?? [] : [];
  const unchecked = lacking || view.kind === "unchecked" ? status?.unchecked ?? [] : [];
  const copy = (command: string) => void copyText(command).then(
    () => toast.show("Copied"),
    (error: unknown) => toast.error(`Could not copy: ${errorText(error)}`),
  );
  return (
    <SettingsSection title="Superpowers">
      <SettingsCard>
        <SettingsRow label={view.text} hint="A free, separate set of skills from github.com/obra/superpowers." />
        {view.kind === "offer" ? <Benefits theme={theme} text={benefits} /> : null}
        {targets.map(({ provider, command, automatic }) => {
          if (!automatic) {
            return (
              <Target
                key={provider}
                theme={theme}
                name={nameOf(provider)}
                intro="Do this yourself:"
                command={command}
                action="Copy"
                accessibilityLabel={`Copy the steps for ${nameOf(provider)}`}
                onPress={() => copy(command)}
              />
            );
          }
          const button = installButton(status?.installs ?? [], provider);
          return (
            <Target
              key={provider}
              theme={theme}
              name={nameOf(provider)}
              intro="Install runs this command on the host:"
              command={command}
              action={button.label}
              accessibilityLabel={`${button.label} Superpowers for ${nameOf(provider)}`}
              primary
              disabled={button.disabled || install.isPending}
              failure={button.failure}
              onPress={() => install.mutate(provider)}
            />
          );
        })}
        {unchecked.map(({ provider, reason }) => (
          <Block key={provider} theme={theme} name={nameOf(provider)}>
            <Text style={{ color: theme.colors.foregroundMuted }}>Could not check: {reason}</Text>
          </Block>
        ))}
        {view.kind === "offer" ? (
          <SettingsRow label="Not interested?" hint="Your answer is remembered.">
            <Button
              theme={theme}
              label="No thanks"
              accessibilityLabel="No thanks, do not install Superpowers"
              disabled={save.isPending}
              onPress={() => save.mutate({ superpowers: "declined" })}
            />
          </SettingsRow>
        ) : null}
      </SettingsCard>
      <Failure theme={theme} error={install.error ?? save.error} />
    </SettingsSection>
  );
}
