import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import type { Features, Helper, HelperSupport } from "../shared/features";
import { useProviders, useSaveSetup } from "./setup-data";
import { Failure, type Theme } from "./setup-ui";
import { choiceBlocker, dateLabel, draftOf, helperFromDraft, helperNote, helperText, modelNote, modelsOf, providerChoices, sameHelper } from "./setup-view";

// A select needs a value for "not chosen" and another for the model's own default effort.
const NOT_CHOSEN = "";
const DEFAULT_EFFORT = "__default";

/** The draft of a model choice, with what it stands for in Paseo's providers. */
export function useModelDraft(helper: Helper | null) {
  const providers = useProviders();
  const [draft, setDraft] = useState(() => draftOf(helper));
  const entry = providerChoices(providers.data ?? []).find(({ value }) => value === draft.provider)?.entry;
  const definition = modelsOf(entry).find(({ id }) => id === draft.model);
  const chosen = helperFromDraft(draft, definition);
  return { providers, draft, setDraft, chosen, blocker: choiceBlocker(draft, definition) };
}

interface ModelRowsProps extends Omit<ReturnType<typeof useModelDraft>, "chosen" | "blocker"> {
  theme: Theme;
  support: HelperSupport[];
  /** The heading over what an agent can do on the provider. */
  noteTitle: string;
  disabled: boolean;
}

/**
 * The selects for a provider, a model and an effort, with what to know about the provider. They are a
 * list and not a component, because a card draws its lines only between its own children.
 */
export function modelRows({ theme, support, noteTitle, disabled, providers, draft, setDraft }: ModelRowsProps): ReactNode[] {
  const choices = providerChoices(providers.data ?? []);
  const provider = choices.find(({ value }) => value === draft.provider)?.entry;
  const note = helperNote(support, draft.provider);
  const models = modelsOf(provider);
  const model = models.find(({ id }) => id === draft.model);
  const efforts = model?.thinkingOptions ?? [];
  return [
    <SettingsSelect
      key="provider"
      label="Provider"
      hint={providers.data ? undefined : providers.error ? "The provider list is unavailable." : "Loading providers…"}
      value={provider ? draft.provider : NOT_CHOSEN}
      options={[{ label: "Choose a provider", value: NOT_CHOSEN }, ...choices.map(({ value, label }) => ({ value, label }))]}
      disabled={!providers.data || disabled}
      onValueChange={(value) => setDraft({ provider: value, model: NOT_CHOSEN, effort: null })}
    />,
    note ? (
      <View key="note" style={{ padding: 16, gap: 6 }}>
        <Text style={{ color: theme.colors.foreground }}>{noteTitle}</Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>{note}</Text>
      </View>
    ) : null,
    provider ? (
      <SettingsSelect
        key="model"
        label="Model"
        hint={provider.status === "loading" ? "Loading models…" : models.length === 0 ? "This provider lists no models." : undefined}
        value={model ? draft.model : NOT_CHOSEN}
        options={[{ label: "Choose a model", value: NOT_CHOSEN }, ...models.map(({ id, label }) => ({ value: id, label }))]}
        disabled={disabled}
        onValueChange={(value) => setDraft({ ...draft, model: value, effort: null })}
      />
    ) : null,
    efforts.length > 0 ? (
      <SettingsSelect
        key="effort"
        label="Effort"
        value={draft.effort === null ? NOT_CHOSEN : draft.effort || DEFAULT_EFFORT}
        options={[
          { label: "Choose an effort", value: NOT_CHOSEN },
          { label: "The model's default", value: DEFAULT_EFFORT },
          ...efforts.map(({ id, label }) => ({ value: id, label })),
        ]}
        disabled={disabled}
        onValueChange={(value) => setDraft({
          ...draft,
          effort: value === NOT_CHOSEN ? null : value === DEFAULT_EFFORT ? "" : value,
        })}
      />
    ) : null,
  ];
}

interface ModelStepProps {
  theme: Theme;
  features: Features;
  support: HelperSupport[];
}

export function ModelStep({ theme, features, support }: ModelStepProps) {
  const { helper } = features;
  const save = useSaveSetup();
  const { chosen, blocker, ...draft } = useModelDraft(helper);
  const { providers } = draft;
  return (
    <SettingsSection title="Model for the plugin's own agents">
      <SettingsCard>
        <View style={{ padding: 16, gap: 6 }}>
          <Text style={{ color: theme.colors.foreground }}>
            The weekly review, writing first lines and applying an accepted proposal run on the model you choose here.
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted }}>{modelNote(features, Date.now(), dateLabel)}</Text>
        </View>
        <SettingsRow label="In use" hint={helperText(helper, providers.data ?? [])} />
        {modelRows({
          ...draft,
          theme,
          support,
          noteTitle: "The agents of the weekly review and the first lines on this provider",
          disabled: save.isPending,
        })}
        <SettingsAction
          label="Use this model"
          hint={blocker ?? undefined}
          actionLabel={chosen && sameHelper(helper, chosen) ? "Saved" : "Save"}
          disabled={!chosen || sameHelper(helper, chosen) || save.isPending}
          onPress={() => chosen && save.mutate({ helper: chosen })}
        />
      </SettingsCard>
      <Failure theme={theme} error={providers.error ?? save.error} />
    </SettingsSection>
  );
}
