import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { setScheduleModelRpc, type ScheduleWithoutModel } from "../shared/features";
import { useProviders, useRefreshSetup } from "./setup-data";
import { dateLabel, Failure, type Theme } from "./setup-ui";
import { providerName, scheduleText } from "./setup-view";

const NOT_CHOSEN = "";

function ScheduleCard({ theme, schedule }: { theme: Theme; schedule: ScheduleWithoutModel }) {
  const { id, name, provider, models, command } = schedule;
  const canChoose = models.length > 0;
  const [model, setModel] = useState(NOT_CHOSEN);
  const providers = useProviders();
  const setScheduleModel = useRpc(setScheduleModelRpc);
  const refresh = useRefreshSetup();
  const save = useMutation({ mutationFn: () => setScheduleModel({ id, model }), onSettled: refresh });
  return (
    <>
      <SettingsCard>
        <SettingsRow label={name} hint={scheduleText(schedule, providerName(providers.data ?? [], provider), dateLabel)} />
        {canChoose ? (
          <SettingsSelect
            label="Model"
            value={model}
            options={[{ label: "Choose a model", value: NOT_CHOSEN }, ...models.map((entry) => ({ value: entry.id, label: entry.label }))]}
            disabled={save.isPending}
            onValueChange={setModel}
          />
        ) : null}
        {canChoose ? (
          <SettingsAction
            label="Only the model of the schedule changes"
            actionLabel="Set this model"
            disabled={model === NOT_CHOSEN || save.isPending}
            onPress={() => save.mutate()}
          />
        ) : (
          <View style={{ padding: 16, gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted }}>The models of its provider could not be read. Set one yourself on the host:</Text>
            <Text selectable style={{ color: theme.colors.foregroundMuted, fontFamily: "monospace", fontSize: theme.fontSize?.code ?? 12 }}>
              {command}
            </Text>
          </View>
        )}
      </SettingsCard>
      <Failure theme={theme} error={save.error} />
    </>
  );
}

/** Nothing when every schedule has a model. */
export function SchedulesStep({ theme, schedules }: { theme: Theme; schedules: ScheduleWithoutModel[] }) {
  if (schedules.length === 0) return null;
  return (
    <SettingsSection title="Schedules without a model">
      <Text style={{ color: theme.colors.foregroundMuted }}>
        These schedules start a new agent without a model. This plugin refuses such an agent, so their next run fails.
      </Text>
      {schedules.map((schedule) => <ScheduleCard key={schedule.id} theme={theme} schedule={schedule} />)}
    </SettingsSection>
  );
}
