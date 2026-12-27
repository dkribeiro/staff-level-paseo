import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import type { SetupSnapshot } from "../shared/features";
import { useSkip } from "./setup-data";
import { Button, Failure, type Theme } from "./setup-ui";
import { homePath } from "./setup-view";

/** The questions without an answer. The controls that answer them are further down on the form. */
export function OpenStep({ theme, open, home }: { theme: Theme; open: SetupSnapshot["open"]; home: string }) {
  const skip = useSkip();
  return (
    <SettingsSection title="Still open">
      <SettingsCard>
        {open.map(({ id, title }) => ({ id, title: homePath(title, home) })).map(({ id, title }) => (
          <SettingsRow key={id} label={title}>
            <Button
              theme={theme}
              label="Leave as it is"
              accessibilityLabel={`Leave as it is: ${title}`}
              disabled={skip.isPending}
              onPress={() => skip.mutate(id)}
            />
          </SettingsRow>
        ))}
        <SettingsRow
          label={open.length > 0 ? "Answer these below, or leave them as they are" : "No question is open, but a check failed"}
          hint="Until the setup is done, a notice reminds you at each start of the plugin."
        >
          <Button
            theme={theme}
            label="Skip the rest"
            accessibilityLabel="Skip the rest of the setup questions"
            disabled={skip.isPending}
            onPress={() => skip.mutate(null)}
          />
        </SettingsRow>
      </SettingsCard>
      <Failure theme={theme} error={skip.error} />
    </SettingsSection>
  );
}
