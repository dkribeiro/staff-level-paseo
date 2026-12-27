import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { installSkillRpc, keepSkillRpc, type SkillStatus } from "../shared/features";
import { useRefreshSetup } from "./setup-data";
import { Button, Buttons, Failure, type Theme } from "./setup-ui";
import { homePath, skillRows, type SkillAction, type SkillRow } from "./setup-view";

const ACTION_LABELS: Record<SkillAction, string> = {
  install: "Install",
  update: "Update",
  replace: "Replace",
  keep: "Keep",
};

export function SkillsStep({ theme, skills, home }: { theme: Theme; skills: SkillStatus[]; home: string }) {
  const installSkill = useRpc(installSkillRpc);
  const keepSkill = useRpc(keepSkillRpc);
  const refresh = useRefreshSetup();
  const answer = useMutation({
    async mutationFn({ row, action }: { row: SkillRow; action: SkillAction }) {
      const replace = row.state === "changed" || row.state === "foreign";
      for (const { name, folder } of row.folders) {
        if (action === "keep") await keepSkill({ name, folder });
        else await installSkill({ name, folder, replace });
      }
    },
    onSettled: refresh,
  });
  const folders = [...new Set(skills.map(({ folder }) => folder))].sort();
  return (
    <SettingsSection title="Skills">
      <SettingsCard>
        {skills.length === 0 ? <SettingsRow label="No skills to show" /> : (
          <SettingsRow label="The plugin puts its three skills here" hint={folders.map((folder) => homePath(folder, home)).join("\n")} />
        )}
        {skillRows(skills).map((row) => (
          <SettingsRow
            key={row.key}
            label={row.name}
            hint={row.actions.includes("replace") ? `${row.where}\nReplace makes a backup first.` : row.where}
          >
            {row.actions.length === 0 ? null : (
              <Buttons>
                {row.actions.map((action) => (
                  <Button
                    key={action}
                    theme={theme}
                    label={ACTION_LABELS[action]}
                    accessibilityLabel={`${ACTION_LABELS[action]} ${row.name}, ${row.where}`}
                    disabled={answer.isPending}
                    onPress={() => answer.mutate({ row, action })}
                  />
                ))}
              </Buttons>
            )}
          </SettingsRow>
        ))}
      </SettingsCard>
      <Failure theme={theme} error={answer.error} />
    </SettingsSection>
  );
}
