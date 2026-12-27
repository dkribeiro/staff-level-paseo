import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { writeFirstLinesRpc, type Features, type FirstLinesStatus } from "../shared/features";
import { useRefreshSetup, useSaveSetup } from "./setup-data";
import { Button, Failure, Note, type Theme } from "./setup-ui";
import { firstLinesText, offersWrite, homePath, projectRows, shortPath, writeBlocker } from "./setup-view";

const EXPLANATION = "Each Markdown file starts with a line that says when to read it, and agents list those lines instead of opening every file. When an agent searches, it gets only that first line of a Markdown file. It adds --full to the search when it needs the rest.";

interface Props {
  theme: Theme;
  features: Pick<Features, "helper" | "lightGrep">;
  firstLines: FirstLinesStatus[];
  home: string;
}

function Projects({ theme, features, firstLines, home }: Props) {
  const paseo = usePaseo();
  const projects = useQuery({
    queryKey: ["staff-level-paseo", "projects"],
    queryFn: async () => (await paseo.projects.list()).projects,
    retry: false,
  });
  const writeFirstLines = useRpc(writeFirstLinesRpc);
  const refresh = useRefreshSetup();
  const write = useMutation({
    mutationFn: (folder: string) => writeFirstLines({ folder }),
    onSettled: refresh,
  });
  if (!projects.data) {
    return projects.error
      ? <Failure theme={theme} error={projects.error} />
      : <Note theme={theme}>Loading projects…</Note>;
  }
  const rows = projectRows(projects.data, firstLines);
  const writing = "Write first lines starts an agent on your chosen model. It adds one line to each Markdown file of "
    + "that project that has none, also to files you have not committed yet. Nothing else in a file changes, so "
    + "nothing is lost. Git cannot undo the line in a file without a commit: delete it yourself. More than 200 files "
    + "take several agents, one after the other.";
  return (
    <>
      <SettingsCard>
        <SettingsRow
          label={rows.length === 0 ? "Paseo has no projects yet" : "Your projects"}
          hint={features.helper ? writing : `${writing} Choose a model for the plugin's own agents first.`}
        />
        {rows.map((row) => (
          <SettingsRow key={row.id} label={row.name} hint={`${shortPath(homePath(row.folder, home), 3)}\n${firstLinesText(row.status)}`}>
            {offersWrite(row.status) ? (
              <Button
                theme={theme}
                label="Write first lines"
                accessibilityLabel={`Write first lines in ${row.name}`}
                disabled={write.isPending || writeBlocker(row.status, features.helper !== null) !== null}
                onPress={() => write.mutate(row.folder)}
              />
            ) : null}
          </SettingsRow>
        ))}
      </SettingsCard>
      <Failure theme={theme} error={write.error} />
    </>
  );
}

export function LightGrepStep(props: Props) {
  const { theme, features } = props;
  const save = useSaveSetup();
  const { enabled, folders } = features.lightGrep;
  return (
    <SettingsSection title="Light grep">
      <SettingsCard>
        <SettingsSwitch
          label="Use light grep"
          hint={EXPLANATION}
          value={enabled}
          disabled={save.isPending}
          onValueChange={(value) => save.mutate({ lightGrep: { enabled: value, folders } })}
        />
      </SettingsCard>
      <Failure theme={theme} error={save.error} />
      {enabled ? <Projects {...props} /> : null}
    </SettingsSection>
  );
}
